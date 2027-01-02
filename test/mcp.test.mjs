import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// `POST /mcp`: the one seam. A scratch server (the env of CLAUDE.md "Testing": scratch vault, data, projects, stub `claude`)
// runs as a child process, because model.mjs and queue.mjs start timers on import. Called with plain http, so the
// `Host` and `Origin` headers are ours.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-mcp-'));
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const tree = path.join(projects, 'app-board');
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
fs.cpSync(path.join(here, 'fixtures/vault'), vault, { recursive: true });
fs.mkdirSync(path.join(root, 'usage'), { recursive: true });
for (const d of ['sessions', 'profiles', 'codex', path.join('projects', 'app')]) fs.mkdirSync(path.join(root, d), { recursive: true });
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
git(path.join(projects, 'app'), 'init', '-q', '-b', 'main');
git(path.join(projects, 'app'), 'commit', '-q', '--allow-empty', '-m', 'first');
git(path.join(projects, 'app'), 'worktree', 'add', '-q', '-b', 'me-board', tree);

// The board feature gets a worktree and Now / Next lines; a second feature has so many decisions that its brief is too long.
const board = fs.readFileSync(path.join(vault, 'Plans/app/board.md'), 'utf8');
put('Plans/app/board.md', board.replace('**Stage:** Build\n', `**Stage:** Build\n**Now:** wire the board\n**Next:** 01 First ticket\n\n## Worktrees\n\n- app: ${tree} — branch me-board\n`));
put('Plans/app/big.md', `# Big\n\n**Stage:** Plan\n\n## Decisions\n\n${Array.from({ length: 600 }, (_, i) => `- 2026-12-01 decision number ${i} with some more words to fill the line — why: reason ${i}`).join('\n')}\n`);
// Three more features for `next`: in stage Tickets (an open ticket), Build and review (a ready ticket) and Deliver.
put('Plans/app/tix.md', '# Tix\n\n**Stage:** Tickets\n');
put('Plans/app/tix/issues/01-one.md', '# 01 — One\n\n**Status:** ready-for-agent\n**Model:** sonnet\n**Effort:** low\n');
put('Plans/app/bld.md', '# Bld\n\n**Stage:** Build\n**Approach:** build it\n');
put('Plans/app/bld/issues/01-one.md', '# 01 — One\n\n**Status:** ready-for-agent\n**Model:** haiku\n**Effort:** low\n');
put('Plans/app/ship.md', '# Ship\n\n**Stage:** Deliver\n**Approach:** ship it\n');
put('Workflow/README.md', '# Workflow — index\n\n| File | Holds | IDs |\n| --- | --- | --- |\n| [[01 Places]] | where things live | P1… |\n');
put('Workflow/01 Places.md', '# Places\n\n| ID | Place | Holds |\n| --- | --- | --- |\n| P1 | Inbox | loose tasks |\n| P7 | Plans | one folder per feature |\n| ~~P9~~ | removed | gone |\n');
put('Workflow/04 Flows.md', '# Flows\n\n## W1 Daily\n\nread the inbox\n\n## W8 Feature work\n\nplan, tickets, build\n\n### step\n\nmore of W8\n\n## W9 Weekly\n\nother\n');
put('Workflow/07 Gaps.md', '# Gaps\n\n- [ ] G5 the gap line\n  - detail of G5\n- [ ] G6 another\n');

// The startup scan runs before the first profile answer. No note change should be needed to retry it.
const coldFile = 'Plans/cold/soak.md';
put(coldFile, '# Cold\n**Stage:** Soak\n**Monitored:** 2026-12-26 ok\n\n## Tasks\n- [x] Built\n');
put('Plans/cold/soak/reviews/round-1.md', '# Review\n**Review:** No findings\n');
const local = path.join(root, 'none.json');
fs.writeFileSync(local, JSON.stringify({ workflows: { cold: [
  { id: 'ship', label: 'Ship', done: 'delivered' },
  { id: 'soak', label: 'Soak', done: 'monitored', auto: true },
  { id: 'archive', label: 'Archive', done: 'closed', final: true },
] } }));

let port, child, log = '';
const call = (body, { headers = {}, method = 'POST', pathname = '/mcp' } = {}) => new Promise((resolve, reject) => {
  const data = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: text ? (() => { try { return JSON.parse(text); } catch { return null; } })() : null }));
  });
  req.on('error', reject);
  req.end(data);
});
let nextId = 1;
const rpc = (method, params) => call({ jsonrpc: '2.0', id: nextId++, method, params });
const tool = async (name, args) => (await rpc('tools/call', { name, arguments: args })).json;
const textOf = (r) => r.result.content[0].text;

before(async () => {
  port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_PR_TTL_MS: '500', LYNCEUS_PLUGINS: path.join(root, 'no-plugins'), LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects,
      LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'),
      LYNCEUS_TODAY: '2026-12-09', LYNCEUS_POLL: '1000', LYNCEUS_CLAUDE: path.join(here, 'stub-claude.mjs'), STUB_STATE: path.join(root, 'state.json'), STUB_FAIL: '2', LYNCEUS_USAGE_DIR: path.join(root, 'usage'),
      LYNCEUS_PROFILE_CMD: path.join(here, 'stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'), LYNCEUS_GH: path.join(here, 'stub-gh.mjs'), STUB_GH_STATE: path.join(root, 'gh.json'),
      LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 20_000);
  });
});
after(async () => {
  child?.removeAllListeners('exit');
  // Wait for the server to end, so no file is written into the folder while it is removed.
  if (child && child.exitCode === null) await new Promise((r) => { child.once('exit', r); child.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('profile completion retries a cold automatic move without another note event', async (t) => {
  t.after(() => fs.unlinkSync(local));
  assert.ok(await until(() => note(coldFile).includes('**Stage:** Archive')), note(coldFile));
});

test('initialize answers the protocol version, tools capability, server info and instructions', async () => {
  const r = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.result.protocolVersion, '2025-11-25');
  assert.deepEqual(r.json.result.capabilities, { tools: {} });
  assert.equal(r.json.result.serverInfo.name, 'lynceus');
  const text = r.json.result.instructions;
  assert.ok(text.length > 100 && text.length <= 4096, `instructions are ${text.length} characters`);
  assert.match(text, /Workflow\/README\.md/);
});

test('instructions: under 4,096 characters, every tool named in double quotes exists, every tool is named, the driver loop and its stops are there', async () => {
  const { tools } = (await rpc('tools/list')).json.result;
  const names = tools.map((t) => t.name);
  const text = (await rpc('initialize', {})).json.result.instructions;
  assert.ok(text.length <= 4096, `instructions are ${text.length} characters`);
  const named = [...text.matchAll(/"([a-z][a-z_]*)(?: [^"]*)?"/g)].map((m) => m[1]);
  for (const n of named) assert.ok(names.includes(n), `the instructions name "${n}", which is no tool`);
  for (const n of names) assert.ok(named.includes(n), `the instructions do not name the tool "${n}"`);
  assert.match(text, /"next <key>"[\s\S]*"do <key> <step>"[\s\S]*"wait <key>"/, 'the driver loop next → do → wait');
  assert.match(text, /rule <id>/);
  assert.match(text, /Before step close, and before any merge/);
  assert.match(text, /usage limit is spent/);
  assert.match(text, /plan has no answer/);
  assert.match(text, /Stop for a manual PR/);
  assert.match(text, /does not call "do", "feature_new", "job", "guide_setup", "guide_retrospective", "wait", "queue_op", "agent_reply" or "agent_stop"/);
  // The jobs the instructions name are the jobs "job" runs.
  const jobs = /"job" runs ([a-z_, ]+?) or ([a-z_]+)\./.exec(text);
  assert.ok(jobs, 'the instructions name the jobs of "job"');
  const real = /^The job: (.*)\.$/.exec(tools.find((t) => t.name === 'job').inputSchema.properties.name.description)[1].split(', ');
  assert.deepEqual([...jobs[1].split(', '), jobs[2]], real);
});

test('notifications get 202 with no body; ping answers {}', async () => {
  const n = await call({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(n.status, 202);
  assert.equal(n.text, '');
  const p = await rpc('ping');
  assert.equal(p.status, 200);
  assert.deepEqual(p.json.result, {});
});

const READ = ['features', 'feature', 'tickets', 'next', 'tasks', 'agents', 'rule', 'evidence', 'setup_preview'];
const WRITES = ['task_add', 'task_set', 'task_move', 'ticket_status', 'decision_add', 'comment_drop', 'research_answer', 'note_act'];
const ACTS = ['do', 'feature_new', 'job', 'guide_setup', 'guide_retrospective'];
const SUPERVISE = ['wait', 'queue_op', 'agent_reply', 'agent_stop'];

test('tools/list: nine read tools, eight note-write tools, five that act and four that supervise (wait reads only), each with a description and an input schema that names every field', async () => {
  const { tools } = (await rpc('tools/list')).json.result;
  assert.deepEqual(tools.map((t) => t.name), [...READ, ...WRITES, ...ACTS, ...SUPERVISE]);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.ok(t.description.length > 40 && t.description.length < 700, t.name);
    assert.match(t.description, /\bUse\b|\bwhen\b/, `${t.name}: the description does not say when to use it`);
    assert.equal(t.annotations.readOnlyHint, READ.includes(t.name) || t.name === 'wait', t.name);
    for (const [name, p] of Object.entries(t.inputSchema.properties || {})) assert.ok(p.description?.length >= 5, `${t.name}.${name} has no description`);
  }
  assert.equal(tools.find((t) => t.name === 'note_act').annotations.destructiveHint, true);
  assert.deepEqual(tools.find((t) => t.name === 'ticket_status').inputSchema.required, ['file', 'status']);
  assert.deepEqual(tools.find((t) => t.name === 'feature').inputSchema.required, ['key']);
});

test('server/discover and an unknown method give -32601; GET /mcp gives 405', async () => {
  for (const m of ['server/discover', 'resources/list', 'nothing/here']) {
    const r = await rpc(m);
    assert.equal(r.status, 200);
    assert.equal(r.json.error.code, -32601, m);
    assert.equal(r.json.id, nextId - 1);
  }
  const g = await call(undefined, { method: 'GET' });
  assert.equal(g.status, 405);
  assert.equal(g.headers.allow, 'POST');
});

test('a body with a multibyte character split between two chunks is read whole', async () => {
  const id = 'ü€😀 ok';
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'rule', arguments: { id } } }));
  // Cut inside the euro sign (3 bytes): the second byte of it.
  const cut = body.indexOf(Buffer.from('€')) + 1;
  const text = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': body.length } }, (res) => {
      let out = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { out += c; });
      res.on('end', () => resolve(out));
    });
    req.on('error', reject);
    req.write(body.subarray(0, cut));
    setTimeout(() => req.end(body.subarray(cut)), 100);
  });
  assert.ok(JSON.parse(text).result.content[0].text.startsWith(`No rule or file "${id}"`));
});

