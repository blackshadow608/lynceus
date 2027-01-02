import { test, mock, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-preflight-')));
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
if (process.env.HOLD_LOGIN && (args[0] === 'auth' || args[0] === 'login')) {
  const gate = process.env.HOLD_LOGIN;
  fs.writeFileSync(gate, 'waiting');
  const timer = setInterval(() => {
    if (!fs.existsSync(gate)) {
      clearInterval(timer);
      if (name === 'claude') console.log(JSON.stringify({ loggedIn: MODE !== 'logout' }));
      else console.error(MODE === 'logout' ? 'Not logged in' : 'Logged in using ChatGPT');
    }
  }, 10);
  return;
}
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
} else if (name === 'claude' && args[0] === '--bg') {
  console.log('backgrounded · abcdef12 · fixture');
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

after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

// The CLI and sign-in rows are cached per provider and executable for 60 s: jump past that window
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

test('Codex trust requires a complete quoted project header and value, allowing comments', async () => {
  fresh(); process.env.MODE = 'ok';
  const dir = freshDir();
  const header = '[projects."' + dir + '"]';
  for (const [section, level, status] of [
    [header + ' # folder', '"untrusted"', 'fail'],
    [header, "'untrusted' # refused", 'fail'],
    ["[projects.'" + dir + "'] # folder", "'trusted'", 'pass'],
    [header + ' junk', '"untrusted"', 'warn'],
    [header, '"trusted" trailing', 'warn'],
    [header, '"untrusted" trailing', 'warn'],
    [header, "'untrusted\"", 'warn'],
  ]) {
    fs.writeFileSync(path.join(codexHomeDir, 'config.toml'), section + '\ntrust_level = ' + level + '\n');
    const r = await preflightFor({ provider: 'codex', dir });
    assert.equal(r.checks[2].status, status, section + ' ' + level);
    assert.equal(r.blocked, status === 'fail');
  }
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
fs.mkdirSync(path.join(projects, 'server'), { recursive: true });

const servers = [];
async function startServer(mode = 'ok', env = {}) {
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.join(projects, 'server'),
    env: {
      ...process.env, MODE: mode, HOME: home, CODEX_HOME: codexHomeDir, LYNCEUS_PORT: String(port),
      LYNCEUS_PLUGIN_STAGING: path.join(root, 'staging'), LYNCEUS_PLUGIN_MANAGED: path.join(root, 'managed'),
      LYNCEUS_USAGE_DIR: path.join(root, 'usage'),
      LYNCEUS_VAULT: path.dirname(vault), LYNCEUS_DATA: path.join(root, `data-${port}`),
      LYNCEUS_PLUGINS: path.join(root, 'no-plugins'), LYNCEUS_PROJECTS: projects,
      LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(codexHomeDir, 'sessions'),
      LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(codexHomeDir, 'archived_sessions'),
      LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'), LYNCEUS_POLL: '1000', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.push(child);
  let log = '';
  child.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 20_000).unref();
  });
  child.removeAllListeners('exit');
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    post: (r, body) => fetch(base + r, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) }),
  };
}
// Stop each test's servers before removing the shared files they watch.
afterEach(async () => {
  await Promise.all(servers.splice(0).map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise(resolve => {
      child.once('exit', resolve);
      child.kill();
    });
  }));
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

test('preflight and start reject an escaping link and enforce declined trust through an alias', async () => {
  const s = await startServer();
  const outside = path.join(projects, 'escape'), alias = path.join(projects, 'alias');
  const actual = path.join(projects, 'actual');
  fs.mkdirSync(actual);
  fs.symlinkSync(bin, outside);
  fs.symlinkSync(actual, alias);
  trustCodex(codexHomeDir, fs.realpathSync(actual), 'untrusted');
  trustClaude(actual, false);
  for (const provider of ['codex', 'claude']) {
    const preview = (dir) => s.post('/api/preflight', { provider, dir });
    const start = (cwd) => s.post('/api/start', { provider, cwd, prompt: 'alias' });
    for (const route of [preview, start]) {
      const res = await route(outside);
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /folder does not exist/);
    }
    assert.equal((await (await preview(alias)).json()).blocked, true);
    const res = await start(alias);
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /folder trust/);
  }
});

