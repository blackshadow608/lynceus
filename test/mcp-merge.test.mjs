import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// `queue_op merge` on a spent usage limit: the merge goes on and the run gets the MCP mark, so it pauses before its next
// item (the MCP-only usage rule, docs/mcp.md). Own scratch server: the stub session works in its own worktree while the
// work branch moves on (STUB_WORKTREE, STUB_DIVERGE), so the queue pauses with a merge button.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-mcp-merge-')));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const app = path.join(projects, 'app');
const usageDir = path.join(root, 'usage');
const state = path.join(root, 'state.json');
const stub = path.join(here, 'stub-claude.mjs');
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();

fs.cpSync(path.join(here, 'fixtures/vault'), vault, { recursive: true });
for (const d of ['sessions', 'profiles', 'codex', 'usage', app]) fs.mkdirSync(path.isAbsolute(d) ? d : path.join(root, d), { recursive: true });
git(app, 'init', '-q', '-b', 'main');
git(app, 'commit', '-q', '--allow-empty', '-m', 'first');
fs.writeFileSync(path.join(root, 'profiles', 'app.json'), JSON.stringify({ config: { git: { base: 'main', branch_prefix: 'me' }, checks: { run: [] } } }));
const tree = path.join(projects, 'app-mg');
git(app, 'worktree', 'add', '-q', '-b', 'me-mg', tree);
const ticket = (n) => `# ${n} — Ticket ${n}\n\n**Status:** ready-for-agent\n**Model:** haiku\n**Effort:** low\n\n## What to build\n\nThing ${n}.\n`;
put('Plans/app/mg.md', `# Mg\n\n**Kind:** feature\n**Stage:** Build\n**Approach:** do it\n\n## Worktrees\n\n- app: ${tree} — branch me-mg\n\n## Decisions\n\n## Tasks\n`);
put('Plans/app/mg/issues/01-first.md', ticket('01'));
put('Plans/app/mg/issues/02-second.md', ticket('02'));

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
const page = async (pathname) => (await call(undefined, { method: 'GET', pathname })).json;
const pagePost = (pathname, body) => call(body, { pathname, headers: { origin: `http://127.0.0.1:${port}` } });
const until = async (fn, ms = 30_000) => { const end = Date.now() + ms; let v; while (!(v = await fn()) && Date.now() < end) await new Promise((r) => setTimeout(r, 200)); return v; };
const stubSessions = () => (fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : []);
const queue = (scope) => page(`/api/queue?scope=${encodeURIComponent(scope)}`);
// `captured_at` 2 s ahead: a meter takes the newest source.
const fillMeter = () => { const at = Math.floor(Date.now() / 1000); fs.writeFileSync(path.join(usageDir, 'full.json'), JSON.stringify({ captured_at: at + 2, rate_limits: { five_hour: { used_percentage: 100, resets_at: at + 3600 }, seven_day: { used_percentage: 50, resets_at: at + 86400 } } })); };

before(async () => {
  port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_PLUGINS: path.join(root, 'no-plugins'), LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects,
      LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'),
      LYNCEUS_TODAY: '2026-12-09', LYNCEUS_POLL: '1000', LYNCEUS_CLAUDE: stub, STUB_STATE: state, LYNCEUS_USAGE_DIR: usageDir,
      LYNCEUS_PROFILE_CMD: path.join(here, 'stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
      STUB_WORKTREE: '1', STUB_DIVERGE: 'clean',
      // The merge commit needs a name: with the scratch HOME the machine has no git identity (a CI runner has none).
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 20_000);
  });
  await until(async () => (await queue('app/mg')).safety?.git);
});
after(async () => {
  child?.removeAllListeners('exit');
  if (child && child.exitCode === null) await new Promise((r) => { child.once('exit', r); child.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('queue_op merge on a spent limit: a page run is merged, takes the MCP mark, and pauses before its next item', async () => {
  // A run from the page: no MCP mark, so it would only warn on a spent limit.
  assert.equal((await pagePost('/api/queue', { op: 'start', count: 2, scope: 'app/mg' })).status, 200);
  const paused = await until(async () => { const r = (await queue('app/mg')).run; return r.status === 'paused' && r.current?.mergeable?.length && r; });
  assert.ok(paused, `the run did not pause with a merge button: ${log}`);
  assert.equal(paused.mcp, false);
  const sessions = stubSessions().length;

  // A refused merge (a branch the pause does not name) leaves the mark as it was.
  const refusal = await tool('queue_op', { key: 'app/mg', op: 'merge', branch: 'nope' });
  assert.match(refusal.content[0].text, /not one the paused item left behind/);
  assert.equal((await queue('app/mg')).run.mcp, false);

  fillMeter();
  const text = await ok('queue_op', { key: 'app/mg', op: 'merge' });
  assert.match(text, /^Merged stub-\w+; the queue checked the item and goes on\./);
  const after = (await queue('app/mg')).run;
  assert.equal(after.mcp, true, 'the merge through MCP gives the run the mark');
  assert.equal(after.status, 'paused');
  assert.equal(after.usagePause, true);
  assert.match(after.reason, /^Usage limit spent: Session at 100%/);
  assert.equal(stubSessions().length, sessions, 'no session started on a spent limit');
  assert.match(text, /Usage limit spent/);

  fs.rmSync(path.join(usageDir, 'full.json'));
  await ok('queue_op', { key: 'app/mg', op: 'stop' });
});
