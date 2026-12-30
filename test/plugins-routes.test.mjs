import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The routes of the plugin runner on a scratch server with the stub plugin: `GET /api/plugins`, `POST /api/plugin-run` (the
// page's Origin check), `GET /api/plugin` (the data of a plugin page), `GET /plugin-files/<name>/<file>` (the page module and its
// css, with its refusals) and the write rules of a plugin note through `POST /api/act`. The runner itself: `test/plugins.test.mjs`.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-plugin-routes-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault'), plugins = path.join(root, 'plugins'), data = path.join(root, 'data');
fs.mkdirSync(path.join(vault, 'Tasks'), { recursive: true });
fs.cpSync(path.join(here, 'fixtures', 'plugins'), plugins, { recursive: true });
const NOTE = path.join(vault, 'Tasks/plugins/stub.md');
const BASE = ['# Stub plugin', '', '- [ ] First task #me ^stub-1', '- [x] Second task ✅ 2026-12-01 ^stub-2', ''].join('\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { for (let t = 0; t < ms; t += 25) { if (await fn()) return; await sleep(25); } assert.fail('timed out'); };

// ---- the routes of a server --------------------------------------------------------------------

let port, child, log = '';
const base = () => `http://127.0.0.1:${port}`;
const post = (route, body, headers = { origin: `http://127.0.0.1:${port}` }) => fetch(base() + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

before(async () => {
  port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_VAULT: vault, LYNCEUS_DATA: data, LYNCEUS_PLUGINS: plugins,
      LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'),
      LYNCEUS_POLL: '1000', STUB_PLUGIN_MODE: 'ok',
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

test('POST /api/plugin-run is refused without the page\'s Origin, and with a foreign one', async () => {
  fs.rmSync(NOTE, { force: true });
  for (const headers of [{}, { origin: 'http://evil.example' }, { origin: 'null' }]) {
    const res = await post('/api/plugin-run', { name: 'stub' }, headers);
    assert.equal(res.status, 403);
  }
  const noJson = await fetch(`${base()}/api/plugin-run`, { method: 'POST', headers: { origin: base() }, body: '{"name":"stub"}' });
  assert.equal(noJson.status, 403);
  assert.equal(fs.existsSync(NOTE), false);
});

const get = async (route) => { const res = await fetch(base() + route); return { status: res.status, body: await res.json().catch(() => null) }; };
// A raw request: `fetch` would collapse a `..` segment before it is sent.
const raw = (route) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: route }, (res) => { let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], text })); }).on('error', reject);
});

test('GET /api/plugin: a plugin with no note yet has an empty text, no runs and its page files', async () => {
  fs.rmSync(NOTE, { force: true });
  const { status, body } = await get('/api/plugin?name=stub');
  assert.equal(status, 200);
  assert.deepEqual([body.name, body.title, body.state, body.why, body.note, body.text], ['stub', 'Stub plugin', 'ok', null, 'Tasks/plugins/stub.md', '']);
  assert.deepEqual([body.runningSince, body.lastGood, body.lastFailed, body.runs, body.changed], [null, null, null, [], null]);
  assert.deepEqual([body.page, body.css], ['page.js', true]);
  assert.ok(body.v > 0);
  assert.equal(typeof body.vault, 'string');
});

test('GET /api/plugin: an unknown name, a missing name and a path are 404', async () => {
  for (const q of ['name=nope', '', 'name=', 'name=..', 'name=.', 'name=stub/x', 'name=%2e%2e%2fstub']) assert.equal((await get(`/api/plugin?${q}`)).status, 404, q);
});