test('missing executable blocks start and skips sign-in', async () => {
  const s = await startServer('ok', { LYNCEUS_CLAUDE: path.join(bin, 'missing') });
  const dir = path.join(projects, 'missing-cli');
  fs.mkdirSync(dir);
  const preview = await (await s.post('/api/preflight', { provider: 'claude', dir })).json();
  assert.deepEqual(preview.checks.slice(0, 2).map(c => c.status), ['fail', 'skip']);
  const res = await s.post('/api/start', { provider: 'claude', cwd: dir, prompt: 'hello' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Claude CLI/);
});

for (const [provider, bare] of [['codex', false], ['claude', false], ['claude', true]]) {
  test((bare ? 'PATH ' : 'relative ') + provider + ' executable is checked and launched in its own folder', async () => {
    const file = (bare ? 'bare-' : 'fixture-') + provider;
    const dir = path.join(projects, file), missing = dir + '-missing';
    fs.mkdirSync(dir);
    fs.mkdirSync(missing);
    fs.symlinkSync(path.join(here, 'stub-' + provider + '.mjs'), path.join(dir, file));
    const s = await startServer('ok', {
      ['LYNCEUS_' + provider.toUpperCase()]: bare ? file : './' + file, PATH: '.:' + process.env.PATH,
      STUB_STATE: path.join(root, file + '.json'),
      LYNCEUS_SESSIONS: path.join(root, file + '-sessions'),
    });
    const preview = async dir => (await s.post('/api/preflight', { provider, dir })).json();
    const start = cwd => s.post('/api/start', { provider, cwd, prompt: 'relative', key: 'test', item: file,
      model: provider === 'codex' ? 'gpt-6.2-sol' : 'haiku' });
    assert.deepEqual((await preview(dir)).checks.slice(0, 2).map(c => c.status), ['pass', 'pass']);
    assert.deepEqual((await preview(missing)).checks.slice(0, 2).map(c => c.status), ['fail', 'skip']);
    const alias = dir + '-alias';
    fs.symlinkSync(dir, alias);
    assert.equal((await preview(alias)).blocked, false);
    fs.unlinkSync(alias);
    fs.symlinkSync(missing, alias);
    assert.equal((await preview(alias)).blocked, true);
    const refused = await start(missing);
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /CLI/);
    const res = await start(dir);
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.cwd, dir);
    assert.ok(body.sessionId);
    if (provider === 'codex') assert.ok(body.turnId);
  });
}

test('a declined folder cannot supply a relative readiness command', async () => {
  const dir = path.join(projects, 'declined-cli'), log = path.join(root, 'declined.log');
  fs.mkdirSync(dir);
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(dir, 'codex'), stub, { mode: 0o755 });
  trustCodex(codexHomeDir, dir, 'untrusted');
  const s = await startServer('ok', { LYNCEUS_CODEX: './codex', CALLS: log });
  const preview = await (await s.post('/api/preflight', { provider: 'codex', dir })).json();
  assert.deepEqual(preview.checks.map(c => c.status), ['skip', 'skip', 'fail']);
  const start = await s.post('/api/start', { provider: 'codex', cwd: dir, prompt: 'declined' });
  assert.equal(start.status, 400);
  assert.match((await start.json()).error, /Codex folder trust/);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /^codex /m);
});

test('POST /api/start dispatches exactly once on a warning', async () => {
  const log = path.join(root, 'warning.log');
  const s = await startServer('unknown-auth', { CALLS: log });
  const dir = path.join(projects, 'warning');
  fs.mkdirSync(dir);
  const preview = await (await s.post('/api/preflight', { provider: 'claude', dir })).json();
  assert.equal(preview.checks[1].status, 'warn');
  const res = await s.post('/api/start', { provider: 'claude', cwd: dir, key: 'queue', item: 'fixture', prompt: 'warn-only' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).sessionId, 'abcdef12');
  assert.equal(fs.readFileSync(log, 'utf8').match(/^claude --bg /gm)?.length, 1);
});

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

