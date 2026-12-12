import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseSession } from '../src/sessions.mjs';

// The MCP tools that supervise: `wait`, `queue_op`, `agent_reply`, `agent_stop`; the queue's folder check that skips a driver
// that waits; the driver box of the feature page. Through `POST /mcp` of a scratch server of its own (these tests start
// queue runs and stub sessions). Only stubs: no real `claude --bg`, no key press to a real session.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-mcp-sup-')));
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const app = path.join(projects, 'app');
const usageDir = path.join(root, 'usage');
const state = path.join(root, 'state.json');
const stub = path.join(here, 'stub-claude.mjs');
// While this file exists, the check of the repo app fails: how a queue pauses after an item.
const failFlag = path.join(root, 'fail-check');
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();

fs.cpSync(path.join(here, 'fixtures/vault'), vault, { recursive: true });
for (const d of ['sessions', 'profiles', 'codex', 'usage', app]) fs.mkdirSync(path.isAbsolute(d) ? d : path.join(root, d), { recursive: true });
git(app, 'init', '-q', '-b', 'main');
git(app, 'commit', '-q', '--allow-empty', '-m', 'first');
fs.writeFileSync(path.join(root, 'profiles', 'app.json'), JSON.stringify({ config: { git: { base: 'main', branch_prefix: 'me' }, checks: { run: [`test ! -e ${failFlag}`] } } }));

const trees = {};
const tree = (slug) => {
  const dir = path.join(projects, `app-${slug}`);
  git(app, 'worktree', 'add', '-q', '-b', `me-${slug}`, dir);
  trees[slug] = dir;
  return `\n## Worktrees\n\n- app: ${dir} — branch me-${slug}\n`;
};
const ticket = (n, status = 'ready-for-agent') => `# ${n} — Ticket ${n}\n\n**Status:** ${status}\n**Model:** haiku\n**Effort:** low\n\n## What to build\n\nThing ${n}.\n`;
const home = (title, stage, more = '') => `# ${title}\n\n**Kind:** feature\n**Stage:** ${stage}\n**Approach:** do it\n${more}\n## Decisions\n\n## Tasks\n`;

// we: the queue whose items end and pause under `wait`. ag: an agent that starts to wait. quiet: nothing runs.
put('Plans/app/we.md', home('We', 'Build', tree('we')));
put('Plans/app/we/issues/01-first.md', ticket('01'));
put('Plans/app/we/issues/02-second.md', ticket('02'));
put('Plans/app/ag.md', home('Ag', 'Build', tree('ag')));
put('Plans/app/quiet.md', home('Quiet', 'Build', tree('quiet')));
// lv, lv2, lv3: one ticket that leaves its file uncommitted, so the run pauses; the driver commits the file.
for (const slug of ['lv', 'lv2', 'lv3']) {
  put(`Plans/app/${slug}.md`, home(slug, 'Build', tree(slug)));
  put(`Plans/app/${slug}/issues/01-first.md`, `${ticket('01')}\nstub: leave uncommitted\n`);
}
// slowtwo: a fix run (its session works for an hour: "slow" in the name) and a build run of one feature at the same time.
// One queue runs in a folder, so the round reviewed its worktree of a second repo, lib.
const lib = path.join(projects, 'lib');
fs.mkdirSync(lib);
git(lib, 'init', '-q', '-b', 'main');
git(lib, 'commit', '-q', '--allow-empty', '-m', 'first');
fs.writeFileSync(path.join(root, 'profiles', 'lib.json'), JSON.stringify({ config: { git: { base: 'main', branch_prefix: 'me' }, checks: { run: [] } } }));
const libTree = path.join(projects, 'lib-slowtwo');
git(lib, 'worktree', 'add', '-q', '-b', 'me-slowtwo', libTree);
put('Plans/app/slowtwo.md', home('Slow two', 'Build', `${tree('slowtwo')}- lib: ${libTree} — branch me-slowtwo\n`));
put('Plans/app/slowtwo/issues/01-first.md', ticket('01'));
put('Plans/app/slowtwo/reviews/round-1.md', '# Review round 1 — Slow two\n\n**Round:** 1\n**Date:** 2026-12-08\n**Repo:** lib\n\n## Comments\n\n- [ ] Rename the button\n');
// dty: a page run that pauses at once (an uncommitted file). fold, fold2, fold3: the folder check. old: closed, with a worktree. drv: the driver box.
put('Plans/app/dty.md', home('Dty', 'Build', tree('dty')));
put('Plans/app/dty/issues/01-first.md', ticket('01'));
put('Plans/app/fold.md', home('Fold', 'Build', tree('fold')));
put('Plans/app/fold/issues/01-first.md', ticket('01'));
put('Plans/app/fold/issues/02-second.md', ticket('02'));
put('Plans/app/fold2.md', home('Fold2', 'Build', tree('fold2')));
put('Plans/app/fold2/issues/01-first.md', ticket('01'));
put('Plans/app/fold3.md', home('Fold3', 'Build', tree('fold3')));
put('Plans/app/fold3/issues/01-first.md', ticket('01'));
put('Plans/app/old.md', home('Old', 'Build', `**Closed:** 2026-12-01\n${tree('old')}`));
put('Plans/app/drv.md', home('Drv', 'Build', tree('drv')));

