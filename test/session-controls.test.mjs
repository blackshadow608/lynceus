import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The session-control dispatcher of src/executors.mjs: `screenFor`, `replyFor`, `stopFor` read the provider from the
// session id (`sessionIdentity` of src/session-id.mjs) and call that provider's own capability. Exercises a
// third, test-only adapter (registered with `registerExecutorForTest`, never called from production code) and an
// id whose prefix no adapter owns: both must fail closed, never falling through to Claude's own functions.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-session-controls-'));
Object.assign(process.env, {
  LYNCEUS_VAULT: path.join(root, 'vault'), LYNCEUS_DATA: path.join(root, 'data'),
  LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: path.join(root, 'state.json'),
});
for (const d of ['vault', 'data', 'projects', 'sessions']) fs.mkdirSync(path.join(root, d), { recursive: true });

const { screenFor, replyFor, stopFor, canMcpScreen, canMcpReply, mcpReplyRefusal, registerExecutorForTest } = await import('../src/executors.mjs');

registerExecutorForTest('stub3', {
  screen: async ({ id }) => ({ id, screen: 'stub3 screen', choices: [], canType: false }),
  reply: async () => { throw new Error('stub3 declines to reply.'); },
  stop: async ({ id }) => ({ id, agent: 'stopped' }),
  mcpScreen: true,
});

test('a third stub adapter is reached by its own id prefix', async () => {
  const screen = await screenFor({ id: 'stub3:a1' });
  assert.equal(screen.screen, 'stub3 screen');
  const stopped = await stopFor({ id: 'stub3:a1' });
  assert.deepEqual(stopped, { id: 'stub3:a1', agent: 'stopped' });
});

test('the third stub can decline reply with its own refusal, not falling through to Claude', async () => {
  await assert.rejects(replyFor({ id: 'stub3:a1', keys: ['1'] }), { message: 'stub3 declines to reply.' });
});

test('mcp capability flags: the stub set mcpScreen, not mcpReply', () => {
  assert.equal(canMcpScreen('stub3:a1'), true);
  assert.equal(canMcpReply('stub3:a1'), false);
  assert.match(mcpReplyRefusal('stub3:a1'), /A stub3 session is not answered through MCP/);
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
