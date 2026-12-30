import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The schedule of the plugin runner: ticks, catch-up, retry, the state file and a restart. Part 1 calls `scheduleTick(now)` in the
// test process with a moved clock; part 2 starts the real server on a stub plugin whose `schedule` is in the past. The pure due
// function: `test/plugins-due.test.mjs`. Only the stub plugin runs here.
const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, 'fixtures', 'plugins', 'stub');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-schedule-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault'), plugins = path.join(root, 'plugins'), data = path.join(root, 'data');
fs.mkdirSync(path.join(vault, 'Tasks'), { recursive: true });
Object.assign(process.env, { LYNCEUS_VAULT: vault, LYNCEUS_DATA: data, LYNCEUS_PLUGINS: plugins, LYNCEUS_PROJECTS: path.join(root, 'projects') });
const { scheduleTick, runPlugin, runningNow, readState, pluginsView, pluginView } = await import('../src/plugins.mjs');

after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10_000) => { for (let t = 0; t < ms; t += 25) { if (await fn()) return; await sleep(25); } assert.fail('timed out'); };
const MIN = 60_000;

// A scratch copy of the stub plugin in `dir` (default: the plugins folder of part 1), with `patch` over its plugin.json.
function put(name = 'stub', patch = {}, dir = plugins) {
  const d = path.join(dir, name);
  fs.mkdirSync(d, { recursive: true });
  fs.copyFileSync(path.join(FIXTURE, 'stub.mjs'), path.join(d, 'stub.mjs'));
  fs.writeFileSync(path.join(d, 'plugin.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(FIXTURE, 'plugin.json'), 'utf8')), ...patch }));
}
const reset = () => {
  fs.rmSync(plugins, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(path.join(vault, 'Tasks/plugins'), { recursive: true, force: true });
  for (const k of ['STUB_PLUGIN_MODE', 'STUB_PLUGIN_DELAY']) delete process.env[k];
};
const mode = (m, extra = {}) => { process.env.STUB_PLUGIN_MODE = m; Object.assign(process.env, extra); };
const idle = (name = 'stub') => until(() => !runningNow(name));
const tick = async (now = Date.now()) => { const started = scheduleTick(now); for (const n of started) await idle(n); return started; };
const PAST = { schedule: '00:00', retry: { everyMin: 1, forMin: 3 } };

// ---- part 1: ticks in this process ---------------------------------------------------------------

// Keep same-day ticks on the same local date even when the suite runs
// just before midnight. Leave real timers and the server tests alone.
const sameDay = (name, fn) => test(name, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 15, 12).getTime() });
  await fn();
});

sameDay('a plugin whose time has passed runs once as "schedule"; the next ticks find the good run and start nothing', async () => {
  reset();
  put('stub', PAST);
  mode('ok');
  assert.deepEqual(await tick(), ['stub']);
  const s = readState('stub');
  assert.equal(s.runs.length, 1);
  assert.deepEqual([s.runs[0].ok, s.runs[0].by], [true, 'schedule']);
  assert.ok(s.lastGoodAt);
  assert.deepEqual(await tick(), []);
  assert.deepEqual(await tick(Date.now() + 5 * MIN), []);
  assert.equal(readState('stub').runs.length, 1);
});

test('the pages show the next planned run: tomorrow at the time after a good run, today at the time before it; no retry window', async () => {
  reset();
  put('stub', { schedule: '23:59', retry: PAST.retry });
  const before = pluginsView().plugins[0];
  assert.equal(new Date(before.next).getHours() * 60 + new Date(before.next).getMinutes(), 23 * 60 + 59);
  assert.equal(before.retryUntil, null);
  put('stub', PAST);
  mode('ok');
  await tick();
  const after = pluginsView().plugins[0];
  const next = new Date(after.next);
  assert.deepEqual([next.getHours(), next.getMinutes()], [0, 0]);
  assert.ok(next.getTime() > Date.now());
  assert.equal(after.retryUntil, null);
  assert.equal(pluginView('stub').next, after.next);
});

