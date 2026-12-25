import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkStatus, latestSignals, openFailures, readSignals } from '../src/signals.mjs';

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

const event = (result, second, check, revision, text = check) => ({
  type: 'validation', result, ts: `2026-01-01T10:00:0${second}Z`, check, revision, text,
});
const session = (id, ...signals) => ({ id, signals, signal: latestSignals(signals) });

test('validation signals retain optional check and revision without weakening malformed scopes', () => {
  const data = [
    { result: 'fail', text: 'interrupted', check: 'tests', revision: 'abc' },
    { result: 'pass', text: 'legacy' },
    { result: 'pass', check: {} },
    { result: 'pass', revision: ' ' },
    { result: 'interrupted', check: 'tests' },
  ];
  const signals = readSignals(data.map((fields) => '::signal ' + JSON.stringify({ type: 'validation', ...fields })).join('\n'), null);
  assert.deepEqual(signals, data.slice(0, 2).map((fields) => ({ type: 'validation', ts: null, ...fields })));
});

test('an unrelated pass leaves the latest outstanding failure visible and preserves session history', () => {
  const first = event('fail', 1, 'tests', 'abc');
  const repeat = event('fail', 2, 'tests', 'abc', 'retry interrupted');
  const other = event('pass', 3, 'lint', 'abc');
  const run = session('build', first, repeat, other);
  const state = checkStatus([run]);
  assert.deepEqual(state.failed.map((s) => s.signal.validation), [repeat]);
  assert.equal(state.passed, null);
  assert.deepEqual(run.signals, [first, repeat, other]);
  assert.equal(run.signal.validation, other);

  const retry = event('pass', 4, 'tests', 'abc');
  assert.deepEqual(checkStatus([session('fix', retry), run]), { failed: [], passed: retry });
  assert.deepEqual(checkStatus([session('build', first, repeat, other, retry)]), { failed: [], passed: retry });
});

test('a completed retry must match the revision, including when a revision is missing', () => {
  for (const [failRev, passRev] of [['abc', 'def'], ['abc', undefined], [undefined, 'abc']]) {
    const failure = session('build', event('fail', 1, 'tests', failRev));
    for (const check of ['tests', 'full-suite']) {
      assert.deepEqual(checkStatus([failure, session('fix', event('pass', 2, check, passRev))]).failed, [failure]);
    }
  }
  const run = session('build', event('fail', 1, 'tests'), event('pass', 2, 'tests'));
  assert.deepEqual(openFailures([run]), []);
});

test('retrying one failure still exposes an earlier failed check when its retry was interrupted', () => {
  const first = event('fail', 1, 'lint');
  const run = session('build', first, event('fail', 2, 'tests'), event('pass', 3, 'tests'));
  const interrupted = session('fix', { type: 'input', text: 'Retry interrupted. Continue?' });
  assert.deepEqual(openFailures([run, interrupted]).map((s) => s.signal.validation), [first]);
  assert.equal(run.signal.validation.result, 'pass');
});

test('explicit suite evidence clears all earlier checks on its revision and leaves newer failures open', () => {
  const old = session('build', event('fail', 1, 'lint', 'abc'), event('fail', 2, 'tests', 'abc'));
  const suite = session('review', event('pass', 3, 'full-suite', 'abc'));
  const later = session('fix', event('fail', 4, 'tests', 'abc'));
  assert.deepEqual(openFailures([suite, later, old]), [later]);
  assert.deepEqual(openFailures([old, session('review', event('pass', 3, undefined, 'abc', 'full-suite'))]).map((s) => s.id), ['build']);
  assert.deepEqual(checkStatus([old], '2026-01-01T10:00:04.000Z pass all checks').failed, []);
});

test('legacy command descriptions distinguish checks and their arguments', () => {
  const old = session('build', event('fail', 1, undefined, undefined, 'npm test: interrupted'));
  for (const text of ['git diff --check', 'npm test -- test/signals.test.mjs', 'done']) {
    assert.deepEqual(openFailures([old, session('fix', event('pass', 2, undefined, undefined, text))]), [old]);
  }
  assert.deepEqual(openFailures([old, session('fix', event('pass', 2, undefined, undefined, 'npm test: 14 passed'))]), []);
});

test('same-time events have log order only within their own session', () => {
  const failure = event('fail', 1, 'tests');
  const pass = event('pass', 1, 'tests');
  const old = session('build', failure);
  assert.deepEqual(openFailures([old, session('fix', pass)]), [old]);
  assert.deepEqual(openFailures([session('build', failure, pass)]), []);
  assert.deepEqual(openFailures([session('build', pass, failure)]).map((s) => s.signal.validation), [failure]);
});