function queueFixture(t, mode, duringLogin) {
  const qroot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-preflight-queue-')));
  t.after(() => fs.rmSync(qroot, { recursive: true, force: true }));
  const app = path.join(qroot, 'projects', 'app');
  const vault2 = path.join(qroot, 'vault');
  for (const d of [app, path.join(vault2, 'Plans/app/pf/issues')]) fs.mkdirSync(d, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: app, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  if (mode === 'cli-fail' || duringLogin === 'writer-work') git('checkout', '-qb', 'work');
  const branch = git('branch', '--show-current');
  const refs = git('show-ref');
  fs.writeFileSync(path.join(vault2, 'Plans/app/pf.md'), '# PF\n\n**Kind:** feature\n**Stage:** Build\n**Approach:** test it\n\n## Decisions\n\n## Tasks\n');
  const settings = mode === 'cli-fail' || ['cancel', 'switch'].includes(duringLogin) ? '**Model:** haiku\n**Effort:** low' : '**Provider:** codex';
  fs.writeFileSync(path.join(vault2, 'Plans/app/pf/issues/01.md'), `# 01 — First\n\n**Status:** ready-for-agent\n${settings}\n\n## What to build\n\nFixture.\n`);
  const scope = 'app/pf';
  const runner = `
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import { setTimeout as delay } from 'node:timers/promises';
    import { queueOp, queueBusy } from './src/queue.mjs';
    await queueOp({ scope: ${JSON.stringify(scope)}, op: 'start', count: 1 });
    if (process.env.HOLD_LOGIN) {
      while (!fs.existsSync(process.env.HOLD_LOGIN)) await delay(10);
      const edit = process.env.EDIT;
      if (edit === 'stop') await queueOp({ scope: 'app/pf', op: 'stop' });
      else if (edit.startsWith('writer-')) {
        execFileSync(process.env.LYNCEUS_CLAUDE, ['stub-session', '--name', 'other writer', '--cwd', process.env.LYNCEUS_PROJECTS + '/app']);
      } else {
        const file = process.env.LYNCEUS_VAULT + '/Plans/app/pf/issues/01.md';
        const text = fs.readFileSync(file, 'utf8');
        fs.writeFileSync(file, edit === 'cancel' ? text.replace('ready-for-agent', 'cancelled')
          : text.replace('**Model:** haiku', '**Provider:** codex'));
      }
      fs.unlinkSync(process.env.HOLD_LOGIN);
    }
    while (queueBusy()) await delay(10);
  `;
  const env = {
    ...process.env, HOME: home, CODEX_HOME: codexHomeDir,
    LYNCEUS_CONFIG_LOCAL: path.join(qroot, 'none.json'),
    LYNCEUS_PLUGIN_STAGING: path.join(qroot, 'staging'), LYNCEUS_PLUGIN_MANAGED: path.join(qroot, 'managed'),
    LYNCEUS_VAULT: vault2, LYNCEUS_PROJECTS: path.join(qroot, 'projects'), LYNCEUS_DATA: path.join(qroot, 'data'),
    LYNCEUS_PLUGINS: path.join(qroot, 'no-plugins'), LYNCEUS_SESSIONS: path.join(qroot, 'sessions'),
    LYNCEUS_CODEX_SESSIONS: path.join(qroot, 'codex/sessions'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(qroot, 'codex/archived_sessions'),
    LYNCEUS_USAGE_DIR: path.join(qroot, 'usage'),
    LYNCEUS_CLAUDE: duringLogin?.startsWith('writer-') ? path.join(here, 'stub-claude.mjs') : path.join(bin, 'claude'),
    STUB_STATE: path.join(qroot, 'state.json'), MODE: mode, CALLS: path.join(qroot, 'calls'),
    ...(duringLogin && { EDIT: duringLogin, HOLD_LOGIN: path.join(qroot, 'login') }),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  };
  execFileSync(process.execPath, ['--input-type=module', '-e', runner], { cwd: path.resolve(here, '..'), env, timeout: 30_000 });
  const saved = JSON.parse(fs.readFileSync(path.join(qroot, 'data', 'queue.json'), 'utf8'));
  const run = saved.runs.find((r) => r.scope === scope);
  assert.doesNotMatch(fs.readFileSync(env.CALLS, 'utf8'), /^codex app-server|^claude --bg/m);
  assert.equal(run.current, null);
  assert.equal(git('branch', '--show-current'), branch);
  assert.equal(git('show-ref'), refs);
  return run;
}

test('a failed Claude CLI pauses a queue on its existing work branch', (t) => {
  const run = queueFixture(t, 'cli-fail');
  assert.equal(run.status, 'paused');
  assert.match(run.reason, /Claude is not ready in this folder/);
});

test('logged-out Codex pauses before the first queue branch or session', (t) => {
  const run = queueFixture(t, 'logout');
  assert.equal(run.status, 'paused');
  assert.match(run.reason, /Codex is not ready in this folder: Codex auth/);
});

for (const mode of ['ok', 'logout']) {
  test('Stop during login leaves the queue idle with zero launches: ' + mode, (t) => {
    const run = queueFixture(t, mode, 'stop');
    assert.equal(run.status, 'idle');
    assert.match(run.reason, /Queue stopped by you/);
  });
}

for (const branch of ['main', 'work']) {
  test('a writer arriving during Codex login makes the queue wait on ' + branch, (t) => {
    const run = queueFixture(t, 'ok', 'writer-' + branch);
    assert.equal(run.status, 'running');
    assert.match(run.waiting, /another session.*other writer/);
    assert.equal(run.left, 1);
  });
}

for (const edit of ['cancel', 'switch']) {
  test('queued ticket changes during sign-in pause before creating a branch: ' + edit, (t) => {
    const run = queueFixture(t, 'ok', edit);
    assert.equal(run.status, 'paused');
    assert.match(run.reason, /ticket.*changed/i);
  });
}

test('missing and blank folders cannot default to the server checkout on either route', async () => {
  // Put the server under an allowed root so a fallback to cwd would pass the boundary check.
  const s = await startServer();
  for (const dir of [undefined, null, '', '   ', []]) {
    const preview = await s.post('/api/preflight', { provider: 'claude', dir });
    const start = await s.post('/api/start', { provider: 'claude', cwd: dir, key: 'queue', item: 'blank', prompt: 'blank' });
    for (const res of [preview, start]) {
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /choose a folder/i);
    }
  }
});

test('a first worktree assigned during readiness prevents dispatch in the old checkout', async () => {
  const gate = path.join(root, 'pending'), log = path.join(root, 'assignment.log');
  const cwd = path.join(projects, 'app'), tree = cwd + '-new';
  for (const dir of [cwd, tree]) fs.mkdirSync(dir, { recursive: true });
  const file = path.join(vault, '../Plans/app/new.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '# New\n\n**Kind:** feature\n');
  const s = await startServer('ok', { HOLD_LOGIN: gate, CALLS: log });
  const start = s.post('/api/start', { key: 'app/new', provider: 'claude', cwd, prompt: 'assignment' });
  for (let n = 0; n < 300 && !fs.existsSync(gate); n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(gate));
  fs.appendFileSync(file, '\n## Worktrees\n\n- app: ' + tree + ' — branch new\n');
  fs.unlinkSync(gate);
  const response = await start;
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /works in its worktree/);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /^claude --bg/m);
});