let port, child, log = '';
const call = (body, { headers = {}, method = 'POST', pathname = '/mcp' } = {}) => new Promise((resolve, reject) => {
  const data = body === undefined ? null : JSON.stringify(body);
  const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }));
  });
  req.on('error', reject);
  req.end(data);
});
let nextId = 1;
const tool = async (name, args) => (await call({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } })).json.result;
const ok = async (name, args) => {
  const r = await tool(name, args);
  assert.ok(!r.isError, `${name} ${JSON.stringify(args)}: ${r.content[0].text}`);
  return r.content[0].text;
};
const refused = async (name, args) => {
  const r = await tool(name, args);
  assert.equal(r.isError, true, `${name} ${JSON.stringify(args)} was not refused: ${r.content[0].text}`);
  return r.content[0].text;
};
const page = async (pathname) => (await call(undefined, { method: 'GET', pathname })).json;
const pagePost = (pathname, body) => call(body, { pathname, headers: { origin: `http://127.0.0.1:${port}` } });
const until = async (fn, ms = 20_000) => { const end = Date.now() + ms; let v; while (!(v = await fn()) && Date.now() < end) await new Promise((r) => setTimeout(r, 200)); return v; };
const stubSessions = () => (fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : []);
const env = () => ({ ...process.env, STUB_STATE: state, LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_PROJECTS: projects });
// A session the tool did not start (a driver, a terminal session), and one tool call in its log.
const addSession = (...a) => execFileSync(process.execPath, [stub, 'stub-session', ...a], { env: env(), encoding: 'utf8' }).trim();
const addTool = (id, name, input, open) => execFileSync(process.execPath, [stub, 'stub-tool', id, name, ...(input ? ['--input', JSON.stringify(input)] : []), ...(open ? ['--open'] : [])], { env: env() });
const queue = (scope) => page(`/api/queue?scope=${encodeURIComponent(scope)}`);

const fullFile = path.join(usageDir, 'full.json');
const fillMeter = () => { const at = Math.floor(Date.now() / 1000); fs.writeFileSync(fullFile, JSON.stringify({ captured_at: at, rate_limits: { five_hour: { used_percentage: 100, resets_at: at + 3600 }, seven_day: { used_percentage: 50, resets_at: at + 86400 } } })); };

