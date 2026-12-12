import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, newRow, classify, tally, table, sourceOf, parseStarted, logEvent, fromLog } from '../src/outcomes.mjs';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-picks-'));
process.env.LYNCEUS_DATA = data;
process.env.LYNCEUS_ARCHIVE = '0';
const store = await import('../src/store.mjs');

let n = 0;
const run = (over = {}) => newRow({ sessionId: `s${++n}`, scope: 'feat', itemId: `a#task ${n}`, label: `task ${n}`, model: 'sonnet', effort: 'high', source: 'picked', startedAt: `2026-12-0${Math.min(n, 9)}T10:00:00Z`, ...over });
const at = (row, ...events) => events.reduce((r, e) => apply(r, e, '2026-12-09T12:00:00Z'), row);
const cls = (row, rows) => classify(row, rows);

test('a new row is running, with model, effort and source kept', () => {
  const r = run();
  assert.deepEqual([r.outcome, r.model, r.effort, r.source, r.phase, r.first_pause], ['running', 'sonnet', 'high', 'picked', 'build', null]);
});

test('apply: the last event is the outcome, the first pause is kept', () => {
  const paused = at(run(), { kind: 'check_failed', detail: 'npm test fails' });
  assert.deepEqual([paused.outcome, paused.first_pause, paused.detail, paused.ended_at], ['check_failed', 'check_failed', 'npm test fails', '2026-12-09T12:00:00Z']);
  const done = at(paused, { kind: 'done' });
  assert.deepEqual([done.outcome, done.first_pause, done.detail], ['done', 'check_failed', null]);
  const again = at(run(), { kind: 'dirty' }, { kind: 'paused' });
  assert.deepEqual([again.outcome, again.first_pause], ['paused', 'dirty']);
  assert.equal(at(run(), { kind: 'blocked' }).first_pause, null);
  assert.throws(() => apply(run(), { kind: 'weird' }), /Unknown outcome/);
});

test('classify: done the first time, done after a pause', () => {
  const a = at(run(), { kind: 'done' });
  const b = at(run(), { kind: 'paused' }, { kind: 'done' });
  const rows = [a, b];
  assert.equal(cls(a, rows), 'done');
  assert.equal(cls(b, rows), 'done_after_pause');
});

test('classify: each pause kind and the other ends keep their own name', () => {
  const rows = ['paused', 'dirty', 'check_failed', 'branch', 'blocked', 'stopped', 'skipped', 'by_hand'].map((kind) => at(run(), { kind }));
  assert.deepEqual(rows.map((r) => cls(r, rows)), ['paused', 'dirty', 'check_failed', 'branch', 'blocked', 'stopped', 'skipped', 'by_hand']);
});

test('classify: a later run of the same item makes the earlier one "restarted", even when it was done', () => {
  const first = at(run({ itemId: 'x#t', label: 'same', startedAt: '2026-12-01T10:00:00Z' }), { kind: 'paused' });
  const second = at(run({ itemId: 'x#t', label: 'same', startedAt: '2026-12-02T10:00:00Z' }), { kind: 'done' });
  const wasDone = at(run({ itemId: 'y#t', label: 'y', startedAt: '2026-12-01T10:00:00Z' }), { kind: 'done' });
  const redo = at(run({ itemId: 'y#t', label: 'y', startedAt: '2026-12-03T10:00:00Z' }), { kind: 'done' });
  const rows = [first, second, wasDone, redo];
  assert.deepEqual(rows.map((r) => cls(r, rows)), ['restarted', 'done', 'restarted', 'done']);
});

test('classify: another scope, another item, or the research run of an item is no restart', () => {
  const base = at(run({ itemId: 'x#t', label: 't', startedAt: '2026-12-01T10:00:00Z' }), { kind: 'done' });
  const others = [
    run({ itemId: 'x#t', label: 't', scope: 'other', startedAt: '2026-12-02T10:00:00Z' }),
    run({ itemId: 'x#u', label: 'u', startedAt: '2026-12-02T10:00:00Z' }),
    run({ itemId: 'x#t', label: 't', phase: 'research', startedAt: '2026-12-02T10:00:00Z' }),
  ];
  assert.equal(cls(base, [base, ...others]), 'done');
});

test('classify: rows without an id (old log) match by label; ids win when both rows have one', () => {
  const old = at(run({ itemId: null, label: 'task', startedAt: '2026-12-01T10:00:00Z' }), { kind: 'done' });
  const next = run({ itemId: null, label: 'task', startedAt: '2026-12-02T10:00:00Z' });
  assert.equal(cls(old, [old, next]), 'restarted');
  const a = at(run({ itemId: 'r#round-2', label: 'Review round 2: 4 comments', startedAt: '2026-12-01T10:00:00Z' }), { kind: 'done' });
  const b = run({ itemId: 'r#round-2', label: 'Review round 2: 3 comments', startedAt: '2026-12-02T10:00:00Z' });
  assert.equal(cls(a, [a, b]), 'restarted');
});