test('quoted Codex trust keys and project tables block readiness and start on a refusal', async () => {
  const s = await startServer();
  const dir = path.join(projects, 'quoted');
  fs.mkdirSync(dir);
  for (const [table, key] of [
    ['projects', '"trust_level"'], ['projects', "'trust_level'"],
    ['"projects"', 'trust_level'], ["'projects'", 'trust_level'],
  ]) {
    fs.writeFileSync(path.join(codexHomeDir, 'config.toml'), '[' + table + '."' + dir + '"]\n' + key + ' = "untrusted" # declined\n');
    const preview = await (await s.post('/api/preflight', { provider: 'codex', dir })).json();
    assert.equal(preview.blocked, true);
    assert.equal(preview.checks[2].status, 'fail');
    const start = await s.post('/api/start', { provider: 'codex', cwd: dir, prompt: 'quoted' });
    assert.equal(start.status, 400);
    assert.match((await start.json()).error, /Codex folder trust/);
  }
});

test('multiline TOML examples cannot set or override Codex trust', async () => {
  fresh(); process.env.MODE = 'ok';
  const dir = freshDir(), header = '[projects."' + dir + '"]';
  for (const q of ['"""', "'''"]) {
    const example = 'developer_instructions = ' + q + '\n' + header + '\ntrust_level = "untrusted"\n' + q;
    for (const [text, expected] of [
      [example, 'warn'],
      [example + '\n' + header + '\ntrust_level = "trusted"', 'pass'],
      [header + '\nexample = ' + q + '\ntrust_level = "trusted"\n' + q, 'warn'],
      [header + '\nexample = ' + q + '\n[other]\n' + q + '\ntrust_level = "untrusted"', 'fail'],
      ['# ' + q + '\nother = ' + JSON.stringify(q) + '\n' + header + '\ntrust_level = "untrusted"', 'fail'],
    ]) {
      fs.writeFileSync(path.join(codexHomeDir, 'config.toml'), text);
      assert.equal((await preflightFor({ provider: 'codex', dir })).checks[2].status, expected, text);
    }
  }
});

// Record every invocation, including catalog requests that never create a turn.
function localCodex(name, subdir = '') {
  const dir = path.join(projects, name), log = path.join(root, name + '.log');
  const folder = path.join(dir, subdir), file = path.join(folder, 'fixture-cli');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(log, '');
  fs.writeFileSync(file, `#!/bin/sh
echo "$*" >> "${log}"
exec "${process.execPath}" "${here}/stub-codex.mjs" "$@"
`, { mode: 0o755 });
  return { dir, file, invocations: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) };
}

