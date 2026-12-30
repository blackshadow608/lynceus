#!/usr/bin/env node
// Local stdio fixture. Prompts can include [stub:input], [stub:approval], [stub:patch],
// [stub:slow], [stub:disconnect], [stub:lost-start] or [stub:fail-start].
// For integration checks a normal prompt completes the named scratch ticket and commits one file.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

// `--version` and `login status`: the readiness checks of src/preflight.mjs (docs/sessions.md "Provider readiness
// before a session starts"), which `launch()` now runs before every session start, including through this stub.
// `STUB_AUTH=logout` fails the sign-in row; unset or any other value passes it, like a signed-in machine.
if (process.argv[2] === '--version') { console.log('0.1.0'); process.exit(0); }
if (process.argv[2] === 'login' && process.argv[3] === 'status') {
  console.error(process.env.STUB_AUTH === 'logout' ? 'Not logged in' : 'Logged in using ChatGPT');
  process.exit(0);
}
if (process.argv[2] !== 'app-server') process.exit(1);
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const tmpRoots = [os.tmpdir(), '/tmp'].filter(fs.existsSync).map((p) => fs.realpathSync(p) + path.sep);
const stamp = () => new Date().toISOString();
let threadId, turnId, cwd, prompt, mode, finished, timer, file, model, itemId;
const requestId = 0;
const notify = (method, params) => send({ method, params: { threadId, ...params } });
const ready = (s) => typeof s === 'string' && s.length;
const scratch = (s) => ready(s) && tmpRoots.some((root) => fs.realpathSync(s).startsWith(root));
function inside(file, dir) {
  return scratch(dir) && fs.realpathSync(file).startsWith(fs.realpathSync(dir) + path.sep);
}

