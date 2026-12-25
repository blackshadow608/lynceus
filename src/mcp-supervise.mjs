import { featureState } from './model.mjs';
import { queueOp, runInfo, runSummary, scopesOf, clearStalePauses } from './queue.mjs';
import { reply } from './reply.mjs';
import { stopSession, liveOf } from './live.mjs';
import { limitSpent } from './usage.mjs';
import { ingest, queueSessionIds } from './store.mjs';
import { listen } from './events.mjs';
import { Refusal, asButton, keyOf, oneLine } from './mcp-tools.mjs';

// The MCP tools that supervise the work a driver started: `queue_op`, `agent_reply`, `agent_stop`, `wait`. Each of the
// first three runs what its page button runs (`queueOp`, `reply`, `stopSession`), with that button's refusals. Docs: docs/mcp.md.

const waitCall = (key) => `wait ${JSON.stringify({ key })}`;
const nextCall = (key) => `next ${JSON.stringify({ key })}`;

// ---- queue_op ---------------------------------------------------------------

export const QUEUE_OPS = ['resume', 'merge', 'force', 'stop'];
const OP_WORDS = { resume: 'resumed with the next item ("Continue")', merge: 'merge', force: 'told to ignore the busy sessions in its folder ("Start anyway")', stop: 'stopped; a running session was left alone ("Stop")' };

// What the driver does about a paused run. `resume` skips the item the run stopped on ("Skip it and continue" on the page), so
// with a current item the advice says so and names the way to keep it; "fix the cause, then resume" is for a pause with none.
// While a usage limit is spent, `queue_op resume` is refused (the MCP-only usage rule): the advice is to ask the user or wait.
export function pauseAdvice(key, r) {
  const resume = `queue_op ${JSON.stringify({ key, op: 'resume', scope: r.scope })}`;
  const spent = limitSpent();
  if (spent) return `a usage limit is spent (${spent}), so queue_op resume is refused: ask the user ("Continue" on the page, which goes on with paid credits) or wait for the reset, then ${resume}`;
  if (r.usagePause) return `the usage limit that paused the run has reset: ${resume} ("Continue")`;
  if (r.pauseKind === 'check_failed') return `fix the failing check, then ${resume} ("Retry checks and continue"). The queue stays paused until checks pass`;
  if (r.current?.done) return `"${oneLine(r.current.label)}" is done in the notes, so a skip loses nothing: commit what it left, then ${resume} ("Skip it and continue" on the page)`;
  if (r.current) return `${resume} skips "${oneLine(r.current.label)}" ("Skip it and continue" on the page). To keep it, fix the cause, finish and commit the item and tick it done ("next" and "wait" then end the pause by themselves, as the Queue page does; a done item loses nothing when skipped), or ask the user`;
  return `fix the cause, then ${resume} ("Continue")`;
}

// One run as lines: status, items left, current item, reason, a merge the pause asks for.
function runLines(r) {
  if (!r) return ['No run.'];
  const lines = [`Queue ${r.scope}${r.mcp ? ' (started through MCP)' : ''}: ${r.status}, ${r.left} left${r.current ? `, item: ${oneLine(r.current.label)}` : ''}${r.current?.sessionId ? ` (session ${r.current.sessionId})` : ''}`];
  if (r.reason) lines.push(`- reason: ${oneLine(r.reason)}`);
  if (r.waiting) lines.push(`- waits: ${oneLine(r.waiting)}`);
  if (r.mergeNote) lines.push(`- merge: ${oneLine(r.mergeNote)}`);
  for (const m of r.current?.mergeable || []) if (r.status === 'paused') lines.push(`- can merge: branch ${m.branch} into ${m.into} (queue_op op merge, branch ${m.branch})`);
  return lines;
}

// The scope of the call: the one given (it must belong to the feature), else the one run of the feature that runs or is paused.
function scopeOf(key, scope) {
  const own = scopesOf(key);
  if (scope) {
    const want = scope.trim();
    if (!own.includes(want)) throw new Refusal(`Scope "${want}" is not a queue of ${key}. Scopes: ${own.join(', ')}.`);
    return want;
  }
  const active = runInfo().filter((r) => own.includes(r.scope));
  if (!active.length) throw new Refusal(`No queue run of ${key} runs or is paused now. "${nextCall(key)}" shows the steps (do build starts one).`);
  if (active.length > 1) throw new Refusal(`${key} has ${active.length} queue runs: ${active.map((r) => `${r.scope} (${r.status})`).join(', ')}. Give "scope".`);
  return active[0].scope;
}

