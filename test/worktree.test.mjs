import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// A temp projects folder with one git repo "app" on branch "work", and a temp vault.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-wt-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(tmp, 'none.json');
const projects = path.join(tmp, 'projects');
const vault = path.join(tmp, 'vault');
process.env.LYNCEUS_PROJECTS = projects;
process.env.LYNCEUS_VAULT = vault;
// The repo profiles: the stub loader reads `<profiles>/<repo>.json`; "app" has none, so the old defaults hold.
const profiles = path.join(tmp, 'profiles');
fs.mkdirSync(profiles);
process.env.LYNCEUS_PROFILE_CMD = path.resolve('test/stub-profile.mjs');
process.env.LYNCEUS_PROFILES = profiles;
const { makeTree, removeTree, worktreeOp, planOf, newFeatureOp, gitRepos, baseOf, worktreeInfo, newFeaturePlans, repoChoices } = await import('../src/worktree.mjs');
const { act, actInternal } = await import('../src/write.mjs');
const { worktreesOf } = await import('../src/links.mjs');
const { profileNow } = await import('../src/profile.mjs');
const { config } = await import('../src/config.mjs');
// With no profile a branch is `<branchPrefix>-<slug>`; the default prefix is empty (test/branch-prefix.test.mjs).
config.branchPrefix = 'feat';
const { scanVault } = await import('../src/vault.mjs');

const main = path.join(projects, 'app');
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: main, encoding: 'utf8' }).trim();

before(() => {
  fs.mkdirSync(main, { recursive: true });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(main, 'a.txt'), 'a\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'first');
  git('checkout', '-q', '-b', 'work');
  fs.mkdirSync(path.join(tmp, 'notes'));
  fs.mkdirSync(path.join(main, '.claude'));
  fs.symlinkSync(path.join(tmp, 'notes'), path.join(main, '.claude', 'work'));
  fs.mkdirSync(path.join(vault, 'Plans', 'app'), { recursive: true });
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('make: a new folder beside the repo, branch feat-<slug> from the branch the main checkout is on', async () => {
  assert.equal(planOf({ projects, repo: 'app', slug: 'board' }).why, null);
  const out = await makeTree({ projects, repo: 'app', slug: 'board', setup: 'pwd > setup-ran.txt' });
  const folder = path.join(projects, 'app-board');
  assert.equal(out.folder, folder);
  assert.equal(out.branch, 'feat-board');
  assert.equal(out.base, 'work');
  assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: folder, encoding: 'utf8' }).trim(), 'feat-board');
  assert.equal(git('rev-parse', 'feat-board'), git('rev-parse', 'work'));
  // The setup command runs in the new folder.
  assert.equal(out.setup.ok, true);
  assert.equal(fs.realpathSync(fs.readFileSync(path.join(folder, 'setup-ran.txt'), 'utf8').trim()), fs.realpathSync(folder));
  // The `.claude/work` link of the main checkout is made in the new folder too.
  assert.equal(out.linked, true);
  assert.equal(fs.readlinkSync(path.join(folder, '.claude', 'work')), path.join(tmp, 'notes'));
});

test('a review starts at the commit the feature branch was made from; without a worktree at main', () => {
  const made = baseOf({ repo: 'app', worktrees: [{ repo: 'app', branch: 'feat-board' }] }, projects);
  assert.equal(made, git('rev-parse', 'work').slice(0, 12));
  assert.equal(baseOf({ repo: 'app', worktrees: [] }, projects), 'main');
});

test('make: the .claude/work link is git-excluded, so a new worktree has a clean status and git add -A skips it', async () => {
  const out = await makeTree({ projects, repo: 'app', slug: 'clean' });
  assert.equal(out.linked, true);
  assert.equal(out.linkError, null);
  assert.equal(execFileSync('git', ['status', '--porcelain', '-uall'], { cwd: out.folder, encoding: 'utf8' }), '');
  execFileSync('git', ['add', '-A'], { cwd: out.folder });
  assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: out.folder, encoding: 'utf8' }), '');
  // A second worktree does not add the line again.
  await makeTree({ projects, repo: 'app', slug: 'clean2' });
  const exclude = fs.readFileSync(path.join(main, '.git', 'info', 'exclude'), 'utf8').split('\n').filter((l) => l === '.claude/work');
  assert.equal(exclude.length, 1);
});

