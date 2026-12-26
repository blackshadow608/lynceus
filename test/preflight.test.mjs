import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-preflight-'));
const home = path.join(root, 'home');
const codexHomeDir = path.join(root, 'codex-home');
const bin = path.join(root, 'bin');
for (const d of [home, codexHomeDir, bin]) fs.mkdirSync(d, { recursive: true });
const calls = path.join(root, 'calls.log');

// `name` picks the branch (the file is used as both `claude` and `codex`); `MODE` (read live from
// process.env at spawn time, never cached) switches each call's answer, as test/provider-health.test.mjs does.
const stub = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { MODE, CALLS } = process.env;
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
if (CALLS) fs.appendFileSync(CALLS, name + ' ' + args.join(' ') + '\\n');
function hang() { setTimeout(() => {}, 20000); }
if (args[0] === '--version') {
  if (MODE === 'cli-hang') return hang();
  if (MODE === 'cli-fail') process.exit(1);
  if (MODE === 'unknown-version') { console.log('development build'); return; }
  console.log('9.9.9');
} else if (name === 'claude' && args[0] === 'auth') {
  if (MODE === 'auth-hang') return hang();
  if (MODE === 'bad-json') { console.log('not json'); return; }
  if (MODE === 'unknown-auth') { console.log('{}'); return; }
  console.log(JSON.stringify({ loggedIn: MODE !== 'logout' }));
} else if (name === 'codex' && args[0] === 'login') {
  if (MODE === 'auth-hang') return hang();
  if (MODE === 'unknown-auth') { console.error('Status unavailable'); process.exit(1); }
  console.error(MODE === 'logout' ? 'Not logged in' : 'Logged in using ChatGPT');
} else {
  process.exit(1);
}
`;
fs.writeFileSync(path.join(bin, 'claude'), stub, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'codex'), stub, { mode: 0o755 });

process.env.HOME = home;
process.env.CODEX_HOME = codexHomeDir;
process.env.LYNCEUS_CLAUDE = path.join(bin, 'claude');
process.env.LYNCEUS_CODEX = path.join(bin, 'codex');
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
process.env.CALLS = calls;
delete process.env.MODE;
const { preflightFor } = await import('../src/preflight.mjs');

after(() => fs.rmSync(root, { recursive: true, force: true }));

// The CLI and sign-in rows are cached per provider for 60 s: jump the mocked clock past that window
// before a case that needs a fresh run, so cases do not see another case's cached pass/fail by accident.
mock.timers.enable({ apis: ['Date'] });
after(() => mock.timers.reset());
function fresh() { mock.timers.tick(61_000); }

let dirN = 0;
const freshDir = () => path.join(root, `proj${dirN++}`);
function callCount() { try { return fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } }
function trustClaude(dir, accepted) {
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [dir]: { hasTrustDialogAccepted: accepted } } }));
}
function trustCodex(home_, dir, level) {
  fs.mkdirSync(home_, { recursive: true });
  fs.writeFileSync(path.join(home_, 'config.toml'), `[projects."${dir}"]\ntrust_level = "${level}"\n`);
}

// ---- provider scope -------------------------------------------------------------------------------

test('a provider that is not claude or codex gets no check at all', async () => {
  const before = callCount();
  const r = await preflightFor({ provider: 'some-executor', dir: freshDir() });
  assert.deepEqual(r, { ok: true, blocked: false, checks: [] });
  assert.deepEqual(await preflightFor({ provider: 'constructor', dir: freshDir() }), r);
  assert.equal(callCount(), before, 'no command ran');
});

// ---- CLI row ----------------------------------------------------------------------------------------

test('claude: CLI missing/broken fails, and skips the auth row', async () => {
  fresh(); process.env.MODE = 'cli-fail';
  const dir = freshDir(); trustClaude(dir, true);
  const r = await preflightFor({ provider: 'claude', dir });
  assert.equal(r.blocked, true);
  assert.equal(r.checks[0].status, 'fail');
  assert.equal(r.checks[0].name, 'Claude CLI');
  assert.equal(r.checks[1].status, 'skip');
  assert.match(r.checks[1].fix, /LYNCEUS_CLAUDE/);
});

test('claude: CLI version check times out, warns (never blocks), and skips the auth row', async () => {
  fresh(); process.env.MODE = 'cli-hang';
  const dir = freshDir();
  const r = await preflightFor({ provider: 'claude', dir });
  assert.equal(r.checks[0].status, 'warn');
  assert.equal(r.checks[1].status, 'skip');
});

// ---- sign-in row --------------------------------------------------------------------------------------

for (const [provider, mode, statuses] of [
  ['claude', 'unknown-version', ['warn', 'skip']],
  ['claude', 'unknown-auth', ['pass', 'warn']],
  ['codex', 'unknown-auth', ['pass', 'warn']],
]) {
  test(`${provider}: ${mode} warns and allows launch`, async () => {
    fresh(); process.env.MODE = mode;
    const r = await preflightFor({ provider, dir: freshDir() });
    assert.deepEqual(r.checks.slice(0, 2).map((c) => c.status), statuses);
    assert.equal(r.blocked, false);
  });
}

test('claude: signed out fails', async () => {
  fresh(); process.env.MODE = 'logout';
  const dir = freshDir();
  const r = await preflightFor({ provider: 'claude', dir });
  assert.equal(r.checks[0].status, 'pass');
  assert.equal(r.checks[1].status, 'fail');
  assert.equal(r.checks[1].name, 'Claude auth');
  assert.match(r.checks[1].fix, /claude auth login/);
  assert.equal(r.blocked, true);
});

test('claude: an answer that does not parse as JSON warns, not fails', async () => {
  fresh(); process.env.MODE = 'bad-json';
  const dir = freshDir(); trustClaude(dir, true);
  const r = await preflightFor({ provider: 'claude', dir });
  assert.equal(r.checks[1].status, 'warn');
  assert.equal(r.ok, true, JSON.stringify(r.checks));
});

test('claude: the auth check times out, warns', async () => {
  fresh(); process.env.MODE = 'auth-hang';
  const dir = freshDir();
  const r = await preflightFor({ provider: 'claude', dir });
  assert.equal(r.checks[0].status, 'pass');
  assert.equal(r.checks[1].status, 'warn');
});

test('codex: signed out fails, signed in passes', async () => {
  fresh(); process.env.MODE = 'logout';
  const dir = freshDir();
  const out = await preflightFor({ provider: 'codex', dir });
  assert.equal(out.checks[1].status, 'fail');
  assert.match(out.checks[1].fix, /codex login/);
  fresh(); process.env.MODE = 'ok'; trustCodex(codexHomeDir, dir, 'trusted');
  const in_ = await preflightFor({ provider: 'codex', dir });
  assert.equal(in_.checks[1].status, 'pass');
  assert.equal(in_.ok, true);
});

// ---- folder trust row (Claude: ~/.claude.json) ---------------------------------------------------------

for (const [name, accepted, status] of [['accepted', true, 'pass'], ['declined', false, 'fail']]) {
  test(`claude trust: ${name} folder gives ${status}`, async () => {
    fresh(); process.env.MODE = 'ok';
    const dir = freshDir();
    trustClaude(dir, accepted);
    const r = await preflightFor({ provider: 'claude', dir });
    assert.equal(r.checks[2].status, status);
    assert.equal(r.checks[2].name, 'Claude folder trust');
  });
}

test('claude trust: no ~/.claude.json at all warns (unknown, never blocks)', async () => {
  fresh(); process.env.MODE = 'ok';
  fs.rmSync(path.join(home, '.claude.json'), { force: true });
  const r = await preflightFor({ provider: 'claude', dir: freshDir() });
  assert.equal(r.checks[2].status, 'warn');
  assert.equal(r.ok, true);
});

test('claude trust: a ~/.claude.json with no entry for this folder warns', async () => {
  fresh(); process.env.MODE = 'ok';
  const dir = freshDir();
  trustClaude(path.join(root, 'some-other-folder'), true);
  const r = await preflightFor({ provider: 'claude', dir });
  assert.equal(r.checks[2].status, 'warn');
});

test('claude trust: a ~/.claude.json that is not valid JSON warns', async () => {
  fresh(); process.env.MODE = 'ok';
  fs.writeFileSync(path.join(home, '.claude.json'), '{ not json');
  const r = await preflightFor({ provider: 'claude', dir: freshDir() });
  assert.equal(r.checks[2].status, 'warn');
});

// ---- folder trust row (Codex: config.toml under CODEX_HOME, resolved like src/config.mjs:54) ----------------

test('codex trust: honors CODEX_HOME, not the real ~/.codex', async () => {
  fresh(); process.env.MODE = 'ok';
  const otherHome = path.join(root, 'codex-home-2');
  const dir = freshDir();
  trustCodex(otherHome, dir, 'trusted');
  process.env.CODEX_HOME = otherHome;
  const r = await preflightFor({ provider: 'codex', dir });
  process.env.CODEX_HOME = codexHomeDir;
  assert.equal(r.checks[2].status, 'pass');
  assert.equal(r.checks[2].name, 'Codex folder trust');
});

test('codex trust: a trust_level other than "trusted" fails', async () => {
  fresh(); process.env.MODE = 'ok';
  const dir = freshDir();
  trustCodex(codexHomeDir, dir, 'untrusted');
  const r = await preflightFor({ provider: 'codex', dir });
  assert.equal(r.checks[2].status, 'fail');
  assert.match(r.checks[2].fix, /codex` in this folder/);
});

