import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// A scratch server on the settings split: it starts on the defaults with no config.local.json, and "Open in editor"
// (`POST /api/open`) runs the `editor` command of the local file, or says which key to set when there is none.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-settings-server-'));
const vault = path.join(root, 'vault');
fs.mkdirSync(path.join(vault, 'Tasks'), { recursive: true });
const note = path.join(vault, 'Tasks', 'Inbox.md');
fs.writeFileSync(note, '# Inbox\n');
const calls = path.join(root, 'editor-calls.log');
const stubEditor = path.join(root, 'stub-editor.mjs');
fs.writeFileSync(stubEditor, `#!${process.execPath}\nimport fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');\n`, { mode: 0o755 });

const servers = [];
async function start(local, env = {}) {
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const file = path.join(root, `local-${port}.json`);
  if (local) fs.writeFileSync(file, JSON.stringify(local));
  const child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, `data-${port}`),
      LYNCEUS_PLUGINS: path.join(root, 'no-plugins'), LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
      LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'),
      LYNCEUS_CLAUDE: path.join(root, 'missing-claude'), LYNCEUS_CODEX: path.join(root, 'missing-codex'),
      LYNCEUS_USAGE_DIR: path.join(root, 'usage'), LYNCEUS_PLUGIN_STAGING: path.join(root, 'staging'),
      LYNCEUS_PLUGIN_MANAGED: path.join(root, 'managed'),
      LYNCEUS_CONFIG_LOCAL: file, LYNCEUS_POLL: '1000', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 20_000).unref();
  });
  child.removeAllListeners('exit');
  servers.push(child);
  const base = `http://127.0.0.1:${port}`;
  return { base, get: (r) => fetch(base + r), post: (r, body) => fetch(base + r, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) }) };
}
after(async () => {
  for (const c of servers) if (c.exitCode === null) await new Promise((r) => { c.once('exit', r); c.kill(); });
  fs.rmSync(root, { recursive: true, force: true });
});

test('with no config.local.json the server starts on the defaults and answers HTTP 200', async () => {
  const s = await start(null);
  assert.equal(fs.existsSync(path.join(root, `local-${s.base.split(':').pop()}.json`)), false, 'the local file is not there');
  assert.equal((await s.get('/')).status, 200);
  assert.equal((await s.get('/api/tasks')).status, 200);
});

test('no editor key: "Open in editor" runs no command and names the key to set', async () => {
  const s = await start({});
  const res = await s.post('/api/open', { path: note, how: 'edit' });
  assert.ok(!res.ok);
  assert.match((await res.json()).error, /Set `editor` in config\.local\.json \(for example `code`\)\./);
  assert.equal(fs.existsSync(calls), false, 'no command ran');
});

test('with an editor key it runs that command with the file', async () => {
  const s = await start({ editor: stubEditor });
  const res = await s.post('/api/open', { path: note, how: 'edit' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, editor: stubEditor });
  assert.match(fs.readFileSync(calls, 'utf8'), new RegExp(`${note.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n$`));
});

// "Show in folder": `open -R <file>` on macOS, `xdg-open <folder>` on Linux. A stub of that command on the PATH records the call.
const manager = { darwin: 'open', linux: 'xdg-open' }[process.platform];

test('show in the file manager runs the command of this system; with no such command it says so in plain words', { skip: manager ? false : 'no file manager command on this system' }, async () => {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const none = await start({}, { PATH: bin });
  const missing = await none.post('/api/open', { path: note, how: 'reveal' });
  assert.ok(!missing.ok);
  assert.match((await missing.json()).error, new RegExp(`command "${manager}" was not found on this machine\\. The file is ${note.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  const log = path.join(root, 'manager-calls.log');
  fs.writeFileSync(path.join(bin, manager), `#!/bin/sh\necho "$@" >> ${log}\n`, { mode: 0o755 });
  const some = await start({}, { PATH: bin });
  const res = await some.post('/api/open', { path: note, how: 'reveal' });
  assert.equal(res.status, 200);
  assert.equal(fs.readFileSync(log, 'utf8').trim(), process.platform === 'darwin' ? `-R ${note}` : path.dirname(note));
});

test('the installer must drain an idle server and own the cancellation token', async () => {
  const cli = path.join(root, 'idle-agent');
  fs.writeFileSync(cli, '#!/bin/sh\necho "[]"\n', {mode:0o755});
  const s = await start(null, {LYNCEUS_CLAUDE:cli});
  const token = 'a'.repeat(32);
  const post = (op, id = token) => s.post('/api/drain',{op,token:id});
  assert.equal((await post('begin','short')).status,409);
  assert.deepEqual(await (await post('begin')).json(),{drained:true});
  assert.equal((await post('begin')).status,409);
  assert.equal((await s.post('/api/start',{})).status,503);
  assert.equal((await s.post('/mcp',{})).status,503);
  assert.equal((await post('cancel','b'.repeat(32))).status,409);
  assert.deepEqual(await (await post('cancel')).json(),{drained:false});
  assert.equal((await s.get('/api/board')).status,200);
  for (const agent of [{status:'busy'}, {state:'blocked'}, {status:'unexpected'}]) {
    const list = JSON.stringify([{sessionId:'test-session', ...agent}]);
    fs.writeFileSync(cli, "#!/bin/sh\necho '" + list + "'\n");
    assert.equal((await post('begin')).status,409);
  }
  fs.writeFileSync(cli, '#!/bin/sh\necho broken\n');
  assert.equal((await post('begin')).status,409);
  assert.equal((await s.get('/api/board')).status,200);
});