test('classify: a run that goes on is not judged, also when a later run exists', () => {
  const going = run({ startedAt: '2026-12-01T10:00:00Z' });
  assert.equal(cls(going, [going, run({ itemId: going.item_id, label: going.label, startedAt: '2026-12-02T10:00:00Z' })]), 'running');
});

test('tally groups by phase, model, effort and source; research is apart', () => {
  const rows = [
    at(run({ model: 'sonnet', effort: 'high' }), { kind: 'done' }),
    at(run({ model: 'sonnet', effort: 'high' }), { kind: 'dirty' }),
    at(run({ model: 'sonnet', effort: 'high', source: 'note' }), { kind: 'done' }),
    at(run({ model: 'opus', effort: 'low' }), { kind: 'check_failed' }),
    at(run({ model: 'haiku', effort: 'low', phase: 'research' }), { kind: 'done' }),
  ];
  const groups = tally(rows);
  assert.deepEqual(groups.map((g) => [g.phase, g.model, g.effort, g.source, g.runs]), [
    ['build', 'opus', 'low', 'picked', 1], ['build', 'sonnet', 'high', 'note', 1], ['build', 'sonnet', 'high', 'picked', 2], ['research', 'haiku', 'low', 'picked', 1],
  ]);
  const sonnet = groups[2].counts;
  assert.deepEqual([sonnet.done, sonnet.dirty], [1, 1]);
  const text = table(groups);
  assert.match(text, /Build runs/);
  assert.match(text, /Research runs/);
  assert.match(text, /sonnet\s+high\s+picked\s+2\s+1\s+50/);
  assert.equal(table([]), 'No queue runs yet.');
});

test('sourceOf: note, picked, default', () => {
  assert.equal(sourceOf('set in the note'), 'note');
  assert.equal(sourceOf('model set in the note, effort picked by haiku: x'), 'note');
  assert.equal(sourceOf('uses your provider settings'), 'note');
  assert.equal(sourceOf('picked by haiku: Four fixes (across files).'), 'picked');
  assert.equal(sourceOf('default, because haiku could not pick: timeout'), 'default');
});

test('parseStarted reads the start line of the log', () => {
  assert.deepEqual(parseStarted('Started: Review round 2: 4 comments · sonnet, effort high (picked by haiku: Four fixes (a), b.) · from commit dd91cf5'),
    { phase: 'build', label: 'Review round 2: 4 comments', model: 'sonnet', effort: 'high', source: 'picked' });
  assert.deepEqual(parseStarted('Started research: Add x · haiku, effort low (default, because the picker is off) · no git in this folder'),
    { phase: 'research', label: 'Add x', model: 'haiku', effort: 'low', source: 'default' });
  assert.equal(parseStarted('Started: Old line with no model · from commit 150db68'), null);
});

test('logEvent: the lines that end a run, and the ones that do not', () => {
  const kinds = (t) => logEvent(t)?.kind || null;
  assert.equal(kinds('Done: task · commits a..b'), 'done');
  assert.equal(kinds('Research done: task · no question, the build can start'), 'done');
  assert.equal(kinds('Blocked, skipped: task — needs a key'), 'blocked');
  assert.equal(kinds('Blocked, waits for you: comment — why'), null);
  assert.equal(kinds('The session stopped, but "t" is not done in the notes. It may be waiting for you. In a terminal: claude attach 1'), 'paused');
  assert.equal(kinds('"t" runs longer than 120 minutes. The session was left alone. Look at it: claude attach 1'), 'paused');
  assert.equal(kinds('The tool cannot read the session list (claude agents --json fails), so it does not know if "t" still runs.'), 'paused');
  assert.equal(kinds('"t" is done in the notes, but left 2 uncommitted changes in /p (a, b). Look at them before the next item starts.'), 'dirty');
  assert.equal(kinds('The check of app fails after "t": 3 failed'), 'check_failed');
  assert.equal(kinds('"t" left work on 2 branches that go different ways (a, b). Merge what you want into x, then continue.'), 'branch');
  assert.equal(kinds('The work of "t" is on branch b, but x got other commits meanwhile, so it cannot simply move forward.'), 'branch');
  assert.equal(kinds('"t" was finished and its work merged while the queue was paused. The queue stopped.'), 'by_hand');
  assert.equal(kinds('Queue stopped by you. A session that is running was left alone.'), 'stopped');
  assert.equal(kinds('Runner error: boom'), 'stopped');
  assert.equal(kinds('Merged b into x (commit 1 → 2).'), null);
  assert.equal(kinds('Started: t · sonnet, effort high (default, because x)'), null);
});

