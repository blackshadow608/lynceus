import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// First start: a scratch server with no vault set, a vault folder that is missing, and a vault with no Workflow/ folder.
// Each answers HTTP 200 with its setup state, writes nothing, and logs no "cannot watch" line.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-first-start-'));
const servers = [];

const tree = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).sort() : null);

async function start(name, vault) {
  const home = path.join(root, name);
  fs.mkdirSync(home);
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const env = {
    ...process.env, HOME: home, LYNCEUS_PORT: String(port), LYNCEUS_DATA: path.join(home, 'data'),
    LYNCEUS_PLUGINS: path.join(home, 'no-plugins'), LYNCEUS_PROJECTS: path.join(home, 'projects'), LYNCEUS_SESSIONS: path.join(home, 'sessions'),
    LYNCEUS_CODEX_SESSIONS: path.join(home, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(home, 'codex-archived'),
    LYNCEUS_USAGE_DIR: path.join(home, 'usage'), LYNCEUS_CONFIG_LOCAL: path.join(home, 'none.json'), LYNCEUS_POLL: '1000',
  };
  delete env.LYNCEUS_VAULT;
  if (vault) env.LYNCEUS_VAULT = vault;
  const child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], { cwd: path.resolve(here, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  return { get: (r) => fetch(base + r), log: () => log, home };
}
after(async () => {
  for (const c of servers) if (c.exitCode === null) await new Promise((r) => { c.once('exit', r); c.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function check(name, vault, state, before) {
  const s = await start(name, vault);
  for (const r of ['/', '/api/board', '/api/tasks', '/api/board-tasks', '/api/rules']) assert.equal((await s.get(r)).status, 200, r);
  const board = await (await s.get('/api/board')).json();
  assert.equal(board.setup.state, state);
  if (state !== 'ok') assert.equal(board.setup.command, 'npm run setup');
  assert.equal(board.totals.features, 0);
  assert.doesNotMatch(s.log(), /cannot watch/);
  if (vault) assert.deepEqual(tree(vault), before, 'the vault is as before');
  return s;
}

test('no vault set: state no-vault, nothing written outside the data folder', async () => {
  const s = await check('novault', null, 'no-vault');
  assert.deepEqual(fs.readdirSync(s.home).filter((n) => !['data', 'usage'].includes(n) && !n.startsWith('.')), []);
});

test('vault folder missing: state vault-missing, the folder is not made', async () => {
  const vault = path.join(root, 'missing-vault');
  await check('missing', vault, 'vault-missing', null);
  assert.equal(fs.existsSync(vault), false);
});

test('vault with no Workflow/ folder: state no-workflow, the vault is untouched', async () => {
  const vault = path.join(root, 'bare-vault');
  fs.mkdirSync(path.join(vault, 'Tasks'), { recursive: true });
  const before = tree(vault);
  await check('bare', vault, 'no-workflow', before);
});

test('vault with Workflow/ and no features: state ok', async () => {
  const vault = path.join(root, 'empty-vault');
  fs.mkdirSync(path.join(vault, 'Workflow'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'Workflow', 'README.md'), '# Workflow\n');
  await check('empty', vault, 'ok', tree(vault));
});
