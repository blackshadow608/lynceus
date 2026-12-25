import test from 'node:test';
import assert from 'node:assert/strict';
import { workState } from '../src/work-state.mjs';

const feature = (...states) => ({
  current: 'Build and review', stages: [{ id: 'build', state: 'current' }],
  tickets: states.map((state) => ({ state })), tasks: [], rounds: [], kv: [],
});
test('distinguish untouched work, progress, blockers and review without moving pipeline stages', () => {
  for (const [label, ...states] of [
    ['Ready to start', 'ready', 'blocked'], ['Planned', 'todo'], ['In progress', 'doing'],
    ['Needs input', 'needs-me'], ['In review', 'review'], ['Blocked', 'done', 'blocked'],
    ['Partly done', 'done', 'ready'], ['Ready for review', 'done', 'cancelled'],
  ]) assert.equal(workState(feature(...states), {}), label);
  const f = feature('done');
  f.rounds = [{ kind: 'tickets', comments: [] }];
  assert.equal(workState(f, {}), 'Ready for review');
  f.rounds.unshift({ kind: 'code', comments: [{ state: 'todo' }] });
  assert.equal(workState(f, {}), 'Changes requested');
  f.rounds[0].comments[0].state = 'done';
  assert.equal(workState(f, {}), 'Review complete');
  f.kv.push({ key: 'PR', value: 'link' });
  assert.equal(workState(f, {}), 'PR review');
});
test('linked agents and task-only features, with other stages unchanged', () => {
  const f = feature();
  f.tasks = [{ state: 'ready' }];
  assert.equal(workState(f, {}), 'Ready to start');
  assert.equal(workState(f, { working: 1 }), 'Agent working');
  assert.equal(workState(f, { waiting: 1 }), 'Needs input');
  f.stages[0].state = 'done';
  f.current = 'Deliver';
  assert.equal(workState(f, { working: 1 }), 'Deliver');
});
