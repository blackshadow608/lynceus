import test from 'node:test';
import assert from 'node:assert/strict';
import { startRun, promptFor } from '../public/provider.js';

const defaults = { model: 'sonnet', effort: 'medium' };
test('manual ticket override never sends Claude settings or slash command to Codex', () => {
  const run = { model: 'opus', effort: 'high' };
  const chosen = startRun('ticket', run, defaults, 'codex');
  assert.deepEqual(chosen, { provider: 'codex', model: '', effort: '' });
  const prompt = '/implement example\nTicket file: example.md';
  assert.doesNotMatch(promptFor(chosen.provider, prompt), /^\/implement/);
  assert.equal(promptFor('claude', prompt), prompt);
  assert.deepEqual(startRun('ticket', run, defaults, 'claude'), { provider: 'claude', ...run });
});
test('switching back restores the Codex ticket pick and leaves the queue default intact', () => {
  const run = { provider: 'codex', model: 'local-model', effort: 'low' };
  assert.deepEqual(startRun('ticket', run, defaults, 'claude'), { provider: 'claude', ...defaults });
  assert.deepEqual(startRun('ticket', run, defaults, 'codex'), run);
  assert.deepEqual(startRun('ticket', run, defaults), run);
});
