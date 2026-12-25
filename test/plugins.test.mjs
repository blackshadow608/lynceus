import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The plugin runner (`src/plugins.mjs`) with the stub plugin of `test/fixtures/plugins/stub`: finding the plugins, a run, the
// state file; then the routes of a scratch server. Only stubs: no real plugin runs here.
const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, 'fixtures', 'plugins', 'stub');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-plugins-'));
const vault = path.join(root, 'vault'), plugins = path.join(root, 'plugins'), data = path.join(root, 'data');
fs.mkdirSync(path.join(vault, 'Tasks'), { recursive: true });
Object.assign(process.env, { LYNCEUS_VAULT: vault, LYNCEUS_DATA: data, LYNCEUS_PLUGINS: plugins, LYNCEUS_PROJECTS: path.join(root, 'projects') });
const { listPlugins, getPlugin, runPlugin, runningNow, readState, pluginsView } = await import('../src/plugins.mjs');
const { scanQueue, scanTaskLines } = await import('../src/vault.mjs');

const NOTE = path.join(vault, 'Tasks/plugins/stub.md');
const BASE = ['# Stub plugin', '', '- [ ] First task #me ^stub-1', '- [x] Second task ✅ 2026-12-01 ^stub-2', ''].join('\n');
const ADDED = '- [ ] Added by change #me ^stub-3';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { for (let t = 0; t < ms; t += 25) { if (await fn()) return; await sleep(25); } assert.fail('timed out'); };

