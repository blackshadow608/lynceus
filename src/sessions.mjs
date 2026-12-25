import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { readSignals, stripSignals } from './signals.mjs';
import { parseCodexSession } from './codex-history.mjs';

// Large bookkeeping lines with no review value. They always start with the type key.
const SKIP_PREFIX = ['{"type":"api-request', '{"type":"file-history-snapshot"'];
const WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit']);
const MAX_PATHS = 500;
const MAX_REPLY = 20000;
// The `do` tool of the Lynceus MCP: a session that calls it drives a feature (the driver box of the feature page).
export const MCP_DO = 'mcp__lynceus__do';
const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

function openLines(file) {
  const input = fs.createReadStream(file);
  const stream = file.endsWith('.gz') ? input.pipe(zlib.createGunzip()) : input;
  if (stream !== input) input.on('error', (err) => stream.destroy(err));
  return readline.createInterface({ input: stream, crlfDelay: Infinity });
}

function userEntry(d) {
  if (d.isSidechain) return null;
  if (d.isCompactSummary) return { kind: 'compact', text: 'Context was compacted here.' };
  if (d.isMeta) return null;
  const c = d.message?.content;
  let text;
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) {
    if (c.some((b) => b.type === 'tool_result')) return null;
    text = c.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  } else return null;
  if (text.startsWith('<local-command-')) return null;
  const cmd = text.match(/<command-name>\/?([^<]+)<\/command-name>/);
  if (cmd) {
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() || '';
    return { kind: 'command', text: `/${cmd[1].trim()}${args ? ' ' + args : ''}` };
  }
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!text) return null;
  if (text.startsWith('<task-notification>')) return { kind: 'notice', text: 'Background task finished.' };
  if (text.startsWith('[Request interrupted')) return { kind: 'interrupt', text };
  return { kind: 'prompt', text };
}

export function toolLabel(name) {
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  return m ? `${m[1]}: ${m[2]}` : name;
}

function actionOf(b) {
  const i = b.input || {};
  const n = b.name;
  let label;
  if (n === 'Bash') label = i.description || i.command;
  else if (n === 'Read' || WRITE_TOOLS.has(n)) label = i.file_path || i.notebook_path;
  else if (n === 'WebSearch') label = i.query;
  else if (n === 'ToolSearch') label = 'load tools';
  else if (n.endsWith('__browser_batch')) label = [...new Set((i.actions || []).map((a) => a.input?.action || a.name))].join(', ');
  else if (n.endsWith('__computer')) label = i.action;
  else if (n === 'Agent' || n === 'Task') label = [i.subagent_type, i.description].filter(Boolean).join(': ');
  else if (n === 'Skill') label = [i.skill, i.args].filter(Boolean).join(' ');
  else if (n === 'Grep' || n === 'Glob') label = i.pattern;
  else if (n === 'WebFetch') label = i.url;
  else label = Object.values(i).find((v) => typeof v === 'string');
  return { tool: toolLabel(n), label: String(label || '').slice(0, 240), id: b.id };
}

// A tool call in plain words, short enough for one row: "Editing src/queue.mjs", "Running node --check".
const MAX_STEP = 110;
const firstLine = (t) => String(t || '').split('\n').find((l) => l.trim())?.trim() || '';
function relPath(p, cwd) {
  if (!p) return '';
  if (cwd && p.startsWith(cwd + '/')) return p.slice(cwd.length + 1);
  const home = os.homedir();
  return p.startsWith(home + '/') ? '~' + p.slice(home.length) : p;
}
export function stepText(b, cwd) {
  const i = b.input || {};
  const n = b.name || '';
  let t;
  if (n === 'Edit' || n === 'NotebookEdit') t = `Editing ${relPath(i.file_path || i.notebook_path, cwd)}`;
  else if (n === 'Write') t = `Writing ${relPath(i.file_path, cwd)}`;
  else if (n === 'Read') t = `Reading ${relPath(i.file_path, cwd)}`;
  else if (n === 'Bash') t = i.description ? firstLine(i.description) : `Running ${firstLine(i.command)}`;
  else if (n === 'Grep' || n === 'Glob') t = `Searching ${i.pattern || ''}`;
  else if (n === 'Agent' || n === 'Task') t = `subagent-${i.description || i.subagent_type || 'agent'}: starting`;
  else if (n === 'WebSearch') t = `Searching the web: ${i.query || ''}`;
  else if (n === 'WebFetch') t = `Fetching ${i.url || ''}`;
  else if (n === 'Skill') t = `Running skill ${i.skill || ''}`;
  else if (n === 'ToolSearch') t = 'Loading tools';
  else if (n === 'TodoWrite' || n.startsWith('Task')) t = 'Updating its task list';
  else t = `Using ${toolLabel(n)}`;
  return t.trim().slice(0, MAX_STEP);
}

