import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workflowEvidence, evidenceText } from '../src/evidence.mjs';
import { KINDS, CLASSES } from '../src/outcomes.mjs';

// Offline against a synthetic store (`{ allQueueRuns() }`, the shape of `src/store.mjs`): no SQLite,
// no session log, no network or model call.

let n = 0;
const row = (over = {}) => ({
  session_id: `s${++n}`, scope: 'lynceus/feat', item_id: `a#t${n}`, label: `t${n}`, phase: 'build',
  model: 'sonnet', effort: 'high', source: 'picked', started_at: `2026-12-0${Math.min(n, 9)}T10:00:00Z`,
  ended_at: null, outcome: 'running', first_pause: null, detail: null, ...over,
});
const storeOf = (rows) => ({ allQueueRuns: () => rows });
const sumOf = (obj) => Object.values(obj).reduce((a, b) => a + b, 0);

test('an empty store: every count is zero', () => {
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf([]) });
  assert.equal(e.runs, 0);
  assert.equal(sumOf(e.outcomes), 0);
  assert.equal(sumOf(e.firstPause), 0);
  assert.equal(sumOf(e.classified), 0);
  assert.deepEqual(e.checkFailures, { total: 0, recovered: 0 });
  assert.deepEqual(e.picks.build.model, {});
  assert.equal(sumOf(e.restartGap), 0);
  assert.deepEqual(Object.keys(e.outcomes).sort(), [...KINDS].sort());
  assert.deepEqual(Object.keys(e.classified).sort(), [...CLASSES].sort());
});

test('counts only the asked repository, across every scope form', () => {
  const rows = [
    row({ scope: 'lynceus/feat-a', outcome: 'done' }),
    row({ scope: 'other/feat-b', outcome: 'done' }),
    row({ scope: 'fix:lynceus/feat-a', outcome: 'blocked' }),
    row({ scope: 'fixall:lynceus/feat-a', outcome: 'skipped' }),
    row({ scope: 'repo:lynceus', outcome: 'by_hand' }),
  ];
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf(rows) });
  assert.equal(e.runs, 4);
  assert.deepEqual([e.outcomes.done, e.outcomes.blocked, e.outcomes.skipped, e.outcomes.by_hand], [1, 1, 1, 1]);
  // The other repository is never named: nothing in the rendered text mentions it.
  assert.doesNotMatch(evidenceText(e), /other/);
});

test('a later run of the same item is restarted, and its restart gap is bucketed', () => {
  const first = row({ item_id: 'x#t', label: 'same', started_at: '2026-12-01T10:00:00Z', ended_at: '2026-12-01T10:30:00Z', outcome: 'paused', first_pause: 'paused' });
  const second = row({ item_id: 'x#t', label: 'same', started_at: '2026-12-01T11:00:00Z', outcome: 'done' });
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf([first, second]) });
  assert.equal(e.classified.restarted, 1);
  assert.equal(e.classified.done, 1);
  assert.deepEqual(e.restartGap, { under_5m: 0, '5m_to_1h': 1, '1h_to_1d': 0, over_1d: 0 });
});

test('a check failure counts as recovered only when a later run of the same item is done', () => {
  const failed = row({ item_id: 'y#t', label: 'y', started_at: '2026-12-01T10:00:00Z', ended_at: '2026-12-01T10:10:00Z', outcome: 'check_failed', first_pause: 'check_failed' });
  const fixed = row({ item_id: 'y#t', label: 'y', started_at: '2026-12-01T10:20:00Z', outcome: 'done' });
  const failedAlone = row({ item_id: 'z#t', label: 'z', started_at: '2026-12-02T10:00:00Z', outcome: 'check_failed', first_pause: 'check_failed' });
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf([failed, fixed, failedAlone]) });
  assert.deepEqual(e.checkFailures, { total: 2, recovered: 1 });
});

test('a run whose outcome field is missing is left out of the raw and pause counts, and classified unknown', () => {
  const broken = row({ outcome: 'running' });
  delete broken.outcome;
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf([broken]) });
  assert.equal(e.runs, 1);
  assert.equal(sumOf(e.outcomes), 0);
  assert.equal(sumOf(e.firstPause), 0);
  assert.equal(e.classified.unknown, 1);
});

test('model, effort and source counts are kept per phase, build apart from research', () => {
  const rows = [
    row({ phase: 'build', model: 'sonnet', effort: 'high', source: 'note' }),
    row({ phase: 'build', model: 'opus', effort: 'low', source: 'picked' }),
    row({ phase: 'research', model: 'haiku', effort: 'low', source: 'default' }),
  ];
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf(rows) });
  assert.deepEqual(e.picks.build.model, { sonnet: 1, opus: 1 });
  assert.deepEqual(e.picks.build.effort, { high: 1, low: 1 });
  assert.deepEqual(e.picks.build.source, { note: 1, picked: 1 });
  assert.deepEqual(e.picks.research.model, { haiku: 1 });
});

test('since keeps only runs started at or after it, but a recovery before it still counts', () => {
  const failed = row({ item_id: 'w#t', label: 'w', started_at: '2026-12-01T10:00:00Z', outcome: 'check_failed', first_pause: 'check_failed' });
  const fixed = row({ item_id: 'w#t', label: 'w', started_at: '2026-12-05T10:00:00Z', outcome: 'done' });
  const old = row({ started_at: '2026-11-01T10:00:00Z', outcome: 'done' });
  const e = workflowEvidence({ repo: 'lynceus', since: '2026-12-01T00:00:00Z', store: storeOf([failed, fixed, old]) });
  assert.equal(e.runs, 2);
  assert.deepEqual(e.checkFailures, { total: 1, recovered: 1 });
});

test('evidenceText renders every section without crashing', () => {
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf([row({ outcome: 'done' })]) });
  const text = evidenceText(e);
  assert.match(text, /repo: lynceus/);
  assert.match(text, /runs: 1/);
  assert.match(text, /outcome: done 1/);
  assert.match(text, /build picks:/);
  assert.match(text, /research picks:/);
  assert.match(text, /restart gap:/);
});