test('POST /api/plugin-run from the page starts the run; GET /api/plugins shows it and then the new note; a bad name is refused', async () => {
  const res = await post('/api/plugin-run', { name: 'stub' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.started, true);
  await until(async () => (await (await fetch(`${base()}/api/plugins`)).json()).plugins[0].lastRun?.ok === true);
  const [p] = (await (await fetch(`${base()}/api/plugins`)).json()).plugins;
  assert.deepEqual([p.name, p.state, p.open, p.runningSince], ['stub', 'ok', 1, null]);
  assert.equal(fs.readFileSync(NOTE, 'utf8'), BASE);
  const bad = await post('/api/plugin-run', { name: 'nope' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /There is no plugin "nope"\. Plugins: stub\./);
  const none = await post('/api/plugin-run', {});
  assert.equal(none.status, 400);
});

test('POST /api/act: a plugin note takes the task write only, and not while its run goes', async () => {
  const line = '- [ ] First task #me ^stub-1';
  const week = await post('/api/act', { action: 'week', file: 'Tasks/plugins/stub.md', line, to: 'now' });
  assert.equal(week.status, 400);
  assert.match((await week.json()).error, /only changes the state box of a task/);
  const tick = await post('/api/act', { action: 'task', file: 'Tasks/plugins/stub.md', line, to: 'doing' });
  assert.equal(tick.status, 200);
  assert.match(fs.readFileSync(NOTE, 'utf8'), /^- \[\/\] First task #me \^stub-1$/m);
});

test('GET /api/plugin: the raw note, the last good run and the last 10 runs, the changed lines of the last good run', async () => {
  const { body } = await get('/api/plugin?name=stub');
  assert.equal(body.text, fs.readFileSync(NOTE, 'utf8'));
  assert.equal(body.lastGood.ok, true);
  assert.equal(body.lastGood.by, 'click');
  assert.equal(body.lastFailed, null);
  assert.equal(body.runs.length, 1);
  assert.deepEqual(body.changed.added, ['- [ ] First task #me ^stub-1', '- [x] Second task ✅ 2026-12-01 ^stub-2']);
  assert.ok(body.changedAt);
});

test('GET /api/plugin: a failed run shows its reason beside the last good run; more than 10 runs keep 10', async () => {
  const state = path.join(data, 'plugins/stub.json');
  const s = JSON.parse(fs.readFileSync(state, 'utf8'));
  const run = (i, ok) => ({ start: `2026-12-01T10:${String(i).padStart(2, '0')}:00.000Z`, end: `2026-12-01T10:${String(i).padStart(2, '0')}:05.000Z`, ok, why: ok ? '' : 'stopped with code 1: boom', by: 'click' });
  const keep = fs.readFileSync(state, 'utf8');
  fs.writeFileSync(state, JSON.stringify({ ...s, runs: [run(12, false), run(11, true), ...Array.from({ length: 8 }, (_, i) => run(i, true))] }));
  const { body } = await get('/api/plugin?name=stub');
  assert.equal(body.runs.length, 10);
  assert.equal(body.lastFailed.why, 'stopped with code 1: boom');
  assert.equal(body.lastGood.start, '2026-12-01T10:11:00.000Z');
  fs.writeFileSync(state, keep);
});

test('GET /api/plugin: a broken plugin has its reason and no page; GET /api/plugins lists it', async () => {
  const dir = path.join(plugins, 'bad-json');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'plugin.json'), '{ not json');
  try {
    const { body } = await get('/api/plugin?name=bad-json');
    assert.equal(body.state, 'broken');
    assert.match(body.why, /plugin\.json is not valid JSON/);
    assert.deepEqual([body.page, body.css, body.text, body.note], [null, false, '', null]);
    const list = (await get('/api/plugins')).body.plugins.find((p) => p.name === 'bad-json');
    assert.deepEqual([list.state, list.why], ['broken', body.why]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('GET /plugin-files: serves the .js and the .css of the plugin folder, with the type, and nothing else', async () => {
  const js = await raw('/plugin-files/stub/page.js');
  assert.equal(js.status, 200);
  assert.match(js.type, /^text\/javascript/);
  assert.equal(js.text, fs.readFileSync(path.join(plugins, 'stub/page.js'), 'utf8'));
  const css = await raw('/plugin-files/stub/page.css');
  assert.equal(css.status, 200);
  assert.match(css.type, /^text\/css/);
  for (const f of ['plugin.json', 'stub.mjs']) assert.equal((await raw(`/plugin-files/stub/${f}`)).status, 404, f);
  assert.equal((await raw('/plugin-files/stub/nope.js')).status, 404);
  assert.equal((await raw('/plugin-files/stub/')).status, 404);
  assert.equal((await raw('/plugin-files/stub')).status, 404);
});

test('GET /plugin-files: a file of a sub folder is served; a .js file inside the folder that is a symlink to a file inside is too', async () => {
  fs.mkdirSync(path.join(plugins, 'stub/lib'));
  fs.writeFileSync(path.join(plugins, 'stub/lib/util.js'), 'export const x = 1;\n');
  fs.symlinkSync('page.js', path.join(plugins, 'stub/inner.js'));
  try {
    assert.equal((await raw('/plugin-files/stub/lib/util.js')).status, 200);
    assert.equal((await raw('/plugin-files/stub/inner.js')).status, 200);
  } finally { fs.rmSync(path.join(plugins, 'stub/lib'), { recursive: true }); fs.rmSync(path.join(plugins, 'stub/inner.js')); }
});

test('GET /plugin-files refuses "..", an unknown plugin, a dot file, a backslash and the folder of another plugin', async () => {
  const other = path.join(plugins, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'page.js'), '// not yours\n');
  fs.writeFileSync(path.join(plugins, 'stub/.hidden.js'), '// hidden\n');
  try {
    assert.equal((await raw('/plugin-files/other/page.js')).status, 200, 'the other plugin serves its own file');
    for (const route of [
      '/plugin-files/stub/..%2fother%2fpage.js', '/plugin-files/stub/%2e%2e%2fother%2fpage.js',
      '/plugin-files/stub/lib%2f..%2f..%2fother%2fpage.js', '/plugin-files/stub/..%5cother%5cpage.js', '/plugin-files/..%2fstub%2fpage.js',
      '/plugin-files/%2e%2e/stub/page.js', '/plugin-files/stub/%00.js', '/plugin-files/stub/.hidden.js', '/plugin-files/stub/%2ehidden.js',
      '/plugin-files/nope/page.js', '/plugin-files/Stub/page.js', '/plugin-files//page.js', '/plugin-files/stub/%zz.js',
    ]) {
      const res = await raw(route);
      assert.equal(res.status, 404, route);
      assert.doesNotMatch(res.text, /not yours|hidden/, route);
    }
  } finally { fs.rmSync(other, { recursive: true, force: true }); fs.rmSync(path.join(plugins, 'stub/.hidden.js')); }
});

test('GET /plugin-files refuses a symlink that points out of the plugin folder (a file or a folder), and a link to another type', async () => {
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.js'), '// secret\n');
  fs.symlinkSync(path.join(outside, 'secret.js'), path.join(plugins, 'stub/leak.js'));
  fs.symlinkSync(outside, path.join(plugins, 'stub/linked'));
  fs.symlinkSync('plugin.json', path.join(plugins, 'stub/json.js'));
  try {
    for (const route of ['/plugin-files/stub/leak.js', '/plugin-files/stub/linked/secret.js', '/plugin-files/stub/json.js']) {
      const res = await raw(route);
      assert.equal(res.status, 404, route);
      assert.doesNotMatch(res.text, /secret|"title"/, route);
    }
  } finally { for (const f of ['leak.js', 'linked', 'json.js']) fs.rmSync(path.join(plugins, 'stub', f)); fs.rmSync(outside, { recursive: true }); }
});

test('GET /plugin-files refuses a .js that is a symlink to a .css file inside the same folder (a recognised type, the wrong one)', async () => {
  fs.symlinkSync('page.css', path.join(plugins, 'stub/dressed.js'));
  try {
    const res = await raw('/plugin-files/stub/dressed.js');
    assert.equal(res.status, 404);
    assert.equal(res.text, 'not found');
  } finally { fs.rmSync(path.join(plugins, 'stub/dressed.js')); }
});

test('GET /plugin-files: a folder that is a symlink to a plugin elsewhere serves its own files', async () => {
  const real = path.join(root, 'real-plugin');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'page.js'), 'export const render = () => "";\n');
  fs.symlinkSync(real, path.join(plugins, 'linked-plugin'));
  try {
    assert.equal((await raw('/plugin-files/linked-plugin/page.js')).status, 200);
  } finally { fs.rmSync(path.join(plugins, 'linked-plugin')); fs.rmSync(real, { recursive: true }); }
});

test('built-in page edits the original line, hides completed tasks and refuses a stale click', async () => {
  const { pluginTasks } = await import('../public/plugin-tasks.js');
  const manifest = path.join(plugins, 'stub/plugin.json');
  const original = fs.readFileSync(manifest, 'utf8');
  const ui = {
    plain: s => s,
    esc: s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    more: (key, label, content) => `<details data-k="${key}"><summary>${label}</summary>${content}</details>`,
  };
  const page = async () => (await get('/api/plugin?name=stub')).body;
  const mark = (line, to) => post('/api/act', { action: 'task', file: 'Tasks/plugins/stub.md', line, to });
  try {
    fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(original), page: 'builtin:tasks' }));
    fs.mkdirSync(path.dirname(NOTE), { recursive: true });
    const line = '- [ ] Read "A & B" <test> #me ^stable';
    fs.writeFileSync(NOTE, '- [x] Earlier ^old\n' + line + '\n');
    const data = await page();
    assert.deepEqual([data.page, data.css, data.v], ['builtin:tasks', false, 0]);
    const html = pluginTasks(data, ui);
    assert.doesNotMatch(html, /<test>/);
    assert.ok(html.includes('data-line="' + ui.esc(line) + '"'));
    assert.ok(html.indexOf('Mark done') < html.indexOf('<details'));
    assert.match(html, /Closed \(1\)/);
    assert.match(pluginTasks({ ...data, runningSince: 'now' }, ui), /data-line="[^"]+" disabled/);
    assert.match(pluginTasks({ ...data, tasks: [] }, ui), /No tasks yet/);
    assert.equal((await mark(line, 'doing')).status, 200);
    assert.equal((await mark(line, 'done')).status, 409);
    const doing = (await page()).tasks[1];
    assert.equal(doing.box, '/');
    assert.equal((await mark(doing.line, 'done')).status, 200);
    const done = await page();
    assert.match(pluginTasks(done, ui), /No open tasks/);
    assert.match(done.tasks[1].line, /✅ \d{4}-\d{2}-\d{2} \^stable$/);
    assert.equal((await mark(done.tasks[1].line, 'todo')).status, 200);
    assert.equal((await page()).tasks[1].line, line);
  } finally { fs.writeFileSync(manifest, original); }
});
