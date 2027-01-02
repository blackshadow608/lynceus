import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The MCP tools that act: `do`, `feature_new`, `job`, through `POST /mcp` of a scratch server (its own: these tests start
// many stub sessions and queue runs, make worktrees, and need the stub plugin). Only stubs: no real
// `claude --bg`, no real plugin job. Each session is checked against the start form of its step
// (`steps` of GET /api/feature, the same list the page draws its form from).
const here = path.dirname(fileURLToPath(import.meta.url));
// The real path: the stub session's folder is `process.cwd()`, which is the real path on macOS (/private/var/…).
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-mcp-do-')));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const app = path.join(projects, 'app');
const usageDir = path.join(root, 'usage');
const state = path.join(root, 'state.json');
// The stub plugin (`test/fixtures/plugins/stub`) for `job plugin_run`.
const plugins = path.join(root, 'plugins');
fs.cpSync(path.join(here, 'fixtures/plugins'), plugins, { recursive: true });
// The manual job must be the first writer, even if the server boots at
// 23:59, the fixture's daily slot. Cover that slot in the scratch cache.
const slot = new Date();
slot.setHours(23, 59, 0, 0);
fs.mkdirSync(path.join(root, 'data/plugins'), { recursive: true });
fs.writeFileSync(path.join(root, 'data/plugins/stub.json'), JSON.stringify({ lastGoodAt: slot.toISOString(), runs: [] }));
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
// A GitHub remote, so "Open PR ›" is offered. Nothing fetches or pushes: the profile's base is the local main.
git(app, 'remote', 'add', 'origin', 'https://github.com/o/app.git');
fs.writeFileSync(path.join(root, 'profiles', 'app.json'), JSON.stringify({ config: { git: { base: 'main', branch_prefix: 'me' }, checks: { run: [] }, review: { pr: '/open-pr' } } }));

const tree = (slug) => {
  const dir = path.join(projects, `app-${slug}`);
  git(app, 'worktree', 'add', '-q', '-b', `me-${slug}`, dir);
  return `\n## Worktrees\n\n- app: ${dir} — branch me-${slug}\n`;
};
const ticket = (n, status = 'ready-for-agent', model = 'haiku') => `# ${n} — Ticket ${n}\n\n**Status:** ${status}\n**Model:** ${model}\n**Effort:** low\n\n## What to build\n\nThing ${n}.\n`;
const home = (title, stage, more = '') => `# ${title}\n\n**Kind:** feature\n**Stage:** ${stage}\n**Approach:** do it\n${more}\n## Decisions\n\n## Tasks\n`;

// one: a ticket, an agent task and a review in its worktree. tix: the planning session and the ticket review.
put('Plans/app/one.md', `${home('One', 'Build', tree('one'))}\n- [ ] #ai [DEV] Polish the one page\n  - repo: app\n  - done when: it shines\n`);
put('Plans/app/one/issues/01-first.md', ticket('01'));
put('Plans/app/tix.md', home('Tix', 'Tickets', tree('tix')));
put('Plans/app/tix/issues/01-first.md', ticket('01', 'ready-for-agent', 'sonnet'));
// fix: a review round with two open comments. pr: built and reviewed, so "Open PR ›". prc: a PR to read.
put('Plans/app/fix.md', home('Fix', 'Build', tree('fix')));
put('Plans/app/fix/issues/01-first.md', ticket('01', 'done'));
put('Plans/app/fix/reviews/round-1.md', '# Review round 1 — Fix\n\n**Round:** 1\n**Date:** 2026-12-08\n\n## Comments\n\n- [ ] Rename the button\n- [ ] Add a test for the form\n');
put('Plans/app/pr.md', home('Pr', 'Build', tree('pr')));
put('Plans/app/pr/issues/01-first.md', ticket('01', 'done'));
put('Plans/app/pr/reviews/round-1.md', '# Review round 1 — Pr\n\n**Round:** 1\n**Date:** 2026-12-08\n\n## Comments\n\n- [x] Fixed thing ✅ 2026-12-08\n');
const PR = 'https://github.com/o/app/pull/7';
put('Plans/app/prc.md', home('Prc', 'Build', `**PR:** ${PR}\n`));
put('Plans/app/prc/issues/01-first.md', ticket('01', 'done'));
// dlv, mon, cln: one feature at Deliver, Monitor and Done (an open ticket left, so "Clean up ›").
put('Plans/app/dlv.md', home('Dlv', 'Deliver', tree('dlv')));
put('Plans/app/mon.md', home('Mon', 'Monitor', tree('mon')));
put('Plans/app/cln.md', home('Cln', 'Done'));
put('Plans/app/cln/issues/01-first.md', ticket('01'));
// run: the queue through MCP. pg: a queue from the page. wt: no worktree yet, one open task.
put('Plans/app/run.md', home('Run', 'Build', tree('run')));
put('Plans/app/run/issues/01-first.md', ticket('01'));
put('Plans/app/run/issues/02-second.md', ticket('02'));
put('Plans/app/pg.md', home('Pg', 'Build', tree('pg')));
put('Plans/app/pg/issues/01-first.md', ticket('01'));
put('Plans/app/wt.md', `${home('Wt', 'Build')}\n- [ ] #me Write the words\n`);
// wt2: its branch exists already, so "Make worktree" is refused. dty: its worktree has an uncommitted file, so its queue pauses.
put('Plans/app/wt2.md', home('Wt2', 'Build'));
git(app, 'branch', 'me-wt2');
put('Plans/app/dty.md', home('Dty', 'Build', tree('dty')));
put('Plans/app/dty/issues/01-first.md', ticket('01'));
// up: a run through MCP that pauses on the usage limit, is stopped and started again.
put('Plans/app/up.md', home('Up', 'Build', tree('up')));
put('Plans/app/up/issues/01-first.md', ticket('01'));
put('Plans/app/up/issues/02-second.md', ticket('02'));
const ghState = path.join(root, 'gh.json');
fs.writeFileSync(ghState, JSON.stringify({ [PR]: { state: 'OPEN' }, graphql: { [PR]: {
  reviewThreads: { nodes: [{ isResolved: false, isOutdated: false, path: 'src/a.js', line: 3, comments: { nodes: [{ body: 'Rename this variable', url: `${PR}#discussion_r1` }] } }] },
  reviews: { nodes: [] },
} } }));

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
const until = async (fn, ms = 20_000) => { const end = Date.now() + ms; let v; while (!(v = await fn()) && Date.now() < end) await new Promise((r) => setTimeout(r, 250)); return v; };
const stubSessions = () => (fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : []);
const sessionOf = (text) => {
  const id = text.match(/^- session: (\S+)/m)?.[1];
  assert.ok(id, `no session in: ${text}`);
  return stubSessions().find((s) => s.id.startsWith(id));
};
// The start form of a step: what the page shows before the click.
const formOf = async (key, step, match = () => true) => (await page(`/api/feature?key=${encodeURIComponent(key)}`)).steps.find((s) => s.step === step && match(s));

// A status line file at 100% for the session meter (`LYNCEUS_USAGE_DIR`): `full` of `usageView` is not empty.
const fullFile = path.join(usageDir, 'full.json');
const RESETS = Math.floor(Date.now() / 1000) + 3 * 3600;
// `captured_at` is 2 s ahead: a meter takes the newest source, and a `claude -p /usage` read in the same second would win.
const fillMeter = () => fs.writeFileSync(fullFile, JSON.stringify({ captured_at: Math.floor(Date.now() / 1000) + 2, rate_limits: { five_hour: { used_percentage: 100, resets_at: RESETS }, seven_day: { used_percentage: 50, resets_at: RESETS + 86400 } } }));
const RESET_WORDS = `resets ${new Date(RESETS * 1000).toISOString().slice(0, 16).replace('T', ' ')}Z`;

before(async () => {
  port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects,
      LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'),
      LYNCEUS_TODAY: '2026-12-09', LYNCEUS_POLL: '1000', LYNCEUS_CLAUDE: path.join(here, 'stub-claude.mjs'), STUB_STATE: state, LYNCEUS_USAGE_DIR: usageDir,
      LYNCEUS_PROFILE_CMD: path.join(here, 'stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'), LYNCEUS_GH: path.join(here, 'stub-gh.mjs'), STUB_GH_STATE: ghState,
      LYNCEUS_PLUGINS: plugins, LYNCEUS_PLUGIN_STAGING: path.join(root, 'staging'), LYNCEUS_PLUGIN_MANAGED: path.join(root, 'managed'),
      LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'), CODEX_HOME: path.join(root, 'codex'), LYNCEUS_CODEX: path.join(here, 'stub-codex.mjs'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 20_000);
  });
  // The profile of app is read in the background at start: the forms must not say "being read".
  await until(async () => !(await formOf('app/one', 'review')).prompt?.includes('being read'));
});
after(async () => {
  child?.removeAllListeners('exit');
  // Wait for the server to end, so no file is written into the folder while it is removed.
  if (child && child.exitCode === null) await new Promise((r) => { child.once('exit', r); child.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// A step that starts a session from its start form: the session runs in the folder and with the prompt that form shows.
async function startsLikeTheForm(key, step, args = {}, match) {
  const form = await formOf(key, step, match);
  assert.ok(form?.offered, `${key} ${step} is not offered: ${form?.why}`);
  const text = await ok('do', { key, step, ...args });
  assert.match(text, new RegExp(`^Started ${step} `));
  assert.match(text, /^Next: wait \{"key":/m);
  const s = sessionOf(text);
  assert.equal(s.cwd, form.folder);
  assert.match(text, new RegExp(`^- folder: ${form.folder}$`, 'm'));
  return { form, text, s };
}

test('tools/list has do, feature_new and job; do takes the step arguments', async () => {
  const { tools } = (await call({ jsonrpc: '2.0', id: nextId++, method: 'tools/list' })).json.result;
  const d = tools.find((t) => t.name === 'do');
  assert.deepEqual(d.inputSchema.required, ['key', 'step']);
  for (const a of ['item', 'count', 'round', 'tasks', 'repo']) assert.ok(d.inputSchema.properties[a], a);
  for (const t of [d, tools.find((t) => t.name === 'feature_new')]) {
    assert.equal(t.inputSchema.properties.base.type, 'string');
    assert.match(t.description, /ask the user for base/);
  }
  assert.equal(d.annotations.readOnlyHint, false);
  assert.ok(tools.find((t) => t.name === 'feature_new') && tools.find((t) => t.name === 'job'));
});

test('the stub fills no meter by default: nothing is full', async () => {
  const u = await until(async () => { const v = await page('/api/usage'); return v.meters.every((m) => !m.none) && v; });
  assert.ok(u, 'the usage command gave no meters');
  assert.deepEqual(u.full, []);
  assert.equal(u.meters.find((m) => m.key === 'model').pct, 40);
});

test('a step that is not offered is refused with the reason of the step list, and nothing starts', async () => {
  const before = stubSessions().length;
  const deliver = await formOf('app/one', 'deliver');
  assert.equal(deliver.offered, false);
  assert.match(await refused('do', { key: 'app/one', step: 'deliver' }), new RegExp(`deliver is not offered now for app/one: ${deliver.why}`));
  assert.match(await refused('do', { key: 'one', step: 'worktree_remove' }), /only a done or closed feature can have its worktree removed/);
  assert.match(await refused('do', { key: 'app/one', step: 'open_pr' }), /open_pr is not offered now/);
  assert.match(await refused('do', { key: 'app/one', step: 'merge' }), /Unknown step "merge"\. Steps: worktree_make, worktree_remove, plan/);
  assert.match(await refused('do', { key: 'app/nothing', step: 'build' }), /No feature "app\/nothing"/);
  assert.match(await refused('do', { key: 'app/one' }), /Argument "step" is required/);
  assert.match(await refused('do', { key: 'app/one', step: 'start_item' }), /start_item needs "item".*\n {2}Plans\/app\/one\/issues\/01-first\.md · 01 Ticket 01/);
  assert.match(await refused('do', { key: 'app/one', step: 'start_item', item: '07' }), /No item "07"/);
  assert.match(await refused('do', { key: 'app/fix', step: 'fix_all', round: 4 }), /No review round 4\. Rounds: 1/);
  assert.match(await refused('do', { key: 'app/run', step: 'build', count: 0 }), /"count" must be a whole number/);
  assert.match(await refused('do', { key: 'app/one', step: 'worktree_make', repo: 'nope' }), /worktree_make has no entry for repo "nope"/);
  assert.equal(stubSessions().length, before);
});

test('do plan: the planning session gets the resume brief of GET /api/brief, in the feature worktree, with the Claude planning recommendation', async () => {
  // The two requests build separate briefs and may cross a minute boundary.
  const minute = () => new Date().toLocaleString('sv-SE').slice(0, 16);
  const start = minute();
  const brief = await page('/api/brief?key=app/tix');
  const between = minute();
  const { s, text } = await startsLikeTheForm('app/tix', 'plan');
  const end = minute();
  const stamp = /^Built (.+?) from the notes and the session logs\. Home note: /m;
  const previewTime = brief.prompt.match(stamp)?.[1];
  const launchTime = s.prompt.match(stamp)?.[1];
  assert.ok([start, between].includes(previewTime), previewTime);
  assert.ok([between, end].includes(launchTime), launchTime);
  assert.equal(s.prompt, brief.prompt.trim().replace(stamp, line => line.replace(previewTime, launchTime)));
  assert.equal(s.model, 'opus');
  assert.match(text, /model opus, effort high/);
});

test('do ticket_review: the session of "Review tickets ›", its prompt and folder', async () => {
  const { form, s } = await startsLikeTheForm('app/tix', 'ticket_review');
  assert.equal(s.prompt, form.prompt.trim());
  assert.equal(s.name, `Tix: ${form.item}`);
});

test('do start_item: one ticket, by its number, with its model and the prompt of the ticket panel', async () => {
  const { form, s, text } = await startsLikeTheForm('app/one', 'start_item', { item: '01' }, (x) => x.id === 'Plans/app/one/issues/01-first.md');
  assert.equal(s.prompt, form.prompt.trim());
  assert.match(s.prompt, /Ticket file: .*01-first\.md/);
  assert.equal(s.model, 'haiku');
  assert.equal(s.effort, 'low');
  assert.match(text, /^- item: 01 Ticket 01$/m);
  // A second start of the same item while it is open is refused, as on the page.
  assert.match(await refused('do', { key: 'app/one', step: 'start_item', item: 'Plans/app/one/issues/01-first.md' }), /is already open/);
});

test('do start_item: a task gets the model pick and its line is marked in progress (the claim)', async () => {
  const { form, s, text } = await startsLikeTheForm('app/one', 'start_item', { item: 'Polish the one page' }, (x) => x.task != null);
  assert.equal(s.prompt, form.prompt.trim());
  assert.equal(s.model, 'sonnet'); // the stub's pick for a text with no "typo" or "design"
  assert.match(text, /task line is marked in progress/);
  assert.match(read('Plans/app/one.md'), /^- \[\/\] #ai \[DEV\] Polish the one page/m);
});

test('do review: the agent review session, with the item of its folder and the extra text at the end', async () => {
  const { form, s } = await startsLikeTheForm('app/one', 'review', { extra: 'Look hardest at the form.' });
  assert.equal(s.prompt, `${form.prompt.trimEnd()}\n\nAlso:\nLook hardest at the form.`);
  assert.equal(s.name, `One: ${form.item}`);
  assert.match(form.item, /^review round 1: app$/);
  assert.deepEqual([s.model, s.effort], ['opus','high']);
});

test('do open_pr, deliver, monitor and cleanup: each session runs in the folder and with the prompt of its form', async () => {
  for (const [key, step] of [['app/pr', 'open_pr'], ['app/dlv', 'deliver'], ['app/mon', 'monitor'], ['app/cln', 'cleanup']]) {
    const { form, s } = await startsLikeTheForm(key, step);
    assert.equal(s.prompt, form.prompt.trim(), `${key} ${step}`);
  }
  // Deliver has no "Agent may merge": the profile decides, and this one does not let the agent merge (the stop rule).
  const d = await formOf('app/dlv', 'deliver');
  assert.equal(d.merge, 'me');
  const { rules } = (await page('/api/feature?key=app/dlv')).deliver;
  assert.ok(rules.stop && rules.merge && d.prompt.includes(rules.stop) && !d.prompt.includes(rules.merge));
  // Clean up runs in the repo's main checkout: the worktree is gone by then.
  assert.ok(stubSessions().some((x) => x.cwd === app && x.name === 'Cln: clean up'));
});

test('do read_pr_comments: the open PR comments become the next round (stub gh)', async () => {
  const text = await ok('do', { key: 'app/prc', step: 'read_pr_comments' });
  assert.match(text, /^Round 1: 1 PR comment\./);
  assert.match(read('Plans/app/prc/reviews/round-1.md'), /Rename this variable \(src\/a\.js:3\)/);
});

test('do fix_all: the fix queue of the round starts its one session, in the worktree, with the prompt of its form', async () => {
  const form = await formOf('app/fix', 'fix_all', (x) => x.round === 1);
  const text = await ok('do', { key: 'app/fix', step: 'fix_all', round: 1 });
  assert.match(text, /^Started the queue fixall:app\/fix /);
  const s = sessionOf(text);
  assert.equal(s.cwd, form.folder);
  assert.equal(s.prompt, form.prompt.trim());
  assert.match(s.prompt, /Round file: .*round-1\.md/);
  // The fix queue runs now: the step is not offered again, with the reason.
  assert.match(await refused('do', { key: 'app/fix', step: 'fix_all' }), /a fix queue of this feature is running already/);
});

test('do build through MCP: a spent limit pauses the run before its next item; "Continue" on the page goes on; a page run does not pause', async () => {
  const runForm = await formOf('app/run', 'build');
  assert.equal(runForm.count, 2);
  const item = await formOf('app/run', 'start_item', (x) => x.id === 'Plans/app/run/issues/01-first.md');
  const text = await ok('do', { key: 'app/run', step: 'build' });
  assert.match(text, /^Started the queue app\/run \("Run all"\) of app\/run: 2 items/);
  const first = sessionOf(text);
  assert.equal(first.cwd, path.join(projects, 'app-run'));
  assert.equal(first.prompt, item.prompt.trim());
  assert.match(text, /model haiku, effort low/);

  fillMeter();
  // A page run starts on a spent limit: the page only warns.
  const before = stubSessions().length;
  const pg = await pagePost('/api/queue', { op: 'start', count: 1, scope: 'app/pg' });
  assert.equal(pg.status, 200, JSON.stringify(pg.json));
  assert.ok(await until(async () => (await page('/api/queue?scope=app/pg')).run.current?.sessionId || stubSessions().length > before), 'the page run started no session');
  assert.equal((await page('/api/queue?scope=app/pg')).run.mcp, false);

  // The MCP run ends its first item, then pauses before the second one.
  const paused = await until(async () => { const q = await page('/api/queue?scope=app/run'); return q.run.status === 'paused' && q.run; }, 30_000);
  assert.ok(paused, 'the MCP run did not pause');
  assert.match(paused.reason, new RegExp(`^Usage limit spent: Session at 100%, ${RESET_WORDS}\\.`));
  assert.equal(paused.current, null);
  assert.match(read('Plans/app/run/issues/01-first.md'), /\*\*Status:\*\* done/);
  assert.match(await ok('next', { key: 'app/run' }), /^Queue app\/run \(started through MCP\): paused, 1 left, reason: Usage limit spent/m);
  // The hints do not say "resume": it is refused while the limit is spent. They say to ask the user or wait for the reset.
  const usageHint = new RegExp(`a usage limit is spent \\(Session at 100%, ${RESET_WORDS}\\), so queue_op resume is refused: ask the user \\("Continue" on the page.*or wait for the reset`);
  const nx = await ok('next', { key: 'app/run' });
  assert.match(nx, /^Do now: The queue app\/run is paused: Usage limit spent.*\. A usage limit is spent/m);
  assert.match(nx, new RegExp(`^Do now: .*${usageHint.source.replace('a usage limit', 'A usage limit')}`, 'm'));
  assert.doesNotMatch(nx, /\.\. /);
  assert.doesNotMatch(nx, /fix the cause/i);
  const w = await ok('wait', { key: 'app/run', seconds: 5 });
  assert.match(w, /^Changed for app\/run just before this call:\n- The queue app\/run paused: Usage limit spent/);
  assert.match(w, new RegExp(`^Next: ${usageHint.source}`, 'm'));
  assert.doesNotMatch(w, /fix the cause/i);
  // That `wait` told the pause: a second one right after it holds the call (the pause is still less than a minute old).
  const t0 = Date.now();
  assert.match(await ok('wait', { key: 'app/run', seconds: 2 }), /^Nothing changed for app\/run in 2 s\./);
  assert.ok(Date.now() - t0 >= 2000);
  await refused('queue_op', { key: 'app/run', op: 'resume' });

  // "Continue" on the page: the run goes on with the next item, and is no MCP run any more.
  const n = stubSessions().length;
  assert.equal((await pagePost('/api/queue', { op: 'resume', scope: 'app/run' })).status, 200);
  const second = await until(async () => stubSessions().slice(n).find((s) => s.cwd === path.join(projects, 'app-run')));
  assert.ok(second, 'Continue started no session');
  assert.match(second.prompt, /Ticket file: .*02-second\.md/);
  assert.equal((await page('/api/queue?scope=app/run')).run.mcp, false);
  fs.rmSync(fullFile);
});

test('"Continue" after a pause that is not the usage pause keeps the MCP mark', async () => {
  const dir = path.join(projects, 'app-dty');
  fs.writeFileSync(path.join(dir, 'left.txt'), 'not committed\n');
  assert.match(await ok('do', { key: 'app/dty', step: 'build' }), /It paused at once: Not started: .*app-dty has 1 uncommitted change/);
  assert.equal((await page('/api/queue?scope=app/dty')).run.mcp, true);
  assert.equal((await pagePost('/api/queue', { op: 'resume', scope: 'app/dty' })).status, 200);
  const again = await until(async () => { const q = await page('/api/queue?scope=app/dty'); return q.run.status === 'paused' && q.run; });
  assert.ok(again, 'the run did not pause again');
  assert.match(again.reason, /uncommitted change/);
  assert.equal(again.mcp, true);
  assert.equal((await pagePost('/api/queue', { op: 'stop', scope: 'app/dty' })).status, 200);
  fs.rmSync(path.join(dir, 'left.txt'));
});

test('a new run does not carry the usage pause of the run before: "Continue" after a later pause keeps the MCP mark', async () => {
  assert.match(await ok('do', { key: 'app/up', step: 'build' }), /^Started the queue app\/up/);
  fillMeter();
  const usage = await until(async () => { const q = await page('/api/queue?scope=app/up'); return q.run.status === 'paused' && q.run; }, 30_000);
  assert.ok(usage, 'the MCP run did not pause on the usage limit');
  assert.match(usage.reason, /^Usage limit spent/);
  assert.equal(usage.usagePause, true);
  // The user stops it, the limit resets, the driver starts the run again; the tree is dirty, so it pauses for another reason.
  fs.rmSync(fullFile);
  assert.equal((await pagePost('/api/queue', { op: 'stop', scope: 'app/up' })).status, 200);
  const dir = path.join(projects, 'app-up');
  fs.writeFileSync(path.join(dir, 'left.txt'), 'not committed\n');
  assert.match(await ok('do', { key: 'app/up', step: 'build' }), /It paused at once: Not started: .*app-up has 1 uncommitted change/);
  const q = (await page('/api/queue?scope=app/up')).run;
  assert.deepEqual([q.mcp, q.usagePause], [true, false], 'a new run starts with no usage pause');
  assert.equal((await pagePost('/api/queue', { op: 'resume', scope: 'app/up' })).status, 200);
  const again = await until(async () => { const r = (await page('/api/queue?scope=app/up')).run; return r.status === 'paused' && r; });
  assert.ok(again, 'the run did not pause again');
  assert.match(again.reason, /uncommitted change/);
  assert.equal(again.mcp, true);
  assert.equal((await pagePost('/api/queue', { op: 'stop', scope: 'app/up' })).status, 200);
  fs.rmSync(path.join(dir, 'left.txt'));
});

test('with a meter at 100%, a step that starts a session is refused with the reset time; worktree_make, close and the read tools still work', async () => {
  fillMeter();
  const before = stubSessions().length;
  for (const [key, step, args] of [['app/pg', 'start_item', { item: '01' }], ['app/one', 'review', {}], ['app/tix', 'plan', {}], ['app/cln', 'cleanup', {}]]) {
    const why = await refused('do', { key, step, ...args });
    assert.match(why, new RegExp(`^${step} starts a session, and a usage limit is spent: Session at 100%, ${RESET_WORDS}\\.`), why);
  }
  assert.equal(stubSessions().length, before);
  assert.match(await ok('next', { key: 'app/wt' }), /— FULL: Session/);
  assert.match(await ok('tickets', { key: 'app/run' }), /01/);
  const made = await ok('do', { key: 'app/wt', step: 'worktree_make' });
  assert.match(made, /^Made the worktree of app\/wt in app: .*app-wt, branch me-wt \(from main\)/);
  assert.ok(fs.existsSync(path.join(projects, 'app-wt')));
  assert.match(read('Plans/app/wt.md'), /^- app: .*app-wt — branch me-wt$/m);
  // The refusals of "Make worktree": a second one in the same repo, a branch that exists.
  assert.match(await refused('do', { key: 'app/wt', step: 'worktree_make' }), /worktree_make is not offered now for app\/wt: this feature already has a worktree of app/);
  assert.match(await refused('do', { key: 'app/wt2', step: 'worktree_make' }), /worktree_make is not offered now for app\/wt2: the branch me-wt2 already exists in app/);
  assert.ok(!fs.existsSync(path.join(projects, 'app-wt2')));
  // Close asks for the choice when work is open; a wrong one is refused; nothing is written.
  const was = read('Plans/app/wt.md');
  assert.match(await refused('do', { key: 'app/wt', step: 'close' }), /close needs "tasks": what happens to the 1 open tasks and 0 open tickets: cancel, delete, keep\. Ask the user\./);
  assert.match(await refused('do', { key: 'app/wt', step: 'close', tasks: 'burn' }), /"tasks" is one of: cancel, delete, keep/);
  assert.equal(read('Plans/app/wt.md'), was);
  assert.match(await ok('do', { key: 'app/wt', step: 'close', tasks: 'cancel' }), /^Closed app\/wt: the line \*\*Closed:\*\* is in Plans\/app\/wt\.md\.\n- 1 open tasks and 0 open tickets: cancelled\./);
  const after = read('Plans/app/wt.md');
  assert.match(after, /^\*\*Closed:\*\* 2026-12-09$/m);
  assert.match(after, /^- \[-\] #me Write the words/m);
  assert.match(await refused('do', { key: 'app/wt', step: 'close', tasks: 'keep' }), /the feature is closed already/);
  fs.rmSync(fullFile);
});

test('do worktree_remove keeps the refusals of "Remove worktree": a busy session, uncommitted work, an unmerged branch', async () => {
  const dir = path.join(projects, 'app-wt');
  // A busy session in the folder (a "slow" stub session works for an hour).
  const started = await pagePost('/api/start', { key: 'app/wt', cwd: dir, name: 'slow look', prompt: 'Only look.', item: 'slow look' });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  assert.match(await refused('do', { key: 'app/wt', step: 'worktree_remove' }), /A session is working in .*app-wt: slow look\. .*Nothing was removed\./);
  assert.ok(await until(async () => (await pagePost('/api/stop', { id: started.json.sessionId })).status === 200));
  fs.writeFileSync(path.join(dir, 'left.txt'), 'not committed\n');
  assert.match(await refused('do', { key: 'app/wt', step: 'worktree_remove', repo: 'app' }), /has uncommitted changes \(1 file\): left\.txt\. Commit or drop them first\. Nothing was removed\./);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'work');
  assert.match(await refused('do', { key: 'app/wt', step: 'worktree_remove' }), /The branch me-wt has 1 commit that is not in main .*Nothing was removed\./);
  assert.ok(fs.existsSync(dir));
  git(dir, 'reset', '-q', '--hard', 'main');
  assert.match(await ok('do', { key: 'app/wt', step: 'worktree_remove' }), /^Removed the worktree .*app-wt of app\/wt \(repo app\); the branch me-wt stays/);
  assert.ok(!fs.existsSync(dir));
  assert.doesNotMatch(read('Plans/app/wt.md'), /app-wt/);
});

test('feature_new writes the note and makes the worktree; a repo with no git gets only the note; a second one with the same name is refused', async () => {
  const text = await ok('feature_new', { repo: 'app', title: 'Brand new', problem: 'No board.', goal: 'A board.' });
  assert.match(text, /^Made the feature app\/brand-new: Plans\/app\/brand-new\.md\.\n- Display name: Brand new\n- worktree: .*app-brand-new, branch me-brand-new\nNext: next \{"key":"app\/brand-new"\}\.$/);
  assert.match(read('Plans/app/brand-new.md'), /^\*\*Problem:\*\* No board\.$/m);
  assert.ok(fs.existsSync(path.join(projects, 'app-brand-new')));
  assert.match(await ok('feature_new', { repo: 'plain', title: 'Only a note' }), /- no worktree: plain has no git folder/);
  assert.ok(fs.existsSync(path.join(vault, 'Plans/plain/only-a-note.md')));
  assert.match(await refused('feature_new', { repo: 'app', title: 'Brand new' }), /A plan named "brand-new" already exists in app\./);
  assert.match(await refused('feature_new', { repo: 'app' }), /Argument "title" is required/);
});

test('job: crashlytics_run and jira_sync are refused as unknown; summary_rebuild and an unknown job are refused with the reason; usage_refresh answers the meters', async () => {
  assert.match(await refused('job', { name: 'jira_sync' }), /Unknown job "jira_sync"\. Jobs: plugin_run, summary_rebuild, usage_refresh, codex_estimate, health\./);
  assert.match(await refused('job', { name: 'summary_rebuild' }), /needs "key"/);
  assert.match(await refused('job', { name: 'summary_rebuild', key: 'app/wt' }), /This file has no summary\.|Summaries are off/);
  assert.match(await refused('job', { name: 'crashlytics_run' }), /Unknown job "crashlytics_run"\. Jobs: plugin_run,/);
  assert.match(await refused('job', { name: 'deploy' }), /Unknown job "deploy"\. Jobs: plugin_run, summary_rebuild, usage_refresh, codex_estimate, health\./);
  assert.match(await refused('job', { name: 'codex_estimate' }), /feature key/);
  assert.match(await refused('job', { name: 'codex_estimate', key: 'demo', model: 'example' }), /both model and effort/);
  assert.match(await ok('job', { name: 'usage_refresh' }), /^Usage: Session \d+%/);
});

test('job plugin_run: the job schema has "plugin"; the stub plugin runs and puts its note in place; no plugin and an unknown one are refused with the names', async () => {
  const { tools } = (await call({ jsonrpc: '2.0', id: nextId++, method: 'tools/list' })).json.result;
  const jobTool = tools.find((t) => t.name === 'job');
  assert.equal(jobTool.inputSchema.properties.plugin.type, 'string');
  assert.deepEqual(jobTool.inputSchema.required, ['name']);
  assert.match(jobTool.description, /plugin_run/);
  assert.match(await refused('job', { name: 'plugin_run' }), /needs "plugin": the name of a plugin\. Plugins: stub\./);
  assert.match(await refused('job', { name: 'plugin_run', plugin: 'nope' }), /needs "plugin": the name of a plugin\. Plugins: stub\./);
  const note = path.join(vault, 'Tasks/plugins/stub.md');
  assert.equal(fs.existsSync(note), false);
  assert.match(await ok('job', { name: 'plugin_run', plugin: 'stub' }), /^The Stub plugin run started at .* puts Tasks\/plugins\/stub\.md in place after a good run\./);
  assert.ok(await until(() => fs.existsSync(note)), 'the stub plugin did not write the note');
  assert.match(fs.readFileSync(note, 'utf8'), /^- \[ \] First task #me \^stub-1$/m);
  const stateFile = path.join(root, 'data/plugins/stub.json');
  assert.ok(await until(() => fs.existsSync(stateFile) && JSON.parse(fs.readFileSync(stateFile, 'utf8')).runs[0]?.ok === true), 'the run was not written down');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).runs[0].by, 'click');
});

test('verified release cleanup follows one named worktree through real MCP and Git', async () => {
  const { cleanupTargets, finishFeature } = await import('../scripts/release-cleanup.mjs');
  const repo = 'o/app', tag = 'v9.8.7', sha = git(app, 'rev-parse', 'HEAD');
  const key = 'app/finish', branch = 'me-finish', file = 'Plans/app/finish.md';
  const [target] = cleanupTargets([key + '=' + branch], repo);
  const dir = path.join(projects, 'app-finish');
  const api = { idle: async () => {}, get: page, read: ok };
  const finish = (client = api) => finishFeature(target, { repo, tag, sha }, client, projects);
  const plan = '# Finish\n\n**Kind:** feature\n' + tree('finish') + '\n## Tasks\n\n- [x] #ai Ship this\n';
  git(app, 'tag', tag, sha);
  put(file, plan.replace('[x]', '[ ]'));
  await assert.rejects(finish(), /unresolved work/);
  put(file, plan.replace('**Kind:**', '**PR:** pending\n**Kind:**'));
  await assert.rejects(finish(), /unresolved work/);
  put(file, plan);
  await assert.rejects(finish({ ...api, idle: async () => { throw Error('busy'); } }), /busy/);
  assert.match(await refused('do', { key, step: 'close', tasks: 'keep', cleanupBranch: 'wrong', folder: dir }), /target changed/);
  git(app, 'worktree', 'lock', dir);
  await assert.rejects(finish(), /locked/);
  git(app, 'worktree', 'unlock', dir);
  fs.writeFileSync(path.join(dir, 'local'), 'keep');
  await assert.rejects(finish(), /local files/);
  fs.appendFileSync(path.join(app, '.git/info/exclude'), '\nlocal\n');
  await assert.rejects(finish(), /local files/);
  assert.equal(fs.readFileSync(path.join(dir, 'local'), 'utf8'), 'keep');
  fs.unlinkSync(path.join(dir, 'local'));
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'not shipped');
  await assert.rejects(finish(), /merge-base/);
  assert.doesNotMatch(read(file), /Closed:/);
  git(app, 'merge', '--ff-only', branch);
  const release = { repo, tag: 'v9.8.8', sha: git(app, 'rev-parse', 'HEAD') };
  git(app, 'tag', release.tag);
  const run = (client = api) => finishFeature(target, release, client, projects);
  await assert.rejects(run({ ...api, read: (name, args) => {
    if (args.step === 'worktree_remove') throw Error('interrupted');
    return ok(name, args);
  } }), /interrupted/);
  assert.match(read(file), /Closed:/);
  assert.ok(fs.existsSync(dir));
  assert.equal(await run(), 'cleaned');
  assert.equal(await run(), 'already clean');
  assert.doesNotMatch(read(file), /app-finish/);
  assert.match(read(file), /\[x\] #ai Ship this/);
  assert.equal(git(app, 'branch', '--list', branch), '');
  assert.equal(fs.existsSync(dir), false);
  assert.ok(fs.existsSync(path.join(projects, 'app-one')));
});

test('worktree_make and feature_new require the same base choice as the page', async () => {
  const repo = 'branches', dir = path.join(projects, repo);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'Default');
  git(dir, 'checkout', '-qb', 'other');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'Other work');
  put('Plans/branches/existing.md', home('Existing', 'Build'));
  const make = { key: 'branches/existing', step: 'worktree_make' };
  const create = { repo, title: 'New feature' };
  for (const [tool, args] of [['do', make], ['feature_new', create]]) {
    assert.match(await refused(tool, args), /different commits.*"base":"other".*"base":"main"/);
    assert.match(await refused(tool, { ...args, base: 'HEAD' }), /not offered/);
  }
  assert.equal(fs.existsSync(path.join(vault, 'Plans/branches/new-feature.md')), false);
  assert.match(await ok('do', { ...make, base: 'main' }), /from main/);
  assert.match(await ok('feature_new', { ...create, base: 'other' }), /Made the feature branches\/new-feature/);
  assert.equal(git(path.join(projects, 'branches-existing'), 'rev-parse', 'HEAD'), git(dir, 'rev-parse', 'main'));
  assert.equal(git(path.join(projects, 'branches-new-feature'), 'rev-parse', 'HEAD'), git(dir, 'rev-parse', 'other'));
  assert.equal(git(dir, 'branch', '--show-current'), 'other');
});

test('feature_new explains a dangling default without selecting a base', async () => {
  const repo = 'dangling', dir = path.join(projects, repo);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const args = { repo, title: 'Review' };
  const msg = await refused('feature_new', args);
  assert.match(msg, /could not find the default branch commit/);
  assert.match(msg, /origin\/main/);
  assert.match(msg, /"base":"main"/);
  assert.doesNotMatch(msg, /"base":"origin\/main"|Reload the panel/);
  assert.equal(fs.existsSync(path.join(vault, 'Plans/dangling/review.md')), false);
  assert.match(await ok('feature_new', { ...args, base: 'main' }), /dangling\/review/);
});