test('a broken plugin, a plugin not set up and a plugin that runs now are skipped; they show no next run', async () => {
  reset();
  put('broken', { ...PAST, command: undefined, note: 'Tasks/plugins/broken.md' });
  put('away', { ...PAST, cwd: '/no/such/folder', note: 'Tasks/plugins/away.md' });
  put('slow', { ...PAST, note: 'Tasks/plugins/slow.md' });
  mode('ok', { STUB_PLUGIN_DELAY: '400' });
  const click = runPlugin('slow');
  assert.deepEqual(scheduleTick(), []);
  const by = Object.fromEntries(pluginsView().plugins.map((p) => [p.name, p]));
  assert.deepEqual([by.broken.next, by.away.next, by.slow.next], [null, null, null]);
  await click.done;
  assert.equal(fs.existsSync(path.join(data, 'plugins', 'broken.json')), false);
  assert.equal(fs.existsSync(path.join(data, 'plugins', 'away.json')), false);
  mode('ok');
  // The click run ended after today's time: it counts as today's run.
  assert.deepEqual(await tick(), []);
});

test('a good click run after the time counts as today\'s run; a click run that failed starts no retry and does not stop the schedule', async () => {
  reset();
  put('stub', PAST);
  mode('fail');
  await runPlugin('stub').done;
  assert.equal(readState('stub').today, null);
  // The schedule still wants a run (no good run), and the failed click is no try of the day.
  mode('ok');
  assert.deepEqual(await tick(), ['stub']);
  assert.equal(readState('stub').runs[0].by, 'schedule');
});

sameDay('a failed scheduled run tries again every N minutes, stops at the end of the window; the runs carry the tries of the day', async () => {
  reset();
  put('stub', PAST); // every 1 minute for 3 minutes
  mode('fail');
  const t0 = Date.now();
  assert.deepEqual(await tick(t0), ['stub']);
  assert.equal(readState('stub').runs[0].ok, false);
  // Right after the failure: not yet; the page shows the next try and the end of the window.
  assert.deepEqual(await tick(t0 + 5_000), []);
  const view = pluginsView().plugins[0];
  const fail1 = Date.parse(readState('stub').today.firstFailAt);
  assert.equal(Date.parse(view.next), fail1 + MIN);
  assert.equal(Date.parse(view.retryUntil), fail1 + 3 * MIN);
  const lastFail = () => Date.parse(readState('stub').today.lastFailAt);
  const second = lastFail() + MIN + 1000;
  assert.deepEqual(await tick(second), ['stub']);
  assert.deepEqual(await tick(lastFail() + 30_000), []); // the new failure moved the next try one minute on
  assert.deepEqual(await tick(lastFail() + MIN + 1000), ['stub']);
  assert.equal(readState('stub').today.tries, 3);
  const fail2 = lastFail();
  // The next try would fall after the window: nothing more today, and the next run is tomorrow.
  const late = fail2 + 4 * MIN;
  assert.deepEqual(await tick(late), []);
  assert.equal(readState('stub').runs.length, 3);

  // All three runs show 3 tries; a click run shows 1.
  assert.deepEqual(pluginView('stub').runs.map((r) => [r.by, r.tries]), [['schedule', 3], ['schedule', 3], ['schedule', 3]]);
  mode('ok');
  await runPlugin('stub').done;
  const runs = pluginView('stub').runs;
  assert.deepEqual([runs[0].by, runs[0].ok, runs[0].tries], ['click', true, 1]);
  assert.deepEqual(runs.slice(1).map((r) => r.tries), [3, 3, 3]);
  // The good click run counts as today's run: nothing is due.
  assert.deepEqual(await tick(), []);
});

sameDay('a retry that works: the good run ends the retries', async () => {
  reset();
  put('stub', PAST);
  mode('fail');
  const t0 = Date.now();
  await tick(t0);
  mode('ok');
  assert.deepEqual(await tick(t0 + MIN + 1000), ['stub']);
  assert.deepEqual(await tick(t0 + 3 * MIN), []);
  assert.deepEqual(pluginView('stub').runs.map((r) => [r.ok, r.tries]), [[true, 2], [false, 2]]);
});