async function refusedCodex(s, dir) {
  const answer = await (await s.post('/api/preflight', { provider: 'codex', dir })).json();
  const start = await s.post('/api/start', { provider: 'codex', cwd: dir, prompt: 'declined', model: 'gpt-6.2-sol' });
  assert.deepEqual(answer.checks.map(c => c.status), ['skip', 'skip', 'fail']);
  assert.equal(start.status, 400);
  assert.match((await start.json()).error, /Codex folder trust/);
}

test('Codex decodes TOML strings, dotted keys and inline tables before any local probe', async () => {
  const { dir, invocations } = localCodex('decoded');
  const s = await startServer('ok', { LYNCEUS_CODEX: './fixture-cli' });
  const entry = 'projects."' + dir + '"';
  for (const text of [
    '[' + entry + ']\ntrust_level = """untrusted"""',
    '[' + entry + ']\ntrust_level = "un\\u0074rusted"',
    '[' + entry + "]\ntrust_level = '''\nuntrusted'''",
    '[' + entry + ']\ntrust_level = """un\\\n  trusted"""',
    '"proje\\u0063ts"."' + dir + '"."trust_\\U0000006cevel" = "untrusted"',
    'projects = { "' + dir + '" = { trust_level = "untrusted" } }',
    '[projects]\n"' + dir + '" = { trust_level = "untrusted" }',
  ]) {
    fs.writeFileSync(path.join(codexHomeDir, 'config.toml'), text);
    await refusedCodex(s, dir);
    assert.deepEqual(invocations(), [], text);
  }
  fs.writeFileSync(path.join(codexHomeDir, 'config.toml'), entry + '.trust_level = """tr\\u0075sted"""');
  const answer = await (await s.post('/api/preflight', { provider: 'codex', dir })).json();
  assert.deepEqual(answer.checks.map(c => c.status), ['pass', 'pass', 'pass']);
});

test('Codex trust warns for invalid documents, non-string levels and unavailable Python', async () => {
  const dir = path.join(projects, 'invalid-toml');
  fs.mkdirSync(dir);
  const header = '[projects."' + dir + '"]\ntrust_level = ';
  const s = await startServer();
  const check = async server => (await (await server.post('/api/preflight', { provider: 'codex', dir })).json()).checks[2];
  for (const value of ['true', '"trusted"\n[broken', '"trusted"\ntrust_level = "trusted"']) {
    fs.writeFileSync(path.join(codexHomeDir, 'config.toml'), header + value);
    assert.equal((await check(s)).status, 'warn', value);
  }
  const settings = path.join(root, 'missing-python.json');
  fs.writeFileSync(settings, JSON.stringify({ profile: { python: path.join(root, 'absent') } }));
  trustCodex(codexHomeDir, dir, 'trusted');
  assert.equal((await check(await startServer('ok', { LYNCEUS_CONFIG_LOCAL: settings }))).status, 'warn');
});

test('Codex dry runs with model or effort never invoke the local catalog', async () => {
  const { dir, invocations } = localCodex('dry-model');
  trustCodex(codexHomeDir, dir, 'untrusted');
  const s = await startServer('ok', { LYNCEUS_CODEX: './fixture-cli' });
  for (const [options, args] of [
    [{ model: 'gpt-6.2-sol' }, ['--model', 'gpt-6.2-sol']],
    [{ effort: 'low' }, ['-c', 'model_reasoning_effort="low"']],
    [{ model: 'offline', effort: 'high' }, ['--model', 'offline', '-c', 'model_reasoning_effort="high"']],
  ]) {
    const res = await s.post('/api/start', { provider: 'codex', cwd: dir, prompt: 'preview', dryRun: true, ...options });
    assert.deepEqual(invocations(), []);
    assert.deepEqual(await res.json(), { dryRun: true, command: 'codex', cwd: dir, args: [...args, '--', 'preview'] });
  }
});