test('codex trust: no config.toml warns', async () => {
  fresh(); process.env.MODE = 'ok';
  const emptyHome = path.join(root, 'codex-home-empty');
  const dir = freshDir();
  process.env.CODEX_HOME = emptyHome;
  const r = await preflightFor({ provider: 'codex', dir });
  process.env.CODEX_HOME = codexHomeDir;
  assert.equal(r.checks[2].status, 'warn');
});

test('codex trust: config.toml with no section for this folder warns', async () => {
  fresh(); process.env.MODE = 'ok';
  const dir = freshDir();
  trustCodex(codexHomeDir, path.join(root, 'yet-another-folder'), 'trusted');
  const r = await preflightFor({ provider: 'codex', dir });
  assert.equal(r.checks[2].status, 'warn');
});

// ---- caching: the CLI and sign-in rows for 60 s; the trust row is read fresh every call --------------------

test('overlapping checks share CLI and sign-in but read each folder independently', async () => {
  fresh(); process.env.MODE = 'ok';
  const dirs = [freshDir(), freshDir()];
  trustClaude(dirs[0], false);
  const before = callCount();
  const results = await Promise.all(dirs.map((dir) => preflightFor({ provider: 'claude', dir })));
  assert.deepEqual(results.map((r) => r.blocked), [true, false]);
  assert.equal(callCount() - before, 2);
});