test('make is refused when the folder or the branch exists, and nothing is made', async () => {
  assert.match(planOf({ projects, repo: 'app', slug: 'board' }).why, /already exists/);
  await assert.rejects(makeTree({ projects, repo: 'app', slug: 'board' }), /folder .* already exists/);
  git('branch', 'feat-taken');
  assert.match(planOf({ projects, repo: 'app', slug: 'taken' }).why, /branch feat-taken already exists/);
  await assert.rejects(makeTree({ projects, repo: 'app', slug: 'taken' }), /branch feat-taken already exists/);
  assert.equal(fs.existsSync(path.join(projects, 'app-taken')), false);
});

test('make is refused for a repo with no git folder', async () => {
  fs.mkdirSync(path.join(projects, 'plain'));
  await assert.rejects(makeTree({ projects, repo: 'plain', slug: 'x' }), /no git folder/);
  assert.equal(fs.existsSync(path.join(projects, 'plain-x')), false);
});

test('a failed setup keeps the worktree and says what failed', async () => {
  const out = await makeTree({ projects, repo: 'app', slug: 'broken', setup: 'echo oops >&2; exit 3' });
  assert.equal(out.setup.ok, false);
  assert.match(out.setup.output, /oops/);
  assert.ok(fs.existsSync(path.join(projects, 'app-broken')));
});

test('a setup that runs past its time limit is killed with all its children', async () => {
  // The background child would write late.txt after 1 s, after the limit; killing only `sh` would leave it running.
  const out = await makeTree({ projects, repo: 'app', slug: 'slow', setup: 'echo begun; (sleep 1; touch late.txt) & sleep 10', setupMs: 300 });
  assert.equal(out.setup.ok, false);
  assert.equal(out.setup.timedOut, true);
  assert.match(out.setup.output, /begun/);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(fs.existsSync(path.join(out.folder, 'late.txt')), false);
});

test('a failed .claude/work link keeps the worktree, says so, and the note line is still written', async () => {
  // A post-checkout hook makes the new folder read-only right after `git worktree add`, so the link cannot be made.
  const hook = path.join(main, '.git', 'hooks', 'post-checkout');
  fs.writeFileSync(hook, '#!/bin/sh\nchmod a-w "$(pwd)"\n', { mode: 0o755 });
  const folder = path.join(projects, 'app-nolink');
  try {
    fs.writeFileSync(path.join(vault, 'Plans', 'app', 'nolink.md'), '# No link\n\n**Stage:** build\n\n## Tasks\n');
    const out = await worktreeOp({ op: 'make', key: 'app/nolink', repo: 'app' });
    assert.equal(out.linked, false);
    assert.match(out.linkError, /permission denied[\s\S]*ln -s/i);
    assert.ok(fs.existsSync(folder));
    assert.deepEqual(worktreesOf(fs.readFileSync(path.join(vault, 'Plans', 'app', 'nolink.md'), 'utf8')).map((w) => [w.repo, w.dir]), [['app', folder]]);
  } finally {
    fs.rmSync(hook);
    fs.chmodSync(folder, 0o755);
  }
});

const note = (name, text) => { fs.writeFileSync(path.join(vault, 'Plans', 'app', name), text); return `Plans/app/${name}`; };
const read = (rel) => fs.readFileSync(path.join(vault, rel), 'utf8');

test('the worktree line: the heading is made before ## Open questions when missing', () => {
  const rel = note('one.md', '# One\n\n**Stage:** plan\n\n## Decisions\n\n- x\n\n## Open questions\n\n## Tasks\n');
  actInternal({ action: 'worktree', file: rel, repo: 'app', folder: '~/projects/app-one', branch: 'feat-one' });
  assert.equal(read(rel), '# One\n\n**Stage:** plan\n\n## Decisions\n\n- x\n\n## Worktrees\n\n- app: ~/projects/app-one — branch feat-one\n\n## Open questions\n\n## Tasks\n');
  assert.deepEqual(worktreesOf(read(rel)).map((w) => [w.repo, w.branch]), [['app', 'feat-one']]);
});

