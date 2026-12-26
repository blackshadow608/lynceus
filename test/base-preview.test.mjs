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
const { basePreview, worktreeOp } = await import('../src/worktree.mjs');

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
