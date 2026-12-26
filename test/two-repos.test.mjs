import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// A feature with worktrees in two repos (`app` and `svc`): the review base is per worktree folder, and the fix
// sessions of a round run in the worktree of the repo named by its `**Repo:**` line.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-two-repos-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
fs.mkdirSync(vault, { recursive: true });
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-07', LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
});
const { feature, fixRounds, fixItems } = await import('../src/model.mjs');
const { baseOf, treeBases } = await import('../src/worktree.mjs');
const { profileNow } = await import('../src/profile.mjs');
const { scanVault } = await import('../src/vault.mjs');
const { swapBase } = await import('../public/swapbase.js');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
after(() => fs.rmSync(root, { recursive: true, force: true }));

// Each repo gets its own history: `svc` has two commits before its worktree, `app` one. Then `main` moves on in both.
const made = {};
for (const [name, commits] of [['app', 1], ['svc', 2]]) {
  const dir = path.join(projects, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (let i = 0; i < commits; i++) git(dir, 'commit', '-q', '--allow-empty', '-m', `c${i}`);
  made[name] = git(dir, 'rev-parse', 'HEAD').slice(0, 12);
  git(dir, 'worktree', 'add', '-q', '-b', 'me-feat', path.join(projects, `${name}-feat`));
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'main moves on');
}

const round = (n, repo) => put(`Plans/app/feat/reviews/round-${n}.md`,
  `# Review round ${n} — Feat\n\n**Round:** ${n}\n**Date:** 2026-12-06\n${repo ? `**Repo:** ${repo}\n` : ''}\n## Comments\n\n- [ ] comment ${n}\n`);
put('Plans/app/feat.md', `# Feat\n\n**Repo:** app\n\n## Worktrees\n\n- app: ${path.join(projects, 'app-feat')} — branch me-feat\n- svc: ${path.join(projects, 'svc-feat')} — branch me-feat\n`);
put('Plans/app/feat/issues/01-t.md', '# 01 — t\n\n**Status:** done\n');
round(1);
round(2, 'svc');
round(3, 'nope');
round(4, '`app`');

test('base: one per worktree folder, the merge-base of its branch and the main checkout\'s branch', () => {
  const f = scanVault().features.find((x) => x.key === 'app/feat');
  assert.equal(baseOf(f, projects, 'app'), made.app);
  assert.equal(baseOf(f, projects, 'svc'), made.svc);
  assert.notEqual(made.app, made.svc);
  // Without a repo argument: the feature's own repo, as before.
  assert.equal(baseOf(f, projects), made.app);
  assert.deepEqual(treeBases(f, projects), {
    [path.join(projects, 'app-feat')]: { repo: 'app', base: made.app },
    [path.join(projects, 'svc-feat')]: { repo: 'svc', base: made.svc },
  });
  // The page gets the same per folder, and `base` stays the feature's own repo's.
  const r = feature('app/feat', { visit: false }).review;
  assert.equal(r.base, made.app);
  assert.deepEqual(r.bases, treeBases(f, projects));
});

test('base: the profile\'s remote base wins over a local branch that is behind it', async () => {
  const dir = path.join(projects, 'rem');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'c0');
  const old = git(dir, 'rev-parse', 'HEAD').slice(0, 12);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'upstream work');
  const fetched = git(dir, 'rev-parse', 'HEAD').slice(0, 12);
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD'); // what `git fetch` leaves
  git(dir, 'worktree', 'add', '-q', '-b', 'me-feat', path.join(projects, 'rem-feat'), 'origin/main');
  git(dir, 'reset', '-q', '--hard', old); // the local main is behind the remote
  const f = { repo: 'rem', worktrees: [{ repo: 'rem', branch: 'me-feat', dir: path.join(projects, 'rem-feat') }] };

  assert.equal(baseOf(f, projects), old, 'no profile: the local branch, as before');

  fs.mkdirSync(path.join(root, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(root, 'profiles', 'rem.json'), JSON.stringify({ config: { git: { base: 'origin/main', branch_prefix: 'me' } } }));
  await profileNow(dir);
  assert.equal(baseOf(f, projects), fetched, 'with git.base: the commit the branch was made from, none of the upstream commits after it');

  // A base ref git does not know: back to the local branch.
  fs.writeFileSync(path.join(root, 'profiles', 'rem.json'), JSON.stringify({ config: { git: { base: 'origin/nope', branch_prefix: 'me' } }, warnings: ['x'] }));
  await profileNow(dir);
  assert.equal(baseOf(f, projects), old);
});