test('the worktree line goes at the end of an existing section; a second line for the same repo is refused', () => {
  const rel = note('two.md', '# Two\n\n## Worktrees\n\n- app: ~/projects/app-two — branch feat-two\n\n## Tasks\n');
  actInternal({ action: 'worktree', file: rel, repo: 'lib', folder: '~/projects/lib-two', branch: 'feat-two' });
  assert.equal(read(rel), '# Two\n\n## Worktrees\n\n- app: ~/projects/app-two — branch feat-two\n- lib: ~/projects/lib-two — branch feat-two\n\n## Tasks\n');
  assert.throws(() => actInternal({ action: 'worktree', file: rel, repo: 'app', folder: '~/x', branch: 'y' }), /already lists/);
});

test('the public act refuses the worktree writes and newFeature: they belong to their own routes', () => {
  const rel = note('pub.md', '# Pub\n\n## Worktrees\n\n- app: ~/projects/app-pub — branch feat-pub\n');
  for (const body of [
    { action: 'worktree', file: rel, repo: 'lib', folder: '~/projects/lib-pub', branch: 'feat-pub' },
    { action: 'unworktree', file: rel, line: '- app: ~/projects/app-pub — branch feat-pub' },
    { action: 'newFeature', repo: 'app', title: 'Sneaky' },
    { action: 'toString' },
  ]) assert.throws(() => act(body), /Unknown action/);
  assert.equal(read(rel), '# Pub\n\n## Worktrees\n\n- app: ~/projects/app-pub — branch feat-pub\n');
  assert.equal(fs.existsSync(path.join(vault, 'Plans', 'app', 'sneaky.md')), false);
  assert.throws(() => actInternal({ action: 'task', file: rel, text: 'x', to: 'done' }), /Unknown action/);
});

test('a note with no Open questions heading gets the section at its end', () => {
  const rel = note('three.md', '# Three\n\n## Tasks\n\n- [ ] #me a\n');
  actInternal({ action: 'worktree', file: rel, repo: 'app', folder: '/tmp/app-three', branch: 'feat-three' });
  assert.equal(read(rel), '# Three\n\n## Tasks\n\n- [ ] #me a\n\n## Worktrees\n\n- app: /tmp/app-three — branch feat-three\n');
});

test('gitRepos lists main checkouts, not worktrees or plain folders', () => {
  assert.deepEqual(gitRepos(projects), ['app']);
});

test('repoChoices adds git folders with no notes; never a worktree or a plain folder', () => {
  assert.deepEqual(repoChoices(['plain', 'zed'], projects), ['app', 'plain', 'zed']);
  assert.deepEqual(repoChoices([], projects), ['app']);
  const wt = fs.readdirSync(projects).filter((n) => n.startsWith('app-'));
  for (const n of [...wt, 'plain']) assert.ok(!repoChoices([], projects).includes(n));
});

test('New feature in a git repo: the note, its Worktrees line and the folder, with one slug', async () => {
  const out = await newFeatureOp({ repo: 'app', title: 'Fresh Start!', problem: 'p', goal: 'g' });
  assert.equal(out.key, 'app/fresh-start');
  assert.equal(out.worktreeError, null);
  assert.equal(out.worktree.branch, 'feat-fresh-start');
  const folder = path.join(projects, 'app-fresh-start');
  assert.ok(fs.existsSync(folder));
  assert.deepEqual(worktreesOf(read(out.file)).map((w) => [w.repo, w.branch]), [['app', 'feat-fresh-start']]);
});

test('New feature in a repo with no git folder: only the note', async () => {
  const out = await newFeatureOp({ repo: 'plain', title: 'Just a note' });
  assert.equal(out.worktree, null);
  assert.equal(out.worktreeError, null);
  assert.ok(fs.existsSync(path.join(vault, out.file)));
  assert.equal(worktreesOf(read(out.file)).length, 0);
  assert.equal(fs.existsSync(path.join(projects, 'plain-just-a-note')), false);
});

