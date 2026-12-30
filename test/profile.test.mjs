import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// The stub loader (test/stub-profile.mjs) reads `<profiles>/<repo>.json`; each run is a line in calls.log.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-profile-'));
const projects = path.join(tmp, 'projects');
const profiles = path.join(tmp, 'profiles');
const log = path.join(tmp, 'calls.log');
fs.mkdirSync(profiles, { recursive: true });
Object.assign(process.env, {
  LYNCEUS_PROJECTS: projects, LYNCEUS_VAULT: path.join(tmp, 'vault'), LYNCEUS_DATA: path.join(tmp, 'data'),
  LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: profiles, STUB_PROFILE_LOG: log,
});
const { config, workflow } = await import('../src/config.mjs');
const { profileOf, profileNow, profileLabel, onProfile, settleProfiles, checksOf, treeSettings, warmProfiles } = await import('../src/profile.mjs');
const { profilesList } = await import('../src/rules.mjs');

const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0);
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
function repo(name) {
  const dir = path.join(projects, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
  return dir;
}
const setProfile = (name, body) => fs.writeFileSync(path.join(profiles, `${name}.json`), JSON.stringify(body));
// File times can be equal within one tick: move the time on by hand.
const touch = (file, s) => fs.utimesSync(file, new Date(Date.now() + s * 1000), new Date(Date.now() + s * 1000));

test('profile: the loader\'s JSON, cached until the profile file changes', async () => {
  const dir = repo('web');
  setProfile('web', { warnings: ['web.toml:3: line changed'], config: { git: { base: 'origin/main', branch_prefix: 'me' }, checks: { run: ['npm test'] } } });
  const before = runs();
  const p = await profileNow(dir);
  assert.equal(p.source, path.join(profiles, 'web.json'));
  assert.equal(p.error, null);
  assert.deepEqual(p.warnings, ['web.toml:3: line changed']);
  assert.equal(p.config.git.base, 'origin/main');
  assert.equal(runs(), before + 1);
  // Same file time: no second run.
  await profileNow(dir);
  await profileNow(dir);
  assert.equal(runs(), before + 1);
  setProfile('web', { config: { git: { base: 'main', branch_prefix: 'me' }, checks: { run: [] } } });
  touch(path.join(profiles, 'web.json'), 5);
  assert.equal((await profileNow(dir)).config.git.base, 'main');
  assert.equal(runs(), before + 2);
});

test('profile: a repo with none gets defaults; a new profile file is seen at once', async () => {
  const dir = repo('bare');
  const p = await profileNow(dir);
  assert.equal(p.source, null);
  assert.equal(p.error, null);
  assert.equal(treeSettings({ projects, repo: 'bare', slug: 's' }).from, 'defaults');
  setProfile('bare', { config: { git: { base: 'main', branch_prefix: 'zz' } } });
  touch(path.join(profiles, 'bare.json'), 10);
  assert.equal((await profileNow(dir)).source, path.join(profiles, 'bare.json'));
  assert.equal(treeSettings({ projects, repo: 'bare', slug: 's' }).branch, 'zz-s');
});

test('profile: a git worktree finds the profile of its main repo', async () => {
  const main = repo('api');
  setProfile('api', { config: { git: { base: 'main', branch_prefix: 'me-' }, checks: { run: ['true', 'make lint'] } } });
  const wt = path.join(projects, 'api-pay');
  git(main, 'worktree', 'add', '-q', '-b', 'me-pay', wt);
  assert.equal((await profileNow(wt)).source, path.join(profiles, 'api.json'));
  assert.deepEqual(checksOf(wt, 'api', await profileNow(wt)), { from: 'profile', profile: await profileNow(wt), run: ['true', 'make lint'] });
});

test('treeSettings: folder from worktree.parent + worktree.name, branch <prefix>-<slug>, one dash only', async () => {
  const p = (c) => ({ source: '/x.toml', warnings: [], error: null, config: c });
  const t = treeSettings({ projects, repo: 'api', slug: 'pay', profile: p({ git: { base: 'origin/master', branch_prefix: 'me-' }, worktree: { parent: '../trees', name: '{slug}-{repo}', link: ['.claude'], setup: [] } }) });
  assert.equal(t.folder, path.join(projects, 'trees', 'pay-api'));
  assert.equal(t.branch, 'me-pay');
  assert.equal(t.base, 'origin/master');
  assert.deepEqual(t.link, ['.claude']);
  assert.deepEqual(t.setup, []);
  assert.equal(treeSettings({ projects, repo: 'api', slug: 'pay', profile: p({ git: { branch_prefix: 'me' } }) }).branch, 'me-pay');
  assert.equal(treeSettings({ projects, repo: 'api', slug: 'pay', profile: p({ git: { branch_prefix: 'me' } }) }).folder, path.join(projects, 'api-pay'));
});

test('checks: [checks] run of the profile; an empty list is no check; no profile: workflow.json', async () => {
  const web = path.join(projects, 'web');
  assert.deepEqual(checksOf(web, 'web', await profileNow(web)).run, []);
  assert.equal(checksOf(web, 'web', await profileNow(web)).from, 'profile');
  // No profile: the `checks` entry of workflow.json, by repo name. The shipped file has none (the repo has its own profile).
  const own = repo('webshop');
  assert.deepEqual(workflow().checks, {});
  const fallback = checksOf(own, 'webshop', await profileNow(own), { 'webshop': 'make check' });
  assert.equal(fallback.from, 'defaults');
  assert.deepEqual(fallback.run, ['make check']);
  assert.deepEqual(checksOf(own, 'webshop', await profileNow(own)).run, []);
  assert.deepEqual(checksOf(path.join(projects, 'bare'), 'nothing-set', await profileNow(path.join(projects, 'bare'))).run, []);
});

test('a failed loader: error shown, no source, the old settings hold', async () => {
  const dir = repo('broken');
  setProfile('broken', { error: "unknown key 'checks.bogus' in broken.toml" });
  const p = await profileNow(dir);
  assert.equal(p.source, null);
  assert.match(p.error, /the profile loader failed: delivery_config: unknown key 'checks.bogus'/);
  config.worktreeSetup.broken = 'make setup';
  try {
    config.branchPrefix = 'feat';
    const t = treeSettings({ projects, repo: 'broken', slug: 'x' });
    assert.equal(t.from, 'defaults');
    assert.deepEqual(t.setup, ['make setup']);
    assert.equal(t.branch, 'feat-x');
  } finally { delete config.worktreeSetup.broken; config.branchPrefix = ''; }
  assert.equal(checksOf(dir, 'webshop', await profileNow(dir)).from, 'defaults');
  // Output that is no JSON is a failure too.
  const odd = repo('odd');
  setProfile('odd', { garbage: true });
  assert.match((await profileNow(odd)).error, /printed no JSON/);
});

test('a loader that cannot run at all (no such command): error, defaults', async () => {
  const dir = repo('lost');
  const cmd = config.profile.cmd;
  config.profile.cmd = path.join(tmp, 'no-such-loader');
  try {
    const p = await profileNow(dir);
    assert.equal(p.source, null);
    assert.match(p.error, /the profile loader failed: .*no-such-loader not found/);
  } finally { config.profile.cmd = cmd; }
});

test('warmProfiles fills the cache in the background: the next read runs no loader', async () => {
  const dir = repo('warm');
  setProfile('warm', { config: { git: { base: 'main', branch_prefix: 'me' } } });
  await warmProfiles([dir]);
  const before = runs();
  assert.equal(profileOf(dir).source, path.join(profiles, 'warm.json'));
  assert.equal(runs(), before);
});

test('a slow loader never blocks a page path: profileOf answers at once, reads once in the background, and tells when done', async () => {
  const dir = repo('slow');
  setProfile('slow', { config: { git: { base: 'main', branch_prefix: 'me' } } });
  process.env.STUB_PROFILE_DELAY = '600';
  try {
    const told = [];
    onProfile(() => told.push(1));
    const before = runs();
    const t0 = Date.now();
    const a = profileOf(dir);
    const b = profileOf(dir);
    const label = profileLabel(a);
    const plan = treeSettings({ projects, repo: 'slow', slug: 'x', profile: a });
    assert.ok(Date.now() - t0 < 300, `took ${Date.now() - t0} ms`);
    assert.equal(a.reading, true);
    assert.equal(label.text, 'profile: reading…');
    assert.equal(plan.from, 'reading');
    assert.equal(b.reading, true);
    // A click may wait: it gets the real answer, from the one read that runs.
    const real = await profileNow(dir);
    assert.equal(real.source, path.join(profiles, 'slow.json'));
    assert.equal(runs() - before, 1, 'one loader run for all of it');
    assert.equal(told.length, 1);
    assert.equal(profileOf(dir).source, real.source);
  } finally { delete process.env.STUB_PROFILE_DELAY; }
});

test('a repo file the profile cites is part of the cache stamp: a moved rule shows its warning, a fixed one loses it', async () => {
  const dir = repo('cited');
  const rules = path.join(dir, 'CLAUDE.md');
  const text = path.join(tmp, 'cited.toml');
  fs.writeFileSync(rules, 'intro\nrun pytest before a PR\n');
  fs.writeFileSync(text, '# source: CLAUDE.md:2 "run pytest before a PR"\n[checks]\n');
  setProfile('cited', { sourceFile: text, config: { git: { base: 'main', branch_prefix: 'me' } } });
  assert.deepEqual((await profileNow(dir)).warnings, []);
  const before = runs();
  assert.deepEqual((await profileNow(dir)).warnings, []);
  assert.equal(runs(), before, 'nothing changed: no new loader run');
  // The rule moves down one line: the next read starts a loader run, and the page gets the warning when it ends.
  fs.writeFileSync(rules, 'intro\nnew line\nrun pytest before a PR\n');
  touch(rules, 5);
  assert.deepEqual(profileOf(dir).warnings, [], 'a page gets the old answer at once');
  const moved = await profileNow(dir);
  assert.equal(runs() - before, 1);
  assert.equal(moved.warnings.length, 1);
  assert.match(moved.warnings[0], /CLAUDE.md:2: line changed/);
  assert.equal(profileOf(dir).warnings.length, 1);
  // Fixed again: the warning goes.
  fs.writeFileSync(rules, 'intro\nrun pytest before a PR\n');
  touch(rules, 10);
  assert.deepEqual((await profileNow(dir)).warnings, []);
});

test('the Rules page lists the profile of every main checkout, not its worktrees', async () => {
  await warmProfiles(fs.readdirSync(projects).map((n) => path.join(projects, n)).filter((d) => fs.existsSync(path.join(d, '.git'))));
  const list = profilesList(projects);
  assert.ok(list.repos.every(row => !row.reading), 'warming refreshes stale profiles too');
  assert.equal(list.dir, profiles);
  const by = Object.fromEntries(list.repos.map((r) => [r.repo, r]));
  assert.equal(by.web.source, path.join(profiles, 'web.json'));
  assert.equal(by.bare.text.startsWith('profile '), true);
  assert.equal(by['webshop'].text, 'no profile: defaults');
  assert.match(by.broken.error, /unknown key/);
  assert.equal(by['api-pay'], undefined);
});

after(async () => { await settleProfiles(); fs.rmSync(tmp, { recursive: true, force: true }); });