test('bare Codex on relative PATH uses the launch folder for probes, catalog, cache and turn', async () => {
  const { dir, invocations } = localCodex('path-cli', 'bin');
  const missing = dir + '-missing';
  fs.mkdirSync(missing);
  const s = await startServer('ok', { LYNCEUS_CODEX: 'fixture-cli', PATH: './bin:' + process.env.PATH });
  const preview = async dir => (await s.post('/api/preflight', { provider: 'codex', dir })).json();
  const start = cwd => s.post('/api/start', { provider: 'codex', cwd, model: 'gpt-6.2-sol', prompt: 'path', key: 'test', item: 'path' });
  assert.deepEqual((await preview(dir)).checks.slice(0, 2).map(c => c.status), ['pass', 'pass']);
  assert.deepEqual((await preview(missing)).checks.slice(0, 2).map(c => c.status), ['fail', 'skip']);
  assert.equal((await start(missing)).status, 400);
  const launched = await start(dir);
  assert.ok((await launched.json()).turnId);
  assert.deepEqual(invocations(), ['--version', 'login status', 'app-server --listen stdio://', 'app-server --listen stdio://']);
  trustCodex(codexHomeDir, dir, 'untrusted');
  await refusedCodex(s, dir);
  assert.equal(invocations().length, 4);
});

test('declined checkout cannot supply Python or a provider through PATH or an absolute link', async () => {
  const { dir, file, invocations } = localCodex('path-refused');
  const link = path.join(bin, 'linked-cli');
  fs.symlinkSync(file, link);
  for (const python of ['python3.14', 'python3.13', 'python3.12', 'python3.11', 'python3']) fs.symlinkSync(file, path.join(dir, python));
  trustCodex(codexHomeDir, dir, 'untrusted');
  for (const [command, prefix] of [['fixture-cli', ''], ['fixture-cli', dir], [link, '.'], [file, './bin']]) {
    // Use the settings key so the test server skips its unrelated startup account read.
    const settings = path.join(root, 'local-codex.json');
    fs.writeFileSync(settings, JSON.stringify({ codexBin: command }));
    const s = await startServer('ok', {
      LYNCEUS_CONFIG_LOCAL: settings, LYNCEUS_CODEX: '', PATH: prefix + ':' + process.env.PATH,
      // Startup warms profiles independently of readiness. Only the trust reader should look for Python here.
      LYNCEUS_PROFILE_CMD: path.join(here, 'stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
    });
    await refusedCodex(s, dir);
    assert.deepEqual(invocations(), []);
  }
});

test('two bare commands cannot share a model catalog, including after replacement', async () => {
  const a = localCodex('catalog-a'), b = localCodex('catalog-b');
  const disableCatalog = file => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('exec ', 'export STUB_CODEX_MODEL_FAIL=1\nexec '));
  disableCatalog(b.file);
  const s = await startServer('ok', { LYNCEUS_CODEX: 'fixture-cli', PATH: ':' + process.env.PATH });
  const start = cwd => s.post('/api/start', { provider: 'codex', cwd, model: 'gpt-6.2-sol', prompt: 'catalog', key: 'test', item: cwd });
  assert.equal((await start(a.dir)).status, 200);
  const failed = await start(b.dir);
  assert.equal(failed.status, 400);
  assert.match((await failed.json()).error, /Model list unavailable/);
  assert.deepEqual(b.invocations(), ['--version', 'login status', 'app-server --listen stdio://']);
  // A new CLI at the same path must not inherit either cache.
  fs.renameSync(b.file, a.file);
  assert.equal((await start(a.dir + '/.')).status, 400);
  assert.deepEqual(b.invocations().slice(3), ['--version', 'login status', 'app-server --listen stdio://']);
});

test('a provider replaced during model lookup cannot dispatch the turn', async () => {
  const a = localCodex('changing-cli'), b = localCodex('replacement');
  const script = fs.readFileSync(a.file, 'utf8');
  fs.writeFileSync(a.file, script.replace('exec ', `if [ "$1" = app-server ]; then /bin/mv "${b.file}" "${a.file}"; fi\nexec `));
  const s = await startServer('ok', { LYNCEUS_CODEX: 'fixture-cli', PATH: '.:' + process.env.PATH });
  const start = await s.post('/api/start', { provider: 'codex', cwd: a.dir, prompt: 'replace', effort: 'low', key: 'test', item: 'replace' });
  assert.equal(start.status, 400);
  assert.match((await start.json()).error, /executable changed/);
  assert.deepEqual(b.invocations(), []);
});