test('New feature whose worktree fails: the note stays and the error is returned', async () => {
  const out = await newFeatureOp({ repo: 'app', title: 'Taken' });
  assert.match(out.worktreeError, /branch feat-taken already exists/);
  assert.equal(out.worktree, null);
  assert.ok(fs.existsSync(path.join(vault, out.file)));
  assert.equal(worktreesOf(read(out.file)).length, 0);
  assert.equal(fs.existsSync(path.join(projects, 'app-taken')), false);
});

test('New feature refuses a worktree folder as its repo, also one that no note lists', async () => {
  const out = await makeTree({ projects, repo: 'app', slug: 'unlisted' });
  assert.ok(fs.statSync(path.join(out.folder, '.git')).isFile());
  await assert.rejects(newFeatureOp({ repo: 'app-unlisted', title: 'Wrong place' }), /app-unlisted is a git worktree, not a repo/);
  assert.equal(fs.existsSync(path.join(vault, 'Plans', 'app-unlisted')), false);
});

test('New feature with a bad name makes nothing', async () => {
  await assert.rejects(newFeatureOp({ repo: 'app', title: '  ' }), /Give the feature a name/);
});

// Nobody works in the folder (no queue run, no busy session).
const nobody = async () => null;

// Remove: the folder goes, the branch stays; refused with uncommitted changes or commits not in the main checkout's branch.
const wtGit = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' }).trim();

test('remove is refused with uncommitted changes (tracked or new files); the .claude/work link alone is no change', async () => {
  const out = await makeTree({ projects, repo: 'app', slug: 'dirty' });
  assert.ok(fs.lstatSync(path.join(out.folder, '.claude', 'work')).isSymbolicLink());
  fs.writeFileSync(path.join(out.folder, 'a.txt'), 'changed\n');
  await assert.rejects(removeTree({ projects, repo: 'app', dir: out.folder }), /uncommitted changes[\s\S]*a\.txt/);
  wtGit(out.folder, 'checkout', 'a.txt');
  fs.writeFileSync(path.join(out.folder, 'new.txt'), 'n\n');
  await assert.rejects(removeTree({ projects, repo: 'app', dir: out.folder }), /uncommitted changes[\s\S]*new\.txt/);
  assert.ok(fs.existsSync(out.folder));
  assert.ok(fs.lstatSync(path.join(out.folder, '.claude', 'work')).isSymbolicLink());
  fs.rmSync(path.join(out.folder, 'new.txt'));
  const gone = await removeTree({ projects, repo: 'app', dir: out.folder });
  assert.equal(gone.removed, true);
  assert.equal(fs.existsSync(out.folder), false);
});

test('remove is refused while the branch has a commit that is not in the main checkout branch', async () => {
  const out = await makeTree({ projects, repo: 'app', slug: 'ahead' });
  fs.writeFileSync(path.join(out.folder, 'b.txt'), 'b\n');
  wtGit(out.folder, 'add', 'b.txt');
  wtGit(out.folder, 'commit', '-q', '-m', 'second');
  await assert.rejects(removeTree({ projects, repo: 'app', dir: out.folder }), /feat-ahead has 1 commit .*not in work[\s\S]*squash/);
  assert.ok(fs.existsSync(out.folder));
  // After the user merges it by hand, the removal works, and the branch stays.
  git('merge', '-q', '--no-edit', 'feat-ahead');
  const gone = await removeTree({ projects, repo: 'app', dir: out.folder });
  assert.equal(gone.branch, 'feat-ahead');
  assert.equal(fs.existsSync(out.folder), false);
  assert.equal(git('rev-parse', '--verify', 'refs/heads/feat-ahead'), git('rev-parse', 'work'));
  assert.doesNotMatch(git('worktree', 'list'), /app-ahead/);
});

test('remove only takes a worktree of that repo, never the main checkout or another folder', async () => {
  await assert.rejects(removeTree({ projects, repo: 'app', dir: main }), /not a worktree of app/);
  const other = path.join(tmp, 'elsewhere');
  fs.mkdirSync(other);
  await assert.rejects(removeTree({ projects, repo: 'app', dir: other }), /not a worktree of app/);
  assert.ok(fs.existsSync(other));
  await assert.rejects(removeTree({ projects, repo: '../x', dir: other }), /Choose a repo/);
});

