import { codexLive } from './codex-runtime.mjs';
import { execFile } from 'node:child_process';
import { config } from './config.mjs';
import { notify } from './events.mjs';
import { sessionSummary } from './store.mjs';
import { sessionIdentity } from './session-id.mjs';
import { externalLive, externalAgent } from './external.mjs';

// What Claude Code says about every open session right now. This is the only source for
// "is an agent working": a task marked in progress in a note says nothing about that.
//   working  the agent is in a turn
//   waiting  the agent stopped and needs the user: a question, a permission, a limit
//   stopped  the agent ended its turn and is idle
// A session that is not listed is closed: no agent.

let live = new Map();
let known = false;
let signature = '';

const stateOf = (s) => (s.status === 'busy' ? 'working' : s.state === 'blocked' ? 'waiting' : 'stopped');

function read() {
  return new Promise((resolve) => execFile(config.claudeBin, ['agents', '--json', '--all'], { timeout: 15_000, maxBuffer: 8e6 }, (err, out) => {
    let list;
    try { list = JSON.parse(out); } catch { known = false; return resolve(); }
    if (err || !Array.isArray(list) || list.some(s => !s || typeof s.sessionId !== 'string')) {
      known = false;
      return resolve();
    }
    known = true;
    live = new Map(list.map((s) => [s.sessionId, { agent: stateOf(s), kind: s.kind, shortId: s.id || String(s.sessionId).slice(0, 8), name: s.name }]));
    const now = [...live].map(([id, s]) => id + s.agent).sort().join();
    if (now !== signature) { signature = now; notify(); }
    resolve(list.every(s => s.status !== 'busy' && s.state !== 'blocked' &&
      (s.status === 'idle' || ['done','stopped','failed','cancelled'].includes(s.state))));
  }));
}
read();
setInterval(read, 5000).unref();

// Read the list now, not at the next tick, and say what it holds for one session:
// { sessionId, agent, kind, shortId } or null when no agent holds it. For a check just before a key press.
export async function claudeIdle() {
  return (await read()) === true;
}

export async function liveNow(sessionId) {
  await read();
  return find(sessionId);
}

function find(sessionId, map = live, isKnown = known) {
  if (!isKnown) return undefined;
  for (const [sid, s] of map) if (sid === sessionId || (sessionId.length >= 6 && sid.startsWith(sessionId))) return { ...s, sessionId: sid };
  return null;
}

// One read of the list for several sessions: the function it gives answers as `liveNow` does, from this read (a copy: the
// 5 s poll replaces the list).
export async function liveLookup() {
  await read();
  const map = new Map(live), isKnown = known;
  return (sessionId) => find(sessionId, map, isKnown);
}

// The provider of a session key: `claude` for a bare id, else its own `<prefix>:` (`sessionIdentity`). Every lookup
// below goes through it, so a session of another provider is never looked up in Claude's list: an unknown id would
// not be there, and "not listed" means "no agent, the item is free", which would let a second start duplicate work.
const providerOf = (sessionId) => sessionIdentity(String(sessionId || '')).provider;

// Claude's own facts about a session that is listed: { kind, shortId, name } or null. From the last read.
// A Codex id goes to Codex's own view, any other prefix to what this tool saved about that run (src/external.mjs).
export const liveOf = (sessionId) => {
  const provider = providerOf(sessionId);
  if (provider === 'codex') return codexLive(sessionId);
  if (provider !== 'claude') return externalLive(sessionId);
  return live.get(sessionId) || null;
};

// Stop a background Claude session: `claude stop` ends it and keeps its log. Only from a click on a Stop button
// (or the MCP call of it), reached through the dispatcher of `src/executors.mjs` (`stopFor`): a Codex id never
// reaches here, that capability is `codexStop` of `src/codex-runtime.mjs`.
export async function stopClaudeSession({ id }) {
  const s = await liveNow(String(id || ''));
  if (s === undefined) throw new Error('Claude did not give its list of sessions. Try again.');
  if (!s) throw new Error('No agent holds this session now. Nothing to stop.');
  if (s.kind !== 'background') throw new Error('This session is open in a terminal, not in the background. Close it there.');
  await new Promise((resolve, reject) => execFile(config.claudeBin, ['stop', s.shortId], { timeout: 20_000 }, (err, out, errOut) => {
    if (err) return reject(new Error(err.code === 'ENOENT' ? `${config.claudeBin} is not installed.` : (errOut || err.message).trim().slice(0, 300)));
    resolve(out);
  }));
  await read();
  return { id: s.sessionId, agent: agentOf(s.sessionId) || null };
}

// The agent state of a session, or null when no agent holds it. `undefined` when the list
// cannot be read, so callers can fall back to the age of the log.
export const agentOf = (sessionId) => {
  const provider = providerOf(sessionId);
  if (provider === 'codex') return codexLive(sessionId).agent;
  if (provider !== 'claude') return externalAgent(sessionId);
  return known ? live.get(sessionId)?.agent || null : undefined;
};

// The same, by the short id `claude --bg` prints (the start of the session id).
export function agentByPrefix(id) {
  const provider = providerOf(id);
  if (provider === 'codex') return codexLive(id).agent;
  // Only Claude prints a short id: another provider's key is already the whole key.
  if (provider !== 'claude') return externalAgent(id);
  if (!known) return undefined;
  for (const [sid, s] of live) if (sid.startsWith(id)) return s.agent;
  return null;
}

// The tools of the Lynceus MCP (`mcp__lynceus__*`). A session whose only open tool calls are such calls is a driver that
// waits for the feature (`wait`) or has just asked Lynceus to start work (`do`, `queue_op`, whose answer is not sent yet):
// these tools write no file in the folder, so the queue's folder check (`busyIn` of src/queue.mjs) does not count it as a
// writer. Else `do build` would block its own queue while the call is open. Read from the ingested log (`openTools` of
// parseSession): the caller ingests first.
export const MCP_PREFIX = 'mcp__lynceus__';
export function onlyLynceusCalls(sessionId) {
  const open = sessionSummary(String(sessionId || ''))?.openTools;
  return !!open?.length && open.every((name) => name.startsWith(MCP_PREFIX));
}
