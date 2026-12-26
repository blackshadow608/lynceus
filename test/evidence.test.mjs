import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply, newRow, KINDS, CLASSES } from '../src/outcomes.mjs';

// The injected store is synthetic. Isolate the SQLite store opened by model.mjs on import too.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-evidence-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, {
  HOME: root, LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'), LYNCEUS_DATA: path.join(root, 'data'),
  LYNCEUS_PLUGINS: path.join(root, 'plugins'), LYNCEUS_PLUGIN_STAGING: path.join(root, 'staging'),
  LYNCEUS_PLUGIN_MANAGED: path.join(root, 'managed'), CODEX_HOME: path.join(root, 'codex'),
});
const { workflowEvidence, evidenceText } = await import('../src/evidence.mjs');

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

const at = minute => new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString();
const attempt = (minute, kind) => apply(newRow({
  sessionId: 'attempt-' + minute, scope: 'lynceus/feat', itemId: 'x', label: 'same', startedAt: at(minute),
}), { kind }, at(minute + 1));
const failed = attempt(10, 'check_failed');
const done = attempt(20, 'done');
const counts = (rows, since) => workflowEvidence({ repo: 'lynceus', since, store: storeOf(rows) });

test('a prior success cannot recover a later failure, including at the inclusive since boundary', () => {
  const rows = [attempt(0, 'done'), failed];
  assert.deepEqual(counts(rows).checkFailures, { total: 1, recovered: 0 });
  const recent = counts(rows, '2026-12-01T11:10:00+01:00');
  assert.equal(recent.runs, 1);
  assert.deepEqual(recent.checkFailures, { total: 1, recovered: 0 });
  assert.deepEqual(counts([failed, done], at(10)).checkFailures, { total: 1, recovered: 1 });
  assert.deepEqual(counts([failed, done], at(11)).checkFailures, { total: 0, recovered: 0 });
});

test('each failed row counts once even with unsorted, repeated or multiple later successes', () => {
  const rows = [done, attempt(15, 'check_failed'), { ...done }, failed, attempt(30, 'done')];
  assert.deepEqual(counts(rows).checkFailures, { total: 2, recovered: 2 });
  assert.deepEqual(counts([failed, { ...done, label: 'renamed' }]).checkFailures, { total: 1, recovered: 1 });
});

test('a matching label cannot prove recovery across different or unidentified items', () => {
  for (const change of [
    { scope: 'other/feat' }, { scope: 'fix:lynceus/feat' }, { scope: 'lynceus/other' },
    { phase: 'research' }, { item_id: 'other' }, { item_id: null }, { session_id: failed.session_id },
    { outcome: 'by_hand' }, { outcome: 'skipped' }, { outcome: 'stopped' },
  ]) {
    assert.equal(counts([failed, { ...done, ...change }]).checkFailures.recovered, 0, JSON.stringify(change));
  }
  assert.equal(counts([{ ...failed, item_id: null }, { ...done, item_id: null }]).checkFailures.recovered, 0);
});

test('separate attempts need complete times and a start strictly after the failed run ends', () => {
  for (const change of [
    { started_at: at(10) }, { started_at: '2026-12-01T10:10:30Z' },
    { started_at: '2026-12-01T11:11:00+01:00' }, { started_at: null }, { started_at: 'unknown' },
    { ended_at: null }, { ended_at: '2026-12-01T10:30:00' }, { ended_at: '2027-02-30T10:30:00Z' },
    { ended_at: at(19) },
  ]) {
    assert.equal(counts([failed, { ...done, ...change }]).checkFailures.recovered, 0, JSON.stringify(change));
  }
  for (const change of [{ ended_at: null }, { ended_at: 'bad' }, { started_at: null }, { ended_at: at(9) }]) {
    assert.equal(counts([{ ...failed, ...change }, done]).checkFailures.recovered, 0, JSON.stringify(change));
  }
});

test('the first failed pause and final done establish same-run recovery once', () => {
  const retry = apply(failed, { kind: 'done' }, at(12));
  const e = counts([retry]);
  assert.equal(e.classified.done_after_pause, 1);
  assert.deepEqual(e.checkFailures, { total: 1, recovered: 1 });
  assert.deepEqual(counts([retry, done]).checkFailures, { total: 1, recovered: 1 });
  for (const ended_at of [null, 'bad', at(9), at(10)]) {
    assert.deepEqual(counts([{ ...retry, ended_at }]).checkFailures, { total: 1, recovered: 0 });
  }
  assert.deepEqual(counts([{ ...retry, first_pause: 'dirty' }]).checkFailures, { total: 0, recovered: 0 });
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