test('remove of a folder that is already gone only clears git\'s record of it', async () => {
  const out = await makeTree({ projects, repo: 'app', slug: 'vanished' });
  fs.rmSync(out.folder, { recursive: true });
  const gone = await removeTree({ projects, repo: 'app', dir: out.folder });
  assert.equal(gone.removed, false);
  assert.doesNotMatch(git('worktree', 'list'), /app-vanished/);
  assert.ok(git('rev-parse', '--verify', 'refs/heads/feat-vanished'));
});

test('remove of a folder that is gone and pruned from git too still returns, so the note line can go', async () => {
  const out = await makeTree({ projects, repo: 'app', slug: 'pruned' });
  fs.rmSync(out.folder, { recursive: true });
  git('worktree', 'prune');
  assert.doesNotMatch(git('worktree', 'list'), /app-pruned/);
  const gone = await removeTree({ projects, repo: 'app', dir: out.folder });
  assert.equal(gone.removed, false);
  assert.ok(git('rev-parse', '--verify', 'refs/heads/feat-pruned'));
  await assert.rejects(removeTree({ projects, repo: 'app', dir: main }), /not a worktree of app/);
});

test('a gone folder is dropped alone: another missing folder of the repo keeps its git record', async () => {
  const a = await makeTree({ projects, repo: 'app', slug: 'gone-a' });
  const b = await makeTree({ projects, repo: 'app', slug: 'gone-b' });
  fs.rmSync(a.folder, { recursive: true });
  fs.rmSync(b.folder, { recursive: true });
  await removeTree({ projects, repo: 'app', dir: a.folder });
  const list = git('worktree', 'list');
  assert.doesNotMatch(list, /app-gone-a/);
  assert.match(list, /app-gone-b/);
});

test('a detached worktree that is merged is removed and reports no branch', async () => {
  const out = await makeTree({ projects, repo: 'app', slug: 'loose' });
  wtGit(out.folder, 'checkout', '-q', '--detach');
  const gone = await removeTree({ projects, repo: 'app', dir: out.folder });
  assert.equal(gone.branch, null);
  assert.equal(fs.existsSync(out.folder), false);
});

test('the unworktree write removes only the found line; a changed note raises Conflict', () => {
  const rel = note('four.md', '# Four\n\n## Worktrees\n\n- app: ~/projects/app-four — branch feat-four\n- lib: ~/projects/lib-four — branch feat-four\n\n## Tasks\n\n- app: ~/projects/app-four — branch feat-four\n');
  actInternal({ action: 'unworktree', file: rel, line: '- app: ~/projects/app-four — branch feat-four' });
  assert.equal(read(rel), '# Four\n\n## Worktrees\n\n- lib: ~/projects/lib-four — branch feat-four\n\n## Tasks\n\n- app: ~/projects/app-four — branch feat-four\n');
  assert.throws(() => actInternal({ action: 'unworktree', file: rel, line: '- app: ~/projects/app-four — branch feat-four' }), /changed since/);
  assert.throws(() => actInternal({ action: 'unworktree', file: rel, line: '' }), /changed since/);
});

test('the remove route: only a done or closed feature; removes the folder and the note line, keeps the branch', async () => {
  const body = (extra) => `# Gone\n\n**Stage:** build\n${extra}\n## Worktrees\n\n- app: ${path.join(projects, 'app-gone')} — branch feat-gone\n\n## Tasks\n`;
  const rel = note('gone.md', body(''));
  await makeTree({ projects, repo: 'app', slug: 'gone' });
  await assert.rejects(worktreeOp({ op: 'remove', key: 'app/gone', repo: 'app' }, { users: nobody }), /only .*done or closed/i);
  assert.ok(fs.existsSync(path.join(projects, 'app-gone')));
  fs.writeFileSync(path.join(vault, rel), body('\n**Closed:** 2026-12-03\n'));
  await assert.rejects(worktreeOp({ op: 'remove', key: 'app/gone', repo: 'lib' }, { users: nobody }), /no worktree of lib/);
  // A queue run or a busy session in the folder: refused, and it says who.
  let asked = null;
  const queue = async (dir) => { asked = dir; return 'The queue of Gone works in the folder (paused). Stop it first.'; };
  await assert.rejects(worktreeOp({ op: 'remove', key: 'app/gone', repo: 'app' }, { users: queue }), /queue of Gone .*paused.* Nothing was removed/);
  assert.equal(asked, path.join(projects, 'app-gone'));
  await assert.rejects(worktreeOp({ op: 'remove', key: 'app/gone', repo: 'app' }), /cannot check who works/);
  assert.ok(fs.existsSync(path.join(projects, 'app-gone')));
  assert.equal(worktreesOf(read(rel)).length, 1);
  const out = await worktreeOp({ op: 'remove', key: 'app/gone', repo: 'app' }, { users: nobody });
  assert.equal(out.removed, true);
  assert.equal(fs.existsSync(path.join(projects, 'app-gone')), false);
  assert.equal(worktreesOf(read(rel)).length, 0);
  assert.ok(git('rev-parse', '--verify', 'refs/heads/feat-gone'));
});