sameDay('a run lost by a restart (no {out}) counts as a failed try: no second run at once; the retry comes after the wait', async () => {
  reset();
  put('stub', PAST);
  // The run of the old server: a live process that holds the lock.
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  child.unref();
  fs.mkdirSync(path.join(data, 'plugins'), { recursive: true });
  const lock = path.join(data, 'plugins', 'stub.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: child.pid, startedAt: Date.now(), limitMs: 60_000, by: 'schedule' }));
  assert.deepEqual(scheduleTick(), []);
  assert.equal(readState('stub').runs.length, 0);
  // The old run is gone (the server did not put its note in place).
  process.kill(-child.pid, 'SIGKILL');
  await until(() => { try { process.kill(child.pid, 0); return false; } catch { return true; } });
  const t0 = Date.now();
  mode('ok');
  assert.deepEqual(scheduleTick(t0), []);
  const s = readState('stub');
  assert.deepEqual([s.runs.length, s.runs[0].ok, s.runs[0].by, s.today.tries], [1, false, 'schedule', 1]);
  assert.deepEqual(await tick(t0 + 5_000), []);
  assert.deepEqual(await tick(t0 + MIN + 2000), ['stub']);
  assert.equal(readState('stub').runs[0].ok, true);
});

test('the state file is a cache: when it is deleted the plugin runs at most once more', async () => {
  reset();
  put('stub', PAST);
  mode('ok');
  await tick();
  fs.rmSync(path.join(data, 'plugins', 'stub.json'));
  assert.deepEqual(await tick(), ['stub']);
  assert.deepEqual(await tick(), []);
  assert.deepEqual(await tick(), []);
  assert.equal(readState('stub').runs.length, 1);
});

test('a state without lastGoodAt (an older file) still finds the good run in its runs', async () => {
  reset();
  put('stub', PAST);
  mode('ok');
  await tick();
  const f = path.join(data, 'plugins', 'stub.json');
  const s = JSON.parse(fs.readFileSync(f, 'utf8'));
  delete s.lastGoodAt; delete s.today;
  fs.writeFileSync(f, JSON.stringify(s));
  assert.deepEqual(await tick(), []);
});

// ---- part 2: the real server ---------------------------------------------------------------------

const servers = new Set();
after(async () => { for (const c of servers) if (c.exitCode === null) await new Promise((r) => { c.once('exit', r); c.kill(); }); });

// The server process on the scratch folders of `dir`, on `port`.
function spawnServer(dir, port, env = {}) {
  const child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: dir, LYNCEUS_PORT: String(port), LYNCEUS_VAULT: path.join(dir, 'vault'), LYNCEUS_DATA: path.join(dir, 'data'), LYNCEUS_PLUGINS: path.join(dir, 'plugins'),
      LYNCEUS_SESSIONS: path.join(dir, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(dir, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(dir, 'codex-archived'),
      LYNCEUS_PROJECTS: path.join(dir, 'projects'), LYNCEUS_POLL: '300', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.add(child);
  return child;
}

// A scratch server on its own plugins and data folders; resolves when it listens.
async function startServer(dir, env = {}) {
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const child = spawnServer(dir, port, env);
  let log = '';
  child.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 20_000).unref();
  });
  child.removeAllListeners('exit');
  const stop = () => new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); child.kill(); });
  return { port, stop, get: async (route) => (await fetch(`http://127.0.0.1:${port}${route}`)).json() };
}

function scratch(name, patch, extra) {
  const dir = fs.mkdtempSync(path.join(root, `${name}-`));
  fs.mkdirSync(path.join(dir, 'vault/Tasks'), { recursive: true });
  put('stub', patch, path.join(dir, 'plugins'));
  return { dir, state: () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'data/plugins/stub.json'), 'utf8')); } catch { return { runs: [] }; } }, ...extra };
}

test('server: a plugin whose time is past runs once at start; a restart does not run it again', async () => {
  const sc = scratch('catchup', { schedule: '00:00' });
  let srv = await startServer(sc.dir, { STUB_PLUGIN_MODE: 'ok' });
  await until(() => sc.state().runs.length === 1);
  assert.deepEqual([sc.state().runs[0].ok, sc.state().runs[0].by], [true, 'schedule']);
  assert.ok(fs.existsSync(path.join(sc.dir, 'vault/Tasks/plugins/stub.md')));
  await sleep(1200); // four more ticks
  assert.equal(sc.state().runs.length, 1);
  await srv.stop();
  srv = await startServer(sc.dir, { STUB_PLUGIN_MODE: 'ok' });
  await sleep(1200);
  assert.equal(sc.state().runs.length, 1);
  const list = await srv.get('/api/plugins');
  assert.ok(Date.parse(list.plugins[0].next) > Date.now());
  await srv.stop();
});

