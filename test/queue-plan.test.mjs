import test from 'node:test';
import assert from 'node:assert/strict';
import { queuePlan, runLabel } from '../public/queue-plan.js';

test('queue preview preserves server order and separates dependent, manual and blocked items', () => {
  const first = { id: 'a', ready: true, label: '01 Main' };
  const later = { id: 'b', ready: false, after: ['a'], run: { provider: 'codex' } };
  const manual = { id: 'c', ready: false, manualStart: true };
  const blocked = { id: 'd', ready: false };
  const items = [manual, later, blocked, first];
  const view = queuePlan({ items, order: ['a', 'removed', 'b'] });
  assert.deepEqual(view.inRun, [first, later]);
  assert.deepEqual(view.ready, [first]);
  assert.deepEqual(view.manual, [manual]);
  assert.deepEqual(view.notReady, [blocked]);
  assert.equal(view.num('a'), '01');
  assert.equal(view.num('unknown'), '');
});

test('queue labels follow the actual session and omit missing model or effort', () => {
  assert.equal(runLabel({ model: 'haiku' }), 'Claude · haiku');
  assert.equal(runLabel({ provider: 'codex', model: 'm1', effort: 'low' }), 'Codex · m1 · low');
  assert.equal(runLabel({ provider: 'sample' }), 'sample');
  assert.equal(runLabel({ source: 'picking' }), 'Claude · picking model…');
  assert.equal(runLabel({}, 'codex:thread'), 'Codex');
  assert.equal(runLabel({ provider: 'codex' }, 'a8bc42'), 'Claude');
});
