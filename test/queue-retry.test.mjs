import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scope = 'app/retry';
const check = 'git branch --show-current >> "$QUEUE_CHECK_LOG"; test "$(git branch --show-current)" = main || test -f "$QUEUE_CHECK_PASS"';
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

// Each action runs the real queue module in a fresh process, with its saved queue.json
// and only scratch notes, repos, and stub session/profile commands.
const runner = `
  import { queueOp, runSummary } from './src/queue.mjs';
  const scope = ${JSON.stringify(scope)};
  const [op, branch] = process.argv.slice(1);
  await queueOp({ scope, op, branch, count: 1 });
  if (op === 'start') {
    while (runSummary(scope).status === 'running') await new Promise((resolve) => setTimeout(resolve, 100));
  }
`;

function scratch(t, extraEnv = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-queue-retry-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const projects = path.join(root, 'projects');
  const app = path.join(projects, 'app');
  const profiles = path.join(root, 'profiles');
  const profile = path.join(profiles, 'app.json');
  const queueFile = path.join(root, 'data', 'queue.json');
  const state = path.join(root, 'state.json');
  const log = path.join(root, 'checks.log');
  const pass = path.join(root, 'pass');
  for (const dir of [app, profiles, path.join(root, 'sessions'), path.join(root, 'codex/sessions'), path.join(vault, 'Plans/app/retry/issues')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  git(app, 'init', '-q', '-b', 'main');
  git(app, 'commit', '-q', '--allow-empty', '-m', 'base');
  const main = git(app, 'rev-parse', 'main');
  git(app, 'checkout', '-qb', 'work');
  fs.writeFileSync(path.join(vault, 'Plans/app/retry.md'), '# Retry\n\n**Kind:** feature\n**Stage:** Build\n**Approach:** test it\n\n## Decisions\n\n## Tasks\n');
  fs.writeFileSync(path.join(vault, 'Plans/app/retry/issues/01.md'), '# 01 — First\n\n**Status:** ready-for-agent\n**Model:** haiku\n**Effort:** low\n\n## What to build\n\nFixture.\n');
  const configure = (run) => fs.writeFileSync(profile, JSON.stringify({ config: { checks: { run } } }));
  configure([check]);
  const env = {
    ...process.env, HOME: root, CODEX_HOME: path.join(root, 'codex'),
    LYNCEUS_CONFIG_LOCAL: path.join(root, 'no-settings.json'),
    LYNCEUS_VAULT: vault, LYNCEUS_PROJECTS: projects, LYNCEUS_DATA: path.join(root, 'data'),
    LYNCEUS_PLUGINS: path.join(root, 'no-plugins'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
    LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex/sessions'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex/archived_sessions'),
    LYNCEUS_USAGE_DIR: path.join(root, 'usage'), LYNCEUS_POLL: '250',
    LYNCEUS_CLAUDE: path.join(here, 'stub-claude.mjs'), STUB_STATE: state,
    LYNCEUS_PROFILE_CMD: path.join(here, 'stub-profile.mjs'), LYNCEUS_PROFILES: profiles,
    QUEUE_CHECK_LOG: log, QUEUE_CHECK_PASS: pass,
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    ...extraEnv,
  };
  const saved = () => JSON.parse(fs.readFileSync(queueFile, 'utf8'));
  const read = () => saved().runs.find((r) => r.scope === scope);
  const action = (op, branch = '') => {
    execFileSync(process.execPath, ['--input-type=module', '-e', runner, op, branch], { cwd: path.join(here, '..'), env, timeout: 30_000 });
    return read();
  };
  const checks = () => fs.readFileSync(log, 'utf8').trim().split('\n');
  const allow = () => fs.writeFileSync(pass, '');
  const sessions = () => JSON.parse(fs.readFileSync(state, 'utf8')).length;
  const start = () => {
    const paused = action('start');
    assert.equal(paused.status, 'paused', paused.reason);
    assert.equal(paused.pauseKind, 'check_failed');
    assert.match(paused.reason, /The check of app fails/);
    assert.deepEqual(checks(), ['work']);
    assert.equal(sessions(), 1);
    assert.equal(git(app, 'status', '--porcelain'), '');
    return paused.current.sessionId;
  };
  const stillPaused = (sessionId, reason) => {
    const paused = action('resume');
    assert.equal(paused.status, 'paused', paused.reason);
    assert.equal(paused.pauseKind, 'check_failed');
    assert.equal(paused.current.sessionId, sessionId);
    assert.equal(paused.left, 1);
    assert.match(paused.reason, reason);
    assert.equal(sessions(), 1);
  };
  const finish = () => {
    const done = action('resume');
    assert.equal(done.status, 'idle', done.reason);
    assert.equal(done.left, 0);
    assert.equal(done.current, null);
    assert.ok(done.log.some((entry) => entry.text.startsWith('Done: 01 First')));
    assert.equal(sessions(), 1);
    assert.equal(git(app, 'rev-parse', 'main'), main);
  };
  return { app, main, profile, queueFile, saved, read, action, configure, start, stillPaused, finish, checks, allow };
}

test('retry after restart rejects main and another branch, and rechecks the original work branch', (t) => {
  const s = scratch(t);
  const sessionId = s.start();
  assert.equal(s.read().current.workBranch, 'work');
  const workHead = git(s.app, 'rev-parse', 'work');
  git(s.app, 'checkout', '-q', 'main');
  s.stillPaused(sessionId, /on main.*work branch work/);
  assert.deepEqual(s.checks(), ['work']);
  assert.equal(git(s.app, 'rev-parse', 'HEAD'), s.main);
  git(s.app, 'checkout', '-qb', 'other');
  s.stillPaused(sessionId, /on other.*work branch work/);
  assert.deepEqual(s.checks(), ['work']);
  assert.equal(git(s.app, 'rev-parse', 'HEAD'), s.main);
  git(s.app, 'checkout', '-q', 'work');
  assert.equal(git(s.app, 'rev-parse', 'HEAD'), workHead);
  s.stillPaused(sessionId, /The check of app fails/);
  assert.deepEqual(s.checks(), ['work', 'work']);
  s.allow();
  s.finish();
  assert.deepEqual(s.checks(), ['work', 'work', 'work']);
});

test('retry after restart requires the failed configured check even when the profile loader fails or the command disappears', (t) => {
  const s = scratch(t);
  const sessionId = s.start();
  assert.deepEqual(s.read().current.requiredChecks, [check]);
  fs.writeFileSync(s.profile, JSON.stringify({ error: 'cannot read profile' }));
  s.stillPaused(sessionId, /required checks are unavailable/);
  assert.deepEqual(s.checks(), ['work']);
  s.configure([]);
  s.stillPaused(sessionId, /required checks are unavailable/);
  s.configure(['true']);
  s.stillPaused(sessionId, /required checks are unavailable/);
  assert.deepEqual(s.checks(), ['work']);
  s.configure([check]);
  s.stillPaused(sessionId, /The check of app fails/);
  assert.deepEqual(s.checks(), ['work', 'work']);
  s.allow();
  s.finish();
  assert.deepEqual(s.checks(), ['work', 'work', 'work']);
});

test('retry does not trust a saved command or infer missing requirements from the current checkout', (t) => {
  const s = scratch(t);
  const sessionId = s.start();
  const original = s.saved();
  const state = s.saved();
  const cur = state.runs.find((r) => r.scope === scope).current;
  cur.requiredChecks = ['printf injected >> "$QUEUE_CHECK_LOG"'];
  fs.writeFileSync(s.queueFile, JSON.stringify(state));
  s.stillPaused(sessionId, /required checks are unavailable/);
  assert.deepEqual(s.checks(), ['work']);
  delete cur.requiredChecks;
  fs.writeFileSync(s.queueFile, JSON.stringify(state));
  s.stillPaused(sessionId, /no saved required checks/);
  delete original.runs.find((r) => r.scope === scope).current.workBranch;
  fs.writeFileSync(s.queueFile, JSON.stringify(original));
  s.stillPaused(sessionId, /no saved work branch/);
  assert.deepEqual(s.checks(), ['work']);
});

test('merging the session branch after restart requires the original work branch', (t) => {
  const s = scratch(t, { STUB_WORKTREE: '1', STUB_DIVERGE: 'clean' });
  s.allow();
  const paused = s.action('start');
  assert.equal(paused.status, 'paused', paused.reason);
  assert.equal(paused.pauseKind, 'branch');
  const branch = paused.current.mergeable[0].branch;
  git(s.app, 'checkout', '-qb', 'other', 'main');
  assert.throws(() => s.action('merge', branch), /on other.*work branch work/);
  assert.equal(s.read().status, 'paused');
  assert.equal(git(s.app, 'rev-parse', 'HEAD'), s.main);
  git(s.app, 'checkout', '-q', 'work');
  const done = s.action('merge', branch);
  assert.equal(done.status, 'idle', done.reason);
  git(s.app, 'merge-base', '--is-ancestor', branch, 'work');
  assert.equal(git(s.app, 'rev-parse', 'main'), s.main);
  assert.deepEqual(s.checks(), ['work']);
});