test('a feature that is Done by its computed stage stays Done after its worktree is removed', async () => {
  const dir = path.join(vault, 'Plans', 'app', 'fin');
  fs.mkdirSync(path.join(dir, 'issues'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'reviews'), { recursive: true });
  const out = await makeTree({ projects, repo: 'app', slug: 'fin' });
  fs.writeFileSync(path.join(dir, 'plan.md'), `# Fin\n\n**Monitored:** 2026-12-08 ok fine\n\n## Worktrees\n\n- app: ${out.folder} — branch feat-fin\n`);
  fs.writeFileSync(path.join(dir, 'issues', '01-t.md'), '# 01 — t\n\n**Status:** done\n');
  fs.writeFileSync(path.join(dir, 'reviews', 'round-1.md'), '# Review round 1\n\n## Comments\n\n- [x] fixed ✅ 2026-12-01\n');
  fs.writeFileSync(path.join(out.folder, 'fin.txt'), 'f\n');
  wtGit(out.folder, 'add', 'fin.txt');
  wtGit(out.folder, 'commit', '-q', '-m', 'fin work');
  git('merge', '-q', '--no-edit', 'feat-fin');
  const stage = () => scanVault().features.find((x) => x.key === 'app/fin');
  assert.equal(stage().current, 'Done');
  assert.equal(stage().finished, true);
  await worktreeOp({ op: 'remove', key: 'app/fin', repo: 'app' }, { users: nobody });
  assert.equal(worktreesOf(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8')).length, 0);
  assert.equal(stage().current, 'Done');
  assert.equal(stage().finished, true);
});

test('the remove route keeps the note line when git refuses', async () => {
  const body = `# Keep\n\n**Stage:** build\n\n**Closed:** 2026-12-03\n\n## Worktrees\n\n- app: ${path.join(projects, 'app-keep')} — branch feat-keep\n\n## Tasks\n`;
  const rel = note('keep.md', body);
  const out = await makeTree({ projects, repo: 'app', slug: 'keep' });
  fs.writeFileSync(path.join(out.folder, 'wip.txt'), 'w\n');
  await assert.rejects(worktreeOp({ op: 'remove', key: 'app/keep', repo: 'app' }, { users: nobody }), /uncommitted/);
  assert.equal(read(rel), body);
  assert.ok(fs.existsSync(out.folder));
});

// A second repo "svc" with a profile: base, branch prefix, folder, links and setup come from it.
const svc = path.join(projects, 'svc');
const gitIn = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
// A page reads the cache only: wait for the loader once, as the page's own background read does.
const ready = (repo) => profileNow(path.join(projects, repo));
function makeSvc(profile) {
  fs.mkdirSync(svc, { recursive: true });
  gitIn(svc, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(svc, '.gitignore'), '.envrc\n');
  fs.writeFileSync(path.join(svc, 'a.txt'), 'a\n');
  gitIn(svc, 'add', '-A');
  gitIn(svc, 'commit', '-q', '-m', 'first');
  gitIn(svc, 'checkout', '-q', '-b', 'side');
  fs.writeFileSync(path.join(svc, 'b.txt'), 'b\n');
  gitIn(svc, 'add', '-A');
  gitIn(svc, 'commit', '-q', '-m', 'side work');
  fs.writeFileSync(path.join(svc, '.envrc'), 'export X=1\n');
  fs.writeFileSync(path.join(svc, 'local.env'), 'not ignored\n');
  fs.writeFileSync(path.join(profiles, 'svc.json'), JSON.stringify(profile));
}

test('make with a profile: base, branch, folder, links and setup from the profile', async () => {
  makeSvc({ config: {
    git: { base: 'main', branch_prefix: 'xy-' },
    worktree: { parent: '..', name: '{repo}-wt-{slug}', link: ['.envrc', 'local.env', '.missing'], setup: ['echo one > s1.txt', 'echo two > s2.txt'] },
  } });
  await ready('svc');
  const plan = planOf({ projects, repo: 'svc', slug: 'pay' });
  assert.equal(plan.from, 'profile');
  assert.equal(plan.folder, path.join(projects, 'svc-wt-pay'));
  assert.equal(plan.branch, 'xy-pay');
  assert.equal(plan.base, 'main');
  assert.equal(plan.setup, 'echo one > s1.txt && echo two > s2.txt');
  assert.equal(plan.profile.source, path.join(profiles, 'svc.json'));
  const out = await makeTree({ projects, repo: 'svc', slug: 'pay' });
  assert.equal(out.folder, path.join(projects, 'svc-wt-pay'));
  assert.equal(out.branch, 'xy-pay');
  assert.equal(out.base, 'main');
  // From the profile's base, not from the branch the main checkout is on.
  assert.equal(gitIn(out.folder, 'rev-parse', 'HEAD'), gitIn(svc, 'rev-parse', 'main'));
  assert.deepEqual(out.links, ['.envrc', 'local.env']);
  assert.match(out.linkNotes.join(), /\.missing: not in/);
  assert.equal(fs.readlinkSync(path.join(out.folder, '.envrc')), path.join(svc, '.envrc'));
  // A link git does not ignore goes into info/exclude: the new folder is clean.
  assert.equal(gitIn(out.folder, 'status', '--porcelain', '-uall'), '?? s1.txt\n?? s2.txt');
  assert.equal(out.setup.ok, true);
  assert.equal(fs.readFileSync(path.join(out.folder, 's2.txt'), 'utf8'), 'two\n');
});

test('make with a profile that names no links or setup: the workflow helper defaults (ignored .envrc)', async () => {
  fs.writeFileSync(path.join(profiles, 'svc.json'), JSON.stringify({ config: { git: { base: 'side', branch_prefix: 'xy' }, worktree: { parent: '..', name: '{repo}-{slug}', link: null, setup: null } } }));
  await ready('svc');
  const plan = planOf({ projects, repo: 'svc', slug: 'deflt' });
  assert.equal(plan.setupDefault, true);
  const out = await makeTree({ projects, repo: 'svc', slug: 'deflt', setup: '' });
  assert.equal(out.branch, 'xy-deflt');
  assert.equal(gitIn(out.folder, 'rev-parse', 'HEAD'), gitIn(svc, 'rev-parse', 'side'));
  assert.deepEqual(out.links, ['.envrc']);
});

test('make with a profile whose worktree.parent is absolute: the folder is there, not inside the repo', async () => {
  const parent = path.join(tmp, 'abs-trees');
  fs.writeFileSync(path.join(profiles, 'svc.json'), JSON.stringify({ config: { git: { base: 'side', branch_prefix: 'xy' }, worktree: { parent, name: '{slug}', link: [], setup: [] } } }));
  await ready('svc');
  assert.equal(planOf({ projects, repo: 'svc', slug: 'abs' }).folder, path.join(parent, 'abs'));
  const out = await makeTree({ projects, repo: 'svc', slug: 'abs' });
  assert.equal(fs.realpathSync(out.folder), fs.realpathSync(path.join(parent, 'abs')));
  assert.ok(fs.existsSync(path.join(parent, 'abs', 'b.txt')));
  assert.equal(fs.existsSync(path.join(svc, parent)), false, 'nothing is made inside the repo');
  assert.match(gitIn(svc, 'worktree', 'list'), /abs-trees\/abs/);
});

test('make with a profile whose base is not there: refused, nothing made', async () => {
  fs.writeFileSync(path.join(profiles, 'svc.json'), JSON.stringify({ config: { git: { base: 'origin/nope', branch_prefix: 'xy' } } }));
  await assert.rejects(makeTree({ projects, repo: 'svc', slug: 'nobase' }), /base origin\/nope .* Nothing was made/);
  assert.equal(fs.existsSync(path.join(projects, 'svc-nobase')), false);
});

test('a failed loader: the old defaults, and the page shows the error', async () => {
  fs.writeFileSync(path.join(profiles, 'svc.json'), JSON.stringify({ error: "unknown key 'git.bogus'" }));
  await ready('svc');
  const plan = planOf({ projects, repo: 'svc', slug: 'broke' });
  assert.equal(plan.from, 'defaults');
  assert.equal(plan.branch, 'feat-broke');
  assert.equal(plan.base, 'side');
  assert.match(plan.profile.error, /unknown key 'git.bogus'/);
  const out = await makeTree({ projects, repo: 'svc', slug: 'broke' });
  assert.equal(out.folder, path.join(projects, 'svc-broke'));
  assert.equal(out.base, 'side');
  assert.equal(out.from, 'defaults');
});

test('the feature page names the profile file, or "no profile: defaults"', async () => {
  fs.writeFileSync(path.join(profiles, 'svc.json'), JSON.stringify({ config: { git: { base: 'main', branch_prefix: 'feat' } } }));
  await ready('svc'); await ready('app');
  const f = (repo) => ({ kind: 'feature', slug: 'page', home: `Plans/${repo}/page.md`, repo, worktrees: [] });
  const withProfile = worktreeInfo(f('svc'), ['svc']);
  assert.equal(withProfile.profile.source, path.join(profiles, 'svc.json'));
  assert.match(withProfile.profile.text, /^profile /);
  assert.equal(withProfile.choices[0].branch, 'feat-page');
  const none = worktreeInfo(f('app'), ['app']);
  assert.equal(none.profile.source, null);
  assert.equal(none.profile.text, 'no profile: defaults');
});

test('a profile with warnings: each warning is in the plans of the page, and nothing is refused', async () => {
  const warnings = ['repo rule moved: AGENTS.md:12 now at AGENTS.md:40', 'source file gone: docs/rules.md'];
  fs.writeFileSync(path.join(profiles, 'svc.json'), JSON.stringify({ warnings, config: { git: { base: 'main', branch_prefix: 'feat' } } }));
  await ready('svc');
  const f = { kind: 'feature', slug: 'warned', home: 'Plans/svc/warned.md', repo: 'svc', worktrees: [] };
  // The feature page: the count for the profile line, each text above "Make worktree".
  const info = worktreeInfo(f, ['svc']);
  assert.equal(info.profile.warnings, 2);
  assert.deepEqual(info.profile.warningList, warnings);
  assert.deepEqual(info.choices[0].profile.warningList, warnings);
  assert.ok(!info.choices[0].why);
  // The "New feature" form.
  assert.deepEqual(newFeaturePlans(projects).svc.profile.warningList, warnings);
  // Make still works, and its answer carries them.
  const out = await makeTree({ projects, repo: 'svc', slug: 'warned' });
  assert.equal(out.from, 'profile');
  assert.deepEqual(out.profile.warningList, warnings);
  assert.equal(fs.existsSync(out.folder), true);
});

test('a profile without warnings: an empty list, count 0', async () => {
  fs.writeFileSync(path.join(profiles, 'svc.json'), JSON.stringify({ config: { git: { base: 'main', branch_prefix: 'feat' } } }));
  await ready('svc'); await ready('app');
  const f = { kind: 'feature', slug: 'clean', home: 'Plans/svc/clean.md', repo: 'svc', worktrees: [] };
  const info = worktreeInfo(f, ['svc']);
  assert.equal(info.profile.warnings, 0);
  assert.deepEqual(info.profile.warningList, []);
  assert.deepEqual(newFeaturePlans(projects).svc.profile.warningList, []);
  // No profile at all, and a failed loader: no warnings either.
  assert.deepEqual(worktreeInfo({ ...f, repo: 'app' }, ['app']).profile.warningList, []);
});