before(async () => {
  port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_PLUGINS: path.join(root, 'no-plugins'), LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects,
      LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'),
      LYNCEUS_TODAY: '2026-12-09', LYNCEUS_POLL: '1000', LYNCEUS_CLAUDE: stub, STUB_STATE: state, LYNCEUS_USAGE_DIR: usageDir,
      LYNCEUS_PROFILE_CMD: path.join(here, 'stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 20_000);
  });
  // The profile of app is read in the background at start: the queue must find its check.
  await until(async () => (await queue('app/we')).safety?.checks?.length);
});
after(async () => {
  child?.removeAllListeners('exit');
  if (child && child.exitCode === null) await new Promise((r) => { child.once('exit', r); child.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('parseSession: open tool calls and the do calls per feature key', async () => {
  const file = path.join(root, 'parse.jsonl');
  const line = (type, content) => JSON.stringify({ type, message: { role: type, ...(type === 'assistant' ? { id: `m${Math.random()}`, model: 'm' } : {}), content }, timestamp: '2026-12-10T10:00:00Z', cwd: '/x' });
  const use = (id, name, input = {}) => line('assistant', [{ type: 'tool_use', id, name, input }]);
  const result = (id) => line('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }]);
  fs.writeFileSync(file, [line('user', 'go'), use('a', 'mcp__lynceus__do', { key: 'app/one', step: 'build', count: 2 }), result('a'), use('b', 'Bash'), result('b'), use('c', 'mcp__lynceus__wait', { key: 'app/one' })].join('\n'));
  let { summary } = await parseSession(file);
  assert.deepEqual(summary.openTools, ['mcp__lynceus__wait']);
  assert.deepEqual(summary.drives['app/one'], { step: 'build', args: '{"count":2}', ts: '2026-12-10T10:00:00Z', count: 1 });
  // A new prompt: nothing of the turn before is open.
  fs.appendFileSync(file, `\n${line('user', 'again')}\n${use('d', 'Read')}`);
  ({ summary } = await parseSession(file));
  assert.deepEqual(summary.openTools, ['Read']);
});

test('tools/list has wait, queue_op, agent_reply and agent_stop', async () => {
  const { tools } = (await call({ jsonrpc: '2.0', id: nextId++, method: 'tools/list' })).json.result;
  const by = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.deepEqual(by.wait.inputSchema.required, ['key']);
  assert.equal(by.wait.annotations.readOnlyHint, true);
  assert.deepEqual(by.queue_op.inputSchema.required, ['key', 'op']);
  assert.ok(by.queue_op.inputSchema.properties.scope && by.queue_op.inputSchema.properties.branch);
  assert.deepEqual(by.agent_reply.inputSchema.required, ['id', 'fingerprint']);
  assert.equal(by.agent_stop.annotations.destructiveHint, true);
});

test('wait: nothing changed answers at its time limit; a limit over 240 s is refused', async () => {
  const t0 = Date.now();
  const text = await ok('wait', { key: 'app/quiet', seconds: 2 });
  const took = Date.now() - t0;
  assert.ok(took >= 2000 && took < 4000, `took ${took} ms`);
  assert.match(text, /^Nothing changed for app\/quiet in 2 s\.\nNow: stage Build and review; no queue run; 0 agents working, 0 waiting\.\nNext: wait \{"key":"app\/quiet"\} again/);
  assert.match(await refused('wait', { key: 'app/quiet', seconds: 300 }), /"seconds" is from 1 to 240/);
  assert.match(await refused('wait', { key: 'app/nothing' }), /No feature "app\/nothing"/);
});

test('wait answers within 2 s after a queue item ends, and within 2 s after the queue pauses', async () => {
  assert.match(await ok('do', { key: 'app/we', step: 'build', count: 2 }), /^Started the queue app\/we/);
  const ended = await ok('wait', { key: 'app/we', seconds: 60 });
  const endedAt = Date.now();
  assert.match(ended, /^Changed for app\/we \(after \d+ s\):\n- The queue app\/we ended the item "01 Ticket 01"/);
  const done = (await queue('app/we')).run.log.find((l) => /^Done: 01 Ticket 01/.test(l.text));
  assert.ok(done, 'no Done line in the queue log');
  assert.ok(endedAt - Date.parse(done.ts) < 2000, `wait answered ${endedAt - Date.parse(done.ts)} ms after the item ended`);

  // The check fails after the second item: the queue pauses.
  fs.writeFileSync(failFlag, '');
  try {
    const paused = await ok('wait', { key: 'app/we', seconds: 60 });
    const pausedAt = Date.now();
    assert.match(paused, /- The queue app\/we paused on "02 Ticket 02": The check of app fails/);
    // The paused run has a current item: resume skips it, and the hint says so and names the way to keep it.
    assert.match(paused, /^Next: "02 Ticket 02" is done in the notes, so a skip loses nothing: commit what it left, then queue_op \{"key":"app\/we","op":"resume","scope":"app\/we"\}/m);
    assert.doesNotMatch(paused, /fix the cause, then queue_op/);
    // The item is done and its work is committed: `next` and `wait` would end this pause, as the Queue page does (the test
    // after this one). A file left uncommitted keeps it.
    fs.writeFileSync(path.join(trees.we, 'left.txt'), 'left by the item\n');
    // Read the run from its file.
    const run = JSON.parse(fs.readFileSync(path.join(root, 'data', 'queue.json'), 'utf8')).runs.find((r) => r.scope === 'app/we');
    assert.equal(run.status, 'paused');
    assert.ok(pausedAt - Date.parse(run.pausedAt) < 2000, `wait answered ${pausedAt - Date.parse(run.pausedAt)} ms after the pause`);
    // The pause is told already, by the `wait` above: a second `wait` does not tell it again (it is still less than a minute
    // old), so a driver that waits for the user holds the call instead of spinning.
    const t0 = Date.now();
    const second = await ok('wait', { key: 'app/we', seconds: 2 });
    assert.match(second, /^Nothing changed for app\/we in 2 s\./);
    assert.ok(Date.now() - t0 >= 2000, `the second wait answered after ${Date.now() - t0} ms`);
    assert.doesNotMatch(second, /just before this call/);
    assert.match(await ok('next', { key: 'app/we' }), /^Do now: The queue app\/we is paused: The check of app fails.*\. "02 Ticket 02" is done in the notes, so a skip loses nothing: commit what it left, then queue_op /m);
  } finally {
    fs.rmSync(failFlag, { force: true });
  }
  assert.match(await ok('queue_op', { key: 'app/we', op: 'stop' }), /^The queue app\/we is stopped/);
});

// The pause is over when the item is done in the notes and its work is committed: `next` and `wait` end it themselves, with no
// `GET /api/queue` (the Queue page does the same on load; `clearStalePauses` of src/queue.mjs).
async function pauseOnUncommitted(key, scope) {
  assert.match(await ok('do', { key, step: 'build', count: 1 }), /^Started the queue /);
  let text = await ok('wait', { key, seconds: 60 });
  if (!/paused/.test(text)) text = await ok('wait', { key, seconds: 60 });
  assert.match(text, /- The queue \S+ paused on "01 Ticket 01": .*uncommitted/i);
  assert.match(text, /^Next: "01 Ticket 01" is done in the notes, so a skip loses nothing: commit what it left, then queue_op /m);
  // The file is not committed yet: the pause holds, for `next` as well.
  assert.match(await ok('next', { key }), /^Queue \S+ \(started through MCP\): paused, /m);
  const dir = trees[key.split('/')[1]];
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'the file item 01 left');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'data', 'queue.json'), 'utf8')).runs.find((r) => r.scope === scope).status, 'paused');
}

