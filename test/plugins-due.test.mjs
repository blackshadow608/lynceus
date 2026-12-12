import { test } from 'node:test';
import assert from 'node:assert/strict';

// The pure due check of the plugin schedule (`due` in src/plugins.mjs) with a fixed clock. Times are local; the schedule is 09:00 and
// the retry is every 5 minutes for 60 minutes. The server side (ticks, state, restart) is in `test/plugins-schedule.test.mjs`.
const { due } = await import('../src/plugins.mjs');

const at = (day, hm) => { const [h, m] = hm.split(':').map(Number); return new Date(2026, 11, day, h, m, 0, 0).getTime(); };
const RETRY = { everyMin: 5, forMin: 60 };
const base = { schedule: '09:00', retry: RETRY, lastGood: null, failed: null };
const check = (over, want) => {
  const got = due({ ...base, ...over });
  assert.deepEqual({ run: got.run, next: got.next && new Date(got.next).toISOString(), retryUntil: got.retryUntil && new Date(got.retryUntil).toISOString() },
    { run: want.run, next: want.next ? new Date(want.next).toISOString() : null, retryUntil: want.retryUntil ? new Date(want.retryUntil).toISOString() : null });
};

test('before the time: not due, next is today at the time', () => {
  check({ now: at(10, '08:59') }, { run: false, next: at(10, '09:00') });
  check({ now: at(10, '08:59'), lastGood: at(9, '09:01') }, { run: false, next: at(10, '09:00') });
});

test('at the time with no good run today: due', () => {
  check({ now: at(10, '09:00') }, { run: true, next: at(10, '09:00') });
});

test('after the time with a good run today: not due, next is tomorrow', () => {
  check({ now: at(10, '11:00'), lastGood: at(10, '09:01') }, { run: false, next: at(11, '09:00') });
  check({ now: at(10, '09:00'), lastGood: at(10, '09:00') }, { run: false, next: at(11, '09:00') });
});

test('after the time with no run today (catch-up): due, also with an old good run', () => {
  check({ now: at(10, '14:30') }, { run: true, next: at(10, '09:00') });
  check({ now: at(10, '14:30'), lastGood: at(9, '09:01') }, { run: true, next: at(10, '09:00') });
});

test('the retry steps: wait every N minutes after the last failed try', () => {
  const failed = { first: at(10, '09:00'), last: at(10, '09:00') };
  const retryUntil = at(10, '10:00');
  check({ now: at(10, '09:03'), failed }, { run: false, next: at(10, '09:05'), retryUntil });
  check({ now: at(10, '09:05'), failed }, { run: true, next: at(10, '09:05'), retryUntil });
  // The second failed try pushes the next one by every N minutes from itself; the window stays from the first.
  const second = { first: at(10, '09:00'), last: at(10, '09:06') };
  check({ now: at(10, '09:10'), failed: second }, { run: false, next: at(10, '09:11'), retryUntil });
  check({ now: at(10, '09:11'), failed: second }, { run: true, next: at(10, '09:11'), retryUntil });
});

test('the end of the retry window: the last try is allowed at the end, then nothing until the next day', () => {
  const failed = (last) => ({ first: at(10, '09:00'), last: at(10, last) });
  const retryUntil = at(10, '10:00');
  check({ now: at(10, '10:00'), failed: failed('09:55') }, { run: true, next: at(10, '10:00'), retryUntil });
  // The next try would fall after the window: no more tries today.
  check({ now: at(10, '10:01'), failed: failed('09:58') }, { run: false, next: at(11, '09:00') });
  check({ now: at(10, '17:00'), failed: failed('10:00') }, { run: false, next: at(11, '09:00') });
  // A server that was off during the window does not retry after it.
  check({ now: at(10, '12:00'), failed: failed('09:30') }, { run: false, next: at(11, '09:00') });
});

test('forMin 0: one try and no retry', () => {
  const failed = { first: at(10, '09:00'), last: at(10, '09:00') };
  check({ now: at(10, '09:30'), failed, retry: { everyMin: 5, forMin: 0 } }, { run: false, next: at(11, '09:00') });
});

test('decimal minutes: tries every few seconds', () => {
  const retry = { everyMin: 0.05, forMin: 0.2 };
  const first = at(10, '09:00');
  const failed = { first, last: first };
  check({ now: first + 2_000, failed, retry }, { run: false, next: first + 3_000, retryUntil: first + 12_000 });
  check({ now: first + 3_000, failed, retry }, { run: true, next: first + 3_000, retryUntil: first + 12_000 });
});

test('the next day: yesterday\'s good run and failed tries do not count', () => {
  check({ now: at(11, '08:00'), lastGood: at(10, '09:01') }, { run: false, next: at(11, '09:00') });
  check({ now: at(11, '09:00'), lastGood: at(10, '09:01') }, { run: true, next: at(11, '09:00') });
});

test('a good click run: before the time it does not count, after the time it counts as today\'s run', () => {
  check({ now: at(10, '09:30'), lastGood: at(10, '08:30') }, { run: true, next: at(10, '09:00') });
  check({ now: at(10, '09:30'), lastGood: at(10, '09:20'), failed: { first: at(10, '09:00'), last: at(10, '09:05') } }, { run: false, next: at(11, '09:00') });
});

test('a schedule is local time, also for a minute value', () => {
  check({ now: at(10, '23:59'), schedule: '23:59' }, { run: true, next: at(10, '23:59') });
  check({ now: at(10, '00:00'), schedule: '00:00' }, { run: true, next: at(10, '00:00') });
});
