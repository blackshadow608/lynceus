import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { blank, restore, readRuns, writeRuns, begin, holderOf, runOrder } from '../src/runs.mjs';

const T = () => '2026-12-03T10:00:00.000Z';

test('two runs in two folders keep their own state', () => {
  const runs = [];
  const a = begin(runs, 'feat-a', '/p/app-a');
  Object.assign(a, { status: 'running', dir: '/p/app-a', left: 3, title: 'A' });
  a.skipped.push('x');
  a.log.unshift({ text: 'a started' });
  const b = begin(runs, 'feat-b', '/p/app-b');
  Object.assign(b, { status: 'paused', dir: '/p/app-b', left: 1, title: 'B', reason: 'dirty' });
  assert.equal(runs.length, 2);
  assert.deepEqual([a.status, a.left, a.skipped, a.log.length], ['running', 3, ['x'], 1]);
  assert.deepEqual([b.status, b.left, b.skipped, b.log.length, b.reason], ['paused', 1, [], 0, 'dirty']);
});

test('a second run in the same folder is refused, also for the same scope', () => {
  const runs = [];
  Object.assign(begin(runs, 'feat-a', '/p/app-a'), { status: 'running', dir: '/p/app-a', title: 'Feature A' });
  assert.throws(() => begin(runs, 'feat-b', '/p/app-a'), /Another queue already works in \/p\/app-a: Feature A/);
  assert.throws(() => begin(runs, 'feat-a', '/p/other'), /already running/);
  assert.equal(runs.length, 1);
});

test('the folder of a paused run is held; an idle run frees it and is reused for its scope', () => {
  const runs = [];
  const a = begin(runs, 'feat-a', '/p/app-a');
  Object.assign(a, { status: 'paused', dir: '/p/app-a' });
  assert.equal(holderOf(runs, '/p/app-a'), a);
  assert.throws(() => begin(runs, 'feat-b', '/p/app-a'), /Another queue/);
  a.status = 'idle';
  a.log.unshift({ text: 'old log' });
  assert.equal(holderOf(runs, '/p/app-a'), undefined);
  assert.equal(begin(runs, 'feat-b', '/p/app-a').scope, 'feat-b');
  assert.equal(begin(runs, 'feat-a', '/p/app-a-2'), a);
  assert.equal(a.log.length, 1);
});

test('an old queue.json with one bare run loads as one run', () => {
  const old = { status: 'paused', scope: 'feat-a', title: 'A', left: 2, current: { dir: '/p/app-a', label: 'x', sessionId: 's1' }, skipped: ['i1'], reason: 'r', waiting: null, ignored: [], log: [{ text: 'before' }] };
  const runs = restore(old, T);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].scope, 'feat-a');
  assert.equal(runs[0].dir, '/p/app-a');
  assert.deepEqual(runs[0].skipped, ['i1']);
  assert.equal(runs[0].log[0].text, 'before');
  assert.deepEqual(restore({ ...blank(), scope: null }, T), []);
  assert.deepEqual(restore(null, T), []);
});

test('restart: a running run with no session loads paused, one with a session keeps running', () => {
  const runs = restore({ runs: [
    { ...blank('a'), status: 'running', left: 2, dir: '/p/a', current: null },
    { ...blank('b'), status: 'running', left: 2, dir: '/p/b', current: { sessionId: 's', dir: '/p/b' } },
    { ...blank('c'), status: 'idle' },
  ] }, T);
  assert.deepEqual(runs.map((r) => r.status), ['paused', 'running', 'idle']);
  assert.match(runs[0].reason, /restarted/);
  assert.match(runs[0].log[0].text, /Nothing was started/);
  assert.match(runs[1].log[0].text, /The queue goes on/);
});

test('runs are saved and read back from a file, both runs kept', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-runs-')), 'queue.json');
  const runs = [];
  Object.assign(begin(runs, 'a', '/p/a'), { status: 'running', dir: '/p/a', current: { sessionId: 's1', dir: '/p/a', label: 'one' } });
  Object.assign(begin(runs, 'b', '/p/b'), { status: 'running', dir: '/p/b', current: { sessionId: 's2', dir: '/p/b', label: 'two' } });
  writeRuns(file, runs);
  const back = readRuns(file, T);
  assert.deepEqual(back.map((r) => [r.scope, r.status, r.current.sessionId]), [['a', 'running', 's1'], ['b', 'running', 's2']]);
  assert.deepEqual(readRuns(path.join(path.dirname(file), 'none.json'), T), []);
});

// Tickets like the Tasks board: 01 ready; 02 after 01; 03 after 02; 05 after 01 and 02; 04 after 03.
const T1 = { id: '01', ready: true, after: [] };
const T2 = { id: '02', ready: false, after: ['01'] };
const T3 = { id: '03', ready: false, after: ['02'] };
const T4 = { id: '04', ready: false, after: ['03'] };
const T5 = { id: '05', ready: false, after: ['01', '02'] };
const ids = (list) => list.map((i) => i.id);

test('run order: a ticket comes after the tickets it waits for, else in list order', () => {
  assert.deepEqual(ids(runOrder([T1, T2, T3, T4, T5])), ['01', '02', '03', '04', '05']);
  // A ready task later in the list does not jump ahead of a ticket that became ready before it.
  assert.deepEqual(ids(runOrder([T2, T1, { id: 'task', ready: true }])), ['01', '02', 'task']);
});

test('run order leaves out what can never start in this run', () => {
  const needsMe = { id: '06', ready: false, after: [] };
  const afterNeedsMe = { id: '07', ready: false, after: ['06'] };
  const afterDone = { id: '08', ready: false, after: ['99'] };
  assert.deepEqual(ids(runOrder([T1, needsMe, afterNeedsMe, afterDone, T2])), ['01', '02']);
  // A skipped item takes the items that wait for it out too.
  assert.deepEqual(ids(runOrder([T1, T2, T3], { skip: ['02'] })), ['01']);
  // Done items are not in the order.
  assert.deepEqual(ids(runOrder([{ ...T1, done: true }, T2])), []);
});

test('run order counts the item now running as placed, so the items after it are in line', () => {
  const running = { ...T1, ready: false };
  assert.deepEqual(ids(runOrder([running, T2, T3], { placed: ['01'] })), ['02', '03']);
});
