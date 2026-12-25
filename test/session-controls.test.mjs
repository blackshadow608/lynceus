import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// The session-control dispatcher of src/executors.mjs: `screenFor`, `replyFor`, `stopFor` read the provider from the
// session id (`sessionIdentity` of src/session-id.mjs) and call that provider's own capability. `createDispatcher`
// builds the dispatcher from a registry Map, so a test builds its own registry — holding only its own test-only
// adapters, never a copy of the production Map (whose entry objects are shared by reference, so even a shallow copy
// would let a test mutate a production entry) — to exercise a third provider. Real Claude and Codex are exercised
// below through this module's own exports (`screenFor` etc.), never through a test registry.
//
// Every path this file's imports can reach (Codex sessions and archive, plugins, local config) is pointed at a
// scratch folder, with stub binaries for `claude` and `codex`, before the first import of tool code; the scratch
// root is removed when the tests end.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-session-controls-'));
const stubClaude = path.resolve('test/stub-claude.mjs');
const stubCodex = path.resolve('test/stub-codex.mjs');
const codexHome = path.join(root, 'codex-home');
Object.assign(process.env, {
  LYNCEUS_VAULT: path.join(root, 'vault'), LYNCEUS_DATA: path.join(root, 'data'),
  LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_CLAUDE: stubClaude, STUB_STATE: path.join(root, 'state.json'), STUB_FAIL: '1',
  LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'), LYNCEUS_PLUGINS: path.join(root, 'no-plugins'),
  LYNCEUS_CODEX: stubCodex, CODEX_HOME: codexHome,
  LYNCEUS_CODEX_SESSIONS: path.join(codexHome, 'sessions'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(codexHome, 'archived_sessions'),
});
for (const d of ['vault', 'data', 'projects', 'sessions']) fs.mkdirSync(path.join(root, d), { recursive: true });
// The five-second live-list poll can launch a stub that rewrites state.json
// during teardown. Keep the initial read and explicit liveNow calls real.
mock.timers.enable({ apis: ['setInterval'] });
after(() => {
  mock.timers.reset();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

// A real waiting session, started with the stub binary directly before any tool module is imported, so its
// "waiting" state (STUB_FAIL=1: the first session asks and never completes) is there once the list is first read.
// Used below to prove the dispatcher still runs Claude's own fingerprint check, not a check of its own.
const waitingId = execFileSync(process.execPath, [stubClaude, '--bg', '--name', 'session-controls fingerprint', '--', 'x'],
  { cwd: root, env: process.env, encoding: 'utf8' }).trim().split(' · ')[1];
before(() => new Promise((r) => setTimeout(r, 3000)));

const {
  screenFor, replyFor, stopFor, canScreen, canReply, canMcpScreen, canMcpReply, mcpReplyRefusal, createDispatcher,
} = await import('../src/executors.mjs');
const { fingerprint } = await import('../src/reply.mjs');

test('an isolated dispatcher reaches a third adapter by its own id prefix, and never mutates the production registry', async () => {
  const registry = new Map([['stub3', {
    screen: async ({ id }) => ({ id, screen: 'stub3 screen', choices: [], canType: false }),
    reply: async () => { throw new Error('stub3 declines to reply.'); },
    stop: async ({ id }) => ({ id, agent: 'stopped' }),
    mcpScreen: true, mcpReply: true,
  }]]);
  const iso = createDispatcher(registry);
  const screen = await iso.screenFor({ id: 'stub3:a1' });
  assert.equal(screen.screen, 'stub3 screen');
  assert.deepEqual(await iso.stopFor({ id: 'stub3:a1' }), { id: 'stub3:a1', agent: 'stopped' });
  // An explicit refusal from the adapter itself, not swallowed or replaced by a fall-through to Claude's own reply.
  await assert.rejects(iso.replyFor({ id: 'stub3:a1', keys: ['1'] }), { message: 'stub3 declines to reply.' });
  assert.equal(iso.canMcpScreen('stub3:a1'), true);
  assert.equal(iso.canMcpReply('stub3:a1'), true);
  // The dispatcher this module runs on (built on its own registry at import time) never saw "stub3".
  await assert.rejects(screenFor({ id: 'stub3:a1' }), { message: 'This session\'s provider ("stub3") does not support a screen.' });
});

test('an adapter that truly omits reply fails closed like an unknown provider, not a crash, and gives truthful MCP guidance', async () => {
  const registry = new Map([['stub4', { screen: async ({ id }) => ({ id, screen: 'stub4 screen', choices: [], canType: false }), mcpScreen: true }]]);
  const iso = createDispatcher(registry);
  const screen = await iso.screenFor({ id: 'stub4:b1' });
  assert.equal(screen.screen, 'stub4 screen');
  await assert.rejects(iso.replyFor({ id: 'stub4:b1', keys: ['1'] }), { message: 'This session\'s provider ("stub4") does not support a reply.' });
  assert.equal(iso.canScreen('stub4:b1'), true);
  assert.equal(iso.canReply('stub4:b1'), false);
  assert.equal(iso.canMcpScreen('stub4:b1'), true);
  assert.equal(iso.canMcpReply('stub4:b1'), false);
  // A screen-only provider has no page reply either: the guidance must not point there.
  assert.equal(iso.mcpReplyRefusal('stub4:b1'), 'A stub4 session has no reply control in this version: it cannot be answered through MCP or on the page.');
});

test('an unregistered prefix fails closed on screen, reply and stop, with the same truthful guidance', async () => {
  await assert.rejects(screenFor({ id: 'ghost:xyz' }), { message: 'This session\'s provider ("ghost") does not support a screen.' });
  await assert.rejects(replyFor({ id: 'ghost:xyz', keys: ['1'] }), { message: 'This session\'s provider ("ghost") does not support a reply.' });
  await assert.rejects(stopFor({ id: 'ghost:xyz' }), { message: 'This session\'s provider ("ghost") does not support stop.' });
  assert.equal(canScreen('ghost:xyz'), false);
  assert.equal(canReply('ghost:xyz'), false);
  assert.equal(canMcpScreen('ghost:xyz'), false);
  assert.equal(canMcpReply('ghost:xyz'), false);
  assert.equal(mcpReplyRefusal('ghost:xyz'), 'A ghost session has no reply control in this version: it cannot be answered through MCP or on the page.');
});

test('codex ids keep their own capability, declining the MCP reply as before (it does have a page reply)', () => {
  assert.equal(canScreen('codex:thread-1'), true);
  assert.equal(canReply('codex:thread-1'), true);
  assert.equal(canMcpScreen('codex:thread-1'), false);
  assert.equal(canMcpReply('codex:thread-1'), false);
  assert.equal(mcpReplyRefusal('codex:thread-1'), 'A codex session is not answered through MCP in version 1: answer it on the page ("Answer the agent").');
});

test('a codex id still reaches Codex\'s own turn and request checks through the dispatcher, not a generic refusal', async () => {
  await assert.rejects(stopFor({ id: 'codex:no-such-thread', turnId: 'nope' }), { message: 'This Codex turn is no longer available to interrupt.' });
  await assert.rejects(replyFor({ id: 'codex:no-such-thread', turnId: 'nope', requestId: '1', token: 'x', keys: ['1'] }),
    { message: 'This Codex request changed or was already answered.' });
});

test('a bare id still reaches Claude\'s own ownership refusal through the dispatcher, for stop and for reply', async () => {
  await assert.rejects(stopFor({ id: 'no-such-session' }), { message: 'No agent holds this session now. Nothing to stop.' });
  await assert.rejects(replyFor({ id: 'no-such-session', keys: ['1'] }), { message: 'No agent holds this session now.' });
});

test('a real Claude session reached through the dispatcher keeps its own fingerprint check', async () => {
  const { screen } = await screenFor({ id: waitingId });
  await assert.rejects(replyFor({ id: waitingId, keys: ['1'], fingerprint: fingerprint('a screen that is not this one') }),
    { message: 'The question changed. Look at the new screen first.' });
  const out = await replyFor({ id: waitingId, keys: ['1'], fingerprint: fingerprint(screen) });
  assert.equal(out.sent, true);
});
