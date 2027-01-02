import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// A driver takes one feature from "feature_new" to "deliver is next" with the MCP tools only, through `POST /mcp` of a
// scratch server of its own: next → do → wait → next. At each point the "Do now:" line of `next` names the call made next.
// Also the pause path of a queue, "worktree_make" on a feature note with no worktree, and the count of the tools.
// Only stubs: no real `claude --bg` (the stub writes the review rounds, ticks the tickets and commits in the worktree).
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-mcp-drv-')));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const app = path.join(projects, 'app');
const state = path.join(root, 'state.json');
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
const read = (rel) => fs.readFileSync(path.join(vault, rel), 'utf8');
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();

fs.cpSync(path.join(here, 'fixtures/vault'), vault, { recursive: true });
for (const d of ['sessions', 'profiles', 'codex', 'usage', app]) fs.mkdirSync(path.isAbsolute(d) ? d : path.join(root, d), { recursive: true });
git(app, 'init', '-q', '-b', 'main');
git(app, 'commit', '-q', '--allow-empty', '-m', 'first');
fs.writeFileSync(path.join(root, 'profiles', 'app.json'), JSON.stringify({ config: { git: { base: 'main', branch_prefix: 'me' }, checks: { run: [] } } }));

const ticket = (n, more = '') => `# ${n} — Ticket ${n}\n\n**Status:** ready-for-agent\n**Model:** haiku\n**Effort:** low\n\n## What to build\n\nThing ${n}.${more}\n`;
const home = (title, more = '') => `# ${title}\n\n**Kind:** feature\n${more}\n## Decisions\n\n## Tasks\n`;
// pz: the pause path; its first ticket leaves an uncommitted file. wm: a feature note with no worktree yet.
const pzTree = path.join(projects, 'app-pz');
git(app, 'worktree', 'add', '-q', '-b', 'me-pz', pzTree);
put('Plans/app/pz.md', home('Pz', `**Approach:** do it\n\n## Worktrees\n\n- app: ${pzTree} — branch me-pz\n`));
put('Plans/app/pz/issues/01-first.md', ticket('01', '\n\nstub: leave uncommitted'));
put('Plans/app/pz/issues/02-second.md', ticket('02'));
put('Plans/app/pz/reviews/round-1.md', '# Review round 1 — tickets of Pz\n\n**Round:** 1\n**Date:** 2026-12-09\n**Kind:** tickets\n**Repo:** app\n\n## Comments\n\nNothing found.\n');
put('Plans/app/wm.md', home('Wm'));

let port, child, log = '';
const call = (body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve(text ? JSON.parse(text) : null));
  });
  req.on('error', reject);
  req.end(JSON.stringify(body));
});
let nextId = 1;
const ok = async (name, args) => {
  const r = (await call({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } })).result;
  assert.ok(!r.isError, `${name} ${JSON.stringify(args)}: ${r.content[0].text}`);
  return r.content[0].text;
};
// The "Do now:" lines of `next`, and the first one as the call it names: `do {…}`, `wait {…}` or `queue_op {…}`.
const next = async (key) => {
  const text = await ok('next', { key });
  const lines = text.split('\n').filter((l) => l.startsWith('Do now: ')).map((l) => l.slice(8));
  const m = lines[0]?.match(/\b(do|wait|queue_op) (\{[^}]*\})/);
  return { text, lines, tool: m?.[1], args: m && JSON.parse(m[2]) };
};
const stubSessions = () => (fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : []);

function assertBuildHandoff(seen, log, sessions, tree) {
  // wait can sample the gap after finish clears current and before startNext has a session.
  // A launch alone need not wake the next wait, so require the two queue changes in order.
  const changes = seen.flatMap((reply) => reply.split('\n')).filter((line) => line.startsWith('- The queue app/drive-me '));
  assert.equal(changes.length, 2, seen.join('\n---\n'));
  assert.match(changes[0], /^- The queue app\/drive-me ended the item "01 Ticket 01"(?: and started "02 Ticket 02")?; 1 left\.$/);
  assert.match(changes[1], /^- The queue app\/drive-me ended: Queue finished: the number of items you asked for is done\.{1,2}$/);

  // The stub appends actual launches. The queue logs newest first, with the short id
  // returned by the stub, and writes Done only after the item's gate passes.
  assert.deepEqual(sessions.map(({ name, cwd, worked }) => [name, cwd, worked]), [
    ['01 Ticket 01', tree, true], ['02 Ticket 02', tree, true],
  ]);
  const [first, second] = sessions.map((s) => s.id.slice(0, 8));
  assert.notEqual(first, second);
  assert.deepEqual(log.toReversed().filter((e) => e.sessionId).map((e) => [e.text.split(' · ')[0], e.sessionId]), [
    ['Started: 01 Ticket 01', first], ['Done: 01 Ticket 01', first],
    ['Started: 02 Ticket 02', second], ['Done: 02 Ticket 02', second],
  ]);
}

