import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The routes of the plugin manager on a scratch server: `GET /api/plugin-manager`, `GET /api/plugin-manager-preview`, and
// the four POSTs (install, enable, disable, remove), each needing the page's own Origin like every route in `posts`
// (src/server.mjs). The manager's own logic: `test/plugin-manager.test.mjs`. No plugin command ever runs here.
const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, 'fixtures', 'plugins', 'stub');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-plugin-manager-routes-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault'), plugins = path.join(root, 'plugins'), data = path.join(root, 'data');
const staging = path.join(root, 'staging'), managed = path.join(root, 'managed');
fs.mkdirSync(path.join(vault, 'Tasks'), { recursive: true });
fs.mkdirSync(path.join(staging, 'demo'), { recursive: true });
fs.copyFileSync(path.join(FIXTURE, 'stub.mjs'), path.join(staging, 'demo', 'stub.mjs'));
const manifest = { ...JSON.parse(fs.readFileSync(path.join(FIXTURE, 'plugin.json'), 'utf8')), note: 'Tasks/plugins/demo.md', page: 'builtin:tasks' };
fs.writeFileSync(path.join(staging, 'demo', 'plugin.json'), JSON.stringify(manifest));

let port, child, log = '';
const base = () => `http://127.0.0.1:${port}`;
const post = (route, body, headers = { origin: `http://127.0.0.1:${port}` }) => fetch(base() + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const get = async (route) => { const res = await fetch(base() + route); return { status: res.status, body: await res.json().catch(() => null) }; };

before(async () => {
  port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_VAULT: vault, LYNCEUS_DATA: data, LYNCEUS_PLUGINS: plugins,
      LYNCEUS_PLUGIN_STAGING: staging, LYNCEUS_PLUGIN_MANAGED: managed,
      LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'),
      LYNCEUS_POLL: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 20_000).unref();
  });
});
after(async () => {
  child?.removeAllListeners('exit');
  if (child && child.exitCode === null) await new Promise((r) => { child.once('exit', r); child.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('GET /api/plugin-manager and the preview read the staging and managed folders without changing anything', async () => {
  const { status, body } = await get('/api/plugin-manager');
  assert.equal(status, 200);
  assert.deepEqual(body.staged.map((s) => s.name), ['demo']);
  assert.equal(body.staged[0].ok, true);
  assert.deepEqual(body.managed, []);
  assert.deepEqual(body.unmanaged, []);
  const preview = await get('/api/plugin-manager-preview?name=demo');
  assert.equal(preview.status, 200);
  assert.equal(preview.body.ok, true);
  assert.equal(typeof preview.body.signature, 'string');
  // Reading twice changes nothing on disk: still nothing managed, nothing active.
  assert.deepEqual((await get('/api/plugin-manager')).body.managed, []);
  assert.equal(fs.existsSync(path.join(managed, 'demo')), false);
});

test('the four POSTs are refused without the page\'s Origin, and with a foreign one', async () => {
  for (const headers of [{}, { origin: 'http://evil.example' }, { origin: 'null' }]) {
    for (const route of ['/api/plugin-install', '/api/plugin-enable', '/api/plugin-disable', '/api/plugin-remove']) {
      const res = await post(route, { name: 'demo', confirm: true, trustAck: true }, headers);
      assert.equal(res.status, 403, route);
    }
  }
  assert.equal(fs.existsSync(path.join(managed, 'demo')), false);
});

test('install, enable, disable and remove over the page\'s own Origin, end to end', async () => {
  const { body: preview } = await get('/api/plugin-manager-preview?name=demo');
  let res = await post('/api/plugin-install', { name: 'demo', confirm: false });
  assert.equal(res.status, 400);
  res = await post('/api/plugin-install', { name: 'demo', signature: preview.signature, confirm: true });
  assert.equal(res.status, 200);
  const installed = await res.json();
  assert.equal(installed.enabled, false);
  assert.equal(fs.existsSync(path.join(plugins, 'demo')), false);

  res = await post('/api/plugin-enable', { name: 'demo', confirm: true });
  assert.equal(res.status, 400); // no trustAck
  res = await post('/api/plugin-enable', { name: 'demo', trustAck: true, confirm: true });
  assert.equal(res.status, 200);
  const enabled = await res.json();
  assert.equal(enabled.enabled, true);
  assert.equal(fs.existsSync(path.join(plugins, 'demo', 'plugin.json')), true);
  const list = await get('/api/plugins');
  assert.ok(list.body.plugins.some((p) => p.name === 'demo' && p.state === 'ok'));

  res = await post('/api/plugin-disable', { name: 'demo', confirm: true });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).enabled, false);
  assert.equal(fs.existsSync(path.join(plugins, 'demo')), false);

  res = await post('/api/plugin-remove', { name: 'demo', confirm: true });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { name: 'demo', removed: true });
  assert.equal(fs.existsSync(path.join(managed, 'demo')), false);
});