export async function queueOpTool({ key, op, scope, branch }) {
  key = keyOf(key);
  if (!QUEUE_OPS.includes(op)) throw new Refusal(`Unknown op "${op}". Ops: ${QUEUE_OPS.join(', ')}.`);
  const sc = scopeOf(key, scope);
  // The MCP-only usage rule: resume and force start the next session (through `tick`), so a spent limit refuses them.
  if (op === 'resume' || op === 'force') {
    const spent = limitSpent();
    if (spent) throw new Refusal(`${op} starts the next session of the queue, and a usage limit is spent: ${spent}. A new session would use paid usage credits. Wait until it resets, or ask the user ("Continue" on the page goes on with a warning).`);
  }
  let b = branch;
  if (op === 'merge' && !b) {
    const can = runSummary(sc)?.current?.mergeable || [];
    if (can.length !== 1) throw new Refusal(`merge needs "branch": ${can.length ? `the pause names ${can.map((m) => m.branch).join(', ')}` : 'the pause names no branch'}.`);
    b = can[0].branch;
  }
  await asButton(() => queueOp({ op, scope: sc, branch: b }, { mcp: true }));
  const r = runSummary(sc);
  const did = op === 'resume' && r?.status === 'paused' ? 'The queue is still paused. Check the reason below.' : op === 'merge' ? (r?.mergeNote ? `The merge of ${b} did not happen: see "merge" below.` : `Merged ${b}; the queue checked the item and goes on.`) : `The queue ${sc} is ${OP_WORDS[op]}.`;
  // A run that ended at once (resume with no item left, a merge of the last item) has nothing to wait for.
  return [did, ...runLines(r), active(r) && r.status !== 'paused' && op !== 'stop' ? `Next: ${waitCall(key)}.` : `Next: ${nextCall(key)}.`].join('\n');
}

// ---- agent_reply, agent_stop ------------------------------------------------

