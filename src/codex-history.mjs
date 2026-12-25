import path from 'node:path';
import { config } from './config.mjs';
import { readSignals, stripSignals } from './signals.mjs';

const MAX_PATHS = 500;
const MAX_REPLY = 20_000;
const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// No vault: a pattern that matches nothing.
const VAULT_NOTE = new RegExp(String.raw`(${config.vault ? escapeRegex(config.vault) : '(?!)'}/(?:Plans|Work)/[^\r\n\x60"()]+?\.md)(?=[\x60"(),;!?\s]|\.(?:\s|$)|$)`, 'g');
const number = (value) => Number.isFinite(value) ? value : null;
const shorten = (value, limit) => String(value || '').split('\n')[0].trim().slice(0, limit);
const normalizedType = (type) => String(type || '').replaceAll('_', '').toLowerCase();

function messageText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.filter((c) => ['text', 'inputtext', 'outputtext'].includes(normalizedType(c?.type)))
    .map((c) => c.text).filter((text) => typeof text === 'string').join('\n').trim();
}

function observedPath(file, cwd) {
  if (typeof file !== 'string' || !file) return null;
  if (path.isAbsolute(file)) return path.normalize(file);
  return cwd && path.isAbsolute(cwd) ? path.resolve(cwd, file) : null;
}

function actionFor(item, cwd) {
  const type = normalizedType(item.type);
  const failed = ['failed', 'declined', 'cancelled'].includes(item.status) ||
    (number(item.exit_code) !== null && item.exit_code !== 0) || item.success === false;

  if (type === 'filechange' || type === 'patchapplyend') {
    const changes = item.changes || {};
    const paths = Object.entries(changes).flatMap(([file, change]) => [
      change?.path || file, change?.move_path,
    ]).map((file) => observedPath(file, cwd)).filter(Boolean);
    const relative = paths.map((file) => cwd ? path.relative(cwd, file) : file);
    return { tool: 'Edit', label: paths.join(', '), text: relative.length ? `Editing ${relative.join(', ')}` : 'Editing files', writes: paths, failed };
  }

  if (type === 'commandexecution' || type === 'execcommandend') {
    const command = Array.isArray(item.command) ? item.command.join(' ') : item.command;
    const files = (item.parsed_cmd || []).filter((cmd) => cmd.type === 'read')
      .map((cmd) => observedPath(cmd.path, item.cwd || cwd)).filter(Boolean);
    return { tool: 'Bash', label: command, text: command ? `Running ${shorten(command, 102)}` : 'Running a command', reads: files, failed };
  }

  if (type === 'mcptoolcall') {
    const tool = item.server ? `${item.server}: ${item.tool}` : item.tool;
    return { tool, text: `Using ${tool}`, failed };
  }

  if (type === 'extension' && item.kind === 'WebSearch') {
    return { tool: 'WebSearch', label: item.query, text: `Searching the web: ${item.query || ''}`, failed };
  }

  return null;
}

