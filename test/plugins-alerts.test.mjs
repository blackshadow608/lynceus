import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Change alerts and the Tasks page line (ticket 04): a run in mode `change` is a change and a run in mode `same` is none; a click
// write is never a change; `markSeen` clears the unseen change (time, not a hash); the "needs you" line of the board (to do, run
// failed, nothing when not set up); `POST /api/plugin-seen` on a scratch server. Only the stub plugin runs here.
const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(here, 'fixtures', 'plugins', 'stub');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-plugin-alerts-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault'), plugins = path.join(root, 'plugins'), data = path.join(root, 'data');
fs.mkdirSync(path.join(vault, 'Tasks'), { recursive: true });
Object.assign(process.env, { LYNCEUS_VAULT: vault, LYNCEUS_DATA: data, LYNCEUS_PLUGINS: plugins, LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_TODAY: '2026-12-03' });
const { runPlugin, readState, pluginsView, pluginView, markSeen, isUnseen } = await import('../src/plugins.mjs');
const { taskBoard } = await import('../src/taskboard.mjs');
const { actOnNote } = await import('../src/actnote.mjs');

const REL = 'Tasks/plugins/stub.md';
const NOTE = path.join(vault, REL);
const BASE = ['# Stub plugin', '', '- [ ] First task #me ^stub-1', '- [x] Second task ✅ 2026-12-01 ^stub-2', ''].join('\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function put(name = 'stub', patch = {}) {
  const dir = path.join(plugins, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(FIXTURE, 'stub.mjs'), path.join(dir, 'stub.mjs'));
  const json = { ...JSON.parse(fs.readFileSync(path.join(FIXTURE, 'plugin.json'), 'utf8')), ...patch };
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(json));
}
const reset = () => {
  fs.rmSync(plugins, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(path.join(vault, 'Tasks/plugins'), { recursive: true, force: true });
  delete process.env.STUB_PLUGIN_MODE;
};
const run = async (mode) => { process.env.STUB_PLUGIN_MODE = mode; const end = await runPlugin('stub', { by: 'click' }).done; await sleep(5); return end; };
const stub = () => pluginsView().plugins.find((p) => p.name === 'stub');
const line = () => taskBoard().needs.find((n) => n.kind === 'plugin');

test('a run in mode change is a change; mode same is none and keeps the last change', async () => {
  reset(); put();
  await run('ok');
  const first = readState('stub');
  assert.ok(first.changedAt, 'the first run adds the lines of a new note: a change');
  await sleep(10);
  await run('same');
  assert.equal(readState('stub').changedAt, first.changedAt, 'same: no change, the old change stays');
  await sleep(10);
  await run('change');
  const s = readState('stub');
  assert.ok(Date.parse(s.changedAt) > Date.parse(first.changedAt), 'change: a new change id');
  assert.deepEqual(s.changed.added, ['- [ ] Added by change #me ^stub-3']);
  assert.deepEqual(stub().change, { added: 1, removed: 0 });
  await sleep(10);
  await run('change');
  assert.deepEqual(readState('stub').changed, { added: [], removed: ['- [ ] Added by change #me ^stub-3'] }, 'the stub takes its line out again');
  assert.deepEqual(stub().change, { added: 0, removed: 1 });
});

test('plugin-seen clears the unseen change; the next change is unseen again; a click write is no change', async () => {
  reset(); put();
  await run('ok');
  assert.equal(stub().unseen, true);
  assert.equal(pluginView('stub').unseen, true);
  assert.equal(stub().seenAt, null);
  await sleep(10);
  const { seenAt } = markSeen('stub');
  assert.equal(stub().seenAt, seenAt);
  assert.equal(stub().unseen, false);
  assert.equal(pluginView('stub').unseen, false);
  const changedAt = stub().changedAt;
  // A click write (the `task` write of a plugin page) changes the note and never the change.
  actOnNote({ action: 'task', file: REL, line: '- [ ] First task #me ^stub-1', to: 'doing' });
  assert.match(fs.readFileSync(NOTE, 'utf8'), /^- \[\/\] First task #me \^stub-1$/m);
  assert.equal(stub().changedAt, changedAt);
  assert.equal(stub().unseen, false);
  await sleep(10);
  await run('same');
  assert.equal(stub().unseen, false, 'a run that changes nothing is not unseen');
  await sleep(10);
  await run('change');
  assert.equal(stub().unseen, true, 'a run that changed the lines is unseen again');
  assert.throws(() => markSeen('nope'), /There is no plugin "nope"\. Plugins: stub\./);
});

test('unseen is time: changedAt after seenAt', () => {
  assert.equal(isUnseen({ changedAt: null, seenAt: null }), false);
  assert.equal(isUnseen({ changedAt: '2026-12-03T10:00:00.000Z', seenAt: null }), true);
  assert.equal(isUnseen({ changedAt: '2026-12-03T10:00:00.000Z', seenAt: '2026-12-03T09:59:59.999Z' }), true);
  assert.equal(isUnseen({ changedAt: '2026-12-03T10:00:00.000Z', seenAt: '2026-12-03T10:00:00.000Z' }), false);
  assert.equal(isUnseen({ changedAt: '2026-12-03T10:00:00.000Z', seenAt: '2026-12-03T10:00:01.000Z' }), false);
});

test('the Tasks page "needs you" has one line per plugin: N to do (amber), run failed (red), none when not set up or nothing to do', async () => {
  reset(); put(); put('away', { title: 'Away plugin', cwd: path.join(root, 'no-such-folder'), note: 'Tasks/plugins/away.md' });
  assert.equal(line(), undefined, 'a plugin that never ran and has no note has no line');
  await run('ok');
  assert.deepEqual([line().label, line().failed, line().plugin, line().needs.why], ['Stub plugin: 1 to do', false, 'stub', 'plugin']);
  assert.equal(taskBoard().needs.filter((n) => n.kind === 'plugin').length, 1, 'the plugin that is not set up has no line');
  // No open lines: no line.
  fs.writeFileSync(NOTE, '# Stub plugin\n\n- [x] Done ✅ 2026-12-01 ^stub-2\n');
  assert.equal(line(), undefined);
  fs.writeFileSync(NOTE, BASE);
  // A failed last run is a red line, also with open lines; a good run takes it away.
  await run('fail');
  assert.deepEqual([line().label, line().failed], ['Stub plugin: run failed', true]);
  assert.match(line().needs.text, /stub: the plugin failed/);
  await run('ok');
  assert.equal(line().label, 'Stub plugin: 1 to do');
});

test('a broken plugin has no line; a task line in Tasks/plugins/ is not on the Tasks page', async () => {
  reset(); put('stub', { timeoutMs: 'x' });
  fs.mkdirSync(path.dirname(NOTE), { recursive: true });
  fs.writeFileSync(NOTE, BASE);
  const board = taskBoard();
  assert.equal(board.needs.find((n) => n.kind === 'plugin'), undefined);
  const rows = [...board.week.now, ...board.week.next, ...board.week.backlog, ...board.noOwner, ...board.doneToday];
  assert.ok(!rows.some((r) => /First task|Second task/.test(r.label)));
  assert.equal('crashlytics' in board, false, 'the Crashlytics group is gone from the board');
});

// ---- the route of a scratch server -------------------------------------------------------------

let port, child, log = '';
const base = () => `http://127.0.0.1:${port}`;
const post = (route, body, headers = { origin: `http://127.0.0.1:${port}` }) => fetch(base() + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const list = async () => (await (await fetch(`${base()}/api/plugins`)).json()).plugins[0];

async function startServer() {
  reset(); put();
  const stateDir = path.join(data, 'plugins');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'stub.json'), JSON.stringify({ runs: [], changed: { added: ['- [ ] x'], removed: [] }, changedAt: '2026-12-03T10:00:00.000Z', seenAt: null }));
  port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'),
      LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'), LYNCEUS_POLL: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 20_000).unref();
  });
}
after(async () => {
  child?.removeAllListeners('exit');
  if (child && child.exitCode === null) await new Promise((r) => { child.once('exit', r); child.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('POST /api/plugin-seen: refused without the page\'s Origin; a bad name is refused; the page\'s call clears the dot', async () => {
  await startServer();
  assert.equal((await list()).unseen, true);
  for (const headers of [{}, { origin: 'http://evil.example' }]) assert.equal((await post('/api/plugin-seen', { name: 'stub' }, headers)).status, 403);
  assert.equal((await list()).unseen, true, 'a refused call changes nothing');
  assert.equal((await post('/api/plugin-seen', { name: 'nope' })).status, 400);
  assert.equal((await post('/api/plugin-seen', {})).status, 400);
  const res = await post('/api/plugin-seen', { name: 'stub' });
  assert.equal(res.status, 200);
  const p = await list();
  assert.equal(p.unseen, false);
  assert.equal(p.seenAt, (await res.json()).seenAt);
  assert.equal(p.changedAt, '2026-12-03T10:00:00.000Z', 'seen never moves the change');
  assert.deepEqual(p.change, { added: 1, removed: 0 });
});