export async function agentReply({ id, fingerprint, choice, keys, text }) {
  id = id.trim();
  if (id.startsWith('codex:')) throw new Refusal('A codex session is not answered through MCP in version 1: answer it on the page ("Answer the agent").');
  if (keys != null && (!Array.isArray(keys) || keys.some((k) => typeof k !== 'string'))) throw new Refusal('Argument "keys" must be a list of key names: 1-9, enter, esc, up, down, tab.');
  if (choice != null && !/^[1-9]$/.test(String(choice))) throw new Refusal('Argument "choice" is the number of a choice, 1 to 9.');
  const all = [...(choice != null ? [String(choice)] : []), ...(keys || [])];
  const out = await asButton(() => reply({ id, keys: all, text: text || '', fingerprint }));
  const screen = (out.screen || '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-8);
  return [
    `Sent to ${out.id}: ${[...all, ...(text ? [JSON.stringify(text)] : [])].join(' ')}.`,
    `The agent is now ${out.agent || 'not listed (its turn ended)'}.`,
    ...(screen.length ? ['Screen now:', ...screen.map((l) => `  | ${l}`)] : []),
    'Next: wait for the feature ("wait"), or "agents" to see it again.',
  ].join('\n');
}

export async function agentStop({ id }) {
  id = id.trim();
  const turnId = id.startsWith('codex:') ? liveOf(id)?.turnId : undefined;
  const out = await asButton(() => stopSession({ id, turnId }));
  return `Stopped ${out.id || id}: its agent is now ${out.agent || 'not listed'}. Its log is kept.\nNext: "next" of its feature.`;
}

// ---- wait -------------------------------------------------------------------

export const WAIT_MAX_S = 240;
const POLL_PAUSED_MS = 2000;

// The runs of the feature, by scope: active ones from `runInfo`, an ended one by its own summary (its last reason).
const runsOf = (key) => Object.fromEntries(scopesOf(key).map((sc) => [sc, runSummary(sc)]).filter(([, r]) => r));

async function snapshot(key) {
  const f = featureState(key);
  if (!f) throw new Refusal(`The feature ${key} is gone.`);
  return { ...f, runs: runsOf(key), queued: queueSessionIds(scopesOf(key)), at: Date.now() };
}

const ENDED = ['done', 'cancelled', 'blocked', 'review'];
const active = (r) => r && (r.status === 'running' || r.status === 'paused');

// What changed from `a` to `b`, as lines; the first `next` hint wins. The item of a running queue run, the comments while a fix
// queue of the feature runs, and the sessions the queue started are not counted twice: the queue says when its item ends
// (the agent list lags up to 5 s behind it).
export function changes(a, b) {
  const out = [];
  const hints = [];
  const queueItems = new Set();
  let fixing = false;
  for (const r of [...Object.values(a.runs), ...Object.values(b.runs)]) {
    if (r.status !== 'running') continue;
    if (r.scope.startsWith('fix')) fixing = true;
    if (r.current) queueItems.add(r.current.label);
  }
  const queued = [...a.queued, ...b.queued];
  const byQueue = (id) => queued.some((q) => id === q || id.startsWith(q));
  if (a.stage !== b.stage) out.push(`The stage moved: ${a.stage} → ${b.stage}.`);
  if (!a.closed && b.closed) out.push('The feature was closed.');
  for (const sc of new Set([...Object.keys(a.runs), ...Object.keys(b.runs)])) {
    const was = a.runs[sc], now = b.runs[sc];
    if (!active(was)) continue;
    if (!active(now)) { out.push(`The queue ${sc} ended: ${oneLine(now?.reason) || 'no reason given'}.`); continue; }
    if (was.status === 'running' && now.status === 'paused') {
      out.push(`The queue ${sc} paused${now.current ? ` on "${oneLine(now.current.label)}"` : ''}: ${oneLine(now.reason)}`);
      hints.push(now.current?.mergeable?.length
        ? `ask the user first (a merge is never the driver's call alone), then queue_op ${JSON.stringify({ key: b.key, op: 'merge', scope: sc, branch: now.current.mergeable[0].branch })} merges the branch the pause names; else ${pauseAdvice(b.key, now)}.`
        : `${pauseAdvice(b.key, now)}. "${nextCall(b.key)}" shows the pause.`);
      continue;
    }
    if (now.status === 'running' && was.current?.sessionId && was.current.sessionId !== now.current?.sessionId) {
      out.push(`The queue ${sc} ended the item "${oneLine(was.current.label)}"${now.current ? ` and started "${oneLine(now.current.label)}"` : ''}; ${now.left} left.`);
    }
    if (now.status === 'running' && now.waiting && now.waiting !== was.waiting) {
      out.push(`The queue ${sc} waits: ${oneLine(now.waiting)}`);
      hints.push(`queue_op ${JSON.stringify({ key: b.key, op: 'force', scope: sc })} ignores those sessions ("Start anyway"), or wait until they end.`);
    }
  }
  for (const [label, { state, comment }] of Object.entries(b.items)) {
    const was = a.items[label]?.state;
    if (state === was || !ENDED.includes(state) || queueItems.has(label) || (comment && fixing)) continue;
    out.push(`Item "${oneLine(label)}" is ${state} now${was ? ` (was ${was})` : ''}.`);
  }
  // A session that started and ended between two polls of the agent list (5 s) was never listed as working: it counts
  // when its turn ended after the snapshot before. Else a session that fails at once holds the wait to its time limit.
  for (const [id, s] of Object.entries(b.agents)) {
    const was = a.agents[id]?.state;
    if (s.state === was) continue;
    if (s.state === 'waiting') {
      out.push(`Agent ${id} waits for an answer (item: ${oneLine(s.item) || 'none'}).`);
      hints.unshift(`"agents ${b.key}" shows its question and fingerprint; answer with agent_reply, or the user answers on the page.`);
    } else if (!byQueue(id) && (was === 'working' || (!was && s.state !== 'working' && Date.parse(s.since) >= a.at))) out.push(`Agent ${id} ended its turn (${s.state}; item: ${oneLine(s.item) || 'none'}).`);
  }
  for (const [id, s] of Object.entries(a.agents)) {
    if (s.state === 'working' && !b.agents[id] && !byQueue(id)) out.push(`Agent ${id} ended (item: ${oneLine(s.item) || 'none'}).`);
  }
  return { lines: out, hint: hints[0] };
}

// Things that need the driver and began in the last minute: a paused run, an agent that waits. Older ones were seen
// already (by "next" or an earlier "wait"); answering them at once again would make a driver that waits for the user loop.
// A pause or a question that a "wait" answer already told (as a change, or as "just before this call") is not told again,
// not even within the minute: `told` holds, per feature key, the marks of those in the last answer.
const RECENT_MS = 60_000;
const told = new Map();
const marksOf = (st) => [
  ...Object.values(st.runs).filter((r) => r.status === 'paused').map((r) => `pause ${r.scope} ${r.pausedAt}`),
  ...Object.entries(st.agents).filter(([, s]) => s.state === 'waiting').map(([id, s]) => `agent ${id} ${s.since}`),
];
const tell = (st) => told.set(st.key, new Set(marksOf(st)));
function recent(st) {
  const young = (ts) => ts && Date.now() - Date.parse(ts) < RECENT_MS;
  const seen = told.get(st.key) || new Set();
  const lines = [];
  let hint = null;
  for (const r of Object.values(st.runs)) {
    if (r.status !== 'paused' || !young(r.pausedAt) || seen.has(`pause ${r.scope} ${r.pausedAt}`)) continue;
    lines.push(`The queue ${r.scope} paused${r.current ? ` on "${oneLine(r.current.label)}"` : ''}: ${oneLine(r.reason)}`);
    hint ??= `${pauseAdvice(st.key, r)}. "${nextCall(st.key)}" shows the pause.`;
  }
  for (const [id, s] of Object.entries(st.agents)) {
    if (s.state !== 'waiting' || !young(s.since) || seen.has(`agent ${id} ${s.since}`)) continue;
    lines.push(`Agent ${id} waits for an answer (item: ${oneLine(s.item) || 'none'}).`);
    hint = `"agents ${st.key}" shows its question and fingerprint; answer with agent_reply, or the user answers on the page.`;
  }
  return { lines, hint };
}

const nowLine = (st) => {
  const runs = Object.values(st.runs).filter(active).map((r) => `queue ${r.scope} ${r.status}${r.current ? ` on "${oneLine(r.current.label)}"` : ''}`);
  const agents = Object.values(st.agents);
  const working = agents.filter((s) => s.state === 'working').length, waiting = agents.filter((s) => s.state === 'waiting').length;
  return `Now: stage ${st.stage}; ${runs.length ? runs.join(', ') : 'no queue run'}; ${working} agent${working === 1 ? '' : 's'} working, ${waiting} waiting.`;
};

// `wait <key>`: holds the call until something changes for the feature (each change event of src/events.mjs is checked), or
// until the time limit. `signal` aborts it when the client closes the connection; the listener is removed in every case.
export async function waitFor({ key, seconds }, { signal } = {}) {
  key = keyOf(key);
  let limit = WAIT_MAX_S;
  if (seconds != null && seconds !== '') {
    const n = Number(seconds);
    if (!Number.isFinite(n) || n < 1 || n > WAIT_MAX_S) throw new Refusal(`Argument "seconds" is from 1 to ${WAIT_MAX_S}.`);
    limit = n;
  }
  const started = Date.now();
  // The listener is on before the first snapshot, so a change in between is checked once that snapshot is there.
  let early = false, check = () => { early = true; };
  const off = listen(() => check());
  let before;
  try { before = await snapshot(key); } catch (e) { off(); throw e; }
  if (signal?.aborted) { off(); return null; }
  // A pause or a question that came just before this call (after the answer of "do" or "queue_op") is not lost.
  const fresh = recent(before);
  if (fresh.lines.length) {
    off();
    tell(before);
    return [`Changed for ${key} just before this call:`, ...fresh.lines.map((l) => `- ${l}`), nowLine(before), `Next: ${fresh.hint}`].join('\n');
  }
  return new Promise((resolve, reject) => {
    let checking = false, again = false, done = false, timer = null, poll = null;
    const end = (fn) => {
      if (done) return;
      done = true;
      off();
      clearTimeout(timer);
      clearInterval(poll);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const after = () => `${Math.round((Date.now() - started) / 1000)} s`;
    check = async () => {
      if (done) return;
      if (checking) { again = true; return; }
      checking = true;
      try {
        do {
          again = false;
          await ingest();
          if (done) return;
          let now = await snapshot(key);
          let { lines, hint } = changes(before, now);
          // A pause that ended by itself (its item finished and committed) is checked after the changes: a pause that began in
          // this wait is told as a pause first.
          if (!lines.length) {
            await clearStalePauses(key);
            now = await snapshot(key);
            ({ lines, hint } = changes(before, now));
          }
          if (lines.length) {
            const next = hint || `"${nextCall(key)}" shows what to do now${Object.values(now.runs).some((r) => r.status === 'running') ? `, or ${waitCall(key)} again while the queue runs` : ''}.`;
            end(() => {
              tell(now);
              resolve([`Changed for ${key} (after ${after()}):`, ...lines.map((l) => `- ${l}`), nowLine(now), `Next: ${next}`].join('\n'));
            });
            return;
          }
        } while (again && !done);
      } catch (e) {
        end(() => reject(e));
      } finally {
        checking = false;
      }
    };
    const onAbort = () => end(() => resolve(null));
    signal?.addEventListener('abort', onAbort);
    // A commit in the worktree is no event the listener gets, and it can end a pause (`clearStalePauses`): while a run of the
    // feature is paused, check every 2 s.
    poll = Object.values(before.runs).some((r) => r.status === 'paused') ? setInterval(() => check(), POLL_PAUSED_MS) : null;
    timer = setTimeout(async () => {
      let now = before;
      try { now = await snapshot(key); } catch { /* the feature is gone: say what was there */ }
      end(() => resolve(`Nothing changed for ${key} in ${limit} s.\n${nowLine(now)}\nNext: ${waitCall(key)} again, or "${nextCall(key)}".`));
    }, limit * 1000);
    if (early) check();
  });
}