// Log lines are newest first, as `say` writes them.
const line = (ts, text, sessionId = null) => ({ ts: `2026-12-03T${ts}Z`, text, sessionId });
const START = (label, how = 'picked by haiku: r') => `Started: ${label} · sonnet, effort high (${how}) · from commit abc`;

test('fromLog: done, paused then done, resumed, stopped by you, no end line, still running', () => {
  const log = [
    line('18:00:00', 'Queue finished: the number of items you asked for is done.'),
    line('17:59:00', 'Done: E · commits a..b', 'se'),
    line('17:50:00', START('E'), 'se'),
    line('17:40:00', 'Queue stopped by you. A session that is running was left alone.', 'sd'),
    line('17:30:00', START('D'), 'sd'),
    line('17:20:00', 'Queue resumed with the next item.'),
    line('17:10:00', 'The check of app fails after "C": x', 'sc'),
    line('17:00:00', START('C', 'default, because the picker is off'), 'sc'),
    line('16:30:00', 'Done: B · no new commit', 'sb'),
    line('16:20:00', '"B" is done in the notes, but left 1 uncommitted change in /p (a). Look at them before the next item starts.', 'sb'),
    line('16:10:00', START('B', 'set in the note'), 'sb'),
    line('16:00:00', START('A'), 'sa'),
  ];
  const rows = fromLog({ runs: [{ scope: 'feat', status: 'running', current: { sessionId: 'sa' }, log }] });
  const by = Object.fromEntries(rows.map((r) => [r.label, r]));
  assert.equal(rows.length, 5);
  assert.deepEqual([by.A.outcome, by.A.source], ['running', 'picked']);
  assert.deepEqual([by.B.outcome, by.B.first_pause, by.B.source, by.B.ended_at], ['done', 'dirty', 'note', '2026-12-03T16:30:00Z']);
  assert.deepEqual([by.C.outcome, by.C.first_pause, by.C.source], ['skipped', 'check_failed', 'default']);
  assert.equal(by.D.outcome, 'stopped');
  assert.deepEqual([by.E.outcome, by.E.model, by.E.effort, by.E.scope, by.E.started_at], ['done', 'sonnet', 'high', 'feat', '2026-12-03T17:50:00Z']);
  const idle = fromLog({ runs: [{ scope: 'feat', status: 'idle', current: null, log: log.slice(-1) }] });
  assert.equal(idle[0].outcome, 'unknown');
  assert.equal(classify(idle[0], idle), 'unknown');
});

test('fromLog reads one bare run, skips lines of a session that has no Started line', () => {
  const log = [line('10:00:00', 'Done: Z', 'cut'), line('09:00:00', START('Y'), 'sy')];
  const rows = fromLog({ scope: 'feat', status: 'idle', log });
  assert.deepEqual(rows.map((r) => r.session_id), ['sy']);
  assert.deepEqual(fromLog(null), []);
});

test('store: a row is added, ends by events, and the old log is read once', () => {
  store.addQueueRun({ sessionId: 'n1', scope: 'feat', itemId: 'f#t', label: 't', phase: 'build', model: 'opus', effort: 'xhigh', source: 'note', startedAt: '2026-12-05T10:00:00Z' });
  store.addQueueRun({ sessionId: 'n1', scope: 'feat', label: 'again', startedAt: '2026-12-06T10:00:00Z' });
  assert.equal(store.queueRunEvent('n1', { kind: 'dirty', detail: 'left changes' }), true);
  assert.equal(store.queueRunEvent('n1', { kind: 'done' }), true);
  assert.equal(store.queueRunEvent('nope', { kind: 'done' }), false);
  const [row] = store.allQueueRuns();
  assert.deepEqual([row.model, row.effort, row.source, row.item_id, row.outcome, row.first_pause], ['opus', 'xhigh', 'note', 'f#t', 'done', 'dirty']);
  assert.equal(store.allQueueRuns().length, 1);

  const file = path.join(data, 'queue.json');
  fs.writeFileSync(file, JSON.stringify({ runs: [{ scope: 'feat', status: 'idle', log: [line('10:00:00', 'Done: Q', 'q1'), line('09:00:00', START('Q'), 'q1'), line('08:00:00', START('N'), 'n1')] }] }));
  assert.equal(store.backfillQueueRuns(file), 2);
  assert.equal(store.backfillQueueRuns(file), 0, 'the old log is read once');
  const rows = store.allQueueRuns();
  assert.deepEqual(rows.map((r) => r.session_id).sort(), ['n1', 'q1']);
  assert.equal(rows.find((r) => r.session_id === 'n1').model, 'opus', 'a row that is there keeps its data');
});