// A scratch copy of the stub plugin under `name`, with `patch` over its plugin.json (`undefined` removes a field).
function put(name = 'stub', patch = {}) {
  const dir = path.join(plugins, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(FIXTURE, 'stub.mjs'), path.join(dir, 'stub.mjs'));
  const json = { ...JSON.parse(fs.readFileSync(path.join(FIXTURE, 'plugin.json'), 'utf8')), ...patch };
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(json));
  return dir;
}
const mode = (m, extra = {}) => { process.env.STUB_PLUGIN_MODE = m; for (const [k, v] of Object.entries(extra)) process.env[k] = v; };
const reset = () => {
  fs.rmSync(plugins, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(path.join(vault, 'Tasks/plugins'), { recursive: true, force: true });
  for (const k of ['STUB_PLUGIN_MODE', 'STUB_PLUGIN_DELAY', 'STUB_PLUGIN_ARGS', 'STUB_PLUGIN_STDERR']) delete process.env[k];
};
const runOk = async (by) => (await runPlugin('stub', { by }).done);
const note = () => fs.readFileSync(NOTE, 'utf8');
const lockFile = () => path.join(data, 'plugins', 'stub.lock');

test('no plugins folder: no plugins', () => {
  reset();
  assert.deepEqual(listPlugins(), []);
  assert.deepEqual(pluginsView(), { plugins: [] });
  assert.equal(getPlugin('stub'), null);
});

test('a good plugin is ok and keeps its fields; a plugin that is not a folder or starts with a dot is not listed', () => {
  reset();
  put();
  fs.writeFileSync(path.join(plugins, 'README.md'), 'x');
  fs.mkdirSync(path.join(plugins, '.hidden'));
  const [p, ...rest] = listPlugins();
  assert.equal(rest.length, 0);
  assert.deepEqual([p.name, p.state, p.why, p.title, p.note, p.schedule, p.timeoutMs], ['stub', 'ok', null, 'Stub plugin', 'Tasks/plugins/stub.md', '23:59', 60000]);
  assert.deepEqual(p.retry, { everyMin: 5, forMin: 60 });
  assert.equal(p.notePath, NOTE);
});

test('a broken plugin keeps its reason and never runs: no file, bad JSON, a missing field, a bad value, a bad note, a bad name', () => {
  reset();
  fs.mkdirSync(path.join(plugins, 'nofile'), { recursive: true });
  fs.mkdirSync(path.join(plugins, 'badjson'));
  fs.writeFileSync(path.join(plugins, 'badjson/plugin.json'), '{ "title": ');
  put('nofield', { command: undefined });
  put('badtime', { schedule: '25:00' });
  put('outside', { note: '../escape.md' });
  put('nomd', { note: 'Tasks/plugins/x.txt' });
  put('refused', { note: 'Tasks/generated/x.md' });
  put('workflow', { note: 'workflow/rules.md' });
  put('Bad_Name');
  const why = Object.fromEntries(listPlugins().map((p) => [p.name, [p.state, p.why]]));
  assert.deepEqual(why.nofile, ['broken', 'plugin.json was not found']);
  assert.equal(why.badjson[0], 'broken');
  assert.match(why.badjson[1], /^plugin\.json is not valid JSON/);
  assert.deepEqual(why.nofield, ['broken', 'plugin.json has no "command"']);
  assert.deepEqual(why.badtime, ['broken', '"schedule" must be a time "HH:MM"']);
  assert.match(why.outside[1], /^"note" is outside the vault/);
  assert.match(why.nomd[1], /^"note" must end with \.md/);
  assert.match(why.refused[1], /never writes: Tasks\/generated\/x\.md/);
  assert.match(why.workflow[1], /never writes: workflow\/rules\.md/);
  assert.match(why.Bad_Name[1], /folder name/);
  assert.ok(Object.values(why).every(([state]) => state === 'broken'));
  assert.throws(() => runPlugin('nofield'), /The plugin nofield is broken: plugin\.json has no "command"/);
});

test('a plugin whose folder or command is not on this machine is "not set up", with the missing path', () => {
  reset();
  put('nocwd', { cwd: '~/lynceus-no-such-folder' });
  put('nofile', { command: ['{dir}/missing.sh'] });
  put('nobin', { command: ['lynceus-no-such-command'] });
  put('bare');
  const by = Object.fromEntries(listPlugins().map((p) => [p.name, p]));
  assert.equal(by.nocwd.state, 'not-set-up');
  assert.equal(by.nocwd.why, `the folder ${path.join(os.homedir(), 'lynceus-no-such-folder')} was not found`);
  assert.equal(by.nofile.state, 'not-set-up');
  assert.equal(by.nofile.why, `the file ${path.join(plugins, 'nofile', 'missing.sh')} was not found`);
  assert.equal(by.nobin.state, 'not-set-up');
  assert.equal(by.nobin.why, 'the command lynceus-no-such-command was not found in PATH');
  assert.equal(by.bare.state, 'ok');
  assert.throws(() => runPlugin('nocwd'), /The plugin nocwd is not set up: the folder .* was not found/);
  assert.throws(() => runPlugin('nope'), /There is no plugin "nope"\. Plugins: bare, nobin, nocwd, nofile\./);
});

test('a good run: {dir}, {note} and {out} are replaced, the note folder is made, the note is the new text, the files are under data/plugins', async () => {
  reset();
  const dir = put();
  mode('ok', { STUB_PLUGIN_ARGS: path.join(root, 'args.txt') });
  assert.equal(fs.existsSync(NOTE), false);
  const r = runPlugin('stub');
  assert.equal(r.started, true);
  assert.ok(runningNow('stub'));
  assert.equal(pluginsView().plugins[0].runningSince, r.startedAt);
  assert.match(fs.readFileSync(lockFile(), 'utf8'), /"pid":\d+/);
  const run = await r.done;
  assert.equal(note(), BASE);
  assert.equal(runningNow('stub'), null);
  assert.equal(fs.existsSync(lockFile()), false);
  assert.equal(fs.existsSync(path.join(data, 'plugins', 'stub.out')), false);
  assert.deepEqual([run.ok, run.why, run.by], [true, '', 'click']);
  // The process started in the plugin folder, with the three names filled in.
  assert.deepEqual(fs.readFileSync(path.join(root, 'args.txt'), 'utf8').split('\n'), [fs.realpathSync(dir), '--note', NOTE, '--out', path.join(data, 'plugins', 'stub.out')]);
});

test('the state file: the run, and the task lines of the change; a run that changes nothing keeps the last change; the last 10 runs', async () => {
  reset();
  put();
  // First run: the note was missing, so every task line is new.
  mode('ok');
  const first = await runOk('schedule');
  assert.equal(first.by, 'schedule');
  const s1 = readState('stub');
  assert.deepEqual(s1.changed, { added: ['- [ ] First task #me ^stub-1', '- [x] Second task ✅ 2026-12-01 ^stub-2'], removed: [] });
  assert.equal(s1.changedAt, s1.runs[0].end);
  assert.equal(s1.seenAt, null);
  assert.ok(JSON.parse(fs.readFileSync(path.join(data, 'plugins', 'stub.json'), 'utf8')).runs.length === 1);

  mode('same');
  await sleep(15);
  await runOk();
  const s2 = readState('stub');
  assert.equal(s2.runs.length, 2);
  assert.equal(s2.runs[0].ok, true);
  assert.deepEqual(s2.changed, s1.changed);
  assert.equal(s2.changedAt, s1.changedAt);

  mode('change');
  await sleep(15);
  await runOk();
  const s3 = readState('stub');
  assert.deepEqual(s3.changed, { added: [ADDED], removed: [] });
  assert.equal(s3.changedAt, s3.runs[0].end);
  assert.ok(note().includes(ADDED));
  // A text line is not a task line: only task lines count.
  fs.writeFileSync(NOTE, note().replace('# Stub plugin', '# Stub plugin changed'));
  mode('same');
  await runOk();
  assert.deepEqual(readState('stub').changed, s3.changed);

  mode('change');
  await runOk();
  assert.deepEqual(readState('stub').changed, { added: [], removed: [ADDED] });
  assert.equal(note().includes(ADDED), false);

  for (let i = 0; i < 12; i++) await runOk();
  const runs = readState('stub').runs;
  assert.equal(runs.length, 10);
  assert.ok(runs.every((r, n) => n === 0 || r.start <= runs[n - 1].start));
});

test('a failed run keeps the note and says why: the last stderr line', async () => {
  reset();
  put();
  mode('ok');
  await runOk();
  fs.writeFileSync(NOTE, `${BASE}- [ ] Mine #me\n`);
  const kept = note();
  mode('fail', { STUB_PLUGIN_STDERR: 'a warning', });
  const run = await runOk();
  assert.deepEqual([run.ok, run.why], [false, 'stopped with code 1: stub: the plugin failed']);
  assert.equal(note(), kept);
  assert.equal(fs.existsSync(path.join(data, 'plugins', 'stub.out')), false);
  assert.equal(readState('stub').runs[0].ok, false);
  assert.equal(pluginsView().plugins[0].lastRun.why, run.why);
});

test('exit 0 with no {out} is a failed run and keeps the note', async () => {
  reset();
  put();
  mode('ok');
  await runOk();
  const kept = note();
  mode('no-out');
  const run = await runOk();
  assert.equal(run.ok, false);
  assert.match(run.why, /wrote no output file/);
  assert.equal(note(), kept);
});

test('the time limit stops the run and keeps the note', async () => {
  reset();
  put('stub', { timeoutMs: 1000 });
  mode('ok');
  await runOk();
  const kept = note();
  mode('hang');
  const t0 = Date.now();
  const run = await runOk();
  assert.deepEqual([run.ok, run.why], [false, 'stopped after 1 second']);
  assert.ok(Date.now() - t0 < 6000);
  assert.equal(note(), kept);
  assert.equal(runningNow('stub'), null);
});

test('a command that cannot start fails at once with the reason', async () => {
  reset();
  const dir = put('stub', { command: ['{dir}/not-executable.sh'] });
  fs.writeFileSync(path.join(dir, 'not-executable.sh'), '#!/bin/sh\n');
  fs.chmodSync(path.join(dir, 'not-executable.sh'), 0o644);
  const r = (() => { try { return runPlugin('stub'); } catch (e) { return e; } })();
  const run = r instanceof Error ? readState('stub').runs[0] : await r.done;
  assert.equal(run.ok, false);
  assert.match(run.why, /^could not start: /);
  assert.equal(runningNow('stub'), null);
});

test('one run at a time: a second start is refused while one runs, and works after it', async () => {
  reset();
  put();
  mode('ok', { STUB_PLUGIN_DELAY: '300' });
  const first = runPlugin('stub');
  assert.throws(() => runPlugin('stub'), /The Stub plugin run is already going\./);
  await first.done;
  assert.equal(readState('stub').runs.length, 1);
  mode('ok', { STUB_PLUGIN_DELAY: '0' });
  await runOk();
  assert.equal(readState('stub').runs.length, 2);
});

test('a lock of a dead pid with no {out}: the run is written down as lost', async () => {
  reset();
  put();
  const dead = spawnSync(process.execPath, ['-e', '0']);
  fs.mkdirSync(path.join(data, 'plugins'), { recursive: true });
  fs.writeFileSync(lockFile(), JSON.stringify({ pid: dead.pid, startedAt: Date.now(), limitMs: 60000, by: 'schedule' }));
  assert.equal(runningNow('stub'), null);
  assert.equal(fs.existsSync(lockFile()), false);
  const lost = readState('stub').runs[0];
  assert.deepEqual([lost.ok, lost.by, lost.why], [false, 'schedule', 'lost: the run ended after a restart of the server and wrote no output file']);
  assert.equal(fs.existsSync(NOTE), false);
  mode('ok');
  assert.equal((await runOk()).ok, true);
});

test('a lock of a dead pid with an {out}: the run ended after a restart, its {out} is put in place as a good run', () => {
  reset();
  put();
  fs.mkdirSync(path.dirname(NOTE), { recursive: true });
  fs.writeFileSync(NOTE, BASE);
  const dead = spawnSync(process.execPath, ['-e', '0']);
  fs.mkdirSync(path.join(data, 'plugins'), { recursive: true });
  fs.writeFileSync(lockFile(), JSON.stringify({ pid: dead.pid, startedAt: Date.now() - 1000, limitMs: 60000, by: 'schedule' }));
  fs.writeFileSync(path.join(data, 'plugins', 'stub.out'), `${BASE}${ADDED}\n`);
  assert.equal(runningNow('stub'), null);
  assert.equal(fs.existsSync(lockFile()), false);
  assert.equal(fs.existsSync(path.join(data, 'plugins', 'stub.out')), false);
  assert.equal(note(), `${BASE}${ADDED}\n`);
  const s = readState('stub');
  assert.deepEqual([s.runs[0].ok, s.runs[0].by, s.runs[0].why], [true, 'schedule', '']);
  assert.deepEqual(s.changed, { added: [ADDED], removed: [] });
  assert.ok(s.lastGoodAt);
  assert.deepEqual([s.today.tries, s.today.firstFailAt], [1, null]);
});

test('a run that outlives a restart is stopped after the time limit; before it, it counts as running', async () => {
  reset();
  put();
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  child.unref();
  const lock = (startedAt) => { fs.mkdirSync(path.dirname(lockFile()), { recursive: true }); fs.writeFileSync(lockFile(), JSON.stringify({ pid: child.pid, startedAt, limitMs: 1000 })); };
  lock(Date.now());
  assert.ok(runningNow('stub'));
  assert.throws(() => runPlugin('stub'), /already going/);
  lock(Date.now() - 60_000);
  assert.equal(runningNow('stub'), null);
  await until(() => { try { process.kill(child.pid, 0); return false; } catch { return true; } });
  assert.equal(readState('stub').runs[0].why, 'stopped after 1 second');
});

test('GET /api/plugins data: state, title, note, last run and the count of open [ ] lines', async () => {
  reset();
  put();
  put('broken', { command: undefined, note: 'Tasks/plugins/broken.md' });
  put('away', { cwd: '/no/such/folder', note: 'Tasks/plugins/away.md' });
  mode('ok');
  await runOk();
  const byName = Object.fromEntries(pluginsView().plugins.map((p) => [p.name, p]));
  assert.deepEqual(Object.keys(byName), ['away', 'broken', 'stub']);
  assert.equal(byName.stub.state, 'ok');
  assert.equal(byName.stub.title, 'Stub plugin');
  assert.equal(byName.stub.note, 'Tasks/plugins/stub.md');
  assert.equal(byName.stub.open, 1);
  assert.equal(byName.stub.runningSince, null);
  assert.equal(byName.stub.lastRun.ok, true);
  assert.ok(byName.stub.changedAt);
  assert.equal(byName.stub.seenAt, null);
  assert.equal(byName.broken.state, 'broken');
  assert.match(byName.broken.why, /no "command"/);
  assert.equal(byName.away.state, 'not-set-up');
  assert.equal(byName.away.open, 0);
  fs.writeFileSync(NOTE, `${BASE}- [ ] Two #me\n- [/] Three\n\`\`\`\n- [ ] in code\n\`\`\`\n`);
  assert.equal(pluginsView().plugins.find((p) => p.name === 'stub').open, 2);
});

test('a #me task line in a note under Tasks/plugins/ is not on the Tasks page and not in the queue', () => {
  reset();
  fs.mkdirSync(path.join(vault, 'Tasks/plugins'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'Tasks/plugins/other.md'), '- [ ] Plugin line #me #now ^p-1\n- [ ] Agent line #ai\n');
  fs.writeFileSync(path.join(vault, 'Tasks/Mine.md'), '- [ ] Visible line #me\n');
  const words = (list) => list.map((t) => t.label);
  assert.ok(words(scanTaskLines()).includes('Visible line'));
  assert.ok(!words(scanTaskLines()).some((w) => /Plugin line|Agent line/.test(w)));
  assert.ok(!words(scanQueue()).some((w) => /Plugin line|Agent line/.test(w)));
  fs.rmSync(path.join(vault, 'Tasks/Mine.md'));
});

for (const first of ['list', 'detail']) test(`restart: first ${first} read includes the recovered run and note`, async () => {
  reset();
  put('stub', { page: 'builtin:tasks' });
  const { pluginView } = await import('../src/plugins.mjs');
  const dead = spawnSync(process.execPath, ['-e', '0']);
  fs.mkdirSync(path.dirname(lockFile()), { recursive: true });
  fs.writeFileSync(lockFile(), JSON.stringify({ pid: dead.pid, startedAt: Date.now() - 1000 }));
  const text = BASE + '\n```\n- [ ] ignored\n```\n';
  fs.writeFileSync(path.join(data, 'plugins', 'stub.out'), text);
  if (first === 'list') {
    const [row] = pluginsView().plugins;
    assert.equal(row.lastRun?.ok, true);
    assert.equal(row.open, 1);
    assert.equal(row.unseen, true);
  }
  const view = pluginView('stub');
  assert.equal(view.text, text);
  assert.equal(view.runs[0]?.ok, true);
  assert.equal(view.runningSince, null);
  assert.equal(pluginView('stub').runs.length, 1);
  assert.deepEqual(view.tasks.map(t => [t.box, t.words, t.line]), [
    [' ', 'First task', BASE.split('\n')[2]], ['x', 'Second task', BASE.split('\n')[3]],
  ]);
});