// The driver after a `do`: `next` must name `wait`; it waits and asks `next` again while `next` names `wait`. Returns the
// `wait` answers and the first `next` that names another call. At most `max` waits.
async function waitWhileNextSaysWait(key, max = 10) {
  const seen = [];
  let n = await next(key);
  assert.deepEqual([n.tool, n.args], ['wait', { key }], n.lines.join('\n'));
  for (let i = 0; i < max && n.tool === 'wait'; i++) {
    seen.push(await ok('wait', { key, seconds: 60 }));
    n = await next(key);
  }
  assert.notEqual(n.tool, 'wait', `still "wait" after ${max} waits: ${seen.join('\n---\n')}`);
  return { seen, n };
}

before(async () => {
  port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_PLUGINS: path.join(root, 'no-plugins'), LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects,
      LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'), LYNCEUS_PLUGIN_STAGING: path.join(root, 'staging'), LYNCEUS_PLUGIN_MANAGED: path.join(root, 'managed'),
      CODEX_HOME: path.join(root, 'codex'), LYNCEUS_CODEX: path.join(here, 'stub-codex.mjs'),
      LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'),
      LYNCEUS_TODAY: '2026-12-10', LYNCEUS_POLL: '1000', LYNCEUS_CLAUDE: path.join(here, 'stub-claude.mjs'), STUB_STATE: state, LYNCEUS_USAGE_DIR: path.join(root, 'usage'),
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
});
after(async () => {
  child?.removeAllListeners('exit');
  if (child && child.exitCode === null) await new Promise((r) => { child.once('exit', r); child.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('initialize and tools/list over POST /mcp: 26 tools', async () => {
  const init = (await call({ jsonrpc: '2.0', id: nextId++, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } })).result;
  assert.equal(init.serverInfo.name, 'lynceus');
  const { tools } = (await call({ jsonrpc: '2.0', id: nextId++, method: 'tools/list' })).result;
  assert.equal(tools.length, 26, tools.map((t) => t.name).join(', '));
});

test('build handoff requires ordered launches and successful gates with either wait timing', () => {
  const ended = '- The queue app/drive-me ended the item "01 Ticket 01"';
  const finished = '- The queue app/drive-me ended: Queue finished: the number of items you asked for is done..';
  const combined = [`${ended} and started "02 Ticket 02"; 1 left.`, finished];
  const split = [`${ended}; 1 left.\nNow: stage Build and review; queue app/drive-me running; 0 agents working, 0 waiting.`, finished];
  const sessions = [
    { id: 'aaaaaaaa-1', name: '01 Ticket 01', cwd: 'tree', worked: true },
    { id: 'bbbbbbbb-2', name: '02 Ticket 02', cwd: 'tree', worked: true },
  ];
  const log = [
    { text: 'Done: 02 Ticket 02 · commits b..c', sessionId: 'bbbbbbbb' },
    { text: 'Started: 02 Ticket 02 · from commit b', sessionId: 'bbbbbbbb' },
    { text: 'Done: 01 Ticket 01 · commits a..b', sessionId: 'aaaaaaaa' },
    { text: 'Started: 01 Ticket 01 · from commit a', sessionId: 'aaaaaaaa' },
  ];
  for (const seen of [combined, split]) {
    assertBuildHandoff(seen, log, sessions, 'tree');
    const reject = (events, launches = sessions) => assert.throws(() => assertBuildHandoff(seen, events, launches, 'tree'), assert.AssertionError);
    reject(log, sessions.slice(0, 1));
    reject(log, sessions.toReversed());
    reject([{ ...log[0], sessionId: 'aaaaaaaa' }, ...log.slice(1)]);
    reject([log[0], log[2], log[1], log[3]]); // Ticket 02 started before 01 passed.
    for (let i = 0; i < log.length; i++) reject(log.toSpliced(i, 1));
  }
  for (const seen of [[finished], combined.toReversed(), [split[0], '- The queue app/drive-me ended: Queue stopped.']]) {
    assert.throws(() => assertBuildHandoff(seen, log, sessions, 'tree'), assert.AssertionError);
  }
});

test('a driver takes a feature from feature_new through agent fixes and a manual recheck to delivery', async () => {
  const made = await ok('feature_new', { repo: 'app', title: 'Drive me', problem: 'No driver run.', goal: 'One run from start to deliver.' });
  assert.match(made, /^Made the feature app\/drive-me: Plans\/app\/drive-me\.md\.\n- Display name: Drive me\n- worktree: .*app-drive-me, branch me-drive-me\nNext: next \{"key":"app\/drive-me"\}\.$/);
  const key = 'app/drive-me', tree = path.join(projects, 'app-drive-me');
  assert.ok(fs.existsSync(path.join(tree, '.git')));

  // Plan: the worktree is there, so the step is the planning session, or the plan written in the home note. The planning
  // session writes the Approach line and the tickets; here the test writes them.
  let n = await next(key);
  assert.match(n.text, /^app\/drive-me · stage Plan$/m);
  assert.deepEqual([n.tool, n.args], ['do', { key, step: 'plan' }]);
  fs.writeFileSync(path.join(vault, 'Plans/app/drive-me.md'), read('Plans/app/drive-me.md').replace('**Kind:** feature\n', '**Kind:** feature\n**Approach:** two tickets, then a review\n'));
  put('Plans/app/drive-me/issues/01-first.md', ticket('01'));
  put('Plans/app/drive-me/issues/02-second.md', ticket('02'));

  // Tickets are written: their review comes before the build (W8 step 3).
  n = await next(key);
  assert.match(n.text, /^app\/drive-me · stage Build and review$/m);
  assert.deepEqual([n.tool, n.args], ['do', { key, step: 'ticket_review' }], n.lines.join('\n'));
  assert.match(n.lines[1], /^or build without it: do \{"key":"app\/drive-me","step":"build","count":2\}/);
  let text = await ok('do', n.args);
  assert.match(text, /^Started ticket_review /);
  assert.match(text, /^Next: wait \{"key":"app\/drive-me"\}/m);
  let w = await waitWhileNextSaysWait(key);
  assert.match(w.seen.join('\n'), /- Agent \S+ ended its turn \(\w+; item: review tickets\)/);
  assert.match(read('Plans/app/drive-me/reviews/round-1.md'), /^\*\*Kind:\*\* tickets$/m);

  // Build: the queue of the feature, every ready ticket.
  n = w.n;
  assert.deepEqual([n.tool, n.args], ['do', { key, step: 'build', count: 2 }], n.lines.join('\n'));
  const beforeBuild = stubSessions().length;
  text = await ok('do', n.args);
  assert.match(text, /^Started the queue app\/drive-me .*\n(?:.*\n)*- first item: 01 Ticket 01/);
  w = await waitWhileNextSaysWait(key);
  const { runs } = JSON.parse(fs.readFileSync(path.join(root, 'data', 'queue.json'), 'utf8'));
  const run = runs.find((r) => r.scope === key);
  assert.equal(run.status, 'idle');
  assertBuildHandoff(w.seen, run.log, stubSessions().slice(beforeBuild), tree);
  for (const t of ['01-first', '02-second']) assert.match(read(`Plans/app/drive-me/issues/${t}.md`), /^\*\*Status:\*\* done$/m);
  assert.equal(git(tree, 'status', '--porcelain'), '');
  assert.equal(git(tree, 'rev-list', '--count', 'main..HEAD'), '2');

  // Review: an agent review writes the next round, with one open comment.
  n = w.n;
  assert.deepEqual([n.tool, n.args], ['do', { key, step: 'review' }], n.lines.join('\n'));
  text = await ok('do', n.args);
  assert.match(text, /^Started review /);
  w = await waitWhileNextSaysWait(key);
  assert.match(w.seen.join('\n'), /- Agent \S+ ended its turn \(\w+; item: review round 2: app\)/);
  assert.match(read('Plans/app/drive-me/reviews/round-2.md'), /^- \[ \] Stub review: add a test/m);

  // Fix all: one session fixes the comments of the round, through the fix queue.
  n = w.n;
  assert.deepEqual([n.tool, n.args], ['do', { key, step: 'fix_all', round: 2 }], n.lines.join('\n'));
  text = await ok('do', n.args);
  assert.match(text, /^Started the queue fixall:app\/drive-me /);
  w = await waitWhileNextSaysWait(key);
  assert.match(w.seen.join('\n'), /- The queue fixall:app\/drive-me ended:/);
  assert.match(read('Plans/app/drive-me/reviews/round-2.md'), /^- \[x\] Stub review: add a test.* ✅ /m);

  // The stub committed fixes. The original observation cannot cover them.
  assert.match(w.n.text, /^Code review: stale/m);
  assert.equal(w.n.tool, undefined);
  const args = JSON.parse(w.n.text.match(/Manual review: note_act action round, args (\{.*?\})/)[1]);
  await ok('note_act', { action: 'round', args: { ...args, clean: true, comments: [] } });
  n = await next(key);
  assert.match(n.text, /^Code review: current/m);
  assert.match(n.text, /^app\/drive-me · stage Deliver$/m);
  assert.deepEqual([n.tool, n.args], ['do', { key, step: 'deliver' }], n.lines.join('\n'));
  assert.match(n.lines[0], /ask the user before any merge/);
  // Every session ran in the worktree; none in the main checkout.
  assert.ok(stubSessions().filter((s) => /^Drive me/.test(s.name)).every((s) => s.cwd === tree));
});

test('the pause path: an item leaves uncommitted changes, next and wait say why, queue_op resume goes on', async () => {
  const key = 'app/pz';
  let n = await next(key);
  assert.deepEqual([n.tool, n.args], ['do', { key, step: 'build', count: 2 }], n.lines.join('\n'));
  await ok('do', n.args);
  n = await next(key);
  assert.deepEqual([n.tool, n.args], ['wait', { key }], n.lines.join('\n'));
  let text = await ok('wait', { key, seconds: 60 });
  // The item may end before the pause is seen: then one more wait.
  if (!/paused/.test(text)) text = await ok('wait', { key, seconds: 60 });
  assert.match(text, /- The queue app\/pz paused on "01 Ticket 01": .*uncommitted/i);
  // The ticket is ticked, its file is not committed: the item is done in the notes, so a skip loses nothing.
  assert.match(text, /^Next: "01 Ticket 01" is done in the notes, so a skip loses nothing: commit what it left, then queue_op \{"key":"app\/pz","op":"resume","scope":"app\/pz"\}/m);
  n = await next(key);
  assert.match(n.text, /^Queue app\/pz \(started through MCP\): paused, .*reason: .*uncommitted/im);
  assert.deepEqual([n.tool, n.args], ['queue_op', { key, op: 'resume', scope: key }], n.lines.join('\n'));
  assert.match(n.lines[0], /^The queue app\/pz is paused: .*uncommitted.*is done in the notes.*commit what it left, then queue_op/i);

  // The driver fixes the cause (commits the file the item left), then resumes: the queue goes on with ticket 02.
  git(pzTree, 'add', '-A');
  git(pzTree, 'commit', '-qm', 'the file item 01 left');
  assert.match(await ok('queue_op', n.args), /^The queue app\/pz is resumed/);
  const w = await waitWhileNextSaysWait(key);
  assert.match(w.seen.join('\n'), /- The queue app\/pz ended:/);
  assert.match(read('Plans/app/pz/issues/02-second.md'), /^\*\*Status:\*\* done$/m);
  n = w.n;
  assert.deepEqual([n.tool, n.args], ['do', { key, step: 'review' }], n.lines.join('\n'));
});

test('worktree_make on a feature note with no worktree yet', async () => {
  const key = 'app/wm';
  let n = await next(key);
  assert.match(n.text, /^app\/wm · stage Plant$/m);
  assert.deepEqual([n.tool, n.args], ['do', { key, step: 'worktree_make', repo: 'app' }], n.lines.join('\n'));
  const text = await ok('do', n.args);
  assert.match(text, /app-wm/);
  assert.ok(fs.existsSync(path.join(projects, 'app-wm', '.git')));
  assert.match(read('Plans/app/wm.md'), /^- app: .*app-wm — branch me-wm$/m);
  n = await next(key);
  assert.match(n.text, /^app\/wm · stage Plan$/m);
  assert.deepEqual([n.tool, n.args], ['do', { key, step: 'plan' }]);
});

test('a planning session that drives the feature does not wait for itself: its open Lynceus call is not counted', async () => {
  const key = 'app/wm';
  const before = stubSessions().length;
  const text = await ok('do', { key, step: 'plan' });
  assert.match(text, /^Started plan /);
  const s = stubSessions().slice(before).find((x) => /planning|plan/i.test(x.name) || x.prompt);
  assert.ok(s, 'the planning session is in the stub state');
  // While it runs it works (item "planning"), and it has an open `next` call: it is the caller.
  let n = await next(key);
  assert.match(n.text, /· working · planning/);
  assert.deepEqual([n.tool, n.args], ['wait', { key }], 'the session has no open call yet, so it counts');
  execFileSync(process.execPath, [path.join(here, 'stub-claude.mjs'), 'stub-tool', s.id, 'mcp__lynceus__next', '--input', JSON.stringify({ key }), '--open'], { env: { ...process.env, STUB_STATE: state, LYNCEUS_SESSIONS: path.join(root, 'sessions') } });
  n = await next(key);
  assert.match(n.text, /· working · planning/);
  assert.deepEqual([n.tool, n.args], ['do', { key, step: 'plan' }], n.lines.join('\n'));
  assert.doesNotMatch(n.lines.join('\n'), /that Lynceus started for this feature/);
});
