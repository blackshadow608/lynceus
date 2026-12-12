import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The starter vault: a scratch server (child process, stub `claude` and profile loader) on a fresh copy of
// `vault-template/`. The Rules data lists the eight `Workflow/` files, the MCP tool `rule` answers a sample of IDs,
// `feature_new` makes a feature, and the example feature shows with its two tickets and its review round.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-starter-'));
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
fs.cpSync(path.resolve(here, '../vault-template'), vault, { recursive: true });
for (const d of ['sessions', 'profiles', 'codex', 'usage', path.join('projects', 'app')]) fs.mkdirSync(path.join(root, d), { recursive: true });
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
git(path.join(projects, 'app'), 'init', '-q', '-b', 'main');
git(path.join(projects, 'app'), 'commit', '-q', '--allow-empty', '-m', 'first');

let port, child, log = '';
const request = (method, pathname, body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json' } }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }));
  });
  req.on('error', reject);
  req.end(body === undefined ? null : JSON.stringify(body));
});
const get = async (pathname) => { const r = await request('GET', pathname); assert.equal(r.status, 200, pathname); return r.json; };
let nextId = 1;
const tool = async (name, args) => {
  const r = (await request('POST', '/mcp', { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } })).json.result;
  return { text: r.content[0].text, isError: !!r.isError };
};

before(async () => {
  port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_PLUGINS: path.join(root, 'no-plugins'), LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'),
      LYNCEUS_PROJECTS: projects, LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'),
      LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'), LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'), LYNCEUS_POLL: '1000',
      LYNCEUS_CLAUDE: path.join(here, 'stub-claude.mjs'), STUB_STATE: path.join(root, 'state.json'), LYNCEUS_USAGE_DIR: path.join(root, 'usage'),
      LYNCEUS_PROFILE_CMD: path.join(here, 'stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
      LYNCEUS_GH: path.join(here, 'stub-gh.mjs'), STUB_GH_STATE: path.join(root, 'gh.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 20_000).unref();
  });
  child.removeAllListeners('exit');
});
after(async () => {
  if (child && child.exitCode === null) await new Promise((r) => { child.once('exit', r); child.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('the setup state is ok and the Rules data lists the eight Workflow files', async () => {
  assert.equal((await get('/api/board')).setup.state, 'ok');
  const rules = await get('/api/rules');
  assert.deepEqual(rules.files.map((f) => f.rel), [
    'Workflow/README.md', 'Workflow/01 Places.md', 'Workflow/02 Task format.md', 'Workflow/03 Rules.md',
    'Workflow/04 Flows.md', 'Workflow/05 Automation and setup.md', 'Workflow/06 Changelog.md', 'Workflow/07 Gaps.md',
  ]);
  assert.ok(rules.ids > 40, `${rules.ids} IDs`);
});

test('the MCP tool rule answers P7, P8, F13, W8 and R15 from the template', async () => {
  const want = { P7: '01 Places', P8: '01 Places', F13: '02 Task format', W8: '04 Flows', R15: '03 Rules' };
  for (const [id, file] of Object.entries(want)) {
    const r = await tool('rule', { id });
    assert.equal(r.isError, false, `${id}: ${r.text}`);
    assert.ok(r.text.includes(`Workflow/${file}.md`), `${id} is in ${file}: ${r.text.slice(0, 200)}`);
    assert.match(r.text, new RegExp(`(\\| ${id} \\||## ${id} )`), id);
  }
});

test('the example feature shows with its two tickets and its review round', async () => {
  const board = await get('/api/board');
  assert.ok(board.features.some((f) => f.key === 'example/hello-page'), board.features.map((f) => f.key).join(', '));
  const f = await get('/api/feature?key=example/hello-page');
  assert.equal(f.title, 'Hello page');
  assert.deepEqual(f.tickets.map((t) => [t.num, t.status, t.state]), [['01', 'done', 'done'], ['02', 'ready-for-agent', 'ready']]);
  assert.deepEqual(f.review.rounds.map((r) => [r.n, r.kind, r.repo, r.status]), [[1, 'code', 'example', 'fixing']]);
  assert.deepEqual(f.review.rounds[0].comments.map((c) => c.state), ['done', 'todo']);
  const tickets = await tool('tickets', { key: 'example/hello-page' });
  assert.doesNotMatch(tickets.text, /missing:/);
});

test('feature_new makes a feature in the copy', async () => {
  const r = await tool('feature_new', { repo: 'app', title: 'First try', problem: 'Nothing yet.', goal: 'One feature.' });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /^Made the feature app\/first-try: Plans\/app\/first-try\.md\./);
  assert.match(fs.readFileSync(path.join(vault, 'Plans/app/first-try.md'), 'utf8'), /^\*\*Kind:\*\* feature$/m);
  assert.ok(fs.existsSync(path.join(projects, 'app-first-try', '.git')));
  const board = await get('/api/board');
  assert.ok(board.features.some((f) => f.key === 'app/first-try'));
});
