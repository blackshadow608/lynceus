import { test } from 'node:test';
import assert from 'node:assert/strict';
import { busyWhy } from '../src/busy.mjs';

const id = 'Tasks/Inbox.md#Fix it';

test('a task nobody works on is free', () => {
  assert.equal(busyWhy({ state: 'todo', mark: null, places: [], id }), null);
  assert.equal(busyWhy({ state: 'blocked', mark: { agent: 'stopped' }, places: [{ [id]: { code: 'out', why: 'skipped' } }], id }), null);
});

test('in progress, an open session or a place in a running queue make it busy', () => {
  assert.match(busyWhy({ state: 'doing', id }), /in progress/);
  assert.match(busyWhy({ state: 'todo', mark: { agent: 'working' }, id }), /session works/);
  assert.match(busyWhy({ state: 'todo', mark: { agent: 'waiting' }, id }), /waiting for you/);
  for (const code of ['now', 'next', 'line']) assert.match(busyWhy({ state: 'todo', places: [{}, { [id]: { code } }], id }), /running queue/);
});

test('a move: in progress alone is free, a session or a queue place still refuse, and the words say move', () => {
  assert.equal(busyWhy({ state: 'doing', id, move: true }), null);
  assert.match(busyWhy({ state: 'todo', mark: { agent: 'working' }, id, move: true }), /session works.*move it after it stops/);
  assert.match(busyWhy({ state: 'todo', places: [{ [id]: { code: 'next' } }], id, move: true }), /running queue: move it after/);
});
