import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { config, resolveExecutable } from './config.mjs';
import { notify } from './events.mjs';
import { sessionKey, sessionIdentity } from './session-id.mjs';

// Each turn has its own stdio owner. An independent app-server can read the same rollout
// while reporting an active turn as interrupted. Only events from the original owner count.
async function connect(cwd, onMessage, onClose, { timeoutMs = 30_000, file }) {
  if (!file) throw new Error('Cannot start Codex. Check the CLI path and project folder.');
  const child = spawn(file, ['app-server', '--listen', 'stdio://'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  const pending = new Map();
  let nextId = 1;
  let closed = false;
  function close(error = new Error('The Codex app-server connection closed.')) {
    if (closed) return;
    closed = true;
    child.stdin.end();
    // Closing stdin lets Codex flush its rollout on a normal exit.
    const reap = setTimeout(() => child.kill(), 2000);
    reap.unref();
    child.once('close', () => clearTimeout(reap));
    for (const wait of pending.values()) wait.reject(error);
    pending.clear();
    onClose?.(error);
  }
  child.once('error', (e) => close(new Error(e.code === 'ENOENT' ? 'Cannot start Codex. Check the CLI path and project folder.' : e.message)));
  child.once('close', () => close());
  child.stdin.once('error', () => close());
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (closed) return;
    let msg;
    try { msg = JSON.parse(line); } catch { close(new Error('Codex sent an invalid protocol message.')); return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.method) {
      if (onMessage) onMessage(msg);
      else if (msg.id != null) rejectRequest(msg.id);
      return;
    }
    const wait = pending.get(msg.id);
    if (!wait) return;
    pending.delete(msg.id);
    if (msg.error) wait.reject(Object.assign(new Error(String(msg.error.message || 'Codex rejected the request.')), { rpcRejected: true }));
    else wait.resolve(msg.result);
  });
  function send(message) {
    if (closed) throw new Error('The Codex app-server connection closed.');
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  function rejectRequest(id) {
    send({ id, error: { code: -32601, message: 'This client cannot handle this request.' } });
  }
  function rpc(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => close(new Error(`Timed out waiting for Codex ${method}.`)), timeoutMs);
      pending.set(id, {
        resolve: (value) => { clearTimeout(timeout); resolve(value); },
        reject: (error) => { clearTimeout(timeout); reject(error); },
      });
      try { send({ id, method, params }); } catch (e) { clearTimeout(timeout); pending.delete(id); reject(e); }
    });
  }
  try {
    await rpc('initialize', { clientInfo: { name: 'lynceus', title: 'Lynceus', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    send({ method: 'initialized' });
    return { rpc, send, close, rejectRequest };
  } catch (e) { close(); throw e; }
}

// Never attach this read to a turn owner or forward account errors from the wire.
export async function codexRateLimits() {
  let client;
  try {
    client = await connect(undefined, null, null, { timeoutMs: 5000, file: resolveExecutable(config.codexBin)?.file });
    return await client.rpc('account/rateLimits/read');
  } catch (error) {
    const state = error.message.startsWith('Cannot start Codex') ? 'missing'
      : /not logged in|not authenticated|login required|sign in required|authentication required to read rate limits/i.test(error.message) ? 'signed-out' : 'unavailable';
    throw Object.assign(new Error('Could not read Codex account limits. Check the CLI and sign-in.'), { state });
  } finally { client?.close(); }
}

let catalog;
export function codexModels(executable = resolveExecutable(config.codexBin)) {
  if (!executable?.file) throw new Error('Cannot start Codex. Check the CLI path and project folder.');
  const { file, identity } = executable;
  if (catalog?.identity === identity && Date.now() - catalog.at < 60_000) return catalog.models;
  const models = readCatalog(file).catch((e) => {
    if (catalog?.models === models) catalog = null;
    throw e;
  });
  catalog = { identity, at: Date.now(), models };
  return models;
}

async function readCatalog(file) {
  const client = await connect(undefined, null, null, { file });
  try {
    const models = [];
    const seen = new Set();
    let cursor = null;
    do {
      const page = await client.rpc('model/list', { cursor, includeHidden: false });
      for (const m of page.data) {
        const efforts = m.supportedReasoningEfforts.map((x) => x.reasoningEffort).filter(Boolean);
        if (!m.hidden && m.model && efforts.length) models.push({ model: m.model, efforts, defaultEffort: m.defaultReasoningEffort, isDefault: !!m.isDefault });
      }
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('Codex repeated its model list cursor.');
      seen.add(cursor);
    } while (cursor);
    return models;
  } finally { client.close(); }
}

const threads = new Map();
const terminal = new Set(['completed', 'failed', 'interrupted']);
const validId = (id) => typeof id === 'string' && id.length > 0;
const validRequestId = (id) => validId(id) || Number.isSafeInteger(id);

export function codexLive(id) {
  const s = threads.get(id);
  const controlled = !!(s?.client && s.turnId && !s.outcome && !s.lost);
  const agent = !s || s.lost ? 'unknown' : s.outcome ? 'stopped' : s.pending.size || s.waiting ? 'waiting' : 'working';
  return { id, nativeId: sessionIdentity(id).nativeId, provider: 'codex', kind: s ? 'owned' : 'external',
    cwd: s?.cwd || null, turnId: s?.turnId || null, outcome: s?.outcome || null, agent,
    canStop: controlled && !s.stopping, canReply: controlled && !s.stopping && s.pending.size > 0 };
}
export const codexLives = () => [...threads.keys()].map(codexLive);

function invalidate(s) {
  s.pending.clear();
  s.patches.clear();
  s.waiting = false;
  if (!s.outcome) s.lost = true;
  s.client = null;
  notify();
}

function complete(s, status) {
  if (!terminal.has(status)) return;
  s.outcome = status;
  s.client?.close();
}

function approval(s, method, p) {
  let details, decisions = ['accept', 'decline', 'cancel'];
  if (method === 'item/commandExecution/requestApproval') {
    details = [p.kind, p.command, p.cwd, p.reason, p.networkApprovalContext && JSON.stringify(p.networkApprovalContext),
      p.additionalPermissions && JSON.stringify(p.additionalPermissions)];
    if (Array.isArray(p.availableDecisions)) decisions = decisions.filter((d) => p.availableDecisions.includes(d));
    if (!p.command && !p.networkApprovalContext && !p.additionalPermissions) decisions = decisions.filter((d) => d !== 'accept');
  } else if (method === 'item/fileChange/requestApproval') {
    const changes = s.patches.get(p.itemId);
    details = ['File change', changes && JSON.stringify(changes, null, 2), p.grantRoot, p.reason];
    if (!p.grantRoot && !changes?.length) decisions = decisions.filter((d) => d !== 'accept');
  } else if (method === 'item/permissions/requestApproval' && p.permissions) {
    decisions = ['accept', 'decline'];
    details = ['Permissions for this turn', p.cwd, p.reason, JSON.stringify(p.permissions, null, 2)];
  } else return null;
  return { kind: 'approval', prompt: details.filter(Boolean).join('\n'), decisions, questions: [] };
}

function request(s, msg) {
  const p = msg.params;
  if (!validRequestId(msg.id) || !validId(p.itemId)) return s.client.rejectRequest(msg.id);
  let view;
  if (msg.method === 'item/tool/requestUserInput' && Array.isArray(p.questions) && p.questions.length &&
    p.questions.every((q) => validId(q.id) && validId(q.question)) && new Set(p.questions.map((q) => q.id)).size === p.questions.length) {
    view = { kind: 'input', prompt: 'Answer Codex', decisions: [], questions: p.questions.map((q) => ({
      id: q.id, question: q.question, options: q.options || [], isOther: !!q.isOther, isSecret: !!q.isSecret,
    })) };
  } else view = approval(s, msg.method, p);
  if (!view) return s.client.rejectRequest(msg.id);
  s.pending.set(msg.id, { method: msg.method, params: p, permissions: p.permissions, view: { ...view, id: s.id, turnId: s.turnId, requestId: msg.id, token: randomUUID() } });
  notify();
}

function event(s, msg) {
  if (!s.client || s.outcome || s.lost) return;
  const { method, params: p } = msg;
  if (p?.threadId !== s.nativeId) {
    if (msg.id != null) s.client.rejectRequest(msg.id);
    return;
  }
  if (method === 'serverRequest/resolved') {
    if (s.pending.delete(p.requestId)) notify();
  } else if (method === 'thread/closed' || (method === 'thread/status/changed' && ['notLoaded', 'systemError'].includes(p.status?.type))) {
    s.client.close();
  } else if (method === 'thread/status/changed') {
    s.waiting = p.status?.activeFlags?.some((x) => x === 'waitingOnUserInput' || x === 'waitingOnApproval') || false;
    notify();
  } else if (method === 'turn/completed' && p.turn?.id === s.turnId) {
    complete(s, p.turn.status);
  } else if (p.turnId === s.turnId && msg.id != null) {
    request(s, msg);
  } else if (msg.id != null) {
    s.client.rejectRequest(msg.id);
  } else if (p.turnId === s.turnId && method === 'item/started' && p.item?.type === 'fileChange') {
    s.patches.set(p.item.id, p.item.changes);
  } else if (p.turnId === s.turnId && method === 'item/fileChange/patchUpdated') {
    s.patches.set(p.itemId, p.changes);
    // A view the user opened before the patch changed must never authorize the new bytes.
    for (const [id, r] of s.pending) if (r.method === 'item/fileChange/requestApproval' && r.params?.itemId === p.itemId) {
      r.view = { ...r.view, ...approval(s, r.method, r.params), token: randomUUID() };
      notify();
    }
  }
}

export async function startCodex({ cwd, executable, prompt, model, effort, beforeThread, onThread, onTurn }) {
  if (!path.isAbsolute(cwd) || typeof prompt !== 'string' || !prompt.trim()) throw new Error('Codex needs a project folder and a prompt.');
  const s = { cwd, turnId: null, pending: new Map(), patches: new Map(), waiting: false };
  let early = [];
  let sentTurn = false;
  const client = await connect(cwd, (msg) => {
    if (early) early.push(msg);
    else event(s, msg);
  }, () => invalidate(s), { file: executable.file });
  try {
    const account = await client.rpc('account/read', { refreshToken: false });
    if (account.requiresOpenaiAuth && !account.account) throw new Error('Sign in with codex login before starting a Codex session.');
    await beforeThread();
    const { thread } = await client.rpc('thread/start', { cwd, ...(model && { model }) });
    if (!validId(thread?.id)) throw new Error('Codex returned no thread ID.');
    s.nativeId = thread.id;
    s.id = sessionKey('codex', thread.id);
    if (threads.has(s.id)) throw new Error('Codex returned an existing thread ID.');
    s.client = client;
    threads.set(s.id, s);
    const identity = { id: s.id, nativeId: s.nativeId };
    await onThread?.(identity);
    sentTurn = true;
    const { turn } = await client.rpc('turn/start', { threadId: thread.id, input: [{ type: 'text', text: prompt, text_elements: [] }],
      ...(model && { model }), ...(effort && { effort }) });
    if (!validId(turn?.id)) throw new Error('Codex returned no turn ID.');
    s.turnId = turn.id;
    const result = { ...identity, turnId: turn.id };
    const buffered = early;
    early = null;
    for (const msg of buffered) event(s, msg);
    complete(s, turn.status);
    await onTurn?.(result);
    notify();
    return result;
  } catch (error) {
    error.uncertain = sentTurn && !error.rpcRejected;
    if (s.id && threads.get(s.id) === s && !error.uncertain) threads.delete(s.id);
    client.close();
    throw error;
  }
}

export function codexRequest({ id }) {
  if (!codexLive(id).canReply) throw new Error('Codex has no pending request on this connection.');
  return threads.get(id).pending.values().next().value.view;
}

export function codexRespond({ id, turnId, requestId, token, decision, answers }) {
  const s = threads.get(id);
  const r = s?.pending.get(requestId);
  if (!r || !codexLive(id).canReply || s.turnId !== turnId || r.view.token !== token) throw new Error('This Codex request changed or was already answered.');
  let result;
  if (r.view.kind === 'input') {
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) || Object.keys(answers).length !== r.view.questions.length) throw new Error('Answer each question.');
    const entries = r.view.questions.map((q) => {
      const a = answers[q.id];
      if (!Object.hasOwn(answers, q.id) || typeof a !== 'string' || !a.trim() || a.length > 8000) throw new Error('Enter a valid answer for each question.');
      if (q.options.length && !q.isOther && !q.options.some((option) => option.label === a)) throw new Error('Choose an answer from the listed options.');
      return [q.id, { answers: [a] }];
    });
    result = { answers: Object.fromEntries(entries) };
  } else {
    if (!r.view.decisions.includes(decision)) throw new Error('Choose a decision offered by Codex.');
    result = r.method === 'item/permissions/requestApproval'
      ? { permissions: decision === 'accept' ? Object.fromEntries(Object.entries(r.permissions).filter(([, value]) => value != null)) : {}, scope: 'turn' }
      : { decision };
  }
  s.pending.delete(requestId);
  s.client.send({ id: requestId, result });
  notify();
  return codexLive(id);
}

export async function codexStop({ id, turnId }) {
  const s = threads.get(id);
  if (!s || !codexLive(id).canStop || !turnId || turnId !== s.turnId) throw new Error('This Codex turn is no longer available to interrupt.');
  s.stopping = true;
  notify();
  try {
    await s.client.rpc('turn/interrupt', { threadId: s.nativeId, turnId });
    return codexLive(id);
  } catch (e) {
    if (s.outcome === 'interrupted') return codexLive(id);
    s.stopping = false; notify(); throw e;
  }
}
