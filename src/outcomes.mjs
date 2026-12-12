// How a queue run ended, and the table that compares model picks by it. Pure: no files, no
// database, no timers, so `npm test` can load it. `queue.mjs` calls `apply` where the queue
// acts; `store.mjs` keeps the rows (table `queue_runs`); `picks.mjs` prints `table(tally(...))`.
//
// Every fact comes from what the queue saw (its own log, the notes, git), never from the agent.

// Kinds a run can end with. A pause kind also sets `first_pause`, so a run that was paused and
// later done is not "done the first time".
export const PAUSES = ['paused', 'dirty', 'check_failed', 'branch'];
export const KINDS = ['done', 'blocked', 'stopped', 'skipped', 'by_hand', ...PAUSES];

// One event on a run row. `row` has `outcome`, `first_pause`, `detail`, `ended_at`.
// A pause keeps the first pause kind; the last event decides `outcome`.
export function apply(row, { kind, detail = null }, now = new Date().toISOString()) {
  if (!KINDS.includes(kind)) throw new Error(`Unknown outcome kind "${kind}".`);
  return {
    ...row,
    outcome: kind,
    first_pause: row.first_pause || (PAUSES.includes(kind) ? kind : null),
    detail: detail ? String(detail).slice(0, 300) : null,
    ended_at: now,
  };
}

export const newRow = ({ sessionId, scope, itemId = null, label, phase = 'build', model = null, effort = null, source = null, startedAt }) => ({
  session_id: sessionId, scope, item_id: itemId, label, phase,
  model: model || null, effort: effort || null, source: source || null,
  started_at: startedAt, ended_at: null, outcome: 'running', first_pause: null, detail: null,
});

// Is `b` another run of the item of `a`? A research run and its build are two items (phase).
// Ids are used when both rows have one; rows read from the old log have only the label.
const same = (a, b) => a.scope === b.scope && (a.phase || 'build') === (b.phase || 'build')
  && (a.item_id && b.item_id ? a.item_id === b.item_id : a.label === b.label);

// What a run counts as in the table. "Started again" is no event: a later run of the same item
// means the earlier one did not finish the first time, whatever it ended with.
//   running · restarted · done (first time) · done_after_pause · paused · dirty · check_failed
//   branch · blocked · stopped · skipped · by_hand · unknown (old log without an end line)
export function classify(row, rows) {
  if (row.outcome === 'running' || row.outcome === 'unknown') return row.outcome;
  if (rows.some((o) => o !== row && o.started_at > row.started_at && same(row, o))) return 'restarted';
  if (row.outcome === 'done') return row.first_pause ? 'done_after_pause' : 'done';
  return row.outcome;
}

export const CLASSES = ['done', 'done_after_pause', 'paused', 'check_failed', 'dirty', 'branch', 'restarted', 'blocked', 'stopped', 'skipped', 'by_hand', 'running', 'unknown'];

// One group per phase, model, effort and pick source, with the count of every class.
export function tally(rows) {
  const groups = new Map();
  for (const r of rows) {
    const key = [r.phase || 'build', r.model || '', r.effort || '', r.source || ''].join('|');
    if (!groups.has(key)) groups.set(key, { phase: r.phase || 'build', model: r.model || '', effort: r.effort || '', source: r.source || '', runs: 0, counts: Object.fromEntries(CLASSES.map((c) => [c, 0])) });
    const g = groups.get(key);
    g.runs++;
    g.counts[classify(r, rows)]++;
  }
  const effortRank = (e) => { const i = ['low', 'medium', 'high', 'xhigh', 'max'].indexOf(e); return i < 0 ? 9 : i; };
  return [...groups.values()].sort((a, b) => a.phase.localeCompare(b.phase) || a.model.localeCompare(b.model) || effortRank(a.effort) - effortRank(b.effort) || a.source.localeCompare(b.source));
}

