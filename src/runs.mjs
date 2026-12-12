import fs from 'node:fs';

// The queue runs of the tool, one per folder. This module holds only their shape, the saved
// file and the folder rule; `queue.mjs` drives them.

export const blank = (scope = null) => ({ status: 'idle', scope, dir: null, title: null, left: 0, current: null, skipped: [], reason: null, waiting: null, ignored: [], log: [] });
export const isActive = (run) => run.status !== 'idle';

// Saved state: `{ runs: [...] }`. The first version saved one bare run: it is read as one run.
// A run that was running with no session (it waited on a busy folder, or was between items)
// would start a new session at the first tick, with no click. It is loaded as paused instead.
export function restore(saved, now = () => new Date().toISOString()) {
  const list = Array.isArray(saved?.runs) ? saved.runs : saved?.status && saved?.scope ? [saved] : [];
  return list.filter((r) => r && typeof r === 'object').map((r) => {
    const run = { ...blank(r.scope ?? null), ...r };
    run.dir = run.dir || run.current?.dir || null;
    const entry = (text) => run.log.unshift({ ts: now(), text, sessionId: null });
    if (run.status === 'running' && !run.current) {
      Object.assign(run, { status: 'paused', waiting: null, pausedAt: now(), reason: 'The tool was restarted while the queue had no session running. Nothing was started. Press "Continue" to start the next item.' });
      entry(run.reason);
    } else if (run.status === 'running') entry('The tool was restarted. The queue goes on.');
    return run;
  });
}

export function readRuns(file, now) {
  try { return restore(JSON.parse(fs.readFileSync(file, 'utf8')), now); } catch { return []; }
}

export function writeRuns(file, runs) {
  try { fs.writeFileSync(file, JSON.stringify({ runs })); } catch { /* the runs still live in memory */ }
}

// Another run that is not idle and works in this folder (or is about to).
export const holderOf = (runs, dir, except) => (dir ? runs.find((r) => r !== except && isActive(r) && (r.dir === dir || r.current?.dir === dir)) : undefined);

const KEEP_IDLE = 20;

// The run a new queue of `scope` in `dir` uses. Refuses when the scope already runs or when
// another run holds the folder. An idle run of the same scope is reused (its log goes on);
// idle runs that are old are dropped.
export function begin(runs, scope, dir) {
  const same = runs.find((r) => r.scope === scope);
  if (same && isActive(same)) throw new Error('A queue is already running for this project. Stop it first.');
  const other = holderOf(runs, dir, same);
  if (other) throw new Error(`Another queue already works in ${dir}: ${other.title || other.scope}. One queue runs in a folder at a time. Stop it first.`);
  const run = same || blank(scope);
  if (!same) runs.push(run);
  const idle = runs.filter((r) => !isActive(r) && r !== run);
  for (const r of idle.slice(0, Math.max(0, idle.length - KEEP_IDLE + 1))) runs.splice(runs.indexOf(r), 1);
  return run;
}

// The order a run takes the items in: an item that is ready, or one whose `after` items (ids)
// all come before it, in list order, as `startNext` picks them one by one when each item ends
// done. `skip`: ids the run left out. `placed`: ids that count as done already (the item now running).
export function runOrder(items, { skip = [], placed = [] } = {}) {
  const open = items.filter((i) => !i.done && !skip.includes(i.id) && !placed.includes(i.id));
  const seen = new Set(placed), order = [];
  const can = (i) => i.ready || (i.after?.length > 0 && i.after.every((id) => seen.has(id)));
  for (let next; (next = open.find((i) => !seen.has(i.id) && can(i)));) {
    seen.add(next.id);
    order.push(next);
  }
  return order;
}