// The step a subagent does now. The main log is quiet while a subagent runs, so its own log
// (<session>/subagents/agent-*.jsonl, next to a .meta.json) is read: the end of the newest one that is not finished.
// Returns { text: "subagent-<description>: <step>", ts } or null.
const TAIL = 65536;
export function subagentStep(file) {
  const dir = path.join(file.replace(/\.jsonl(\.gz)?$/, ''), 'subagents');
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  let best = null;
  for (const n of names) {
    if (!n.endsWith('.meta.json')) continue;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (m.finished) continue;
      const log = path.join(dir, n.replace(/\.meta\.json$/, '.jsonl'));
      const mtime = fs.statSync(log).mtimeMs;
      if (!best || mtime > best.mtime) best = { log, mtime, m };
    } catch { /* no log yet or unreadable: skip */ }
  }
  if (!best) return null;
  const name = `subagent-${best.m.description || best.m.agentType || 'agent'}`;
  let step = null;
  try {
    const fd = fs.openSync(best.log, 'r');
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(TAIL, size));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n');
    if (size > buf.length) lines.shift();
    for (const line of lines.reverse()) {
      if (!line.includes('"tool_use"')) continue;
      let d;
      try { d = JSON.parse(line); } catch { continue; }
      const b = (d.message?.content || []).filter((x) => x.type === 'tool_use').at(-1);
      if (b) { step = { text: stepText(b, d.cwd), ts: d.timestamp }; break; }
    }
  } catch { /* unreadable: fall through */ }
  return { text: `${name}: ${step?.text || 'starting'}`.slice(0, MAX_STEP + 40), ts: step?.ts || new Date(best.mtime).toISOString() };
}

function subagentsOf(file) {
  const dir = path.join(file.replace(/\.jsonl(\.gz)?$/, ''), 'subagents');
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.meta.json')) continue;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      out.push({ type: m.agentType, description: m.description, finished: !!m.finished, model: m.model });
    } catch { /* unreadable meta: skip */ }
  }
  return out;
}

