import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkStatus, openFailures } from '../src/signals.mjs';

const s = (id, result, ts) => ({ id, signal: result ? { validation: { type: 'validation', result, ts, text: id } } : {} });
const ids = (list) => openFailures(list).map((x) => x.id);

test('a failed check with no pass is open', () => {
  assert.deepEqual(ids([s('review', 'fail', '2026-12-03T18:29:51Z'), s('none')]), ['review']);
});

test('a pass in a later session clears an earlier failure', () => {
  assert.deepEqual(ids([s('review', 'fail', '2026-12-03T18:29:51Z'), s('fix', 'pass', '2026-12-03T19:04:07Z')]), []);
});

test('a failure after the last pass stays open', () => {
  assert.deepEqual(ids([s('build', 'pass', '2026-12-03T17:00:00Z'), s('review', 'fail', '2026-12-03T18:29:51Z')]), ['review']);
});

test('a failure with no time counts only while no pass exists', () => {
  assert.deepEqual(ids([s('old', 'fail', null)]), ['old']);
  assert.deepEqual(ids([s('old', 'fail', null), s('fix', 'pass', '2026-12-03T19:04:07Z')]), []);
});

test('a recorded recheck clears old failures without changing session history', () => {
  const old = s('old', 'fail', '2026-01-01T10:00:00Z');
  const receipt = '2026-01-01T11:00:00.000Z pass Node suite';
  const state = checkStatus([old], receipt);
  assert.deepEqual(state.failed, []);
  assert.equal(state.passed.text, 'Node suite');
  assert.equal(old.signal.validation.result, 'fail');
  const later = s('later', 'fail', '2026-01-01T12:00:00Z');
  assert.deepEqual(checkStatus([later, old], receipt), { failed: [later], passed: null });
});

test('invalid, future and simultaneous passes cannot hide a failure', () => {
  const failed = s('failed', 'fail', '2026-01-01T11:00:00Z');
  for (const receipt of ['ok', '2099-01-01T11:00:00.000Z pass future', '2026-01-01T11:00:00.000Z pass tie', '2026-02-31T12:00:00.000Z pass impossible']) {
    assert.deepEqual(checkStatus([failed], receipt).failed, [failed]);
  }
});
