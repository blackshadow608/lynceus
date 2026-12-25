import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The session-control dispatcher of src/executors.mjs: `screenFor`, `replyFor`, `stopFor` read the provider from the
// session id (`sessionIdentity` of src/session-id.mjs) and call that provider's own capability. `createDispatcher`
// builds the dispatcher from a registry Map, so a test builds its own isolated instance (`cloneRegistry` plus a
// test-only adapter) to exercise a third provider, instead of a production registry mutator (there is none): the
// module's own dispatcher, built on its own registry, must stay unaware of anything a test adds to a clone.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-session-controls-'));
Object.assign(process.env, {
  LYNCEUS_VAULT: path.join(root, 'vault'), LYNCEUS_DATA: path.join(root, 'data'),
  LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: path.join(root, 'state.json'),
});
for (const d of ['vault', 'data', 'projects', 'sessions']) fs.mkdirSync(path.join(root, d), { recursive: true });

const { screenFor, replyFor, stopFor, canMcpScreen, canMcpReply, mcpReplyRefusal, createDispatcher, cloneRegistry } = await import('../src/executors.mjs');

test('an isolated dispatcher reaches a third adapter by its own id prefix, and never mutates the production registry', async () => {
  const registry = cloneRegistry();
  registry.set('stub3', {
    screen: async ({ id }) => ({ id, screen: 'stub3 screen', choices: [], canType: false }),
    reply: async () => { throw new Error('stub3 declines to reply.'); },
    stop: async ({ id }) => ({ id, agent: 'stopped' }),
    mcpScreen: true,
  });
  const iso = createDispatcher(registry);
  const screen = await iso.screenFor({ id: 'stub3:a1' });
  assert.equal(screen.screen, 'stub3 screen');
  assert.deepEqual(await iso.stopFor({ id: 'stub3:a1' }), { id: 'stub3:a1', agent: 'stopped' });
  // An explicit refusal from the adapter itself, not swallowed or replaced by a fall-through to Claude's own reply.
  await assert.rejects(iso.replyFor({ id: 'stub3:a1', keys: ['1'] }), { message: 'stub3 declines to reply.' });
  assert.equal(iso.canMcpScreen('stub3:a1'), true);
  assert.equal(iso.canMcpReply('stub3:a1'), false);
  assert.match(iso.mcpReplyRefusal('stub3:a1'), /A stub3 session is not answered through MCP/);
  // The dispatcher this module runs on (built on its own registry at import time) never saw "stub3".
  await assert.rejects(screenFor({ id: 'stub3:a1' }), { message: 'This session\'s provider ("stub3") does not support a screen.' });
});

test('an adapter that truly omits reply fails closed like an unknown provider, not a crash', async () => {
  const registry = cloneRegistry();
  registry.set('stub4', { screen: async ({ id }) => ({ id, screen: 'stub4 screen', choices: [], canType: false }), mcpScreen: true });
  const iso = createDispatcher(registry);
  const screen = await iso.screenFor({ id: 'stub4:b1' });
  assert.equal(screen.screen, 'stub4 screen');
  await assert.rejects(iso.replyFor({ id: 'stub4:b1', keys: ['1'] }), { message: 'This session\'s provider ("stub4") does not support a reply.' });
});

test('an unregistered prefix fails closed on screen, reply and stop: no adapter, not Claude', async () => {
  await assert.rejects(screenFor({ id: 'ghost:xyz' }), { message: 'This session\'s provider ("ghost") does not support a screen.' });
  await assert.rejects(replyFor({ id: 'ghost:xyz', keys: ['1'] }), { message: 'This session\'s provider ("ghost") does not support a reply.' });
  await assert.rejects(stopFor({ id: 'ghost:xyz' }), { message: 'This session\'s provider ("ghost") does not support stop.' });
  assert.equal(canMcpScreen('ghost:xyz'), false);
  assert.equal(canMcpReply('ghost:xyz'), false);
});

test('codex ids keep their own capability, declining the MCP reply as before', () => {
  assert.equal(canMcpScreen('codex:thread-1'), false);
  assert.equal(canMcpReply('codex:thread-1'), false);
  assert.match(mcpReplyRefusal('codex:thread-1'), /A codex session is not answered through MCP in version 1: answer it on the page/);
});

test('a bare id still reaches Claude\'s own capability, with its own ownership refusal preserved', async () => {
  await assert.rejects(stopFor({ id: 'no-such-session' }), { message: 'No agent holds this session now. Nothing to stop.' });
});
