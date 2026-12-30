import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// The done step: a feature whose Monitor is done (stage Done) shows one cleanup list: worktree removed, tickets closed
// (the vault tickets; the tracker keys of the home note are a plain list with no status), the profile's `[done] steps`,
// the Closed line. "Clean up ›" is offered once the worktrees are gone and something is left; its prompt names the
// tickets, the keys and the steps.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-cleanup-'));
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const profiles = path.join(root, 'profiles');
const data = path.join(root, 'data');
for (const d of [profiles, vault, data, path.join(root, 'sessions')]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: data, LYNCEUS_PROJECTS: projects, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-07', LYNCEUS_GH: path.resolve('test/stub-gh.mjs'), STUB_GH_STATE: path.join(root, 'gh.json'), LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: profiles,
  LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'),
});
const { feature, cleanupRan } = await import('../src/model.mjs');
const { settleProfiles } = await import('../src/profile.mjs');
const { worktreeOp } = await import('../src/worktree.mjs');
const { forget } = await import('../src/stagegit.mjs');

const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
const setProfile = (config) => fs.writeFileSync(path.join(profiles, 'app.json'), JSON.stringify({ config, warnings: [] }));

const dir = path.join(projects, 'app');
const tree = path.join(projects, 'app-feat');
fs.mkdirSync(dir, { recursive: true });
git(dir, 'init', '-q', '-b', 'main');
git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');