// Current rollouts include UI items plus the model inputs from which they were built.
// Prefer the UI items for each turn. The older events and raw inputs fill in older rollouts.
export async function parseCodexSession(lines, { withSteps = false } = {}) {
  const summary = {
    cwd: null, branch: null, title: null, version: null, model: null,
    startTs: null, endTs: null, prompts: 0, toolCalls: 0, errors: 0, activeMs: 0,
    tools: {}, skills: [], commands: [], firstPrompt: null, lastPrompt: null,
    signals: [], lastAction: null, filesWritten: [], filesRead: [], filesMentioned: [],
    tokens: { input: null, output: null, cacheRead: null, cacheCreate: null }, contextTokens: null,
    cwds: [], gitBranches: [], prs: [], subagents: [], codexTurn: null,
  };
  const cwds = new Set(), branches = new Set(), reads = new Set(), writes = new Set(), prs = new Set(), mentions = new Set();
  const turns = [];
  const byId = new Map();
  let turn = null;
  let cwd = null;
  let cumulativeUsage = null;

  function getTurn(id, ts, start = false) {
    if (id && byId.has(id)) return byId.get(id);
    if (turn && !start && (!id || !turn.id)) {
      if (id) { turn.id = id; byId.set(id, turn); }
      return turn;
    }
    turn = {
      id, ts, endTs: ts, ended: false, durationMs: null, outputTokens: null, outputFromTotal: null,
      outputAtStart: number(cumulativeUsage?.output_tokens) ?? (turns.length === 0 ? 0 : null),
      prompts: { items: [], events: [], raw: [] }, replies: { items: [], events: [], raw: [] },
      lastReply: '', actions: [], seen: new Set(),
    };
    if (id) byId.set(id, turn);
    turns.push(turn);
    return turn;
  }

  function observeContext(p) {
    if (typeof p.cwd === 'string' && p.cwd) {
      cwd = p.cwd;
      summary.cwd ??= cwd;
      cwds.add(cwd);
    }
    const branch = p.git?.branch;
    if (typeof branch === 'string' && branch && branch !== 'HEAD') {
      summary.branch ??= branch;
      branches.add(branch);
    }
    if (typeof p.model === 'string' && p.model) summary.model = p.model;
  }

  function recordMessage(st, role, source, text, ts, phase) {
    if (!text) return;
    const list = (role === 'user' ? st.prompts : st.replies)[source];
    list.push({ text, ts, phase });
    for (const match of text.matchAll(PR_URL)) prs.add(match[0]);
  }

  function recordAction(st, item, ts) {
    const action = actionFor(item, cwd);
    if (!action || (item.id && st.seen.has(item.id))) return;
    if (item.id) st.seen.add(item.id);
    const { tool, label, text, reads: filesRead, writes: filesWritten, failed } = action;
    if (typeof item.cwd === 'string' && item.cwd) cwds.add(item.cwd);
    if (!failed) {
      for (const file of filesRead || []) reads.add(file);
      for (const file of filesWritten || []) writes.add(file);
    }
    summary.toolCalls++;
    if (failed) summary.errors++;
    summary.tools[tool] = (summary.tools[tool] || 0) + 1;
    summary.lastAction = { text: shorten(text, 110), ts };
    if (withSteps) st.actions.push({ tool, label: shorten(label, 240), ...summary.lastAction, error: failed });
  }

  for await (const line of lines) {
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    const p = d?.payload;
    if (!p || typeof p !== 'object') continue;
    const ts = d.timestamp;
    if (ts) {
      summary.startTs ??= ts;
      summary.endTs = ts;
    }

    if (d.type === 'session_meta') {
      observeContext(p);
      summary.startTs = p.timestamp || summary.startTs;
      summary.version = p.cli_version || null;
    } else if (d.type === 'turn_context') {
      observeContext(p);
      if (p.turn_id) getTurn(p.turn_id, ts);
    } else if (d.type === 'token_usage_record') {
      const st = getTurn(p.turn_id, ts);
      cumulativeUsage = p.thread_token_usage || cumulativeUsage;
      summary.contextTokens = number(p.usage?.input_tokens) ?? summary.contextTokens;
      st.outputTokens = number(p.turn_token_usage?.output_tokens) ?? st.outputTokens;
    } else if (d.type === 'event_msg') {
      const type = p.type;
      if (type === 'task_started') {
        getTurn(p.turn_id, ts, true);
        summary.codexTurn = p.turn_id ? { id: p.turn_id, status: 'unknown' } : null;
        continue;
      }
      if (type === 'thread_name_updated' && p.thread_name) summary.title = p.thread_name;
      if (type === 'token_count' && p.info) {
        const total = p.info.total_token_usage;
        const output = number(total?.output_tokens);
        const before = turn?.outputAtStart;
        if (total) cumulativeUsage = total;
        summary.contextTokens = number(p.info.last_token_usage?.input_tokens) ?? summary.contextTokens;
        if (turn && output !== null && before != null && output >= before) turn.outputFromTotal = output - before;
      }
      if (!['item_completed', 'user_message', 'agent_message', 'task_complete', 'turn_aborted', 'patch_apply_end', 'exec_command_end'].includes(type)) continue;
      const st = getTurn(p.turn_id, ts, type === 'user_message' && turn?.ended);
      st.endTs = ts || st.endTs;
      if (type === 'task_complete' || type === 'turn_aborted') {
        st.ended = true;
        st.durationMs = number(p.duration_ms);
        if (typeof p.last_agent_message === 'string') st.lastReply = p.last_agent_message;
        if (p.turn_id && (!summary.codexTurn || summary.codexTurn.id === p.turn_id)) {
          const status = type === 'task_complete' ? (p.error ? 'failed' : 'completed')
            : p.reason === 'interrupted' ? 'interrupted' : 'unknown';
          summary.codexTurn = { id: p.turn_id, status };
        }
      } else if (type === 'item_completed') {
        const item = p.item;
        if (!item) continue;
        const kind = normalizedType(item.type);
        if (kind === 'usermessage' || kind === 'agentmessage') {
          if (item.id && st.seen.has(item.id)) continue;
          if (item.id) st.seen.add(item.id);
          recordMessage(st, kind === 'usermessage' ? 'user' : 'assistant', 'items', messageText(item.content ?? item.text), ts, item.phase);
        } else recordAction(st, item, ts);
      } else if (type === 'user_message' || type === 'agent_message') {
        recordMessage(st, type === 'user_message' ? 'user' : 'assistant', 'events', messageText(p.message), ts, p.phase);
      } else recordAction(st, p, ts);
    } else if (d.type === 'response_item' && p.type === 'message' && ['user', 'assistant'].includes(p.role)) {
      const metadata = p.internal_chat_message_metadata_passthrough;
      const kinds = metadata?.content_item_kinds;
      const content = p.role === 'user' && kinds?.length && Array.isArray(p.content)
        ? p.content.filter((_, i) => kinds[i]?.startsWith('user.')) : p.content;
      const text = messageText(content);
      if (!text || (p.role === 'user' && /^(?:# AGENTS\.md instructions for |<(?:environment_context|user_instructions)(?:\s|>))/.test(text))) continue;
      const turnId = metadata?.turn_id || d.metadata?.retained_source?.id?.turn_id;
      const st = getTurn(turnId, ts, p.role === 'user' && turn?.ended);
      st.endTs = ts || st.endTs;
      recordMessage(st, p.role, 'raw', text, ts, p.phase);
    }
  }

  summary.cwds = [...cwds].slice(0, 50);
  summary.gitBranches = [...branches].slice(0, 50);
  summary.filesWritten = [...writes].slice(0, MAX_PATHS);
  summary.filesRead = [...reads].filter((file) => !writes.has(file)).slice(0, MAX_PATHS);
  summary.prs = [...prs].slice(0, 30);
  summary.tokens = {
    input: number(cumulativeUsage?.input_tokens), output: number(cumulativeUsage?.output_tokens),
    cacheRead: number(cumulativeUsage?.cached_input_tokens), cacheCreate: number(cumulativeUsage?.cache_write_input_tokens),
  };

  const steps = [];
  for (const st of turns) {
    const best = ({ items, events, raw }) => items.length ? items : events.length ? events : raw;
    const prompts = best(st.prompts), replies = best(st.replies);
    for (const prompt of prompts) {
      summary.prompts++;
      summary.firstPrompt ??= prompt.text.slice(0, 400);
      summary.lastPrompt = prompt.text.slice(0, 400);
      for (const match of prompt.text.matchAll(VAULT_NOTE)) mentions.add(match[1]);
    }
    for (const { text, ts } of replies) if (text.includes('::signal')) summary.signals.push(...readSignals(text, ts));
    const final = replies.filter((reply) => reply.phase === 'final_answer');
    const reply = stripSignals(final.map((part) => part.text).join('\n\n') || st.lastReply || replies.at(-1)?.text || '');
    const durationMs = st.durationMs ?? (Math.max(0, Date.parse(st.endTs) - Date.parse(st.ts)) || 0);
    summary.activeMs += durationMs;
    if (withSteps && (prompts.length || replies.length || reply || st.actions.length)) {
      steps.push({
        i: steps.length + 1, kind: prompts.length ? 'prompt' : 'start', ts: prompts[0]?.ts || st.ts, endTs: st.endTs,
        text: prompts.map((p) => p.text).join('\n\n'), reply: reply.slice(0, MAX_REPLY),
        notes: final.length ? replies.length - final.length : Math.max(0, replies.length - 1),
        outputTokens: st.outputTokens ?? st.outputFromTotal, durationMs, actions: st.actions,
      });
    }
  }
  summary.validationSignals = summary.signals.filter((event) => event.type === 'validation');
  summary.signals = summary.signals.slice(-40);
  summary.filesMentioned = [...mentions].slice(0, MAX_PATHS);
  return withSteps ? { summary, steps } : { summary };
}