test('base: a repo with no worktree of the feature starts at main', () => {
  assert.equal(baseOf({ repo: 'svc', worktrees: [] }, projects), 'main');
});

test('the review prompt asks for a **Repo:** line under **Date:**', () => {
  const p = feature('app/feat', { visit: false }).prompts.review;
  assert.match(p, /\*\*Date:\*\* <YYYY-MM-DD>\n\*\*Repo:\*\* <repo>\n\n## Comments/);
  assert.match(p, /git log --oneline \{base\}\.\.HEAD/);
});

test('swapBase: the old base is swapped in the three places of the prompt, nothing else', () => {
  const p = feature('app/feat', { visit: false }).prompts.review
    .replaceAll('{base}', made.app).replace('{path}', '/v/home.md');
  const out = swapBase(p, made.app, made.svc);
  assert.ok(!out.includes(`${made.app}..HEAD`));
  assert.ok(out.includes(`git log --oneline ${made.svc}..HEAD`));
  assert.ok(out.includes(`git diff ${made.svc}...HEAD`));
  assert.ok(out.includes(`with ${made.svc} as its fixed point`));
  assert.equal(out.length - p.length, 3 * (made.svc.length - made.app.length));
  // Same base, or an unknown one: unchanged.
  assert.equal(swapBase(p, made.app, made.app), p);
  assert.equal(swapBase(p, 'zzz', made.svc), p);
  // A base like `main` is not swapped where the word is only a word.
  assert.equal(swapBase('merge main into x; git log main..HEAD', 'main', 'abc123'), 'merge main into x; git log abc123..HEAD');
});

test('the round reads its **Repo:** line: a name, in backticks too; none = null', () => {
  const f = scanVault().features.find((x) => x.key === 'app/feat');
  const by = Object.fromEntries(f.rounds.map((r) => [r.n, r.repo]));
  assert.deepEqual(by, { 1: null, 2: 'svc', 3: 'nope', 4: 'app' });
});

test('fix all and single fixes: each round runs in the worktree of its repo, none = the feature\'s own', () => {
  const app = path.join(projects, 'app-feat'), svc = path.join(projects, 'svc-feat');
  for (const items of [fixRounds('app/feat').items.filter((i) => i.kind === 'batch'), fixItems('app/feat').items]) {
    const by = Object.fromEntries(items.map((i) => [i.round, i]));
    assert.equal(by[1].dir, app);
    assert.equal(by[1].repo, 'app');
    assert.equal(by[2].dir, svc);
    assert.equal(by[2].repo, 'svc');
    assert.equal(by[4].dir, app);
    // A repo the feature has no worktree of: no folder, and it says why.
    assert.equal(by[3].dir, null);
    assert.equal(by[3].ready, false);
    assert.match(by[3].why, /no worktree of nope/);
    assert.equal(by[2].ready, true);
  }
});

test('a feature with no worktrees: a round with **Repo:** runs in that repo\'s main checkout, none in its own folder', () => {
  fs.rmSync(path.join(vault, 'Plans'), { recursive: true, force: true });
  put('Plans/app/plain.md', '# Plain\n\n**Repo:** app\n');
  put('Plans/app/plain/reviews/round-1.md', '# Review round 1 — Plain\n\n**Round:** 1\n**Date:** 2026-12-06\n\n## Comments\n\n- [ ] one\n');
  put('Plans/app/plain/reviews/round-2.md', '# Review round 2 — Plain\n\n**Round:** 2\n**Date:** 2026-12-06\n**Repo:** svc\n\n## Comments\n\n- [ ] two\n');
  const by = Object.fromEntries(fixRounds('app/plain').items.map((i) => [i.round, i.dir]));
  assert.equal(by[1], path.join(projects, 'app'));
  assert.equal(by[2], path.join(projects, 'svc'));
});