const feat = ({ stage = 'Done', extra = '', trees = false } = {}) => put('Plans/app/feat.md',
  `# Feat\n\n**Repo:** app\n${stage ? `**Stage:** ${stage}\n` : ''}${extra}\n## Tasks\n\nWork for [ABC-111] and ABC-222, again ABC-111. Not keys: xABC-333, ABC-4444x, UTF8. Looks like one: UTF-8.\n\n${trees ? `## Worktrees\n\n- app: ${tree} — branch me-feat\n` : ''}`);
const ticket = (status) => put('Plans/app/feat/issues/01-a.md', `# 01 — a\n\n**Status:** ${status}\n`);
const page = async () => {
  feature('app/feat', { visit: false });
  await settleProfiles();
  const f = feature('app/feat', { visit: false });
  return { ...f.cleanup, stage: f.stage };
};

after(() => fs.rmSync(root, { recursive: true, force: true }));

test('Cleanup: the list shows the four rows with their facts; the worktree row names the folder to remove', async () => {
  git(dir, 'worktree', 'add', '-q', '-b', 'me-feat', tree);
  setProfile({ done: { steps: ['/prune'] } });
  ticket('done');
  feat({ trees: true });
  const c = await page();
  assert.equal(c.rows.worktrees.done, false);
  assert.equal(c.rows.worktrees.list[0].repo, 'app');
  assert.equal(c.rows.tickets.done, true, 'all vault tickets done: the keys of the note do not count');
  assert.deepEqual(c.rows.tickets.vault, []);
  assert.deepEqual(c.rows.tickets.keys, ['ABC-111', 'ABC-222', 'UTF-8'], 'the keys as a plain list, once each, no status; a word that only looks like a key shows too');
  assert.equal('jira' in c.rows.tickets, false);
  assert.deepEqual(c.rows.steps.list, ['/prune']);
  assert.equal(c.rows.closed.done, false);
  assert.equal(c.done, false);
  assert.equal(c.open, false, 'no "Clean up ›" while a worktree is left');
  assert.equal(c.why, 'remove the worktree first');
  assert.equal(c.prompt, null);
});

test('Cleanup: with the worktree gone "Clean up ›" opens in the main checkout; the prompt names tickets, keys and steps', async () => {
  git(dir, 'worktree', 'remove', '--force', tree);
  feat();
  ticket('in progress');
  const c = await page();
  assert.equal(c.open, true);
  assert.equal(c.dir, dir);
  assert.equal(c.item, 'clean up');
  assert.equal(c.rows.worktrees.done, true);
  assert.equal(c.rows.tickets.done, false);
  assert.equal(c.rows.tickets.vault.length, 1);
  assert.match(c.prompt, new RegExp(`Open vault tickets: \`${vault}/Plans/app/feat/issues/01-a\\.md\``));
  assert.match(c.prompt, /Tracker keys in the home note: ABC-111, ABC-222, UTF-8\./);
  assert.match(c.prompt, /A word that only looks like a key/);
  assert.match(c.prompt, /check each key in its tracker[^\n]*close it with the tools you have/);
  assert.doesNotMatch(c.prompt, /jira|de-ticket/i);
  assert.match(c.prompt, /1\. `\/prune`/);
  assert.match(c.prompt, new RegExp(`Home note: ${vault}/Plans/app/feat\\.md`));
  assert.match(c.prompt, /Never write `\*\*Closed:\*\*` or `\*\*Stage:\*\*`/);
  assert.match(c.prompt, /do not push or merge/);
  assert.doesNotMatch(c.prompt, /\{\w+\}/, 'every placeholder is filled');
});

test('Cleanup: all vault tickets done = "tickets closed", whatever keys the note names; no key = "none" in the prompt', async () => {
  ticket('done');
  let c = await page();
  assert.equal(c.rows.tickets.done, true);
  assert.equal(c.open, true, 'the steps are left');
  assert.match(c.prompt, /Open vault tickets: none\./);
  assert.match(c.prompt, /Tracker keys in the home note: ABC-111, ABC-222, UTF-8\./);
  put('Plans/app/feat.md', '# Feat\n\n**Repo:** app\n**Stage:** Done\n\n## Tasks\n\nNo key here.\n');
  c = await page();
  assert.deepEqual(c.rows.tickets.keys, []);
  assert.match(c.prompt, /Tracker keys in the home note: none\./);
});

test('Cleanup: steps count as run when a cleanup session ended; all rows done leaves only "Close feature"', async () => {
  assert.equal(cleanupRan([{ item: 'clean up', agent: 'working' }]), false);
  assert.equal(cleanupRan([{ item: 'clean up', agent: 'waiting' }, { item: 'deliver', agent: 'stopped' }]), false);
  assert.equal(cleanupRan([{ item: 'clean up', agent: 'stopped' }]), true);
  assert.equal(cleanupRan([{ item: 'clean up', agent: null }]), true);
  feat();
  let c = await page();
  assert.equal(c.rows.tickets.done, true);
  assert.equal(c.rows.steps.done, false, 'a step has no fact until a session ran');
  assert.equal(c.open, true);
  setProfile({});
  c = await page();
  assert.equal(c.rows.steps.done, true, 'no step in the profile: nothing to run');
  assert.equal(c.done, true);
  assert.equal(c.open, false, 'nothing left to clean up');
  assert.equal(c.why, null);
  assert.equal(c.prompt, null);
});

test('Cleanup: the Closed line ends the list; a feature not in stage Done has none', async () => {
  setProfile({ done: { steps: ['/prune'] } });
  feat({ extra: '**Closed:** 2026-12-07\n' });
  let c = await page();
  assert.equal(c.rows.closed.done, true);
  assert.equal(c.done, true);
  assert.equal(c.open, false);
  feat({ stage: 'Monitor' });
  const f = feature('app/feat', { visit: false });
  assert.equal(f.cleanup, null);
});

test('Cleanup: a PR merged by squash (the branch is no ancestor) lets "Remove worktree" work, then "Clean up ›" opens', async () => {
  const url = 'https://github.com/x/y/pull/31';
  git(dir, 'remote', 'add', 'origin', 'https://github.com/x/y.git'); // the PR counts for the repo whose remote it is
  const sq = path.join(projects, 'app-sq');
  git(dir, 'worktree', 'add', '-q', '-b', 'me-sq', sq);
  fs.writeFileSync(path.join(sq, 'work.txt'), 'w');
  git(sq, 'add', 'work.txt');
  git(sq, 'commit', '-q', '-m', 'work'); // not in main: a squash merge would bring it as another commit
  put('Plans/app/sq.md', `# Sq\n\n**Repo:** app\n**Stage:** Done\n**PR:** ${url}\n\n## Worktrees\n\n- app: ${sq} — branch me-sq\n`);
  const users = async () => null;
  const setPr = (state) => fs.writeFileSync(process.env.STUB_GH_STATE, JSON.stringify({ [url]: { state, reviewDecision: '' } }));
  const remove = () => worktreeOp({ op: 'remove', key: 'app/sq', repo: 'app' }, { users });

  setPr('OPEN');
  await assert.rejects(remove(), /not in main[\s\S]*squash/); // the PR is not merged: the ancestor check holds
  assert.ok(fs.existsSync(sq));

  setPr('MERGED');
  forget();
  fs.writeFileSync(path.join(sq, 'dirty.txt'), 'd');
  await assert.rejects(remove(), /uncommitted changes[\s\S]*dirty\.txt/); // merged PR or not, a dirty folder stays
  fs.rmSync(path.join(sq, 'dirty.txt'));

  const out = await remove();
  assert.equal(out.removed, true);
  assert.ok(!fs.existsSync(sq));
  assert.equal(git(dir, 'rev-parse', '--verify', 'me-sq').length, 40, 'the branch is kept');
  feature('app/sq', { visit: false });
  await settleProfiles();
  const c = feature('app/sq', { visit: false }).cleanup;
  assert.equal(c.rows.worktrees.done, true);
  assert.equal(c.open, true);
});

test('Two repos: a merged PR of repo app skips the ancestor check for app only, never for the local repo lib', async () => {
  const url = 'https://github.com/x/y/pull/41';
  const lib = path.join(projects, 'lib');
  fs.mkdirSync(lib, { recursive: true });
  git(lib, 'init', '-q', '-b', 'main');
  git(lib, 'commit', '-q', '--allow-empty', '-m', 'first');
  const wt = (repoDir, name) => {
    const t = path.join(projects, name);
    git(repoDir, 'worktree', 'add', '-q', '-b', 'me-two', t);
    fs.writeFileSync(path.join(t, 'work.txt'), name);
    git(t, 'add', 'work.txt');
    git(t, 'commit', '-q', '-m', 'work');
    return t;
  };
  const appTree = wt(dir, 'app-two'), libTree = wt(lib, 'lib-two');
  put('Plans/app/two.md', `# Two\n\n**Repo:** app\n**Stage:** Done\n**PR:** ${url}\n\n## Worktrees\n\n- app: ${appTree} — branch me-two\n- lib: ${libTree} — branch me-two\n`);
  fs.writeFileSync(process.env.STUB_GH_STATE, JSON.stringify({ [url]: { state: 'MERGED', reviewDecision: '' } }));
  forget();
  const users = async () => null;
  const remove = (repo) => worktreeOp({ op: 'remove', key: 'app/two', repo }, { users });

  await assert.rejects(remove('lib'), /not in main/); // no remote, no PR of its own: the ancestor check holds
  assert.ok(fs.existsSync(libTree));
  assert.equal((await remove('app')).removed, true); // its PR is merged
  assert.ok(!fs.existsSync(appTree));
});

// The ancestor check holds when the PR facts do not say "merged": no `**PR:**` line, or a `gh` ask that fails.
const unmergedTree = (name, note) => {
  const t = path.join(projects, `app-${name}`);
  git(dir, 'worktree', 'add', '-q', '-b', `me-${name}`, t);
  fs.writeFileSync(path.join(t, 'work.txt'), name);
  git(t, 'add', 'work.txt');
  git(t, 'commit', '-q', '-m', 'work');
  put(`Plans/app/${name}.md`, `# ${name}\n\n**Repo:** app\n**Stage:** Done\n${note}\n## Worktrees\n\n- app: ${t} — branch me-${name}\n`);
  return t;
};

test('Remove worktree: a done feature with no **PR:** line and a branch that is not in main is refused', async () => {
  const t = unmergedTree('nopr', '');
  await assert.rejects(worktreeOp({ op: 'remove', key: 'app/nopr', repo: 'app' }, { users: async () => null }), /not in main[\s\S]*Nothing was removed/);
  assert.ok(fs.existsSync(t));
});

test('Remove worktree: a failed `gh` ask for the PR is refused, the ancestor check holds', async () => {
  const url = 'https://github.com/x/y/pull/51';
  const t = unmergedTree('ghfail', `**PR:** ${url}\n`);
  fs.writeFileSync(process.env.STUB_GH_STATE, JSON.stringify({ [url]: { error: 'HTTP 502: bad gateway' } }));
  forget();
  await assert.rejects(worktreeOp({ op: 'remove', key: 'app/ghfail', repo: 'app' }, { users: async () => null }), /not in main[\s\S]*Nothing was removed/);
  assert.ok(fs.existsSync(t));
  fs.writeFileSync(process.env.STUB_GH_STATE, JSON.stringify({ [url]: { state: 'MERGED' } }));
  forget();
  assert.equal((await worktreeOp({ op: 'remove', key: 'app/ghfail', repo: 'app' }, { users: async () => null })).removed, true, 'the same feature works once the ask answers MERGED');
});