test('wait ends a pause by itself once the driver committed what the item left (no GET /api/queue)', async () => {
  await pauseOnUncommitted('app/lv', 'app/lv');
  const text = await ok('wait', { key: 'app/lv', seconds: 30 });
  assert.match(text, /^Changed for app\/lv \(after \d+ s\):\n- The queue app\/lv ended: "01 Ticket 01" was finished and its work merged while the queue was paused\./);
  assert.match(text, /no queue run/);
  const run = JSON.parse(fs.readFileSync(path.join(root, 'data', 'queue.json'), 'utf8')).runs.find((r) => r.scope === 'app/lv');
  assert.equal(run.status, 'idle');
});

test('next ends a pause by itself once the driver committed what the item left (no GET /api/queue)', async () => {
  await pauseOnUncommitted('app/lv2', 'app/lv2');
  const text = await ok('next', { key: 'app/lv2' });
  assert.match(text, /^Queue: no run for this feature\./m);
  const run = JSON.parse(fs.readFileSync(path.join(root, 'data', 'queue.json'), 'utf8')).runs.find((r) => r.scope === 'app/lv2');
  assert.equal(run.status, 'idle');
});

test('queue_op resume that ends the run at once answers "Next: next", not "wait"', async () => {
  assert.match(await ok('do', { key: 'app/lv3', step: 'build', count: 1 }), /^Started the queue /);
  let text = await ok('wait', { key: 'app/lv3', seconds: 60 });
  if (!/paused/.test(text)) text = await ok('wait', { key: 'app/lv3', seconds: 60 });
  assert.match(text, /- The queue app\/lv3 paused on "01 Ticket 01"/);
  // The file stays uncommitted, so the pause holds; resume skips the one item and no other is ready: the run ends.
  const out = await ok('queue_op', { key: 'app/lv3', op: 'resume' });
  assert.match(out, /^The queue app\/lv3 is resumed/);
  assert.match(out, /Queue app\/lv3 \(started through MCP\): idle, 0 left/);
  assert.match(out, /\nNext: next \{"key":"app\/lv3"\}\.$/);
  assert.doesNotMatch(out, /Next: wait/);
});