test('server: a failed run tries again and stops at the end of the window; the runs of the page carry the tries', async () => {
  // Every 1.2 s for 4.8 s after the first failed try.
  const sc = scratch('retry', { schedule: '00:00', retry: { everyMin: 0.02, forMin: 0.08 } });
  const srv = await startServer(sc.dir, { STUB_PLUGIN_MODE: 'fail' });
  await until(() => sc.state().runs.length >= 1);
  const seen = await srv.get('/api/plugins');
  assert.ok(seen.plugins[0].retryUntil || sc.state().runs.length > 1);
  // The window ends 4.8 s after the first failure; wait past it and a poll tick, then the count must stay.
  const first = Date.parse(sc.state().today.firstFailAt);
  await until(() => Date.now() > first + 4800 + 1500);
  const n = sc.state().runs.length;
  assert.ok(n >= 3 && n <= 5, `tries: ${n}`);
  await sleep(1500);
  assert.equal(sc.state().runs.length, n);
  assert.ok(sc.state().runs.every((r) => !r.ok && r.by === 'schedule'));
  const page = await srv.get('/api/plugin?name=stub');
  assert.deepEqual([...new Set(page.runs.map((r) => r.tries))], [n]);
  assert.equal(page.retryUntil, null);
  assert.ok(Date.parse(page.next) > Date.now());
  await srv.stop();
});

test('server: a restart in the middle of a scheduled run starts no second run', async () => {
  const sc = scratch('restart', { schedule: '00:00' });
  let srv = await startServer(sc.dir, { STUB_PLUGIN_MODE: 'ok', STUB_PLUGIN_DELAY: '2500' });
  const lock = path.join(sc.dir, 'data/plugins/stub.lock');
  await until(() => fs.existsSync(lock));
  const { pid } = JSON.parse(fs.readFileSync(lock, 'utf8'));
  await srv.stop(); // the run is detached: it goes on
  srv = await startServer(sc.dir, { STUB_PLUGIN_MODE: 'ok', STUB_PLUGIN_DELAY: '2500' });
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, pid);
  const running = await srv.get('/api/plugins');
  assert.ok(running.plugins[0].runningSince);
  // The run of the first server ends after the restart: the new server finds its {out} and puts it in place, once.
  await until(() => sc.state().runs.length === 1, 15_000);
  assert.deepEqual([sc.state().runs[0].ok, sc.state().runs[0].by], [true, 'schedule']);
  assert.ok(fs.existsSync(path.join(sc.dir, 'vault/Tasks/plugins/stub.md')));
  await sleep(1200);
  assert.equal(sc.state().runs.length, 1);
  assert.equal(fs.existsSync(lock), false);
  await srv.stop();
});

test('server: a server whose port is taken starts no run (a second start of the tool must not start a due plugin and die)', async () => {
  const sc = scratch('taken', { schedule: '00:00' });
  const busy = net.createServer();
  const port = await new Promise((r) => busy.listen(0, '127.0.0.1', () => r(busy.address().port)));
  const d = sc.dir;
  const child = spawnServer(d, port, { STUB_PLUGIN_MODE: 'ok', STUB_PLUGIN_ARGS: path.join(d, 'args.json') });
  let log = '';
  child.stderr.on('data', (c) => { log += c; });
  const code = await new Promise((r) => child.once('exit', r));
  busy.close();
  assert.notEqual(code, 0);
  assert.match(log, /EADDRINUSE/);
  await sleep(500);
  assert.equal(fs.existsSync(path.join(d, 'args.json')), false, 'the stub ran');
  assert.deepEqual(sc.state().runs, []);
  assert.equal(fs.existsSync(path.join(d, 'data/plugins/stub.lock')), false);
});