test('the CLI and sign-in rows are cached for 60 s; the trust row is always fresh', async () => {
  fresh(); process.env.MODE = 'ok';
  const dir = freshDir();
  trustClaude(dir, false);
  const first = await preflightFor({ provider: 'claude', dir });
  assert.equal(first.checks[2].status, 'fail');
  const afterFirst = callCount();
  // Same 60 s window, trust now accepted: the cached CLI/auth rows return with no new call, the trust row changes.
  trustClaude(dir, true);
  process.env.MODE = 'cli-fail'; // would fail the CLI row if it ran again
  const second = await preflightFor({ provider: 'claude', dir });
  assert.equal(callCount(), afterFirst, 'the cached rows ran no command');
  assert.equal(second.checks[0].status, 'pass', 'the CLI row is still the cached pass');
  assert.equal(second.checks[2].status, 'pass', 'the trust row was read again');
});

// ---- POST /api/preflight --------------------------------------------------------------------------------

const vault = path.join(root, 'vault', 'Tasks');
fs.mkdirSync(vault, { recursive: true });
fs.writeFileSync(path.join(vault, 'Inbox.md'), '# Inbox\n');
fs.mkdirSync(path.join(vault, '..', 'Workflow'), { recursive: true });
fs.writeFileSync(path.join(vault, '..', 'Workflow', 'README.md'), '# Workflow\n');
const projects = path.join(root, 'projects');
fs.mkdirSync(projects, { recursive: true });

const servers = [];
async function startServer(mode = 'ok') {
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, MODE: mode, HOME: home, CODEX_HOME: codexHomeDir, LYNCEUS_PORT: String(port),
      LYNCEUS_PLUGIN_STAGING: path.join(root, 'staging'), LYNCEUS_PLUGIN_MANAGED: path.join(root, 'managed'),
      LYNCEUS_USAGE_DIR: path.join(root, 'usage'),
      LYNCEUS_VAULT: path.dirname(vault), LYNCEUS_DATA: path.join(root, `data-${port}`),
      LYNCEUS_PLUGINS: path.join(root, 'no-plugins'), LYNCEUS_PROJECTS: projects,
      LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(codexHomeDir, 'sessions'),
      LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(codexHomeDir, 'archived_sessions'),
      LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'), LYNCEUS_POLL: '1000',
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
    base,
    post: (r, body) => fetch(base + r, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) }),
  };
}
after(async () => {
  for (const c of servers) if (c.exitCode === null) await new Promise((r) => { c.once('exit', r); c.kill(); });
});

test('POST /api/preflight refuses a provider this install does not offer', async () => {
  const s = await startServer();
  const res = await s.post('/api/preflight', { provider: 'bogus', dir: projects });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Unknown agent/);
});

