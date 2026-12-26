import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-preview-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const projects = path.join(root, 'projects');
const profiles = path.join(root, 'profiles');
fs.mkdirSync(profiles);
Object.assign(process.env, {
  HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
  LYNCEUS_PROJECTS: projects, LYNCEUS_VAULT: path.join(root, 'vault'), LYNCEUS_DATA: path.join(root, 'data'),
  LYNCEUS_PROFILES: profiles, LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'),
  LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'), LYNCEUS_PLUGINS: path.join(root, 'plugins'),
  LYNCEUS_PLUGIN_STAGING: path.join(root, 'staging'), LYNCEUS_PLUGIN_MANAGED: path.join(root, 'managed'),
});
const { baseOf, basePreview, worktreeOp, newFeatureOp } = await import('../src/worktree.mjs');

function checkout(repo, branch = 'main') {
  const cwd = path.join(projects, repo);
  fs.mkdirSync(cwd, { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', branch);
  git('commit', '-q', '--allow-empty', '-m', 'Initial');
  return git;
}

const equal = { base: 'main', from: 'defaults', defaultBranch: 'main', ahead: 0, subjects: [], same: true, why: null };
const unknown = { ...equal, ahead: null, same: null };

test('preview before there is a feature or slug leaves the default branch and projects alone', async () => {
  const git = checkout('app');
  const before = git('show-ref');
  assert.deepEqual(await worktreeOp({ op: 'preview', repo: 'app' }), equal);
  assert.equal(git('show-ref'), before);
  assert.equal(git('branch', '--show-current'), 'main');
  assert.deepEqual(fs.readdirSync(projects), ['app']);
  assert.equal(fs.existsSync(process.env.LYNCEUS_VAULT), false);
});

test('preview counts all extra commits but shows only the newest three subjects', async () => {
  const git = checkout('ahead');
  git('checkout', '-qb', 'feature/other');
  for (const subject of ['One', 'Two', 'Three', 'Four']) git('commit', '-q', '--allow-empty', '-m', subject);
  assert.deepEqual(await worktreeOp({ op: 'preview', repo: 'ahead', slug: 'next' }), {
    ...equal, base: 'feature/other', ahead: 4, subjects: ['Four', 'Three', 'Two'], same: false,
  });
  assert.equal(git('branch', '--show-current'), 'feature/other');
});

test('origin/HEAD wins over local main, and a different name at the same commit is equal', async () => {
  const git = checkout('origin');
  git('remote', 'add', 'origin', path.join(root, 'no-remote'));
  git('update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  assert.deepEqual(await basePreview({ projects, repo: 'origin' }), { ...equal, defaultBranch: 'origin/trunk' });
  git('commit', '-q', '--allow-empty', '-m', 'Local');
  assert.deepEqual(await basePreview({ projects, repo: 'origin' }), {
    ...equal, defaultBranch: 'origin/trunk', ahead: 1, subjects: ['Local'], same: false,
  });
  assert.equal(fs.existsSync(path.join(projects, 'origin', '.git', 'FETCH_HEAD')), false);
});

test('remote without origin/HEAD uses local main before master, including packed refs', async () => {
  const git = checkout('fallback', 'master');
  git('remote', 'add', 'origin', path.join(root, 'no-remote'));
  assert.deepEqual(await basePreview({ repo: 'fallback' }), { ...equal, base: 'master', defaultBranch: 'master' });
  git('branch', 'main');
  git('pack-refs', '--all');
  git('commit', '-q', '--allow-empty', '-m', 'Newer');
  assert.deepEqual(await basePreview({ repo: 'fallback' }), {
    ...equal, base: 'master', ahead: 1, subjects: ['Newer'], same: false,
  });
});

test('the first preview waits for the profile and a base behind main is not the same commit', async () => {
  const git = checkout('profile');
  git('branch', 'release');
  git('commit', '-q', '--allow-empty', '-m', 'Main only');
  fs.writeFileSync(path.join(profiles, 'profile.json'), JSON.stringify({ config: { git: { base: 'release' } } }));
  assert.deepEqual(await basePreview({ repo: 'profile' }), { ...equal, base: 'release', from: 'profile', same: false });
});

test('a missing profile base ref gives a reason without falling back to the checkout', async () => {
  checkout('unavailable');
  fs.writeFileSync(path.join(profiles, 'unavailable.json'), JSON.stringify({ config: { git: { base: 'origin/next' } } }));
  assert.deepEqual(await basePreview({ repo: 'unavailable' }), {
    ...unknown, base: 'origin/next', from: 'profile', why: 'Git could not find the base commit.',
  });
});

test('no recorded default and no local main or master leaves the comparison unknown', async () => {
  const git = checkout('none', 'work');
  git('tag', 'main');
  assert.deepEqual(await basePreview({ repo: 'none' }), {
    ...unknown, base: 'work', defaultBranch: null, why: 'No origin/HEAD, main or master branch was found.',
  });
});

test('a missing remote tip or detached checkout keeps only the known names', async () => {
  const git = checkout('missing');
  git('checkout', '-q', '--detach');
  assert.deepEqual(await basePreview({ repo: 'missing' }), {
    ...unknown, base: null, why: 'The main checkout is not on a branch.',
  });
  git('checkout', '-q', 'main');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/lost');
  assert.deepEqual(await basePreview({ repo: 'missing' }), {
    ...unknown, defaultBranch: 'origin/lost', why: 'Git could not find the default branch commit.',
  });
});

test('both tips exist but a missing parent prevents counting the range', async () => {
  const git = checkout('broken');
  git('checkout', '-qb', 'other');
  git('commit', '-q', '--allow-empty', '-m', 'Missing parent');
  const id = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'Tip');
  fs.renameSync(path.join(projects, 'broken', '.git', 'objects', id.slice(0, 2), id.slice(2)), path.join(root, 'parent'));
  assert.deepEqual(await basePreview({ repo: 'broken' }), {
    ...unknown, base: 'other', why: 'Git could not count the extra commits.',
  });
});

test('preview refuses unlisted repos and paths outside projects before looking up a feature', async () => {
  checkout('../outside');
  fs.symlinkSync(path.join(root, 'outside'), path.join(projects, 'alias'));
  fs.mkdirSync(path.join(projects, 'plain'));
  for (const repo of [undefined, 'unknown', 'plain', '../outside', 'alias', ['app']]) {
    await assert.rejects(worktreeOp({ op: 'preview', repo }), /Choose a git repo/);
  }
  await assert.rejects(worktreeOp({ op: 'unknown' }), /Unknown worktree action/);
});

const choose = /Choose the branch to start from\. Reload the panel\./;
const note = (repo, slug) => path.join(process.env.LYNCEUS_VAULT, 'Plans', repo, slug + '.md');

test('both clicks validate a fresh offer before writing anything and use the exact chosen branch', async () => {
  const repo = 'choose', git = checkout(repo);
  const file = note(repo, 'existing');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = '# Existing\n\n**Kind:** feature\n';
  fs.writeFileSync(file, original);
  const key = 'choose/existing';
  assert.deepEqual(await worktreeOp({ op: 'preview', key, slug: 'existing' }), equal);
  git('checkout', '-qb', 'side');
  git('commit', '-q', '--allow-empty', '-m', 'Side change');
  git('tag', 'main'); // A short ref would resolve to the tag instead of the default branch.
  const refs = git('show-ref');
  const make = (base) => worktreeOp({ op: 'make', key, base });
  const create = (base) => newFeatureOp({ repo: ' choose ', title: 'New One', base });
  for (const run of [make, create]) {
    await assert.rejects(run(), choose);
    for (const bad of [null, '', 'HEAD', 'refs/heads/main', ['main']]) await assert.rejects(run(bad), /not offered/);
  }
  assert.equal(git('show-ref'), refs);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.existsSync(note(repo, 'new-one')), false);
  for (const slug of ['existing', 'new-one']) assert.equal(fs.existsSync(path.join(projects, repo + '-' + slug)), false);
  const existing = await make('main');
  assert.equal(git('rev-parse', existing.branch), git('rev-parse', 'refs/heads/main'));
  const made = await create('side');
  assert.equal(git('rev-parse', made.worktree.branch), git('rev-parse', 'side'));
  assert.equal(git('branch', '--show-current'), 'side');
});

test('zero ahead with different tips still needs a base on the wire, and a remote choice never fetches', async () => {
  const repo = 'behind', git = checkout(repo);
  git('remote', 'add', 'origin', path.join(root, 'offline'));
  git('branch', 'older');
  git('commit', '-q', '--allow-empty', '-m', 'New default');
  git('update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  git('checkout', '-q', 'older');
  await assert.rejects(newFeatureOp({ repo, title: 'Next' }), choose);
  const out = await newFeatureOp({ repo, title: 'Next', base: 'origin/trunk' });
  assert.equal(out.worktree.fetchError, null);
  assert.equal(git('rev-parse', out.worktree.branch), git('rev-parse', 'origin/trunk'));
  assert.equal(git('branch', '--show-current'), 'older');
});

test('unknown comparison accepts only known names, and a profile must actually name a base', async () => {
  const repo = 'unusual', git = checkout(repo, 'trunk');
  fs.writeFileSync(path.join(profiles, repo + '.json'), JSON.stringify({ config: { git: { branch_prefix: 'dev' } } }));
  const args = { repo, title: 'Next' };
  await assert.rejects(newFeatureOp(args), choose);
  await assert.rejects(newFeatureOp({ ...args, base: null }), /not offered/);
  assert.equal(fs.existsSync(note(repo, 'next')), false);
  assert.equal((await newFeatureOp({ ...args, base: 'trunk' })).worktree.base, 'trunk');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/lost');
  await assert.rejects(newFeatureOp({ repo, title: 'Bad', base: 'origin/lost' }), /could not find/);
  assert.equal(fs.existsSync(note(repo, 'bad')), false);
  await assert.rejects(newFeatureOp({ repo: 'noteonly', title: 'Bad', base: 'main' }), /Choose a git repo/);
  assert.equal(fs.existsSync(note('noteonly', 'bad')), false);
});

test('configured base needs no click, but a supplied name is still checked', async () => {
  const repo = 'configured', git = checkout(repo);
  git('branch', 'release');
  git('commit', '-q', '--allow-empty', '-m', 'New default');
  fs.writeFileSync(path.join(profiles, repo + '.json'), JSON.stringify({ config: { git: { base: 'release' } } }));
  const args = { repo, title: 'Next' };
  await assert.rejects(newFeatureOp({ ...args, base: 'HEAD' }), /not offered/);
  const out = await newFeatureOp(args);
  assert.equal(git('rev-parse', out.worktree.branch), git('rev-parse', 'release'));
});

test('a detached checkout can choose the default without attaching HEAD', async () => {
  const repo = 'detached', git = checkout(repo);
  git('checkout', '-q', '--detach');
  const args = { repo, title: 'Detached choice' };
  await assert.rejects(newFeatureOp(args), choose);
  const out = await newFeatureOp({ ...args, base: 'main' });
  assert.equal(out.worktree.base, 'main');
  assert.equal(git('branch', '--show-current'), '');
});

for (const logs of [true, false]) test('review follows the selected remote base with reflogs ' + logs, async () => {
  const repo = 'review-' + logs, git = checkout(repo);
  git('config', 'core.logAllRefUpdates', String(logs));
  git('branch', 'side');
  fs.writeFileSync(path.join(projects, repo, 'default.txt'), 'upstream');
  git('add', 'default.txt');
  git('commit', '-qm', 'Default only');
  const start = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', start);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('checkout', '-q', 'side');
  git('commit', '-q', '--allow-empty', '-m', 'Side only');
  const { worktree } = await newFeatureOp({ repo, title: 'Next', base: 'origin/main' });
  const { scanVault } = await import('../src/vault.mjs');
  const feature = scanVault().features.find(f => f.key === repo + '/next');
  if (!logs) {
    assert.equal(fs.existsSync(path.join(projects, repo, '.git/logs/refs/heads', worktree.branch)), false);
    git('update-ref', '-d', 'refs/remotes/origin/main'); // Also exercise the saved commit fallback.
  }
  const base = baseOf(feature);
  assert.equal(base, start.slice(0, 12));
  assert.equal(git('diff', '--stat', base, worktree.branch), '');
  assert.equal(git('rev-list', '--count', base + '..' + worktree.branch), '0');
  assert.equal(git('branch', '--show-current'), 'side');
});

test('both forms reject automatic behind-only choices after divergence and allow a fresh radio choice', async () => {
  const repo = 'automatic', git = checkout(repo);
  const file = note(repo, 'existing'), original = '# Existing\n\n**Kind:** feature\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, original);
  git('branch', 'older');
  git('commit', '-q', '--allow-empty', '-m', 'Main only');
  git('checkout', '-q', 'older');
  const p = await basePreview({ repo });
  assert.equal(p.ahead, 0);
  assert.equal(p.same, false);
  const automatic = { autoBase: p.base };
  const make = choice => worktreeOp({ op: 'make', key: repo + '/existing', ...choice });
  const create = choice => newFeatureOp({ repo, title: 'New One', ...choice });
  const green = await newFeatureOp({ repo, title: 'Green', ...automatic });
  assert.equal(git('rev-parse', green.worktree.branch), git('rev-parse', 'older'));
  git('commit', '-q', '--allow-empty', '-m', 'Unrelated');
  const refs = git('show-ref'), trees = git('worktree', 'list', '--porcelain');
  for (const submit of [make, create]) await assert.rejects(submit(automatic), choose);
  assert.equal(git('show-ref'), refs);
  assert.equal(git('worktree', 'list', '--porcelain'), trees);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.existsSync(note(repo, 'new-one')), false);
  assert.equal((await make({ base: 'older' })).base, 'older');
  assert.equal((await create({ base: 'main' })).worktree.base, 'main');
});

for (const base of ['absent', 'release/absent']) test('missing configured local base fails before any write: ' + base, async () => {
  const repo = 'missing-' + base.replace('/', '-'), git = checkout(repo);
  git('tag', base);
  fs.writeFileSync(path.join(profiles, repo + '.json'), JSON.stringify({ config: { git: { base } } }));
  const refs = git('show-ref'), trees = git('worktree', 'list', '--porcelain');
  await assert.rejects(newFeatureOp({ repo, title: 'Next' }), /could not find .*absent/);
  assert.equal(fs.existsSync(note(repo, 'next')), false);
  assert.equal(git('show-ref'), refs);
  assert.equal(git('worktree', 'list', '--porcelain'), trees);
  assert.equal(fs.existsSync(path.join(projects, repo + '-next')), false);
});