test('a broken or checkout-local parser cannot establish trust or run a local probe', async () => {
  const { dir, file, invocations } = localCodex('no-parser');
  // Force startup profile warming even when running this case on its own.
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const server = await startServer('ok', { LYNCEUS_CODEX: './fixture-cli' });
  for (const invalid of ['false', '"trusted"\n[broken']) {
    fs.writeFileSync(path.join(codexHomeDir, 'config.toml'), '[projects."' + dir + '"]\ntrust_level = ' + invalid);
    const answer = await (await server.post('/api/preflight', { provider: 'codex', dir })).json();
    assert.deepEqual(answer.checks.map(c => c.status), ['skip', 'skip', 'warn']);
    assert.deepEqual(invocations(), []);
  }
  trustCodex(codexHomeDir, dir, 'trusted');
  for (const python of [path.join(root, 'absent'), file]) {
    const settings = path.join(root, 'unsafe-python.json');
    fs.writeFileSync(settings, JSON.stringify({ profile: { python } }));
    const s = await startServer('ok', { LYNCEUS_CODEX: './fixture-cli', LYNCEUS_CONFIG_LOCAL: settings });
    // Also await the startup operation directly. The server may finish
    // readiness before it has even started probing the profile interpreter.
    execFileSync(process.execPath, ['--input-type=module', '-e',
      'import { warmProfiles } from "./src/profile.mjs"; await warmProfiles([process.argv[1]])', dir],
    { cwd: path.resolve(here, '..'), env: { ...process.env, LYNCEUS_CONFIG_LOCAL: settings,
      LYNCEUS_PROJECTS: projects, LYNCEUS_PROFILE_CMD: '' } });
    const answer = await (await s.post('/api/preflight', { provider: 'codex', dir })).json();
    assert.deepEqual(answer.checks.map(c => c.status), ['skip', 'skip', 'warn']);
    assert.equal(answer.blocked, false);
    assert.deepEqual(invocations(), []);
  }
});

test('a provider replaced by its version probe cannot receive login', async () => {
  const a = localCodex('version-change'), b = localCodex('after-version');
  const script = fs.readFileSync(a.file, 'utf8');
  fs.writeFileSync(a.file, script.replace('exec ', `/bin/mv "${b.file}" "${a.file}"\nexec `));
  const s = await startServer('ok', { LYNCEUS_CODEX: './fixture-cli' });
  const result = await (await s.post('/api/preflight', { provider: 'codex', dir: a.dir })).json();
  assert.deepEqual(result.checks.slice(0, 2).map(c => c.status), ['fail', 'skip']);
  assert.deepEqual(a.invocations(), ['--version']);
  assert.deepEqual(b.invocations(), []);
});