test('a bad body: not JSON → -32700, a batch or no method → -32600', async () => {
  assert.equal((await call('{not json')).json.error.code, -32700);
  assert.equal((await call([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).json.error.code, -32600);
  assert.equal((await call({ jsonrpc: '2.0', id: 1 })).json.error.code, -32600);
});

test('request check: an Origin header, a wrong Host or another content type gets 403', async () => {
  const msg = { jsonrpc: '2.0', id: 1, method: 'ping' };
  for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`, 'https://evil.example']) {
    assert.equal((await call(msg, { headers: { origin } })).status, 403, origin);
  }
  assert.equal((await call(msg, { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await call(msg, { headers: { host: `localhost:${port}` } })).status, 200);
  assert.equal((await call(msg, { headers: { 'content-type': 'text/plain' } })).status, 403);
  assert.equal((await call(msg, { headers: { 'content-type': 'application/jsonx' } })).status, 403);
  assert.equal((await call(msg, { headers: { 'content-type': 'application/json; charset=utf-8' } })).status, 200);
  assert.equal((await call(msg, { headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 403);
});

test('the page routes still work as before', async () => {
  const get = await call(undefined, { method: 'GET', pathname: '/api/board' });
  assert.equal(get.status, 200);
  assert.ok(get.json.features.some((f) => f.key === 'app/board'));
  assert.equal((await call({ action: 'x' }, { pathname: '/api/act' })).status, 403, 'a POST without Origin is still refused');
  assert.equal((await call({ action: 'x' }, { pathname: '/api/act', headers: { origin: `http://127.0.0.1:${port}` } })).status, 400);
});

test('features: open features with stage, Now, Next and what waits for me', async () => {
  const t = textOf(await tool('features', {}));
  assert.match(t, /^\d+ open features?/);
  assert.match(t, /^- app\/board · Build and review · Now: wire the board · Next: 01 First ticket/m);
  assert.match(t, /^- app\/big · Plan/m);
  assert.ok(t.length < 40_000);
  assert.doesNotMatch(t, /^\s*[{[]/);
});

test('features folder: the worktree of a feature, and the repo main checkout', async () => {
  const wt = textOf(await tool('features', { folder: tree }));
  assert.match(wt, new RegExp(`is the worktree of feature app/board \\(repo app, branch me-board\\)`));
  assert.match(wt, /No session works in this folder now\./);
  const sub = textOf(await tool('features', { folder: path.join(tree, 'src', 'gone') }));
  assert.match(sub, /worktree of feature app\/board/);
  const main = textOf(await tool('features', { folder: path.join(projects, 'app') }));
  assert.match(main, /main checkout of repo app/);
  const none = await tool('features', { folder: os.tmpdir() });
  assert.equal(none.result.isError, true);
  assert.match(textOf(none), /No feature has/);
});

test('features folder: the item a working session in that folder works on', async () => {
  const start = await call({ key: 'app/board', cwd: tree, prompt: 'x', name: 'mcp slow test', item: '01 First ticket' }, { pathname: '/api/start', headers: { origin: `http://127.0.0.1:${port}` } });
  assert.equal(start.status, 200, start.text);
  // The tool reads the list of `claude agents` that the server polls every second.
  let t = '';
  for (let i = 0; i < 20 && !/works on/.test(t); i++) {
    await new Promise((r) => setTimeout(r, 300));
    t = textOf(await tool('features', { folder: tree }));
  }
  assert.match(t, /\(working\) works on: 01 First ticket — feature app\/board/);
});

test('feature: the resume brief, by the full key or the end of it', async () => {
  const r = await tool('feature', { key: 'app/board' });
  assert.ok(!r.result.isError);
  const t = textOf(r);
  assert.match(t, /^# Resume brief: /);
  assert.match(t, /Stage: Build/);
  assert.match(t, /Which week starts the board\?/);
  assert.match(textOf(await tool('feature', { key: 'board' })), /^# Resume brief: /);
});

test('feature: the last-visit time is not written (the page route does write it)', async () => {
  const unseen = async (key) => (await call(undefined, { method: 'GET', pathname: '/api/board' })).json.features.find((f) => f.key === key).unseen;
  assert.equal(await unseen('app/big'), true);
  await tool('feature', { key: 'app/big' });
  assert.equal(await unseen('app/big'), true, 'the tool is no visit');
  await call(undefined, { method: 'GET', pathname: '/api/feature?key=app/big' });
  assert.equal(await unseen('app/big'), false, 'the page route is a visit: the check can fail');
});

test('feature: an unknown key is a refusal that lists the keys', async () => {
  const r = await tool('feature', { key: 'app/nothing' });
  assert.equal(r.result.isError, true);
  const t = textOf(r);
  assert.match(t, /No feature "app\/nothing"/);
  assert.match(t, /^ {2}app\/board$/m);
  assert.match(t, /^ {2}app\/big$/m);
});

test('a missing key argument is a refusal, not a protocol error', async () => {
  const r = await tool('feature', {});
  assert.equal(r.result.isError, true);
  assert.match(textOf(r), /Argument "key" is required/);
});

test('feature: an answer over 40,000 characters is cut with "… N more lines" and how to narrow it', async () => {
  const t = textOf(await tool('feature', { key: 'app/big' }));
  assert.ok(t.length <= 40_000, `${t.length} characters`);
  assert.match(t, /\n… \d+ more lines: .+$/);
});

test('tickets: the queue items of a feature as text; an unknown key is a refusal', async () => {
  const t = textOf(await tool('tickets', { key: 'app/board' }));
  assert.match(t, /^feature: /);
  assert.match(t, /^ticket: 01 First ticket/m);
  assert.match(t, /file: Plans\/app\/board\/issues\/01-first\.md/);
  const bad = await tool('tickets', { key: 'nothing' });
  assert.equal(bad.result.isError, true);
  assert.match(textOf(bad), /No feature "nothing"/);
});

test('rule: a table row, a heading section, a gap line, a whole file; the file name is named', async () => {
  const row = textOf(await tool('rule', { id: 'P7' }));
  assert.match(row, /^Workflow\/01 Places\.md \(table row\):/);
  assert.match(row, /\| ID \| Place \| Holds \|\n\| P7 \| Plans \| one folder per feature \|/);
  assert.doesNotMatch(row, /P1 \|/);
  const lower = textOf(await tool('rule', { id: 'p7' }));
  assert.equal(lower, row);
  const sec = textOf(await tool('rule', { id: 'W8' }));
  assert.match(sec, /^Workflow\/04 Flows\.md \(section\):\n## W8 Feature work/);
  assert.match(sec, /### step\n\nmore of W8/);
  assert.doesNotMatch(sec, /W9|other/);
  const gap = textOf(await tool('rule', { id: 'G5' }));
  assert.match(gap, /Workflow\/07 Gaps\.md \(gap line\):\n- \[ \] G5 the gap line\n  - detail of G5$/);
  const file = textOf(await tool('rule', { id: '01 Places' }));
  assert.match(file, /^Workflow\/01 Places\.md \(file\):\n# Places/);
  assert.match(file, /P1 \| Inbox/);
  assert.match(textOf(await tool('rule', { id: 'README' })), /^Workflow\/README\.md \(file\):\n# Workflow — index/);
});

test('rule: an unknown ID or a removed one is a refusal that lists the files and their IDs', async () => {
  for (const id of ['P99', '~~P9~~', 'nonsense']) {
    const r = await tool('rule', { id });
    assert.equal(r.result.isError, true, id);
    const t = textOf(r);
    assert.match(t, new RegExp(`No rule or file "${id}"`));
    assert.match(t, /^ {2}01 Places: P1 P7$/m);
    assert.match(t, /^ {2}04 Flows: W1 W8 W9$/m);
    assert.match(t, /^ {2}README: /m);
  }
});

test('an unknown tool is -32602', async () => {
  const r = (await rpc('tools/call', { name: 'nothing', arguments: {} })).json;
  assert.equal(r.error.code, -32602);
  assert.match(r.error.message, /Unknown tool: nothing/);
  assert.equal((await rpc('tools/call', { name: 'features', arguments: [] })).json.error.code, -32602);
});

test('fit: a short list is whole; a long one is cut under the limit with a last line', async () => {
  // Importing the module starts the timers of model.mjs: point them all at the scratch folder and the stub.
  Object.assign(process.env, {
    LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data-unit'), LYNCEUS_PLUGINS: path.join(root, 'no-plugins'), LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_PROJECTS: projects,
    LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'), LYNCEUS_CLAUDE: path.join(here, 'stub-claude.mjs'), STUB_STATE: path.join(root, 'state-unit.json'), LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'),
  });
  const { fit, MAX_CHARS } = await import('../src/mcp-tools.mjs');
  assert.equal(fit(['a', 'b'], 'x'), 'a\nb');
  const lines = Array.from({ length: 2000 }, (_, i) => `line ${i} ${'.'.repeat(60)}`);
  const out = fit(lines, 'narrow with folder');
  assert.ok(out.length <= MAX_CHARS);
  assert.match(out, /^line 0 /);
  assert.match(out, /\n… \d+ more lines: narrow with folder$/);
  const kept = out.split('\n').length - 1;
  assert.equal(Number(out.match(/… (\d+) more/)[1]), 2000 - kept);
  const huge = fit(['x'.repeat(100_000), 'y'], 'n');
  assert.ok(huge.length <= MAX_CHARS);
  assert.match(huge, /… 1 more line \(the first line is cut too\): n$/);
});

// ---- ticket 02: next, tasks, agents ----------------------------------------------------------------------------
const pLog = () => (fs.existsSync(`${path.join(root, 'state.json')}.p.log`) ? fs.readFileSync(`${path.join(root, 'state.json')}.p.log`, 'utf8') : '');
const page = (pathname) => call(undefined, { method: 'GET', pathname }).then((r) => r.json);
const startSession = (body) => call(body, { pathname: '/api/start', headers: { origin: `http://127.0.0.1:${port}` } });
const until = async (fn, tries = 30) => { let v; for (let i = 0; i < tries && !(v = await fn()); i++) await new Promise((r) => setTimeout(r, 300)); return v; };

test('next: stage, what is missing, queue, agents, what waits, usage and the Do now line', async () => {
  const r = await tool('next', { key: 'board' });
  assert.ok(!r.result.isError, textOf(r));
  const t = textOf(r);
  assert.match(t, /^app\/board · stage Build and review/);
  assert.match(t, /^Now: wire the board$/m);
  assert.match(t, /^To leave Build and review: every active ticket is done \(tasks outside tickets are separate\) and the last review round/m);
  assert.match(t, /^Queue: no run for this feature\.$/m);
  assert.match(t, /^Agents: \d+ working, \d+ waiting/m);
  assert.match(t, /^Waits for the user: \d+/m);
  // The stub's meters are all under 100% (STUB_MODEL_WEEK_PCT not set): nothing is full.
  assert.match(t, /^Usage: Session \d+%.*Week \d+%.*Fable week 40%[^\n]*$/m);
  assert.doesNotMatch(t, /FULL/);
  const last = t.trim().split('\n').at(-1);
  assert.match(last, /^Do now: /);
  assert.ok(t.length < 6000, `${t.length} characters`);
  const bad = await tool('next', { key: 'app/nothing' });
  assert.equal(bad.result.isError, true);
  assert.match(textOf(bad), /No feature "app\/nothing"/);
  assert.equal((await tool('next', {})).result.isError, true);
});

test('next: no step fits: the count of open items by hand, the Next line of the note, and a Do now line that names no do call', async () => {
  // One ticket done, one ticket of a provider this build does not know: the queue takes none, and a done ticket is not open work.
  put('Plans/app/hold.md', '# Hold\n\n**Stage:** Build\n**Approach:** hold it\n**Next:** Resume when the vendor answers.\n');
  put('Plans/app/hold/issues/01-one.md', '# 01 — One\n\n**Status:** done\n');
  put('Plans/app/hold/issues/02-two.md', '# 02 — Two\n\n**Status:** ready-for-agent\n**Provider:** ghost\n');
  let t;
  try { t = textOf(await tool('next', { key: 'app/hold' })); } finally {
    fs.rmSync(path.join(vault, 'Plans/app/hold'), { recursive: true });
    fs.rmSync(path.join(vault, 'Plans/app/hold.md'));
  }
  assert.match(t, /^Progress: 1 of 2 tickets done$/m);
  assert.match(t, /^ {2}- start_item by hand: 1 open ticket or task the queue does not take now \("tickets app\/hold" says why\)$/m);
  assert.match(t, /^Next \(a line of the home note, not a step\): Resume when the vendor answers\.$/m);
  const now = t.split('\n').filter((l) => l.startsWith('Do now: '));
  assert.equal(now.length, 1);
  assert.match(now[0], /^Do now: No "do" step fits now: no item is ready \(Unknown provider "ghost" in the note\)\. Read "tickets app\/hold": .* tell the user and stop\.$/);
  assert.doesNotMatch(now[0], /\bdo \{/);
});

test('next: a ready Codex ticket is offered to the queue like a Claude one', async () => {
  put('Plans/app/hold.md', '# Hold\n\n**Stage:** Build\n**Approach:** hold it\n');
  put('Plans/app/hold/issues/01-one.md', '# 01 — One\n\n**Status:** ready-for-agent\n**Provider:** codex\n');
  let t;
  try { t = textOf(await tool('next', { key: 'app/hold' })); } finally {
    fs.rmSync(path.join(vault, 'Plans/app/hold'), { recursive: true });
    fs.rmSync(path.join(vault, 'Plans/app/hold.md'));
  }
  assert.match(t, /^ {2}- build · "Run all" · count 1 \(1 ready now\)/m);
  assert.match(t, /^ {2}- start_item · item Plans\/app\/hold\/issues\/01-one\.md · 01 One · ready for the queue$/m);
  assert.match(t, /\bdo \{"key":"app\/hold","step":"build","count":1\}/);
});

test('next: a plan feature names its page button; a running queue shows with its state', async () => {
  assert.match(textOf(await tool('next', { key: 'app/big' })), /Do now: .*(New planning session|Make worktree)/);
});

test('next: the steps offered now, the ones that are not with their reason, and Do now lines that name the do call', async () => {
  // Tickets: the ticket review.
  const tix = textOf(await tool('next', { key: 'app/tix' }));
  assert.match(tix, /^Steps offered now/m);
  assert.match(tix, /^ {2}- ticket_review · "Review tickets ›" · in \S+/m);
  assert.match(tix, /^ {2}- start_item · item Plans\/app\/tix\/issues\/01-one\.md · 01 One · ready for the queue · sonnet\/low$/m);
  assert.match(tix, /^Not offered:$/m);
  assert.match(tix, /^ {2}- deliver: the stage is Tickets, not Deliver$/m);
  assert.match(tix, /^Do now: do \{"key":"app\/tix","step":"ticket_review"\} \(on the page: "Review tickets ›"\)$/m);
  // Build and review with tickets that had no review yet: the ticket review first (W8 step 3), or the build without it.
  const unreviewed = textOf(await tool('next', { key: 'app/bld' }));
  assert.match(unreviewed, /^Do now: do \{"key":"app\/bld","step":"ticket_review"\} \(on the page: "Review tickets ›"\): the tickets get their review before the build\.$/m);
  assert.match(unreviewed, /^Do now: or build without it: do \{"key":"app\/bld","step":"build","count":1\} \(on the page: "Run all"\)$/m);
  // A tickets round exists: the queue ("Run all") with its count, or the one item. The round is removed after: later tests count rounds.
  const round = 'Plans/app/bld/reviews/round-1.md';
  put(round, '# Review round 1 — tickets of Bld\n\n**Round:** 1\n**Date:** 2026-12-09\n**Kind:** tickets\n**Repo:** app\n\n## Comments\n\nNothing found.\n');
  let board;
  try { board = textOf(await tool('next', { key: 'app/bld' })); } finally { fs.rmSync(path.join(vault, round)); }
  assert.match(board, /^ {2}- build · "Run all" · count 1 \(1 ready now\) · in \S+$/m);
  assert.match(board, /^ {2}- open_pr: /m);
  assert.match(board, /^Do now: do \{"key":"app\/bld","step":"build","count":1\} \(on the page: "Run all"\)$/m);
  assert.match(board, /^Do now: or one item: do \{"key":"app\/bld","step":"start_item","item":"Plans\/app\/bld\/issues\/01-one\.md"\} \(on the page: "Start session"\)$/m);
  // Deliver: the deliver step, and the rule to ask before a merge.
  const ship = textOf(await tool('next', { key: 'app/ship' }));
  assert.match(ship, /^ {2}- deliver · "Deliver ›" · in \S+/m);
  assert.match(ship, /^ {2}- monitor: the stage is Deliver, not Monitor$/m);
  assert.match(ship, /^Do now: do \{"key":"app\/ship","step":"deliver"\} \(on the page: "Deliver ›"\)\. It merges only when the profile says so; ask the user before any merge\.$/m);
  for (const t of [tix, board, ship]) assert.ok(t.length < 6000, `${t.length} characters`);
  // The page reads the same list: GET /api/feature has the steps, and the close step has the open work.
  const f = await page('/api/feature?key=app/tix');
  const st = f.steps.find((s) => s.step === 'ticket_review');
  assert.equal(st.offered, true);
  assert.deepEqual(f.steps.find((s) => s.step === 'close').open.tickets, [{ file: 'Plans/app/tix/issues/01-one.md', was: 'ready-for-agent' }]);
});

// What the page lists for a filter, worked out here from the page data (`/api/board-tasks`), not by the tool's code.
const pageRows = async () => {
  const p = await page('/api/board-tasks');
  return [...p.state.doing, ...p.state.blocked, ...p.state.needsMe, ...p.state.review, ...p.state.todo, ...p.noOwner, ...p.comments.flatMap((c) => c.rows)];
};
const rowCount = (t) => Number(t.match(/^(\d+) open rows?/)[1]);
const labels = (t) => [...t.matchAll(/^- \S+ · [^·\n]+ · (.+?) · note: /gm)].map((m) => m[1]).sort();

test('tasks: no filter gives every open row of the Tasks page, each with its note, file and full raw line', async () => {
  const rows = await pageRows();
  const t = textOf(await tool('tasks', {}));
  assert.equal(rowCount(t), rows.length);
  assert.deepEqual(labels(t), rows.map((r) => r.label.replace(/\s+/g, ' ').trim()).sort());
  assert.match(t, /^- todo · ai · .*Fix the label of #5658.* · note: board · feature: app\/board/m);
  assert.match(t, /^ {4}line: - \[ \] #ai \[FIX\] Fix the label of #5658 see https:\/\/docs\.google\.com\/document\/d\/x\/edit#heading=h\.abc 🔺 📅 2026-12-20$/m);
  assert.match(t, /^ {4}file: Plans\/app\/board\.md$/m);
  assert.doesNotMatch(t, /Example inside a fence/);
});

test('tasks: owner, week, repo and key give the rows of the page for that filter', async () => {
  const rows = await pageRows();
  const none = (r) => r.owner || 'none';
  const cases = [
    [{ owner: 'me' }, (r) => none(r) === 'me'],
    [{ owner: 'ai' }, (r) => none(r) === 'ai'],
    [{ owner: 'none' }, (r) => none(r) === 'none'],
    [{ repo: 'app' }, (r) => (r.group?.repo ?? r.feature?.key.split('/')[0]) === 'app'],
    [{ repo: 'nothing' }, () => false],
    [{ key: 'board' }, (r) => r.group?.key === 'app/board' || r.feature?.key === 'app/board'],
    [{ owner: 'ai', key: 'app/board' }, (r) => none(r) === 'ai' && (r.group?.key === 'app/board' || r.feature?.key === 'app/board')],
  ];
  for (const [args, keep] of cases) {
    const want = rows.filter(keep);
    const t = textOf(await tool('tasks', args));
    assert.equal(rowCount(t), want.length, JSON.stringify(args));
    assert.deepEqual(labels(t), want.map((r) => r.label.replace(/\s+/g, ' ').trim()).sort(), JSON.stringify(args));
  }
  // The week lists are the page's own (`week` of the data), which leave out the rows with no owner.
  const wk = (await page('/api/board-tasks')).week;
  for (const w of ['now', 'next', 'backlog']) {
    const t = textOf(await tool('tasks', { week: w }));
    assert.equal(rowCount(t), wk[w].length, w);
    assert.deepEqual(labels(t), wk[w].map((r) => r.label.replace(/\s+/g, ' ').trim()).sort(), w);
  }
  assert.ok(wk.now.length > 0 && wk.next.length > 0, 'the fixture has tasks in both weeks');
  assert.ok(rowCount(textOf(await tool('tasks', { owner: 'ai' }))) > 0, 'the filter is not empty by accident');
  assert.ok(rows.some((r) => r.kind === 'ticket'), 'the fixture has a ticket row');
});

test('tasks: a ticket row shows its file; refusals name the values', async () => {
  assert.match(textOf(await tool('tasks', { key: 'app/board' })), /^- \S+ · .* · 01 First ticket · note: .*\n {4}file: Plans\/app\/board\/issues\/01-first\.md$/m);
  const o = await tool('tasks', { owner: 'bob' });
  assert.equal(o.result.isError, true);
  assert.match(textOf(o), /Unknown owner "bob"\. Use one of: me, ai, none\./);
  assert.match(textOf(await tool('tasks', { week: 'soon' })), /Use one of: now, next, backlog\./);
  const k = await tool('tasks', { key: 'app/nothing' });
  assert.equal(k.result.isError, true);
  assert.match(textOf(k), /^ {2}app\/board$/m);
  assert.equal((await tool('tasks', { owner: 5 })).result.isError, true);
});

test('agents: a working session with its step, a waiting one with its question, screen and fingerprint', async () => {
  const none = textOf(await tool('agents', {}));
  assert.match(none, /^\d+ working, \d+ waiting/);
  // Session 1 is the slow one of the folder test above (it works for an hour). Session 2 stops with a question (STUB_FAIL=2).
  const ask = await startSession({ key: 'app/board', cwd: tree, prompt: 'x', name: 'mcp ask test', item: 'Medium one' });
  assert.equal(ask.status, 200, ask.text);
  const t = await until(async () => { const x = textOf(await tool('agents', { key: 'app/board' })); return /fingerprint:/.test(x) && /step: (?!none yet)/.test(x) && x; });
  assert.ok(t, 'a waiting session with a screen and a working one with a step');
  assert.match(t, /^\d+ working, 1 waiting in app\/board\./);
  assert.match(t, /^- \S{8,} · mcp slow test · item: 01 First ticket · working since \d{4}-\d\d-\d\d \d\d:\d\dZ · step: \S/m);
  assert.match(t, /^- \S{8,} · mcp ask test · item: Medium one · waiting since /m);
  assert.match(t, /^ {6}\| .*Which file should the stub change\?$/m);
  assert.match(t, /^ {4}choices: 1\. src\/queue\.mjs \| 2\. src\/model\.mjs \| 3\. Type something\. \| can type text$/m);
  const fp = t.match(/^ {4}fingerprint: (.+)$/m)[1];
  assert.deepEqual(JSON.parse(fp), ['Which file should the stub change?', [{ key: '1', label: 'src/queue.mjs' }, { key: '2', label: 'src/model.mjs' }, { key: '3', label: 'Type something.' }]]);
  // Without a key: the same two sessions; the working one has no screen.
  const all = textOf(await tool('agents', {}));
  assert.match(all, /^\d+ working, \d+ waiting \(all features\)\./);
  assert.match(all, /mcp ask test/);
  // `next` lists them too and its Do now line says to answer.
  const nx = textOf(await tool('next', { key: 'app/board' }));
  assert.match(nx, /^Agents: 1 working, 1 waiting/m);
  assert.match(nx, /^Do now: Answer the 1 waiting agent: "agents app\/board"/m);
});

test('agents: a waiting session with no screen gives a reason, not an error', async () => {
  fs.writeFileSync(`${path.join(root, 'state.json')}.nologs`, '');
  const r = await tool('agents', { key: 'app/board' });
  assert.ok(!r.result.isError, textOf(r));
  assert.match(textOf(r), /^ {4}screen: not available \(/m);
  fs.rmSync(`${path.join(root, 'state.json')}.nologs`);
  assert.equal((await tool('agents', { key: 'app/nothing' })).result.isError, true);
  assert.match(textOf(await tool('agents', { key: 'app/nothing' })), /No feature "app\/nothing"/);
});

test('none of the three tools starts a `claude -p` call', async () => {
  const before = pLog();
  for (const [name, args] of [['next', { key: 'app/board' }], ['next', { key: 'app/big' }], ['tasks', {}], ['tasks', { owner: 'ai' }], ['agents', {}], ['agents', { key: 'app/board' }]]) {
    assert.ok(!(await tool(name, args)).result.isError, name);
  }
  assert.equal(pLog(), before, 'the stub state file has a new -p call');
});

// ---- the tools that write a note ----------------------------------------------------------------------------------
// They run last: they change the scratch vault the read tests above count on.

const note = (rel) => fs.readFileSync(path.join(vault, rel), 'utf8');
const diff = (a, b) => { const x = a.split('\n'), y = b.split('\n'); return { added: y.filter((l) => !x.includes(l)), removed: x.filter((l) => !y.includes(l)) }; };
// The file and the full raw line of the first row of `tasks` whose text has `words`, as an agent copies them.
async function rowOf(words, args = {}) {
  const lines = textOf(await tool('tasks', args)).split('\n');
  const i = lines.findIndex((l) => l.startsWith('- ') && l.includes(words));
  assert.ok(i >= 0, `no row "${words}"`);
  return { file: lines[i + 1].replace(/^ {4}file: /, ''), line: lines[i + 2].replace(/^ {4}line: /, '') };
}
const lineIn = (text) => text.match(/^line: (.*)$/m)[1];
const BOARD = 'Plans/app/board.md';
const okText = async (name, args) => { const r = await tool(name, args); assert.ok(!r.result.isError, textOf(r)); return textOf(r); };
const refusal = async (name, args, re) => {
  const before = Object.fromEntries(['Plans/app/board.md', 'Tasks/Inbox.md', 'Tasks/Dashboard.md', 'Workflow/01 Places.md', 'Plans/app/board/issues/01-first.md'].map((f) => [f, note(f)]));
  const r = await tool(name, args);
  assert.equal(r.result.isError, true, `${name} ${JSON.stringify(args)} was not refused: ${textOf(r)}`);
  assert.match(textOf(r), re);
  for (const [f, text] of Object.entries(before)) assert.equal(note(f), text, `${f} changed`);
  return textOf(r);
};

test('task_add: one new line at the end of ## Tasks, the answer holds it, the note is otherwise unchanged', async () => {
  const before = note(BOARD);
  const t = await okText('task_add', { file: BOARD, text: 'Write the docs', owner: 'me', week: 'now', priority: 'high', due: '2026-12-31' });
  assert.equal(lineIn(t), '- [ ] #me #now Write the docs ⏫ 📅 2026-12-31');
  assert.match(t, /^Written to Plans\/app\/board\.md\./);
  assert.deepEqual(diff(before, note(BOARD)), { added: ['- [ ] #me #now Write the docs ⏫ 📅 2026-12-31'], removed: [] });
  const ai = await okText('task_add', { file: BOARD, text: 'Agent job', owner: 'ai', key: 'DEV', done_when: 'it runs', repo: 'app' });
  assert.equal(lineIn(ai), '- [ ] #ai [DEV] Agent job');
  assert.ok(note(BOARD).includes('- [ ] #ai [DEV] Agent job\n  - repo: app\n  - done when: it runs'));
  assert.match(textOf(await tool('tasks', { key: 'app/board' })), /Write the docs/);
});

test('task_add: no done when for an agent, a marker in the words, a refused note and a missing owner are refused', async () => {
  await refusal('task_add', { file: BOARD, text: 'x', owner: 'ai', repo: 'app' }, /needs "done when"/);
  await refusal('task_add', { file: BOARD, text: 'Do #ai thing', owner: 'me' }, /marker|tag/i);
  await refusal('task_add', { file: 'Workflow/01 Places.md', text: 'x', owner: 'me' }, /does not write to Workflow\/01 Places\.md/);
  await refusal('task_add', { file: 'Tasks/Dashboard.md', text: 'x', owner: 'me' }, /does not write to Tasks\/Dashboard\.md/);
  await refusal('task_add', { file: BOARD, text: 'x' }, /"owner" is required/);
  await refusal('task_add', { file: BOARD, text: 'Write the docs', owner: 'me', week: 'now', priority: 'high', due: '2026-12-31' }, /has this exact line already/);
});

test('task_set: each field writes its line, answers the new raw line, and the next call finds the task with it', async () => {
  let { file, line } = await rowOf('Medium one');
  for (const [args, expect] of [
    [{ field: 'week', value: 'next' }, /^- \[ \] #ai #next Medium one/],
    [{ field: 'priority', value: 'high' }, /Medium one.* ⏫/],
    [{ field: 'due', value: '2026-12-15' }, /📅 2026-12-15/],
    [{ field: 'state', value: 'doing' }, /^- \[\/\] /],
    [{ field: 'state', value: 'todo' }, /^- \[ \] /],
    [{ field: 'due', value: '' }, /^(?!.*📅)/],
    [{ field: 'week', value: 'none' }, /^- \[ \] #ai Medium one/],
    [{ field: 'priority', value: 'none' }, /^(?!.*⏫)/],
  ]) {
    const t = await okText('task_set', { file, line, ...args });
    line = lineIn(t);
    assert.match(line, expect, JSON.stringify(args));
    assert.ok(note(file).split('\n').includes(line), `the new line is in the note: ${line}`);
  }
  assert.equal((await rowOf('Medium one')).line, line, 'tasks shows the line the answer gave');
});

test('task_set: block writes the reason as a sub-line; a sub-line is set and removed; the answer names it', async () => {
  let { file, line } = await rowOf('Medium one');
  const b = await okText('task_set', { file, line, field: 'block', value: 'waits for the vendor' });
  assert.match(b, /^line: /m);
  assert.ok(note(file).includes(`${lineIn(b)}\n  - blocked: waits for the vendor\n`));
  line = lineIn(b);
  const s = await okText('task_set', { file, line, field: 'context', value: 'see the note' });
  assert.match(s, /^sub-line: {3}- context: see the note$/m);
  assert.equal(lineIn(s), line);
  const d = await okText('task_set', { file, line, field: 'done when', value: 'tests pass' });
  assert.match(d, /sub-line: {3}- done when: tests pass/);
  const gone = await okText('task_set', { file, line, field: 'context', value: '' });
  assert.match(gone, /^sub-line context: removed$/m);
  assert.ok(!note(file).includes('see the note'));
  await okText('task_set', { file, line, field: 'state', value: 'todo' });
  assert.ok(!note(file).includes('waits for the vendor'), 'a new state removes the blocked: line');
});

test('task_set: state done with a result is one edit: [x], the ✅ date and the result: sub-line', async () => {
  const { file, line } = await rowOf('Same words twice', {});
  assert.ok(file && line);
  const add = await okText('task_add', { file: BOARD, text: 'Finish me', owner: 'ai', repo: 'app', done_when: 'it is done' });
  const before = note(BOARD);
  const t = await okText('task_set', { file: BOARD, line: lineIn(add), field: 'state', value: 'done', result: ' shipped   in abc123 ' });
  assert.match(lineIn(t), /^- \[x\] #ai Finish me ✅ 2026-12-09$/);
  assert.match(t, /^sub-line: {3}- result: shipped in abc123$/m);
  assert.deepEqual(diff(before, note(BOARD)), { added: ['- [x] #ai Finish me ✅ 2026-12-09', '  - result: shipped in abc123'], removed: [add.match(/^line: (.*)$/m)[1]] });
  assert.ok(note(BOARD).includes('- [x] #ai Finish me ✅ 2026-12-09\n  - repo: app\n  - done when: it is done\n  - result: shipped in abc123\n'));
  await refusal('task_set', { file: BOARD, line: lineIn(t), field: 'state', value: 'done', result: 'again' }, /done already/);
  await refusal('task_set', { file: BOARD, line: lineIn(t), field: 'week', value: 'now', result: 'x' }, /result goes with field state and value done/);
});

test('task_set: wrong field or value, a done task, a missing value are refused with the values', async () => {
  const { file, line } = await rowOf('Medium one');
  await refusal('task_set', { file, line, field: 'colour', value: 'red' }, /Unknown field "colour"\. Use one of: state, block, week, priority, due, owner, done when, repo, context\./);
  await refusal('task_set', { file, line, field: 'state', value: 'paused' }, /Unknown state "paused"\. Use one of: todo, doing, done, cancelled\./);
  await refusal('task_set', { file, line, field: 'week', value: 'soon' }, /Week must be now, next or none/);
  await refusal('task_set', { file, line, field: 'priority', value: 'urgent' }, /Priority must be high, medium or none/);
  await refusal('task_set', { file, line, field: 'due', value: '2026-13-40' }, /YYYY-MM-DD/);
  await refusal('task_set', { file, line, field: 'week' }, /"value" is required/);
  await refusal('task_set', { file, line, field: 'result', value: 'x' }, /Unknown field "result"/);
  await refusal('task_set', { file, line, field: 'repo', value: 'no-such-folder' }, /not a folder under the projects folder/);
  await refusal('task_set', { file, line, field: 'owner', value: 'ai' }, /agent task needs/);
  await refusal('task_set', { file, line: '- [ ] a line that is not a task', field: 'week', value: 'now' }, /Read the line again with "tasks"/);
  await refusal('task_set', { file, line: '- [x] #ai Finish me ✅ 2026-12-09', field: 'sub', value: 'x' }, /Unknown field/);
  await refusal('task_set', { file, line: '- [x] #ai Finish me ✅ 2026-12-09', field: 'context', value: 'x' }, /done task keeps its context line/);
});

test('a changed line is a Conflict that says to read the line again; a line twice in a note is refused too; nothing is written', async () => {
  const { file, line } = await rowOf('Medium one');
  const msg = await refusal('task_set', { file, line: line.replace('Medium', 'Medum'), field: 'week', value: 'now' }, /This line changed since you read it: "- \[ \] #ai Medum one/);
  assert.match(msg, /Read the line again with "tasks" \(the full raw line\), then call again\.$/);
  assert.doesNotMatch(msg, /Reload|page/);
  const twice = await refusal('task_set', { file, line: '- [ ] #me Same words twice', field: 'week', value: 'now' }, /is 2 times in the note/);
  assert.match(twice, /Read the line again with "tasks"/);
});

test('refused notes: Workflow/, Tasks/Dashboard.md, Backlog, Done, Activity log and generated write nothing', async () => {
  for (const f of ['Workflow/01 Places.md', 'workflow/01 places.md', 'Tasks/Dashboard.md', 'Tasks/Backlog.md', 'Tasks/Done.md', 'Tasks/Activity log.md', 'Tasks/generated/mirror.md']) {
    await refusal('task_set', { file: f, line: '- [ ] #me view line', field: 'week', value: 'now' }, /does not write to/);
    await refusal('decision_add', { file: f, text: 'x' }, /does not write to/);
    await refusal('note_act', { action: 'deleteTask', args: { file: f, line: '- [ ] #me view line' } }, /does not write to/);
  }
  await refusal('task_set', { file: '../outside.md', line: '- [ ] a', field: 'week', value: 'now' }, /Not a note in the vault/);
});

test('task_move: the task and its sub-lines go to another note; the answer holds the new file and line', async () => {
  const add = await okText('task_add', { file: BOARD, text: 'Move me', owner: 'ai', repo: 'app', done_when: 'moved' });
  const to = 'Tasks/Inbox.md';
  const [a, b] = [note(BOARD), note(to)];
  const t = await okText('task_move', { file: BOARD, line: lineIn(add), to });
  assert.match(t, /^Written to Tasks\/Inbox\.md\./);
  assert.equal(lineIn(t), '- [ ] #ai Move me');
  assert.equal(note(BOARD), a.replace('- [ ] #ai Move me\n  - repo: app\n  - done when: moved\n', ''));
  assert.equal(note(to), `${b.replace(/\n*$/, '')}\n- [ ] #ai Move me\n  - repo: app\n  - done when: moved\n`.replace(/\n$/, b.endsWith('\n') ? '\n' : ''));
  await refusal('task_move', { file: to, line: '- [ ] #ai Move me', to: 'Tasks/Backlog.md' }, /does not read Tasks\/Backlog\.md|does not write to/);
  await refusal('task_move', { file: to, line: '- [ ] #ai Move me', to }, /in this note already/);
});

test('the busy check is one function: text and move through the tools and through /api/act give the same refusal while an agent works', async () => {
  await okText('task_add', { file: BOARD, text: 'Busy target', owner: 'me' });
  const started = await startSession({ key: 'app/board', cwd: tree, prompt: `Look at the note ${vault}/Plans/app/board.md.`, name: 'mcp slow busy test', item: 'Busy target' });
  assert.equal(started.status, 200, started.text);
  // The tool reads the sessions the server polls every second.
  assert.ok(await until(async () => /Busy target.*agent working/.test(textOf(await tool('tasks', {})))), 'the task shows its working agent');
  const { file, line } = await rowOf('Busy target');
  const move = await refusal('task_move', { file, line, to: 'Tasks/Inbox.md' }, /An agent session works on this task \(working\): move it after it stops\./);
  const text = await refusal('note_act', { action: 'text', args: { file, line, text: 'New words' } }, /An agent session works on this task \(working\): change its text after it stops\./);
  assert.ok(move && text);
  const page = await call({ action: 'text', file, line, text: 'New words' }, { pathname: '/api/act', headers: { origin: `http://127.0.0.1:${port}` } });
  assert.equal(page.status, 400);
  assert.equal(page.json.error, text);
  assert.equal(note(file).includes('New words'), false);
  // Other changes of the same task are not busy.
  await okText('task_set', { file, line, field: 'priority', value: 'medium' });
});

test('ticket_status: expect is required; a changed status is a Conflict; the right expect writes the line and answers it', async () => {
  const f = 'Plans/app/board/issues/01-first.md';
  await refusal('ticket_status', { file: f, status: 'done' }, /"expect" is required/);
  const stale = await refusal('ticket_status', { file: f, status: 'done', expect: 'needs-human' }, /changed since you read it/);
  assert.match(stale, /Read the status again with "tickets", then call again\.$/);
  await refusal('ticket_status', { file: 'Workflow/01 Places.md', status: 'done', expect: '' }, /does not write to Workflow\/01 Places\.md/);
  await refusal('ticket_status', { file: f, status: 'finished', expect: 'ready-for-agent' }, /Unknown ticket status/);
  const before = note(f);
  const t = await okText('ticket_status', { file: f, status: 'done', expect: '**Status:** ready-for-agent' });
  assert.equal(lineIn(t), '**Status:** done');
  assert.deepEqual(diff(before, note(f)), { added: ['**Status:** done'], removed: ['**Status:** ready-for-agent'] });
  assert.equal(lineIn(await okText('ticket_status', { file: f, status: 'cancelled (not needed)', expect: 'done' })), '**Status:** cancelled (not needed)');
});

test('decision_add: one line under ## Decisions, answered', async () => {
  const before = note(BOARD);
  const t = await okText('decision_add', { file: BOARD, text: 'Use SQLite', why: 'it is built in' });
  assert.match(lineIn(t), /^- 2026-12-09 Use SQLite — why: it is built in$/);
  assert.deepEqual(diff(before, note(BOARD)), { added: [lineIn(t)], removed: [] });
  await refusal('decision_add', { file: BOARD, text: ' ' }, /"text" is required/);
});

test('research_answer: the answer goes under its question; a question that is twice, or has an answer, is refused', async () => {
  const f = 'Plans/app/board/issues/01-first.md';
  await refusal('research_answer', { file: f, question: 'Which API?', answer: 'REST' }, /2 times in the note/);
  put('Plans/app/board/issues/02-second.md', '# 02 — Second\n\n**Status:** ready-for-agent\n\n## Research\n\n- question: Which store?\n');
  const g = 'Plans/app/board/issues/02-second.md';
  const t = await okText('research_answer', { file: g, question: 'Which store?', answer: 'SQLite' });
  assert.equal(lineIn(t), '  - answer: SQLite');
  assert.match(note(g), /- question: Which store\?\n  - answer: SQLite\n$/);
  await refusal('research_answer', { file: g, question: 'Which store?', answer: 'again' }, /already has an answer/);
  // A question under a task is found among that task's sub-lines, by the task's raw line.
  const task = await okText('task_add', { file: BOARD, text: 'Task with a question', owner: 'me' });
  fs.writeFileSync(path.join(vault, BOARD), note(BOARD).replace(`${lineIn(task)}\n`, `${lineIn(task)}\n  - question: Which color?\n`));
  const under = await okText('research_answer', { file: BOARD, line: lineIn(task), question: 'Which color?', answer: 'blue' });
  assert.equal(lineIn(under), '    - answer: blue');
  assert.ok(note(BOARD).includes(`${lineIn(task)}\n  - question: Which color?\n    - answer: blue\n`));
  await refusal('research_answer', { file: BOARD, line: '- [ ] #me Not there', question: 'Which color?', answer: 'x' }, /Read the line again with "tasks"/);
});

test('comment_drop: [-] with its reason in one edit; "Open again" on the page still works', async () => {
  const round = 'Plans/app/board/reviews/round-1.md';
  put(round, '# Review round 1 — board\n\n**Round:** 1\n\n## Comments\n\n- [ ] Rename the helper\n- [x] Fixed one\n');
  const before = note(round);
  const t = await okText('comment_drop', { file: round, line: '- [ ] Rename the helper', reason: ' not   needed here ' });
  assert.equal(lineIn(t), '- [-] Rename the helper');
  assert.equal(note(round), before.replace('- [ ] Rename the helper\n', '- [-] Rename the helper\n  - blocked: not needed here\n'));
  const open = await call({ action: 'task', file: round, line: '- [-] Rename the helper', to: 'todo' }, { pathname: '/api/act', headers: { origin: `http://127.0.0.1:${port}` } });
  assert.equal(open.status, 200, open.text);
  assert.equal(note(round), before);
  await refusal('comment_drop', { file: round, line: '- [x] Fixed one', reason: 'why' }, /fixed comment is the record of a fix/);
  await refusal('comment_drop', { file: round, line: '- [ ] Rename the helper', reason: 'x'.repeat(301) }, /300 characters/);
  await refusal('comment_drop', { file: BOARD, line: '- [ ] #me Same words twice', reason: 'why' }, /not a review comment/);
  await refusal('comment_drop', { file: round, line: '- [ ] Not there', reason: 'why' }, /Read the line again with "tasks"/);
});

test('note_act: other page edits work; close, the internal actions and an unknown action are refused and write nothing', async () => {
  const add = await okText('task_add', { file: BOARD, text: 'Delete me', owner: 'me' });
  const t = await okText('note_act', { action: 'deleteTask', args: { file: BOARD, line: lineIn(add) } });
  assert.match(t, /^Written to Plans\/app\/board\.md\./);
  assert.ok(!note(BOARD).includes('Delete me'));
  const key = await okText('note_act', { action: 'key', args: { file: BOARD, key: 'Now', value: 'tools done' } });
  assert.match(note(BOARD), /\n\*\*Now:\*\* tools done\n/);
  assert.match(key, /^Written to Plans\/app\/board\.md\./);
  const f = 'Plans/app/board/issues/01-first.md';
  await refusal('note_act', { action: 'close', args: { file: BOARD, tasks: 'cancel' } }, /"do close".*user says yes first/);
  assert.doesNotMatch(note(BOARD), /\*\*Closed:\*\*/);
  // `key` writes the Closed and Stage lines too: the same two rules hold, and the note stays byte for byte as it was.
  const before = note(BOARD);
  await refusal('note_act', { action: 'key', args: { file: BOARD, key: 'Closed', value: '2026-12-10' } }, /"do close".*user says yes first/);
  await refusal('note_act', { action: 'key', args: { file: BOARD, key: 'Stage', value: 'Done' } }, /stage is computed.*never sets it/);
  await refusal('note_act', { action: 'key', args: { file: BOARD, key: 'Stage', value: '' } }, /stage is computed/);
  assert.equal(note(BOARD), before);
  assert.doesNotMatch(note(BOARD), /\*\*Closed:\*\*/);
  await refusal('note_act', { action: 'worktree', args: { file: BOARD, repo: 'app', folder: '/tmp/x', branch: 'me-x' } }, /Unknown action "worktree"\. Use one of: /);
  await refusal('note_act', { action: 'newFeature', args: { repo: 'app', title: 'Nope' } }, /Unknown action "newFeature"/);
  await refusal('note_act', { action: 'unworktree', args: { file: BOARD, line: 'x' } }, /Unknown action/);
  assert.equal(fs.existsSync(path.join(vault, 'Plans/app/nope.md')), false);
  await refusal('note_act', { action: 'nothing' }, /Unknown action "nothing"/);
  await refusal('note_act', { action: 'week', args: 'x' }, /"args" must be an object/);
  await refusal('note_act', { args: {} }, /"action" is required/);
  assert.ok(note(f).length);
});

test('none of the write tools starts a `claude -p` call', async () => {
  const before = pLog();
  await okText('task_add', { file: BOARD, text: 'One more', owner: 'me' });
  await okText('decision_add', { file: BOARD, text: 'Another decision' });
  assert.equal(pLog(), before);
});

const customStages = [
  { id: 'draft', label: 'Draft', done: 'hasPlan' },
  { id: 'make', label: 'Make', done: 'reviewed' },
  { id: 'ship', label: 'Ship', done: 'delivered', aliases: ['Deliver'] },
  { id: 'watch', label: 'Soak', done: 'monitored' },
  { id: 'end', label: 'Closed', done: 'closed', final: true },
];
function withStages(t, stages) {
  const file = path.join(root, 'none.json');
  fs.writeFileSync(file, JSON.stringify({ workflows: { app: stages } }));
  t.after(() => fs.unlinkSync(file));
}

for (const [label, step] of [['Ship', 'deliver'], ['Soak', 'monitor']]) {
  test(`next and the page offer ${step} at ${label} with the original step id`, async (t) => {
    withStages(t, customStages);
    put('Plans/app/custom.md', `# Custom\n\n**Stage:** ${label}\n`);
    put('Plans/app/custom/issues/01-test.md', '# Test\n\n**Status:** done\n');
    git(path.join(projects, 'app'), 'update-ref', 'refs/heads/custom', 'HEAD');
    await confirmReview('app/custom');
    const f = await page('/api/feature?key=app/custom');
    assert.equal(f.stage, label);
    assert.equal(f[step].open, true);
    assert.ok(f[step].prompt);
    assert.deepEqual(f.steps.filter((s) => ['deliver', 'monitor'].includes(s.step) && s.offered).map((s) => s.step), [step]);
    const next = await okText('next', { key: f.key });
    assert.ok(next.startsWith(`app/custom · stage ${label}`));
    const line = next.split('\n').find((l) => l.startsWith('Do now:'));
    assert.ok(line.includes(`"step":"${step}"`) && line.includes(label), line);
  });
}

test('next has no suggested call for a file fact, even under the id deliver', async (t) => {
  withStages(t, [{ id: 'deliver', label: 'Audit', done: 'file:audit.md' }, ...customStages.map(s => ({ ...s, aliases: [] }))]);
  put('Plans/app/audit.md', '# Audit\n\n**Stage:** Audit\n');
  const text = await okText('next', { key: 'app/audit' });
  assert.match(text, /^Do now: No "do" step fits stage Audit\./m);
  assert.doesNotMatch(text, /^Do now: .*do \{/m);
});

test('feature and next report stale pins and every workflow error while fallback moves stay blocked', async (t) => {
  withStages(t, [{ id: 'invalid', done: 'unknown' }]);
  put('Plans/app/broken.md', '# Broken\n\n**Stage:** Lost\n');
  const f = await page('/api/feature?key=app/broken');
  assert.equal(f.workflowSource, 'builtin');
  assert.equal(f.stageSource, 'files');
  assert.equal(f.stalePin.word, 'Lost');
  assert.ok(f.workflowErrors.length >= 4);
  for (const tool of ['feature', 'next']) {
    const lines = (await okText(tool, { key: f.key })).split('\n');
    for (const error of f.workflowErrors) assert.ok(lines.includes(`Workflow: ${error}`), error);
    assert.ok(lines.some((l) => l.includes('Lost') && l.includes(f.stalePin.labels.join(', '))));
  }
  for (const key of ['app/broken', 'app/ship']) {
    const pageData = await page('/api/feature?key=' + key);
    assert.ok(pageData.stages.every((s) => s.state === 'current' ? s.allowed : !s.allowed && s.why));
  }
});

test('a stale pin alone blocks other destinations, and a reserved repo name still permits planning', async (t) => {
  withStages(t, customStages);
  put('Plans/app/stale.md', '# Stale\n\n**Stage:** Lost\n');
  const stale = await page('/api/feature?key=app/stale');
  assert.deepEqual(stale.stalePin, { word: 'Lost', labels: customStages.map((s) => s.label) });
  assert.ok(stale.stages.filter((s) => s.state !== 'current').every((s) => !s.allowed && s.why.includes('Lost')));
  put('Plans/default/first.md', '# First\n\n**Stage:** Plan\n');
  const next = await okText('next', { key: 'default/first' });
  assert.match(next, /always means the fallback/);
  assert.match(next, /^Do now: do .*"step":"plan"/m);
});

test('both session routes carry only the linked workflow names needed for signals', async (t) => {
  withStages(t, customStages);
  const id = '01550000-1234-4321-8123-000000000004';
  const timestamp = new Date().toISOString();
  const log = [
    { type: 'session_meta', payload: { id, cwd: tree, timestamp } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Check the board' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: '::signal {"type":"stage","to":"Deliver"}' } },
  ];
  fs.writeFileSync(path.join(root, 'codex', `rollout-test-${id}.jsonl`), log.map((row) => JSON.stringify({ timestamp, ...row })).join('\n') + '\n');
  const summary = await until(async () => (await page('/api/sessions')).find((s) => s.id === 'codex:' + id));
  assert.ok(summary);
  const detail = await page('/api/session?id=' + summary.id);
  for (const s of [summary, detail]) {
    const link = s.features.find((f) => f.key === 'app/board');
    assert.deepEqual(link.stages.find((stage) => stage.id === 'ship'), { id: 'ship', label: 'Ship', aliases: ['Deliver'] });
  }
  assert.equal(detail.signals[0].to, 'Deliver', 'the original signal stays in the log');
});

test('incomplete local JSON keeps Board and next readable and blocks writes until repair', async (t) => {
  t.after(() => fs.unlinkSync(local));
  const file = 'Plans/app/ship.md';
  const before = note(file);
  const post = () => call({ action: 'close', tasks: 'keep', file },
    { pathname: '/api/act', headers: { origin: `http://127.0.0.1:${port}` } });
  fs.writeFileSync(local, '{"workflows":{');
  const board = await page('/api/board');
  assert.ok(board.features.some(f => f.key === 'app/ship'));
  assert.match(await okText('next', { key: 'app/ship' }), /Workflow: .*settings/i);
  assert.match(await okText('next', { key: 'cold/soak' }), /Workflow: .*settings/i);
  assert.equal((await post()).status, 400);
  assert.equal(note(file), before);
  fs.writeFileSync(local, '{}');
  assert.equal((await page('/api/feature?key=app/ship')).deliver.open, true);
});

test('a stale Close for the sibling of a spec cannot replace the home note', async (t) => {
  withStages(t, []);
  const file = 'Plans/app/legacy.md';
  const spec = 'Plans/app/legacy/spec.md';
  put(spec, '# Legacy\n');
  const r = await call({ action: 'close', tasks: 'keep', file },
    { pathname: '/api/act', headers: { origin: `http://127.0.0.1:${port}` } });
  assert.equal(r.status, 409);
  assert.equal(fs.existsSync(path.join(vault, file)), false);
  assert.equal(note(spec), '# Legacy\n');
});

test('short project workflows keep outstanding tasks on both open lists', async t => {
  t.after(() => fs.unlinkSync(local));
  const file = 'Plans/ongoing/project.md';
  put(file, '# Ongoing\n\n## Tasks\n- [ ] #me Check inventory\n');
  fs.writeFileSync(local, JSON.stringify({ workflows: { ongoing: [customStages[2], customStages[4]] } }));
  const detail = () => page('/api/feature?key=ongoing');
  assert.ok(await until(async () => (await detail()).workflowSource === 'repo'));
  const f = await detail();
  assert.equal(f.progress.total, 1);
  assert.equal(f.progress.done, 0);
  assert.equal(f.finished, false);
  assert.match(await okText('features', {}), /ongoing · Ship/);
  assert.ok((await pageRows()).some(r => r.file === file && r.label === 'Check inventory'));
  put(file, note(file).replace('[ ]', '[x]'));
  assert.equal((await detail()).finished, true);
});

test('project backlog tasks hold delivery on both open lists without absorbing child features', async t => {
  t.after(() => fs.unlinkSync(local));
  const file = 'Plans/inventory/project.md', backlog = 'Plans/inventory/backlog.md';
  put(file, '# Inventory\n\n- [x] #me Count stock\n');
  put(backlog, '# Backlog\n- [ ] #me Check inventory\n- [-] #ai Dropped\n- [ ] Untagged\n');
  put('Plans/inventory/child.md', '# Child\n**Kind:** feature\n- [ ] #me Child task\n');
  put('Plans/inventory/child/plan.md', '- [ ] #ai Child plan task\n');
  fs.writeFileSync(local, JSON.stringify({ workflows: { inventory: [customStages[2], customStages[4]] } }));
  const detail = () => page('/api/feature?key=inventory');
  assert.ok(await until(async () => (await detail()).workflowSource === 'repo'));
  assert.match(await okText('features', {}), /inventory · Ship/);
  const row = (await pageRows()).find(r => r.file === backlog);
  assert.equal(row?.group.key, 'inventory');
  assert.deepEqual((await detail()).progress, { unit: 'tasks', done: 1, total: 2 });
  const close = await call({ action: 'close', tasks: 'keep', file },
    { pathname: '/api/act', headers: { origin: `http://127.0.0.1:${port}` } });
  assert.equal(close.status, 400);
  assert.doesNotMatch(note(file), /Closed/);
  put(backlog, note(backlog).replace('[ ] #me', '[ ] #ai'));
  const agent = (await pageRows()).find(r => r.file === backlog);
  assert.equal(agent.start.ready, false);
  assert.match(agent.start.why, /only the tasks of its home note/);
  put(backlog, note(backlog).replace('[ ] #ai', '[x] #ai'));
  assert.equal((await detail()).finished, true);
  assert.doesNotMatch(await okText('features', {}), /inventory · /);
  assert.ok((await pageRows()).some(r => r.group.key === 'inventory/child' && r.label === 'Child task'));
});

// Warm the main profile and prove the move would otherwise be allowed. The
// stricter session arrives after that read, with no request to index it.
async function lateSession(t, repo) {
  const main = path.join(projects, repo), cwd = main + '-session';
  fs.mkdirSync(main);
  fs.mkdirSync(cwd);
  git(main, 'init', '-q', '-b', 'main');
  git(main, 'commit', '-q', '--allow-empty', '-m', 'delivered');
  git(main, 'update-ref', 'refs/heads/work', 'HEAD');
  fs.writeFileSync(path.join(root, 'profiles', repo + '-session.json'), JSON.stringify({ config: { review: { pr: '/open-pr' } } }));
  const file = `Plans/${repo}/work.md`, control = `Plans/${repo}/control.md`;
  const before = '# Work\n**Kind:** feature\n**Stage:** Plan\n\n## Tasks\n- [x] Built\n';
  put(file, before);
  put(control, before);
  const settings = auto => fs.writeFileSync(local, JSON.stringify({ workflows: { [repo]: [
    { id: 'plan', label: 'Plan', done: 'hasPlan', auto }, customStages[2], customStages[4],
  ] } }));
  settings(false);
  t.after(() => fs.unlinkSync(local));
  const detail = () => page(`/api/feature?key=${repo}/work`);
  assert.ok(await until(async () => (await detail()).steps.some(s => s.step === 'close' && s.offered)));
  const id = randomUUID(), timestamp = new Date().toISOString();
  fs.writeFileSync(path.join(root, 'codex', `rollout-test-${id}.jsonl`), [
    { type: 'session_meta', payload: { id, cwd, timestamp } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Review ' + path.join(vault, file) } },
  ].map(row => JSON.stringify({ timestamp, ...row })).join('\n') + '\n');
  return { file, before, control, settings, detail };
}

test('automatic pins refresh a late session before the settings scan without a GET', async t => {
  const { file, before, control, settings, detail } = await lateSession(t, 'lateauto');
  settings(true);
  assert.ok(await until(() => note(control).includes('**Stage:** Ship')));
  assert.equal(note(file), before);
  assert.match((await detail()).workflowErrors.join(), /reviewed/);
});

for (const [repo, edit] of [
  ['lateclose', { action: 'close', tasks: 'keep' }],
  ['latekey', { action: 'key', key: 'Closed', value: '2026-12-26' }],
  ['latepin', { action: 'key', key: 'Stage', value: 'Ship' }],
]) {
  test(`${edit.key || 'Close'} refreshes a late session before the write without a GET`, async t => {
    const { file, before } = await lateSession(t, repo);
    const result = await call({ ...edit, file },
      { pathname: '/api/act', headers: { origin: `http://127.0.0.1:${port}` } });
    assert.equal(result.status, 400, result.text);
    assert.match(result.json.error, /reviewed/);
    assert.equal(note(file), before);
  });
}

test('a settings-only auto edit persists the new stage after watchers settle', async t => {
  t.after(() => fs.unlinkSync(local));
  const file = 'Plans/live/soak.md';
  const before = '# Live\n**Stage:** Soak\n**Monitored:** 2026-12-26 ok\n\n## Tasks\n- [x] Built\n';
  const settings = auto => JSON.stringify({ workflows: { live: customStages.map(s => s.id === 'watch' ? { ...s, auto } : s) } });
  fs.writeFileSync(local, settings(false));
  put(file, before);
  put('Plans/live/soak/reviews/round-1.md', '# Review\n**Review:** No findings\n');
  const detail = () => page('/api/feature?key=live/soak');
  assert.ok(await until(async () => {
    const f = await detail();
    return f.stage === 'Soak' && !f.workflowErrors.length && !f.blockedPin;
  }));
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(note(file), before);
  fs.writeFileSync(local + '.tmp', settings(true));
  fs.renameSync(local + '.tmp', local);
  assert.ok(await until(() => note(file) === before.replace('**Stage:** Soak', '**Stage:** Closed')), note(file));
  assert.equal((await detail()).stageMoved, null);
});

test('changed PR facts persist an automatic Ship move without another note event', async (t) => {
  withStages(t, customStages.map(s => s.id === 'ship' ? { ...s, auto: true } : s));
  git(path.join(projects, 'app'), 'init', '-q', '--bare', path.join(root, 'origin.git'));
  git(path.join(projects, 'app'), 'remote', 'add', 'origin', path.join(root, 'origin.git'));
  const file = 'Plans/app/refresh.md';
  const url = 'https://github.com/example/app/pull/42';
  const state = (state) => fs.writeFileSync(path.join(root, 'gh.json'), JSON.stringify({ [url]: { state, reviewDecision: 'APPROVED' } }));
  const detail = () => page('/api/feature?key=app/refresh');
  state('OPEN');
  put(file, '# Refresh\n**Stage:** Ship\n**PR:** ' + url + '\n\n## Tasks\n- [x] Built\n');
  put('Plans/app/refresh/reviews/round-1.md', '# Review\n**Review:** No findings\n');
  assert.ok(await until(async () => {
    const f = await detail();
    return f.stage === 'Ship' && !f.workflowErrors.length && !f.blockedPin;
  }));
  // Let the two-second note watcher and the profile retry drain before changing only the stub.
  await new Promise(resolve => setTimeout(resolve, 2400));
  const before = note(file);
  assert.match(before, /Stage:\*\* Ship/);
  state('MERGED');
  assert.ok(await until(async () => (await detail()).stage === 'Soak'));
  assert.ok(await until(() => note(file) === before.replace('**Stage:** Ship', '**Stage:** Soak')), note(file));
  assert.equal((await detail()).stageMoved, null);
});

test('MCP Cyrillic title, ID conflict and first manual review without a folder', async () => {
  const input = { repo: 'soloapp', title: 'Проверка данных' };
  const key = 'soloapp/proverka-dannyh';
  const file = 'Plans/' + key + '.md';
  assert.match(await okText('feature_new', input), /soloapp\/proverka-dannyh/);
  await refusal('feature_new', input, /already exists/);
  await refusal('feature_new', { ...input, slug: '../unsafe' }, /identifier/);
  assert.match(await okText('feature_new', { ...input, slug: 'other' }), /soloapp\/other/);
  assert.match(await okText('feature', { key }), /Проверка данных/);
  await okText('task_add', { file, owner: 'ai', repo: 'soloapp', text: 'Read', done_when: 'Read it' });
  await okText('task_set', { file, line: '- [ ] #ai Read', field: 'state', value: 'done' });
  assert.match(await okText('next', { key }), /"step":"review"/);
  await okText('note_act', { action: 'round', args: { folder: 'Plans/' + key, expect: 1, clean: true, comments: [] } });
  assert.equal((await page('/api/feature?key=' + encodeURIComponent(key))).review.rounds[0].status, 'clean');
});

for (const check of ['round conflict', 'Deliver placeholders']) test('manual review: ' + check, async () => {
  const slug = check.startsWith('round') ? 'race' : 'template';
  const repo = 'manual' + slug, key = repo + '/' + slug, file = 'Plans/' + key + '.md';
  const dir = path.join(projects, repo);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  await okText('feature_new', { repo, title: slug });
  await okText('decision_add', { file, text: 'Read it', why: 'Review' });
  await okText('task_add', { file, owner: 'ai', repo, text: 'Read', done_when: 'Read it' });
  await okText('task_set', { file, line: '- [ ] #ai Read', field: 'state', value: 'done' });
  const { stateToken } = (await page('/api/feature?key=' + key)).review;
  assert.ok(stateToken);
  const request = { action: 'round', args: { folder: 'Plans/' + key, expect: 1, state: stateToken, clean: true, comments: [] } };
  const before = fs.readFileSync(path.join(vault, file), 'utf8');
  await okText('note_act', request);
  if (slug === 'race') {
    await refusal('note_act', request, /round 1.*manualrace\/race.*next.*"expect":2/i);
    assert.deepEqual(fs.readdirSync(path.join(vault, request.args.folder, 'reviews')), ['round-1.md']);
  } else {
    const next = await okText('next', { key });
    assert.match(next, /stage Deliver/);
    assert.doesNotMatch(next, /Not planned yet|Start a planning session/);
    assert.equal(fs.readFileSync(path.join(vault, file), 'utf8'), before);
    for (const k of ['Now', 'Next']) {
      const value = 'Start a planning session: my words for ' + k;
      await okText('note_act', { action: 'key', args: { file, key: k, value } });
      assert.ok((await okText('next', { key })).includes(value));
    }
  }
});

test('next stops at a missing external PR only after local review, also under a renamed stage', async t => {
  const clean = '# Review round 1\n**Review:** No findings\n';
  const url = 'https://github.com/example/checks/pull/12';
  const home = '# Gate\n**Kind:** feature\n\n## Tasks\n- [x] Built\n';
  const nx = key => okText('next', { key });
  const action = text => text.split('\n').filter(l => l.startsWith('Do now:')).join('\n');
  const manual = /^Do now: .*manually.*\*\*PR:\*\*.*approval.*stop/i;
  for (const repo of ['outside', 'localonly', 'autopr']) {
    const dir = path.join(projects, repo);
    fs.mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
    if (repo !== 'localonly') git(dir, 'remote', 'add', 'origin', 'https://example.invalid/r.git');
    if (repo === 'autopr') fs.writeFileSync(path.join(root, 'profiles/autopr.json'), JSON.stringify({
      source: 'test', config: { review: { pr: '/open' } }
    }));
    put('Plans/' + repo + '/gate.md', home);
    await confirmReview(repo + '/gate');
  }
  const key = 'outside/gate';
  const detail = () => page('/api/feature?key=' + key);
  assert.ok(await until(async () => !(await detail()).review.pr.reading));
  const first = await nx(key);
  assert.match(action(first), manual);
  assert.match(first, /Waits for the user: 1/);
  assert.equal((await detail()).needsMe, 1);
  assert.doesNotMatch(action(first), /do \{|review session/i);
  assert.equal(action(await nx(key)), action(first));
  assert.match(first, /Manual review: note_act/);
  const f = await detail();
  assert.ok(f.steps.some(s => s.step === 'review' && s.offered));
  assert.ok(!f.steps.some(s => ['deliver', 'open_pr'].includes(s.step) && s.offered));
  assert.match(action(await nx('localonly/gate')), /"step":"deliver"/);
  assert.ok(await until(async () => action(await nx('autopr/gate')).includes('"step":"open_pr"')));
  const auto = path.join(projects, 'autopr');
  fs.writeFileSync(path.join(auto, 'local'), 'new bytes');
  await refusal('do', { key: 'autopr/gate', step: 'open_pr' }, /not offered/);
  const form = await startSession({ key: 'autopr/gate', item: 'open PR', kind: 'pr', cwd: auto, prompt: 'dry', dryRun: true });
  assert.equal(form.status, 409);
  assert.match(form.json.error, /Code changed/);
  fs.writeFileSync(local, JSON.stringify({ workflows: { outside: customStages } }));
  t.after(() => fs.unlinkSync(local));
  assert.match(await nx(key), /stage Make/);
  assert.match(action(await nx(key)), manual);
  const other = 'outside/other';
  put('Plans/' + other + '.md', '# Other\n');
  const ticket = 'Plans/' + other + '/issues/01-one.md';
  put(ticket, '# One\n**Status:** done\n');
  assert.match(action(await nx(other)), /"step":"review"/);
  const review = 'Plans/' + other + '/reviews/round-';
  put(review + '1.md', '# Review\n**Kind:** tickets\n**Review:** No findings\n');
  assert.match(action(await nx(other)), /"step":"review"/);
  await confirmReview(other);
  assert.match(action(await nx(other)), manual);
  put(ticket, '# One\n**Status:** ready-for-agent\n**Model:** haiku\n');
  assert.match(action(await nx(other)), /"step":"build"/);
  put(ticket, '# One\n**Status:** done\n');
  put(review + '3.md', '# Review round 3\n');
  assert.match(action(await nx(other)), /"step":"review"/);
  put(review + '3.md', '# Review\n- [ ] Fix\n');
  assert.match(action(await nx(other)), /"step":"fix_all"/);
  put(review + '4.md', clean);
  assert.doesNotMatch(action(await nx(other)), manual);
  const checkout = path.join(projects, 'outside');
  const state = (reviewDecision, headRefOid) => fs.writeFileSync(path.join(root, 'gh.json'),
    JSON.stringify({ [url]: { state: 'OPEN', reviewDecision, headRefOid } }));
  state('REVIEW_REQUIRED');
  put('Plans/' + key + '.md', home.replace('# Gate', '# Gate\n**PR:** ' + url));
  assert.match(action(await nx(key)), /Wait for the PR review/);
  assert.equal((await detail()).needsMe, 0);
  assert.match(await nx(key), /External PR approval pending/);
  assert.equal((await detail()).deliver.open, false);
  state('APPROVED');
  assert.ok(await until(async () => (await detail()).prBlock?.includes('unverified')));
  state('APPROVED', git(checkout, 'rev-parse', 'HEAD'));
  assert.ok(await until(async () => (await detail()).deliver.open));
  git(checkout, 'commit', '-q', '--allow-empty', '-m', 'revision B');
  assert.equal((await detail()).reviewState, 'stale');
  const staleForm = await startSession({ key, item: 'deliver', kind: 'deliver', cwd: checkout, prompt: 'dry', dryRun: true });
  assert.equal(staleForm.status, 409);
  await confirmReview(key);
  assert.equal((await detail()).reviewState, 'current');
  assert.equal((await detail()).deliver.open, false);
  assert.match(action(await nx(key)), /PR head differs.*Stop/);
  await refusal('do', { key, step: 'deliver' }, /not offered/);
  state('APPROVED', git(checkout, 'rev-parse', 'HEAD'));
  assert.ok(await until(async () => (await detail()).deliver.open));
  assert.match(action(await nx(key)), /"step":"deliver"/);
  fs.writeFileSync(path.join(checkout, 'untracked.txt'), 'local only');
  await confirmReview(key);
  assert.match(action(await nx(key)), /Local edits are outside the approved PR.*Stop/);
});

async function confirmReview(key) {
  const { folder, stateToken, nextRound } = (await page('/api/feature?key=' + key)).review;
  assert.ok(stateToken, key);
  await okText('note_act', { action: 'round', args: { folder, expect: nextRound, state: stateToken, clean: true, comments: [] } });
}

test('six concurrent review cards agree with HTTP and MCP. A stale form, a forged header and an old round give no clearance', async () => {
  const keys = [];
  for (let i = 0; i < 6; i++) {
    const repo = 'snapshot' + i, dir = path.join(projects, repo), key = repo + '/probe';
    keys.push(key);
    fs.mkdirSync(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
    git(dir, 'remote', 'add', 'origin', 'https://example.invalid/r.git');
    put('Plans/' + key + '.md', '# Probe\n**Kind:** feature\n\n## Tasks\n- [x] Built\n');
    await confirmReview(key);
  }
  const key = keys.at(-1), dir = path.join(projects, 'snapshot5');
  const detail = () => page('/api/feature?key=' + key);
  const rows = async () => (await page('/api/board')).features.filter(r => keys.includes(r.key));
  for (const list of await Promise.all([rows(), rows()])) {
    assert.equal(list.length, 6);
    for (const row of list) {
      assert.equal(row.reviewState, 'current', row.key);
      assert.equal(row.needsMe, 1, row.key);
    }
  }
  const { folder, stateToken } = (await detail()).review;
  const rel = folder + '/reviews/round-1.md';
  const text = fs.readFileSync(path.join(vault, rel), 'utf8');
  assert.ok(!text.includes(projects));
  const code = path.join(dir, 'file');
  fs.writeFileSync(code, 'private');
  await refusal('note_act', { action: 'round', args: { folder, expect: 2, state: stateToken, clean: true, comments: [] } }, /changed/);
  assert.equal((await detail()).reviewState, 'stale');
  assert.equal((await rows()).find(r => r.key === key).workState, 'Review outdated');
  assert.match(await okText('next', { key }), /^Do now: Code changed since review\. Stop/m);
  await refusal('do', { key, step: 'open_pr' }, /not offered/);
  await refusal('do', { key, step: 'deliver' }, /not offered/);
  const current = (await detail()).review.stateToken;
  const second = folder + '/reviews/round-2.md';
  const fake = '# Review round 2\n**Review:** No findings\n';
  put(second, fake + '**Code state:** ' + current + '\n');
  assert.equal((await detail()).reviewState, 'unknown', 'no local receipt');
  put(second, fake);
  assert.match(await okText('next', { key }), /^Do now: Reviewed code state is unknown\. Stop/m);
  assert.equal(fs.readFileSync(path.join(vault, second), 'utf8'), fake);
  await confirmReview(key);
  assert.equal((await detail()).reviewState, 'current');
  assert.ok(!fs.readFileSync(path.join(vault, folder, 'reviews/round-3.md'), 'utf8').includes('private'));
  fs.symlinkSync(code, path.join(dir, 'link'));
  const unknown = await okText('next', { key });
  assert.match(unknown, /Snapshot unavailable/);
  assert.doesNotMatch(unknown, /^Do now: .*do \{/m);
});

test('human hold survives all boxes, cascades and blocks stale direct and queue dispatch until the owner acts', async () => {
  const key = 'app/held', base = 'Plans/' + key, issue = base + '/issues/';
  const main = path.join(projects, 'app'), file = issue + '01-check.md';
  const ask = 'needs-human (confirmation of scope)';
  const held = '# Check\n**Status:** ' + ask + '\n**Model:** haiku\n\n## Done when\n- [x] One\n- [x] Two\n';
  put(base + '.md', '# Held\n**Kind:** feature\n');
  put(file, '# Check\n**Status:** done\n');
  put(issue + '02-after.md', '# After\n**Status:** ready-for-agent\n**Blocked by:** 01\n**Model:** haiku\n');
  put(issue + '03-final.md', '# Final\n**Status:** ready-for-agent\n**Blocked by:** 02\n**Model:** haiku\n');
  const get = () => page('/api/feature?key=' + key);
  const post = (body, pathname) => call(body, { pathname, headers: { origin: 'http://127.0.0.1:' + port } });
  const control = (await get()).steps.find(s => s.step === 'start_item' && s.item === '02 After');
  assert.equal(control.offered, true);
  const form = { key, kind: 'ticket', cwd: main, prompt: control.prompt, item: control.item, name: 'guard', model: 'haiku' };
  // Existing sessions update their poll counters. A new dispatch would add a session id.
  const sessions = () => fs.existsSync(path.join(root, 'state.json'))
    ? JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')).map(s => s.id) : [];
  const before = sessions();
  put(file, held.replace('[x] Two', '[ ] Two'));
  assert.equal((await get()).tickets[0].state, 'needs-me');
  put(file, held);
  const f = await get();
  assert.deepEqual(f.tickets.map(t => t.state), ['needs-me', 'blocked', 'blocked']);
  assert.equal(f.needsMe, 1);
  assert.match((await okText('next', { key })), /^Do now: .*confirmation of scope.*[Ss]top/m);
  for (const item of ['01', '02', '03']) {
    await refusal('do', { key, step: 'start_item', item }, /confirmation of scope/);
  }
  await refusal('do', { key, step: 'build' }, /not offered/);
  const start = await startSession(form);
  assert.equal(start.status, 409);
  assert.match(start.json.error, /confirmation of scope/);
  assert.equal((await startSession({ ...form, kind: undefined, item: 'Research: 03 Final' })).status, 409);
  assert.equal((await post({ op: 'start', count: 2, scope: key }, '/api/queue')).status, 400);
  assert.deepEqual((await page('/api/queue?scope=' + key)).order, []);
  assert.deepEqual(sessions(), before);
  assert.equal(note(file), held);
  put(issue + '04-other.md', '# Separate\n**Status:** ready-for-agent\n**Model:** haiku\n');
  assert.deepEqual((await page('/api/queue?scope=' + key)).order, [issue + '04-other.md']);
  assert.equal((await startSession({ ...form, item: '04 Separate', dryRun: true })).status, 200);
  const after = issue + '02-after.md', ready = note(after);
  put(after, ready + '\n## Done when\n- [x] Local part\n');
  assert.deepEqual((await get()).tickets.slice(0, 3).map(t => t.state), ['needs-me', 'blocked', 'blocked']);
  put(after, ready);
  const change = { action: 'status', file, status: 'done', expect: ask };
  await refusal('ticket_status', { file, expect: ask, status: 'done' }, /owner/);
  await refusal('note_act', { action: 'status', args: { file, expect: ask, status: 'ready-for-agent' } }, /owner/);
  assert.equal((await post({ ...change, expect: 'ready-for-agent' }, '/api/act')).status, 409);
  assert.equal((await post(change, '/api/act')).status, 200);
  assert.equal((await get()).tickets[1].state, 'ready');
  assert.equal((await startSession({ ...form, dryRun: true })).status, 200);
  assert.equal((await post({ ...change, status: ask, expect: 'done' }, '/api/act')).status, 200);
  assert.equal((await startSession(form)).status, 409);
  assert.deepEqual(sessions(), before);
  assert.equal(note(file), held);
});

test('mixed feature routes the owner to tasks, separates ticket-first side work from configured gates and PR', async t => {
  const key = 'mixed/steps', file = 'Plans/' + key + '.md', dir = path.join(projects, 'mixed');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(dir, 'remote', 'add', 'origin', 'https://example.invalid/r.git');
  const home = '# Mixed\n**Kind:** feature\n\n## Tasks\n- [ ] #me Verify spelling\n';
  put(file, home);
  put('Plans/' + key + '/issues/01-built.md', '# Built\n**Status:** done\n');
  await confirmReview(key);
  const get = () => page('/api/feature?key=' + key);
  const next = () => okText('next', { key });
  assert.ok(await until(async () => (await get()).manualPr));
  const builtin = await get();
  assert.deepEqual(builtin.progress, { unit: 'tickets', done: 1, total: 1 });
  assert.equal(builtin.needsMe, 2);
  assert.match(await okText('tasks', { key }), /Verify spelling/);
  assert.doesNotMatch(await okText('tickets', { key }), /Verify spelling/);
  assert.match(await next(), /#me Verify spelling.*outside ticket progress/);
  assert.match(await next(), /^Do now: .*manually open/m);
  fs.writeFileSync(local, JSON.stringify({ workflows: { mixed: customStages } }));
  t.after(() => fs.unlinkSync(local));
  for (const open of [true, false, true]) {
    put(file, open ? home : home.replace('[ ]', '[x]'));
    const f = await get(), text = await next();
    assert.equal(f.progress.total, 2);
    assert.equal(f.progress.done, open ? 1 : 2);
    assert.equal(f.needsMe, 1);
    assert.equal(f.needsMeItems.filter(x => x.manualPr).length, open ? 0 : 1);
    if (open) {
      assert.match(text, /^Do now: .*#me Verify spelling.*tasks mixed\/steps.*[Ss]top/m);
      assert.doesNotMatch(text, /^Do now: .*(?:tickets |do \{)/m);
    } else assert.match(text, /^Do now: .*manually open/m);
  }
});

test('plan alternatives use the actual card rule in MCP and HTTP without changing the fact', async () => {
  const key = 'app/choices', base = 'Plans/' + key;
  const h = '# Choices\n**Kind:** feature\n\n## Worktrees\n- app: ' + tree + ' — branch me-board\n';
  const get = () => page('/api/feature?key=' + key);
  const rule = f => f.stages.find(s => s.done === 'hasPlan').rule;
  put(base + '.md', h);
  const empty = await get();
  assert.equal(empty.stage, 'Plan');
  assert.match(rule(empty), /any one.*spec.*Approach.*decision.*ticket or task/i);
  assert.ok((await okText('next', { key })).includes('To leave Plan: ' + rule(empty)));
  for (const [md, stage] of [[h.replace('## Worktrees', '**Approach:** small\n## Worktrees'), 'Tickets'],
    [h + '\n## Decisions\n- Choose A\n', 'Tickets'], [h + '\n## Tasks\n- [ ] #me Read\n', 'Build and review'], [h, 'Plan']]) {
    put(base + '.md', md);
    assert.equal((await get()).stage, stage);
  }
  put(base + '/spec.md', '# Spec\n');
  assert.equal((await get()).stage, 'Tickets');
  put('Plans/otherplan/project.md', '# Other\n**Stage:** Plan\n');
  const project = await page('/api/feature?key=otherplan');
  assert.match(rule(project), /home note or/i);
  assert.doesNotMatch(rule(project), /Approach/);
  assert.ok((await okText('next', { key: 'otherplan' })).includes('To leave Plan: ' + rule(project)));
});
