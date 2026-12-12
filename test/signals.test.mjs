import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openFailures } from '../src/signals.mjs';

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