test('wait answers within 8 s after a session of the feature starts to wait', async () => {
  const id = addSession('--name', 'Ag helper', '--cwd', trees.ag, '--busy-ms', '3000', '--asks');
  const asksAt = stubSessions().find((s) => s.id === id).start + 3000;
  const text = await ok('wait', { key: 'app/ag', seconds: 60 });
  const at = Date.now();
  assert.match(text, new RegExp(`- Agent ${id} waits for an answer`));
  assert.match(text, /^Next: "agents app\/ag" shows its question and fingerprint; answer with agent_reply/m);
  assert.ok(at - asksAt < 8000, `wait answered ${at - asksAt} ms after the session started to wait`);
  await ok('agent_stop', { id });
});

test('queue_op: scope or the active run; a feature with a fix run and a build run; each op keeps the refusals of queueOp', async () => {
  assert.match(await refused('queue_op', { key: 'app/slowtwo', op: 'stop' }), /No queue run of app\/slowtwo runs or is paused now/);
  // The fix run in the lib worktree: its one session works for an hour. The build run in the app worktree waits for a busy
  // session there.
  const fix = await ok('do', { key: 'app/slowtwo', step: 'fix_all' });
  assert.match(fix, new RegExp(`^Started the queue fixall:app/slowtwo .* in ${libTree}`));
  const other = addSession('--name', 'busy in app', '--cwd', trees.slowtwo);
  assert.match(await ok('do', { key: 'app/slowtwo', step: 'build', count: 1 }), /It waits: Waiting: another session is working in .*app-slowtwo \(busy in app\)/);

  assert.match(await refused('queue_op', { key: 'app/slowtwo', op: 'resume' }), /app\/slowtwo has 2 queue runs: app\/slowtwo \(running\), fixall:app\/slowtwo \(running\)|app\/slowtwo has 2 queue runs: fixall:app\/slowtwo \(running\), app\/slowtwo \(running\)/);
  assert.match(await refused('queue_op', { key: 'app/slowtwo', op: 'resume', scope: 'fix:app/we' }), /Scope "fix:app\/we" is not a queue of app\/slowtwo\. Scopes: app\/slowtwo, fix:app\/slowtwo, fixall:app\/slowtwo/);
  assert.match(await refused('queue_op', { key: 'app/slowtwo', op: 'jump', scope: 'app/slowtwo' }), /Unknown op "jump"/);
  // queueOp's own refusals.
  assert.match(await refused('queue_op', { key: 'app/slowtwo', op: 'resume', scope: 'fixall:app/slowtwo' }), /The queue is not paused\./);
  assert.match(await refused('queue_op', { key: 'app/slowtwo', op: 'force', scope: 'fixall:app/slowtwo' }), /The queue is not waiting for another session\./);
  assert.match(await refused('queue_op', { key: 'app/slowtwo', op: 'merge', scope: 'fixall:app/slowtwo' }), /merge needs "branch": the pause names no branch/);
  assert.match(await refused('queue_op', { key: 'app/slowtwo', op: 'merge', scope: 'fixall:app/slowtwo', branch: 'me-x' }), /The queue is not paused on an item\./);
  // force on the build run that waits: it ignores the busy session and starts its item.
  const n = stubSessions().length;
  const forced = await ok('queue_op', { key: 'app/slowtwo', op: 'force', scope: 'app/slowtwo' });
  assert.match(forced, /^The queue app\/slowtwo is told to ignore the busy sessions/);
  assert.match(forced, /\nNext: wait \{"key":"app\/slowtwo"\}\.$/);
  assert.ok(await until(() => stubSessions().slice(n).find((s) => s.cwd === trees.slowtwo)), 'force started no session');
  await ok('agent_stop', { id: other });

  const fixSession = (await queue('fixall:app/slowtwo')).run.current.sessionId;
  assert.match(await ok('queue_op', { key: 'app/slowtwo', op: 'stop', scope: 'fixall:app/slowtwo' }), /^The queue fixall:app\/slowtwo is stopped.*\nQueue fixall:app\/slowtwo \(started through MCP\): idle/);
  // Without a scope: the one run left.
  assert.match(await ok('queue_op', { key: 'app/slowtwo', op: 'stop' }), /^The queue app\/slowtwo is stopped/);
  assert.match(await refused('queue_op', { key: 'app/slowtwo', op: 'stop' }), /No queue run of app\/slowtwo/);

  // Stop never kills a session: agent_stop does.
  const stub = () => stubSessions().find((s) => s.id.startsWith(fixSession));
  assert.equal(stub().stopped, undefined);
  assert.match(await ok('agent_stop', { id: fixSession }), new RegExp(`^Stopped ${fixSession}\\S*: its agent is now stopped`));
  assert.equal(stub().stopped, true);
  assert.match(await refused('agent_stop', { id: '0000000000' }), /No agent holds this session now\. Nothing to stop\./);
});