for (const [hold, forbidden] of [['model/list', 'account/read'], ['account/read', 'thread/start'], ['thread/start', 'turn/start']]) {
  test(`a new trust refusal during ${hold} prevents ${forbidden}`, async () => {
    const { dir, invocations } = localCodex('revoke-' + hold.split('/')[0]);
    const trace = path.join(dir, 'requests');
    fs.writeFileSync(trace, '');
    fs.writeFileSync(trace + '.hold', '');
    const methods = () => fs.readFileSync(trace, 'utf8').split('\n');
    trustCodex(codexHomeDir, dir, 'trusted');
    const s = await startServer('ok', { LYNCEUS_CODEX: './fixture-cli', STUB_CODEX_TRACE: trace, STUB_CODEX_HOLD: hold });
    const body = { provider: 'codex', cwd: dir, prompt: 'revoke', model: 'gpt-6.2-sol', key: 'test', item: hold };
    const pending = s.post('/api/start', body);
    try {
      for (let i = 0; i < 500 && !methods().includes(hold); i++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(methods().includes(hold));
      trustCodex(codexHomeDir, dir, 'untrusted');
      const check = await (await s.post('/api/preflight', { provider: 'codex', dir })).json();
      assert.equal(check.checks[2].status, 'fail');
    } finally { fs.unlinkSync(trace + '.hold'); }
    const result = await pending;
    assert.equal(result.status, 400);
    assert.match((await result.json()).error, /Codex folder trust/);
    assert.ok(!methods().includes(forbidden));
    assert.ok(!methods().includes('turn/start'));
    if (hold === 'model/list') assert.equal(invocations().length, 3); // probes and catalog only
    trustCodex(codexHomeDir, dir, 'trusted');
    assert.ok((await (await s.post('/api/start', body)).json()).turnId);
  });
}

async function trustPython() {
  const { PYTHON_CANDIDATES } = await import('../src/profile.mjs');
  for (const name of PYTHON_CANDIDATES) {
    try {
      const file = execFileSync(name, ['-I', '-S', '-c', 'import tomllib, sys; print(sys.executable)'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
      return file.trim();
    } catch { /* try the next installed interpreter */ }
  }
  assert.fail('Codex trust tests need Python with tomllib');
}

test('the only eligible Python gets the remaining trust budget on both routes', async () => {
  const { dir, invocations } = localCodex('python-only');
  const shims = path.join(root, 'only-python');
  fs.mkdirSync(shims);
  fs.symlinkSync(process.execPath, path.join(shims, 'node'));
  fs.writeFileSync(path.join(shims, 'python3.13'), `#!/bin/sh
/bin/sleep 0.62
exec "${await trustPython()}" "$@"
`, { mode: 0o755 });
  trustCodex(codexHomeDir, dir, 'untrusted');
  const s = await startServer('ok', { LYNCEUS_CODEX: './fixture-cli', PATH: shims,
    LYNCEUS_PROFILE_CMD: path.join(here, 'stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles') });
  await refusedCodex(s, dir);
  assert.deepEqual(invocations(), []);
});

test('automatic Codex trust skips a failing Python shim on both routes', async () => {
  const { dir, invocations } = localCodex('python-fallback');
  const shims = path.join(root, 'python-shims');
  fs.mkdirSync(shims);
  const failed = path.join(shims, 'python3.14');
  fs.writeFileSync(failed, '#!/bin/sh\necho "$1 $2" >> "$0.log"\nexit 1\n', { mode: 0o755 });
  fs.symlinkSync(await trustPython(), path.join(shims, 'python3.13'));
  trustCodex(codexHomeDir, dir, 'untrusted');
  const env = { LYNCEUS_CODEX: './fixture-cli', PATH: shims + ':' + process.env.PATH,
    LYNCEUS_PROFILE_CMD: path.join(here, 'stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles') };
  await refusedCodex(await startServer('ok', env), dir);
  assert.equal(fs.readFileSync(failed + '.log', 'utf8'), '-I -S\n-I -S\n');
  const settings = path.join(root, 'pinned-python.json');
  fs.writeFileSync(settings, JSON.stringify({ profile: { python: failed } }));
  const pinned = await startServer('ok', { ...env, LYNCEUS_CONFIG_LOCAL: settings });
  const result = await (await pinned.post('/api/preflight', { provider: 'codex', dir })).json();
  assert.deepEqual(result.checks.map(c => c.status), ['skip', 'skip', 'warn']);
  fs.writeFileSync(failed, '#!/bin/sh\nexec /bin/sleep 10\n');
  await refusedCodex(await startServer('ok', env), dir);
  assert.deepEqual(invocations(), []);
});

test('name-dependent Codex shim keeps its command for both probes, catalog and turn', async () => {
  const { dir, file, invocations } = localCodex('dispatcher');
  const link = path.join(dir, 'codex');
  fs.symlinkSync(file, link);
  const script = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, script.replace('echo ', '[ "$0" = "' + link + '" ] || exit 1\necho '));
  trustCodex(codexHomeDir, dir, 'trusted');
  const settings = path.join(root, 'shim.json');
  fs.writeFileSync(settings, JSON.stringify({ codexBin: link }));
  const s = await startServer('ok', { LYNCEUS_CONFIG_LOCAL: settings, LYNCEUS_CODEX: '' });
  const check = await (await s.post('/api/preflight', { provider: 'codex', dir })).json();
  const result = await s.post('/api/start', { provider: 'codex', cwd: dir, prompt: 'shim', model: 'gpt-6.2-sol', key: 'test', item: 'shim' });
  assert.deepEqual(check.checks.map(c => c.status), ['pass', 'pass', 'pass']);
  assert.ok((await result.json()).turnId);
  assert.deepEqual(invocations(), ['--version', 'login status', 'app-server --listen stdio://', 'app-server --listen stdio://']);
});

test('a provider symlink retargeted during model lookup cannot dispatch', async () => {
  const a = localCodex('linked-catalog'), b = localCodex('other-target');
  const link = path.join(a.dir, 'codex');
  fs.symlinkSync(a.file, link);
  const script = fs.readFileSync(a.file, 'utf8');
  fs.writeFileSync(a.file, script.replace('exec ', `if [ "$1" = app-server ]; then /bin/ln -sf "${b.file}" "${link}"; fi\nexec `));
  const s = await startServer('ok', { LYNCEUS_CODEX: './codex' });
  const start = await s.post('/api/start', { provider: 'codex', cwd: a.dir, prompt: 'retarget', effort: 'low' });
  assert.equal(start.status, 400);
  assert.match((await start.json()).error, /executable changed/);
  assert.deepEqual(b.invocations(), []);
});