test('POST /api/preflight refuses a folder outside the home and projects folders', async () => {
  const s = await startServer();
  const res = await s.post('/api/preflight', { provider: 'claude', dir: '/etc' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /folder does not exist/);
});

test('POST /api/preflight refuses a folder that does not exist', async () => {
  const s = await startServer();
  const res = await s.post('/api/preflight', { provider: 'claude', dir: path.join(projects, 'nowhere') });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /folder does not exist/);
});

test('POST /api/preflight answers the same shape as preflightFor, for a real folder', async () => {
  const s = await startServer();
  const dir = path.join(projects, 'green');
  fs.mkdirSync(dir, { recursive: true });
  const res = await s.post('/api/preflight', { provider: 'claude', dir });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(typeof body.ok, 'boolean');
  assert.equal(typeof body.blocked, 'boolean');
  assert.equal(body.checks.length, 3);
});

// ---- launch() refuses a confirmed error, and lets a warning through (POST /api/start) -----------------------

test('POST /api/start is blocked with the readiness message when a row fails, and no session starts', async () => {
  const s = await startServer('cli-fail');
  const dir = path.join(projects, 'blocked'); fs.mkdirSync(dir, { recursive: true });
  const res = await s.post('/api/start', { provider: 'claude', cwd: dir, prompt: 'hello' });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(body.error, /Claude is not ready in this folder/);
  assert.deepEqual(fs.existsSync(path.join(root, 'sessions')) ? fs.readdirSync(path.join(root, 'sessions')) : [], []);
});

test('dryRun runs no readiness check at all, even with a broken CLI', async () => {
  const s = await startServer('cli-fail');
  const dir = path.join(projects, 'dry'); fs.mkdirSync(dir, { recursive: true });
  const res = await s.post('/api/start', { provider: 'claude', cwd: dir, prompt: 'hello', dryRun: true });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.dryRun, true);
});

// ---- a fail row pauses a queue run with the readiness message, not a wasted item by item burn-down ----------

test('a fail row pauses a queue run instead of starting a session', async (t) => {
  const qroot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-preflight-queue-')));
  t.after(() => fs.rmSync(qroot, { recursive: true, force: true }));
  const app = path.join(qroot, 'projects', 'app');
  const vault2 = path.join(qroot, 'vault');
  for (const d of [app, path.join(vault2, 'Plans/app/pf/issues')]) fs.mkdirSync(d, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: app, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('checkout', '-qb', 'work');
  fs.writeFileSync(path.join(vault2, 'Plans/app/pf.md'), '# PF\n\n**Kind:** feature\n**Stage:** Build\n**Approach:** test it\n\n## Decisions\n\n## Tasks\n');
  fs.writeFileSync(path.join(vault2, 'Plans/app/pf/issues/01.md'), '# 01 — First\n\n**Status:** ready-for-agent\n**Model:** haiku\n**Effort:** low\n\n## What to build\n\nFixture.\n');
  const scope = 'app/pf';
  const runner = `
    import { queueOp, runSummary } from './src/queue.mjs';
    await queueOp({ scope: ${JSON.stringify(scope)}, op: 'start', count: 1 });
  `;
  const env = {
    ...process.env, HOME: home, CODEX_HOME: codexHomeDir,
    LYNCEUS_CONFIG_LOCAL: path.join(qroot, 'none.json'),
    LYNCEUS_PLUGIN_STAGING: path.join(qroot, 'staging'), LYNCEUS_PLUGIN_MANAGED: path.join(qroot, 'managed'),
    LYNCEUS_VAULT: vault2, LYNCEUS_PROJECTS: path.join(qroot, 'projects'), LYNCEUS_DATA: path.join(qroot, 'data'),
    LYNCEUS_PLUGINS: path.join(qroot, 'no-plugins'), LYNCEUS_SESSIONS: path.join(qroot, 'sessions'),
    LYNCEUS_CODEX_SESSIONS: path.join(qroot, 'codex/sessions'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(qroot, 'codex/archived_sessions'),
    LYNCEUS_USAGE_DIR: path.join(qroot, 'usage'),
    LYNCEUS_CLAUDE: path.join(bin, 'claude'), MODE: 'cli-fail',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  };
  execFileSync(process.execPath, ['--input-type=module', '-e', runner], { cwd: path.resolve(here, '..'), env, timeout: 30_000 });
  const saved = JSON.parse(fs.readFileSync(path.join(qroot, 'data', 'queue.json'), 'utf8'));
  const run = saved.runs.find((r) => r.scope === scope);
  assert.equal(run.status, 'paused');
  assert.match(run.reason, /Claude is not ready in this folder/);
  assert.equal(run.current, null, 'no session was started for the item');
});