// One pass over a session log. Returns the summary and, when asked, the steps.
// A step = one user prompt and everything the agent did until the next prompt.
export async function parseSession(file, { provider = 'claude', withSteps = false } = {}) {
  if (provider === 'codex') return parseCodexSession(openLines(file), { withSteps });
  const s = {
    cwd: null, branch: null, title: null, version: null, model: null,
    startTs: null, endTs: null,
    prompts: 0, toolCalls: 0, errors: 0, activeMs: 0,
    tools: {}, skills: [], commands: [],
    firstPrompt: null, lastPrompt: null, signals: [], lastAction: null,
    filesWritten: [], filesRead: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 }, contextTokens: 0,
  };
  const written = new Set(), read = new Set(), skills = new Set(), commands = new Set(), prs = new Set();
  const branches = {};
  const cwds = new Set();
  const usageById = new Map();
  const actionById = new Map();
  // Tool calls with no result yet (`openTools`), and the `do` calls of the Lynceus MCP per feature key (`drives`).
  const openCalls = new Map();
  const drives = {};
  const steps = [];
  let step = null;

  const newStep = (kind, text, ts) => {
    step = { i: steps.length + 1, kind, ts, endTs: ts, text, actions: [], texts: [], durationMs: 0, msgIds: new Set() };
    steps.push(step);
  };

  for await (const line of openLines(file)) {
    if (!line || SKIP_PREFIX.some((p) => line.startsWith(p))) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    const t = d.type;
    if (t === 'ai-title') { s.title = d.aiTitle; continue; }
    if (t !== 'user' && t !== 'assistant' && t !== 'system') continue;
    if (d.isSidechain) continue;
    if (line.includes('/pull/')) for (const m of line.matchAll(PR_URL)) prs.add(m[0]);

    if (d.timestamp) {
      s.startTs ??= d.timestamp;
      s.endTs = d.timestamp;
      if (step) step.endTs = d.timestamp;
    }
    if (d.cwd) { s.cwd ??= d.cwd; cwds.add(d.cwd); }
    if (d.version) s.version = d.version;
    if (d.gitBranch && d.gitBranch !== 'HEAD') branches[d.gitBranch] = (branches[d.gitBranch] || 0) + 1;

    if (t === 'system') {
      if (d.subtype === 'turn_duration' && d.durationMs) {
        s.activeMs += d.durationMs;
        if (step) step.durationMs += d.durationMs;
      }
      continue;
    }

    if (t === 'user') {
      const c = d.message?.content;
      if (Array.isArray(c)) {
        for (const b of c) {
          if (b.type === 'tool_result') openCalls.delete(b.tool_use_id);
          if (b.type === 'tool_result' && b.is_error) {
            s.errors++;
            const a = actionById.get(b.tool_use_id);
            if (a) a.error = true;
          }
        }
      }
      const u = userEntry(d);
      if (!u) continue;
      // A new prompt or an interrupt: no tool call of the turn before is still open.
      if (u.kind === 'prompt' || u.kind === 'interrupt') openCalls.clear();
      if (u.kind === 'prompt') {
        s.prompts++;
        s.firstPrompt ??= u.text.slice(0, 400);
        s.lastPrompt = u.text.slice(0, 400);
      } else if (u.kind === 'command') commands.add(u.text.split(' ')[0]);
      newStep(u.kind, u.text, d.timestamp);
      continue;
    }

    // assistant
    const m = d.message || {};
    if (m.model && !m.model.startsWith('<')) s.model = m.model;
    if (m.id && m.usage) usageById.set(m.id, m.usage);
    if (!step) newStep('start', '', d.timestamp);
    if (m.id) step.msgIds.add(m.id);
    for (const b of m.content || []) {
      if (b.type === 'text' && b.text?.trim()) {
        step.texts.push({ at: step.actions.length, text: b.text });
        if (b.text.includes('::signal')) s.signals.push(...readSignals(b.text, d.timestamp));
      } else if (b.type === 'tool_use') {
        s.toolCalls++;
        const a = actionOf(b);
        a.ts = d.timestamp;
        a.text = stepText(b, d.cwd || s.cwd);
        s.lastAction = { text: a.text, ts: d.timestamp };
        s.tools[a.tool] = (s.tools[a.tool] || 0) + 1;
        actionById.set(b.id, a);
        step.actions.push(a);
        openCalls.set(b.id, b.name);
        if (b.name === MCP_DO && typeof b.input?.key === 'string') {
          const k = b.input.key.trim();
          const { key, step: name, ...more } = b.input;
          delete drives[k]; // the newest key goes last, so the slice below keeps the newest
          drives[k] = { step: String(name || ''), args: JSON.stringify(more).slice(0, 200), ts: d.timestamp, count: (drives[k]?.count || 0) + 1 };
        }
        const fp = b.input?.file_path || b.input?.notebook_path;
        if (fp) (WRITE_TOOLS.has(b.name) ? written : b.name === 'Read' ? read : new Set()).add(fp);
        if (b.name === 'Skill' && b.input?.skill) skills.add(b.input.skill);
      }
    }
  }

  let last;
  const metrics = { input: 'input_tokens', output: 'output_tokens', cacheRead: 'cache_read_input_tokens', cacheCreate: 'cache_creation_input_tokens' };
  s.reportedTokens = Object.keys(metrics).filter((key) => [...usageById.values()].some((u) => Number.isFinite(u[metrics[key]])));
  for (const u of usageById.values()) {
    s.tokens.input += u.input_tokens || 0;
    s.tokens.output += u.output_tokens || 0;
    s.tokens.cacheRead += u.cache_read_input_tokens || 0;
    s.tokens.cacheCreate += u.cache_creation_input_tokens || 0;
    last = u;
  }
  if (last) s.contextTokens = (last.input_tokens || 0) + (last.cache_read_input_tokens || 0) + (last.cache_creation_input_tokens || 0);
  s.cwds = [...cwds].slice(0, 50);
  s.gitBranches = Object.keys(branches).slice(0, 50);
  s.branch = Object.entries(branches).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  s.filesWritten = [...written].slice(0, MAX_PATHS);
  s.filesRead = [...read].filter((p) => !written.has(p)).slice(0, MAX_PATHS);
  s.prs = [...prs].slice(0, 30);
  s.skills = [...skills];
  s.commands = [...commands];
  s.subagents = subagentsOf(file);
  s.validationSignals = s.signals.filter((event) => event.type === 'validation');
  s.signals = s.signals.slice(-40);
  s.openTools = [...openCalls.values()].slice(-20);
  s.drives = Object.fromEntries(Object.entries(drives).slice(-20));

  if (!withSteps) return { summary: s };

  const outSteps = steps.map((st) => {
    // Reply = text written after the last tool call of the step.
    const reply = stripSignals(st.texts.filter((x) => x.at >= st.actions.length).map((x) => x.text).join('\n\n'));
    let out = 0;
    for (const id of st.msgIds) out += usageById.get(id)?.output_tokens || 0;
    return {
      i: st.i, kind: st.kind, ts: st.ts, endTs: st.endTs, text: st.text,
      durationMs: st.durationMs || Math.max(0, Date.parse(st.endTs) - Date.parse(st.ts)) || 0,
      outputTokens: out,
      actions: st.actions.map(({ id, ...a }) => a),
      notes: st.texts.filter((x) => x.at < st.actions.length).length,
      reply: reply.slice(0, MAX_REPLY),
    };
  });
  return { summary: s, steps: outSteps };
}