test('queue_op resume and force are refused while a usage limit is spent', async () => {
  fs.writeFileSync(path.join(trees.dty, 'left.txt'), 'not committed\n');
  assert.equal((await pagePost('/api/queue', { op: 'start', count: 1, scope: 'app/dty' })).status, 200);
  assert.ok(await until(async () => (await queue('app/dty')).run.status === 'paused'), 'the run did not pause');
  fillMeter();
  try {
    for (const op of ['resume', 'force']) assert.match(await refused('queue_op', { key: 'app/dty', op }), new RegExp(`^${op} starts the next session of the queue, and a usage limit is spent: Session at 100%, resets`));
    // stop is no start: it runs.
    assert.match(await ok('queue_op', { key: 'app/dty', op: 'stop' }), /is stopped/);
    assert.equal((await pagePost('/api/queue', { op: 'start', count: 1, scope: 'app/dty' })).status, 200);
  } finally {
    fs.rmSync(fullFile);
  }
  // With the limit free again: resume runs (and pauses again on the same file).
  assert.match(await ok('queue_op', { key: 'app/dty', op: 'resume' }), /^The queue app\/dty is resumed/);
  assert.match(await refused('queue_op', { key: 'app/dty', op: 'force' }), /The queue is not (waiting for another session|running)/);
  await until(async () => (await queue('app/dty')).run.status === 'paused');
  await ok('queue_op', { key: 'app/dty', op: 'stop' });
  fs.rmSync(path.join(trees.dty, 'left.txt'));
});

test('agent_reply: refused for a session that does not wait, a terminal session, a codex id and a changed question', async () => {
  const busy = addSession('--name', 'busy one', '--cwd', root);
  const term = addSession('--name', 'terminal one', '--cwd', root, '--kind', 'terminal', '--busy-ms', '0', '--asks');
  const asks = addSession('--name', 'asking one', '--cwd', root, '--busy-ms', '0', '--asks');
  assert.match(await refused('agent_reply', { id: busy, fingerprint: 'x', choice: '1' }), /The agent does not wait for you any more\./);
  assert.match(await refused('agent_reply', { id: term, fingerprint: 'x', choice: '1' }), /open in a terminal, not in the background\. Answer it there\./);
  assert.match(await refused('agent_reply', { id: 'codex:abc', fingerprint: 'x', choice: '1' }), /A codex session is not answered through MCP in version 1: answer it on the page/);
  assert.match(await refused('agent_reply', { id: asks, fingerprint: '["old question",[]]', choice: '1' }), /The question changed\. Look at the new screen first\./);
  assert.match(await refused('agent_reply', { id: asks, choice: '1' }), /Argument "fingerprint" is required/);
  assert.match(await refused('agent_reply', { id: asks, fingerprint: 'x', choice: '12' }), /"choice" is the number of a choice/);
  assert.match(await refused('agent_reply', { id: asks, fingerprint: 'x', keys: 'enter' }), /"keys" must be a list/);
  // The fingerprint "agents" shows for it is the one of its screen.
  assert.match(await ok('agents', {}), new RegExp(`- ${asks} · asking one[^\\n]*\\n(?:.*\\n)*? {4}fingerprint: \\["Which file should the stub change\\?"`));
  assert.match(await refused('agent_stop', { id: term }), /open in a terminal/);
  for (const id of [busy, asks]) await ok('agent_stop', { id });
});