// Text table. Columns: runs, done the first time (count and share), the other ends.
// `other` = blocked, stopped, skipped, by hand, running, unknown.
export function table(groups) {
  if (!groups.length) return 'No queue runs yet.';
  const head = ['model', 'effort', 'source', 'runs', 'done 1st', '%', 'late', 'paused', 'check', 'dirty', 'branch', 'again', 'other'];
  const lines = [];
  let phase = null;
  const rows = [];
  for (const g of groups) {
    if (g.phase !== phase) { phase = g.phase; rows.push({ title: phase === 'research' ? 'Research runs' : 'Build runs' }); }
    const c = g.counts;
    const other = c.blocked + c.stopped + c.skipped + c.by_hand + c.running + c.unknown;
    rows.push({ cells: [g.model || '(provider)', g.effort || '-', g.source || '-', g.runs, c.done, Math.round(100 * c.done / g.runs), c.done_after_pause, c.paused, c.check_failed, c.dirty, c.branch, c.restarted, other].map(String) });
  }
  const widths = head.map((h, i) => Math.max(h.length, ...rows.filter((r) => r.cells).map((r) => r.cells[i].length)));
  const fmt = (cells) => cells.map((c, i) => (i < 3 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ').trimEnd();
  for (const r of rows) {
    if (r.title) { if (lines.length) lines.push(''); lines.push(r.title, fmt(head), widths.map((w) => '-'.repeat(w)).join('  ')); } else lines.push(fmt(r.cells));
  }
  lines.push('', 'done 1st = done, no pause before, never started again · late = done after a pause · again = a later run of the same item · other = blocked, stopped, skipped, by hand, running, unknown');
  return lines.join('\n');
}

// --- The old log -----------------------------------------------------------------------------
// Before this table, a run left only lines in `data/queue.json` (200 per run, newest first).
// These readers turn them into rows once. Partial: a cut log has no Started line for old runs.

// Source from the words of a start line (`how` of `runOf` in pick.mjs).
export function sourceOf(how) {
  if (/^(model set in the note|effort set in the note|set in the note|uses your provider)/.test(how)) return 'note';
  if (/^picked by/.test(how)) return 'picked';
  return 'default';
}

const STARTED = /^Started( research)?: (.+) · (\S+), effort (\S+) \((.*)\)(?: · (?:from commit \S+|no git in this folder))?$/;
export function parseStarted(text) {
  const m = STARTED.exec(text);
  return m && { phase: m[1] ? 'research' : 'build', label: m[2], model: m[3], effort: m[4], source: sourceOf(m[5]) };
}

// The event a log line of a session stands for, or null for lines that end nothing
// (Started, Merged, merge conflict notes, "Blocked, waits for you").
export function logEvent(text) {
  const t = String(text);
  if (/^(Done|Research done): /.test(t)) return { kind: 'done' };
  if (/^Blocked, skipped: /.test(t)) return { kind: 'blocked' };
  if (/^The session stopped, but .* is not done in the notes/.test(t) || /runs longer than \d+ minutes\. The session was left alone/.test(t) || /^The tool cannot read the session list/.test(t)) return { kind: 'paused', detail: t };
  if (/ is done in the notes, but left \d+ uncommitted change/.test(t)) return { kind: 'dirty', detail: t };
  if (/^The check of .+ fails after /.test(t)) return { kind: 'check_failed', detail: t };
  if (/^Branches moved in |^".*" left work on \d+ branches|^The work of ".*" is on branch /.test(t)) return { kind: 'branch', detail: t };
  if (/was finished and its work merged while the queue was paused/.test(t)) return { kind: 'by_hand' };
  if (/^Queue stopped by you/.test(t) || /^Runner error:/.test(t)) return { kind: 'stopped', detail: t };
  return null;
}

// Rows from the saved runs (`{ runs: [...] }` or one bare run). A session with a Started line and
// no later line is `unknown` (the log was cut, or the tool was stopped), `running` when it is
// the current one of an active run.
export function fromLog(saved) {
  const list = Array.isArray(saved?.runs) ? saved.runs : saved?.scope ? [saved] : [];
  const out = [];
  for (const r of list) {
    const rows = new Map();
    let lastPaused = null;
    for (const line of [...(r.log || [])].reverse()) {
      const text = String(line.text || '');
      const id = line.sessionId;
      if (id) {
        const s = parseStarted(text);
        if (s) { rows.set(id, { ...newRow({ sessionId: id, scope: r.scope, ...s, startedAt: line.ts }), outcome: 'unknown' }); continue; }
        const ev = rows.has(id) && logEvent(text);
        if (ev) {
          rows.set(id, apply(rows.get(id), ev, line.ts));
          lastPaused = PAUSES.includes(ev.kind) ? id : null;
        }
      } else if (/^Queue resumed with the next item/.test(text) && lastPaused) {
        rows.set(lastPaused, apply(rows.get(lastPaused), { kind: 'skipped' }, line.ts));
        lastPaused = null;
      }
    }
    const cur = r.current?.sessionId;
    if (cur && r.status !== 'idle' && rows.get(cur)?.outcome === 'unknown') rows.set(cur, { ...rows.get(cur), outcome: 'running' });
    out.push(...rows.values());
  }
  return out;
}
