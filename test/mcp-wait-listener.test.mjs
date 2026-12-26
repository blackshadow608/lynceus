import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// `wait` holds an in-process listener of src/events.mjs. A client that closes the connection, or the time limit, must
// leave none. In process (the listener count is not visible over HTTP): `serveMcp` on a server of this test, stub `claude`.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-wait-')));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
fs.mkdirSync(path.join(vault, 'Plans/app'), { recursive: true });
fs.writeFileSync(path.join(vault, 'Plans/app/calm.md'), '# Calm\n\n**Kind:** feature\n**Stage:** Build\n\n## Decisions\n\n## Tasks\n');
Object.assign(process.env, {
  HOME: root, LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'), LYNCEUS_USAGE_DIR: path.join(root, 'usage'),
  LYNCEUS_TODAY: '2026-12-09', LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: path.join(root, 'state.json'),
});
const { serveMcp } = await import('../src/mcp.mjs');
const { listenerCount } = await import('../src/events.mjs');

const server = http.createServer((req, res) => serveMcp(req, res));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/mcp`;
after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });

const waitCall = (seconds, signal) => fetch(url, {
  method: 'POST', signal, headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'wait', arguments: { key: 'app/calm', seconds } } }),
});
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 50)); return fn(); };

test('a client that closes the connection leaves no listener', async () => {
  const stop = new AbortController();
  const held = waitCall(60, stop.signal).catch((e) => e);
  assert.ok(await until(() => listenerCount() === 1), 'wait holds no listener');
  stop.abort();
  assert.equal((await held).name, 'AbortError');
  assert.ok(await until(() => listenerCount() === 0), `${listenerCount()} listeners left after the close`);
});

test('the time limit leaves no listener', async () => {
  const res = await (await waitCall(1)).json();
  assert.match(res.result.content[0].text, /^Nothing changed for app\/calm in 1 s\./);
  assert.equal(listenerCount(), 0);
});

test('changes: a session that started and ended between two polls of the agent list counts as ended', async () => {
  const { changes } = await import('../src/mcp-supervise.mjs');
  const at = Date.parse('2026-12-10T10:00:00Z');
  const snap = (agents, t = at) => ({ key: 'app/calm', stage: 'Build', closed: false, items: {}, agents, runs: {}, queued: [], at: t });
  const ended = (since) => ({ 'abc-1': { state: 'done', item: 'review tickets', since } });
  assert.deepEqual(changes(snap({}), snap(ended('2026-12-10T10:00:03Z'))).lines, ['Agent abc-1 ended its turn (done; item: review tickets).']);
  // It ended before the wait began: the driver saw it already (or "next" shows it), so no change.
  assert.deepEqual(changes(snap({}), snap(ended('2026-12-10T09:59:00Z'))).lines, []);
  // A session the queue started: the queue says when its item ends.
  assert.deepEqual(changes({ ...snap({}), queued: ['abc'] }, snap(ended('2026-12-10T10:00:03Z'))).lines, []);
});