function log(type, payload) {
  if (file) fs.appendFileSync(file, JSON.stringify({ timestamp: stamp(), type, payload }) + '\n');
}
function beginLog(effort) {
  const dir = process.env.LYNCEUS_CODEX_SESSIONS;
  if (!dir || !fs.existsSync(dir) || !scratch(dir)) return;
  const folder = path.join(dir, ...stamp().slice(0, 10).split('-'));
  fs.mkdirSync(folder, { recursive: true });
  file = path.join(folder, `rollout-${stamp().slice(0, 19).replaceAll(':', '-')}-${threadId}.jsonl`);
  log('session_meta', { id: threadId, timestamp: stamp(), cwd, originator: 'lynceus', source: 'vscode', cli_version: '0.173.0' });
  log('turn_context', { turn_id: turnId, cwd, model, effort });
  log('event_msg', { type: 'task_started', turn_id: turnId });
  log('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] });
  log('event_msg', { type: 'user_message', message: prompt });
}

function work() {
  const projects = process.env.LYNCEUS_PROJECTS, vault = process.env.LYNCEUS_VAULT;
  const ticket = prompt.match(/^Ticket file: (.+)$/m)?.[1];
  if (!ticket || !inside(cwd, projects) || !inside(ticket, vault)) return;
  const text = fs.readFileSync(ticket, 'utf8');
  if (!/^\*\*Status:\*\* (ready|in progress|in-progress|working)$/m.test(text)) return;
  const name = `stub-${threadId}.txt`;
  fs.writeFileSync(path.join(cwd, name), 'Scratch Codex ticket work\n', { flag: 'wx' });
  if (fs.existsSync(path.join(cwd, '.git'))) {
    execFileSync('git', ['add', '--', name], { cwd });
    execFileSync('git', ['-c', 'user.name=stub', '-c', 'user.email=stub@test', 'commit', '-qm', 'Scratch Codex ticket', '--', name], { cwd });
  }
  fs.writeFileSync(ticket, text.replace(/^\*\*Status:\*\* .+$/m, '**Status:** done'));
}
function finish(status) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  if (status === 'completed') {
    try { work(); } catch { status = 'failed'; }
  }
  const last = status === 'completed' ? 'The scratch work is complete.' : status;
  log('response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: last }] });
  log('event_msg', { type: status === 'interrupted' ? 'turn_aborted' : 'task_complete', turn_id: turnId, last_agent_message: last });
  notify('turn/completed', { turn: { id: turnId, status } });
}

function issueRequest() {
  const request = mode === 'input' || mode === 'late-input'
    ? { method: 'item/tool/requestUserInput', questions: [{ id: 'choice', header: 'Colour', question: 'Which colour?', isOther: false, isSecret: false, options: [{ label: 'Blue', description: 'Blue paint' }] }] }
    : mode === 'patch' ? { method: 'item/fileChange/requestApproval', grantRoot: cwd, reason: 'Write the scratch note' }
    : { method: 'item/commandExecution/requestApproval', command: 'pwd', cwd, reason: 'Check the scratch folder', availableDecisions: ['accept', { acceptWithExecpolicyAmendment: {} }, 'cancel'] };
  const { method, ...rest } = request;
  send({ method, id: requestId, params: { threadId, turnId, itemId, ...rest } });
  if (mode === 'late-input') setTimeout(() => notify('serverRequest/resolved', { requestId }), 50);
}

function modelRow(name, isDefault) {
  return { id: name, model: name, isDefault, defaultReasoningEffort: 'medium', hidden: false,
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'].map((reasoningEffort) => ({ reasoningEffort })) };
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params: p, result } = JSON.parse(line);
  const { STUB_CODEX_TRACE: trace, STUB_CODEX_HOLD: hold } = process.env;
  if (trace && method) {
    fs.appendFileSync(trace, method + '\n');
    if (method === hold) {
      const deadline = Date.now() + 15_000;
      while (fs.existsSync(trace + '.hold') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  const ok = (result) => send({ id, result });
  const fail = (message) => send({ id, error: { code: -32600, message } });
  if (method === 'initialize') return ok({ userAgent: 'stub-codex/0.173.0' });
  if (method === 'initialized') return;
  if (method === 'model/list') {
    if (process.env.STUB_CODEX_MODEL_FAIL) return fail('Model list unavailable');
    return ok(p.cursor ? { data: [modelRow('gpt-6.2-astra', false)], nextCursor: null }
      : { data: [modelRow('gpt-6.2-sol', true)], nextCursor: 'page2' });
  }
  if (method === 'account/read') return ok({ account: process.env.STUB_CODEX_NO_LOGIN ? null : { type: 'apiKey' }, requiresOpenaiAuth: true });
  if (method === 'thread/start') {
    if (p.approvalPolicy || p.sandbox || p.approvalsReviewer) return fail('The launcher overrode local settings');
    threadId = randomUUID();
    cwd = p.cwd;
    model = p.model || 'gpt-6.2-sol';
    return ok({ thread: { id: threadId } });
  }
  if (method === 'turn/start' && threadId && p.threadId === threadId) {
    if (turnId || !ready(p.input?.[0]?.text) || p.sandboxPolicy || p.approvalPolicy || p.approvalsReviewer) return fail('Invalid turn');
    prompt = p.input[0].text;
    mode = process.env.STUB_CODEX_MODE || /\[stub:([\w-]+)\]/.exec(prompt)?.[1];
    if (mode === 'fail-start') return fail('Stub failed turn launch');
    turnId = randomUUID();
    itemId = randomUUID();
    beginLog(p.effort);
    if (mode === 'lost-start') process.exit(0);
    notify('turn/started', { turn: { id: turnId, status: 'inProgress' } });
    if (['approval', 'input', 'late-input', 'patch'].includes(mode)) issueRequest();
    ok({ turn: { id: turnId, status: 'inProgress' } });
    if (mode === 'disconnect') setTimeout(() => process.exit(0), 30);
    else if (!['slow', 'approval', 'input', 'late-input', 'patch'].includes(mode)) timer = setTimeout(() => finish('completed'), Number(process.env.STUB_CODEX_MS) || 500);
  } else if (method === 'turn/interrupt' && !finished && threadId && p.threadId === threadId && p.turnId === turnId) {
    ok({});
    finish('interrupted');
  } else if (!method && id === requestId && result) {
    if (mode === 'input' && result.answers?.choice?.answers?.[0] !== 'Blue') return finish('failed');
    if (mode === 'approval' && !['accept', 'cancel'].includes(result.decision)) return finish('failed');
    notify('serverRequest/resolved', { requestId });
    finish('completed');
  } else if (method) fail('Unknown method or wrong turn');
}).on('close', () => { clearTimeout(timer); });