test('the folder check: a driver that waits does not hold the queue; any other busy session does; "Remove worktree" counts both', async () => {
  const waiter = addSession('--name', 'driver that waits', '--cwd', trees.fold);
  addTool(waiter, 'mcp__lynceus__do', { key: 'app/fold', step: 'build' });
  addTool(waiter, 'mcp__lynceus__wait', { key: 'app/fold' }, true);
  const n = stubSessions().length;
  assert.match(await ok('do', { key: 'app/fold', step: 'build', count: 1 }), /- first item: 01 Ticket 01/);
  assert.ok(stubSessions().slice(n).some((s) => s.cwd === trees.fold && /01 Ticket 01/.test(s.name)), 'the queue did not start the item');
  await until(async () => (await queue('app/fold')).run.status === 'idle', 30_000);

  // The same driver while a Bash call is open: it may write, so the queue waits.
  addTool(waiter, 'Bash', { command: 'ls' }, true);
  assert.match(await ok('do', { key: 'app/fold', step: 'build', count: 1 }), /It waits: Waiting: another session is working in .*app-fold \(driver that waits\)/);
  await ok('queue_op', { key: 'app/fold', op: 'stop' });
  await ok('agent_stop', { id: waiter });

  // "Remove worktree" of a closed feature: a waiting driver in its folder counts, and so does any other busy session.
  const remove = () => pagePost('/api/worktree', { op: 'remove', key: 'app/old', repo: 'app' });
  const a = addSession('--name', 'old driver', '--cwd', trees.old);
  addTool(a, 'mcp__lynceus__wait', { key: 'app/old' }, true);
  let r = await remove();
  assert.notEqual(r.status, 200);
  assert.match(JSON.stringify(r.json), /A session is working in .*app-old: old driver\. .*Nothing was removed/);
  await ok('agent_stop', { id: a });
  const b = addSession('--name', 'old writer', '--cwd', trees.old);
  r = await remove();
  assert.match(JSON.stringify(r.json), /A session is working in .*app-old: old writer\./);
  await ok('agent_stop', { id: b });
  assert.ok(fs.existsSync(trees.old));
});

test('the folder check: a driver with an open do or queue_op call is not a writer, so its own queue starts at once', async () => {
  // `do build` starts the queue while the driver's own `do` call is still open in its log (the answer is not sent yet).
  const driver = addSession('--name', 'driver with do', '--cwd', trees.fold2);
  addTool(driver, 'mcp__lynceus__do', { key: 'app/fold2', step: 'build' }, true);
  const n = stubSessions().length;
  const text = await ok('do', { key: 'app/fold2', step: 'build', count: 1 });
  assert.match(text, /- first item: 01 Ticket 01/);
  assert.doesNotMatch(text, /It waits/);
  assert.ok(stubSessions().slice(n).some((s) => s.cwd === trees.fold2 && /01 Ticket 01/.test(s.name)), 'the queue did not start the item');
  await until(async () => (await queue('app/fold2')).run.status === 'idle', 30_000);
  await ok('agent_stop', { id: driver });

  // An open queue_op call counts the same, with a Read call next to it: a session with any other open call still blocks.
  const d3 = addSession('--name', 'driver with queue_op', '--cwd', trees.fold3);
  addTool(d3, 'mcp__lynceus__queue_op', { key: 'app/fold3', op: 'resume' }, true);
  addTool(d3, 'Read', { file_path: '/x' }, true);
  assert.match(await ok('do', { key: 'app/fold3', step: 'build', count: 1 }), /It waits: Waiting: another session is working in .*app-fold3 \(driver with queue_op\)/);
  await ok('queue_op', { key: 'app/fold3', op: 'stop' });
  await ok('agent_stop', { id: d3 });
});

test('the feature page names the driver: the session with do calls for the feature, and its last call', async () => {
  const d = addSession('--name', 'Driver of drv', '--cwd', trees.drv);
  addTool(d, 'mcp__lynceus__do', { key: 'app/drv', step: 'worktree_make' });
  addTool(d, 'mcp__lynceus__do', { key: 'drv', step: 'build', count: 2 });
  addTool(d, 'mcp__lynceus__do', { key: 'app/we', step: 'review' });
  // The name comes from Claude's list of sessions, read every 5 s.
  const f = await until(async () => { const x = await page('/api/feature?key=app/drv'); return x.driver?.last.step === 'build' && x.driver.name === 'Driver of drv' && x; });
  assert.ok(f, 'no driver on the page');
  assert.equal(f.driver.id, d);
  assert.equal(f.driver.name, 'Driver of drv');
  assert.equal(f.driver.agent, 'working');
  assert.equal(f.driver.last.args, '{"count":2}');
  assert.equal((await page('/api/feature?key=app/quiet')).driver, null);
});
