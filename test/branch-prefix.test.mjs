import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The branch names with the `branchPrefix` setting, on a scratch server per value: a new feature's worktree branch is
// `<prefix>-<slug>` (or `<slug>`), and the work branch the queue makes for an item in a checkout on main is
// `<prefix>-queue-<stamp>` (or `queue-<stamp>`). The repo has no profile, so the setting is the only source.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-branch-prefix-')));
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
const servers = [];

async function start(name, local, profile) {
  const dir = path.join(root, name);
  const vault = path.join(dir, 'vault');
  const projects = path.join(dir, 'projects');
  const app = path.join(projects, 'app');
  fs.cpSync(path.join(here, 'fixtures/vault'), vault, { recursive: true });
  for (const d of ['sessions', 'profiles', 'codex', 'usage']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  git(app, 'init', '-q', '-b', 'main');
  git(app, 'commit', '-q', '--allow-empty', '-m', 'first');
  fs.mkdirSync(path.join(vault, 'Plans/app/qp/issues'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'Plans/app/qp.md'), '# Qp\n\n**Kind:** feature\n**Stage:** Build\n**Approach:** do it\n\n## Decisions\n\n## Tasks\n');
  fs.writeFileSync(path.join(vault, 'Plans/app/qp/issues/01-first.md'), '# 01 — First\n\n**Status:** ready-for-agent\n**Model:** haiku\n**Effort:** low\n\n## What to build\n\nThing.\n');
  if (profile) fs.writeFileSync(path.join(dir, 'profiles/app.json'), JSON.stringify({ config: profile, warnings: [] }));
  const file = path.join(dir, 'local.json');
  fs.writeFileSync(file, JSON.stringify(local));
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: dir, LYNCEUS_PORT: String(port), LYNCEUS_PLUGINS: path.join(dir, 'no-plugins'), LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(dir, 'data'),
      LYNCEUS_PROJECTS: projects, LYNCEUS_SESSIONS: path.join(dir, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(dir, 'codex'),
      LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(dir, 'codex-archived'), LYNCEUS_CONFIG_LOCAL: file, LYNCEUS_POLL: '1000',
      LYNCEUS_CLAUDE: path.join(here, 'stub-claude.mjs'), STUB_STATE: path.join(dir, 'state.json'), LYNCEUS_USAGE_DIR: path.join(dir, 'usage'),
      LYNCEUS_PROFILE_CMD: path.join(here, 'stub-profile.mjs'), LYNCEUS_PROFILES: path.join(dir, 'profiles'),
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
  return {
    app, projects, vault, log: () => log,
    get: async (r) => (await fetch(base + r)).json(),
    post: async (r, body) => { const res = await fetch(base + r, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) }); return { status: res.status, json: await res.json() }; },
  };
}
const until = async (fn, ms = 30_000) => { const end = Date.now() + ms; let v; while (!(v = await fn()) && Date.now() < end) await new Promise((r) => setTimeout(r, 200)); return v; };
after(async () => {
  for (const c of servers) if (c.exitCode === null) await new Promise((r) => { c.once('exit', r); c.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function names(s) {
  const made = await s.post('/api/newfeature', { repo: 'app', title: 'Fresh start', problem: 'p', goal: 'g' });
  assert.equal(made.status, 200, JSON.stringify(made.json));
  const feature = made.json.worktree?.branch;
  const started = await s.post('/api/queue', { op: 'start', count: 1, scope: 'app/qp' });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  // The checkout `app` is on main, so the queue moves to a work branch before the item starts.
  const queue = await until(() => { const b = git(s.app, 'branch', '--show-current'); return b !== 'main' && b; });
  assert.ok(queue, `the queue made no work branch: ${s.log()}`);
  return { feature, queue };
}

test('branchPrefix set: the feature branch and the queue branch carry it', async () => {
  const s = await start('with', { branchPrefix: 'dev' });
  const { feature, queue } = await names(s);
  assert.equal(feature, 'dev-fresh-start');
  assert.match(queue, /^dev-queue-\d{12}$/);
  assert.equal((await s.get('/api/settings')).branchPrefix, 'dev');
});

test('a prefix that ends with a dash gets no second one', async () => {
  const s = await start('dash', { branchPrefix: 'dev-' });
  const { feature, queue } = await names(s);
  assert.equal(feature, 'dev-fresh-start');
  assert.match(queue, /^dev-queue-\d{12}$/);
});

test('branchPrefix empty: the branch is the slug, and the queue branch is queue-<stamp>', async () => {
  const s = await start('without', {});
  const { feature, queue } = await names(s);
  assert.equal(feature, 'fresh-start');
  assert.match(queue, /^queue-\d{12}$/);
  assert.equal((await s.get('/api/settings')).branchPrefix, '');
});

test('a profile prefix wins over an empty setting, for the feature branch and the queue branch', async () => {
  const s = await start('profile', {}, { git: { base: 'main', branch_prefix: 'zz' }, checks: { run: [] }, worktree: { link: [], setup: [] } });
  const { feature, queue } = await names(s);
  assert.equal(feature, 'zz-fresh-start');
  assert.match(queue, /^zz-queue-\d{12}$/);
});
