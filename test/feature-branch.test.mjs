import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// "Make worktree" names a branch with the profile's `git.branch_prefix`, else with the `branchPrefix` setting. The places
// that name the branch later (the delivery fallback for a note with no `## Worktrees` line, the cleanup prompt) must use
// the same rule: here the setting is empty and the profile says `zz`. The queue's work branch: test/branch-prefix.test.mjs.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-feature-branch-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const at = (rel) => path.join(root, rel);
for (const d of ['vault', 'data', 'sessions', 'profiles', 'projects/app']) fs.mkdirSync(at(d), { recursive: true });
Object.assign(process.env, {
  LYNCEUS_CONFIG_LOCAL: at('none.json'), LYNCEUS_VAULT: at('vault'), LYNCEUS_DATA: at('data'), LYNCEUS_PROJECTS: at('projects'),
  LYNCEUS_SESSIONS: at('sessions'), LYNCEUS_GH: path.resolve('test/stub-gh.mjs'), STUB_GH_STATE: at('gh.json'),
  LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: at('profiles'),
});
const { feature } = await import('../src/model.mjs');
const { scanVault } = await import('../src/vault.mjs');
const { settle, forget } = await import('../src/stagegit.mjs');
const { config } = await import('../src/config.mjs');
const { profileNow, treeSettings } = await import('../src/profile.mjs');

const app = at('projects/app');
const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: app, encoding: 'utf8' }).trim();
const put = (rel, text) => { fs.mkdirSync(path.dirname(at(`vault/${rel}`)), { recursive: true }); fs.writeFileSync(at(`vault/${rel}`), text); };
git('init', '-q', '-b', 'main');
git('commit', '-q', '--allow-empty', '-m', 'first');
fs.writeFileSync(at('profiles/app.json'), JSON.stringify({ config: { git: { base: 'main', branch_prefix: 'zz' }, done: { steps: ['/prune'] } }, warnings: [] }));
await profileNow(app);
const made = () => treeSettings({ repo: 'app', slug: 'feat' }).branch;

test('a note with no Worktrees line: delivery looks at the branch "Make worktree" made', async () => {
  assert.equal(config.branchPrefix, '');
  assert.equal(made(), 'zz-feat');
  put('Plans/app/feat.md', '# Feat\n\n**Kind:** feature\n**Repo:** app\n**Approach:** do it\n\n## Tasks\n');
  put('Plans/app/feat/issues/01-a.md', '# 01 — a\n\n**Status:** done\n');
  put('Plans/app/feat/reviews/round-1.md', '# Review round 1\n\n## Comments\n\n- [x] fixed ✅ 2026-12-01\n');
  const deliver = () => scanVault().features.find((f) => f.key === 'app/feat').stages.find((s) => s.id === 'deliver').state;
  git('checkout', '-q', '-b', made());
  git('commit', '-q', '--allow-empty', '-m', 'work');
  git('checkout', '-q', 'main');
  assert.notEqual(deliver(), 'done', 'not merged yet');
  git('merge', '-q', '--no-ff', '-m', 'merge', made());
  await settle();
  forget(); // the git facts are cached for some seconds
  assert.equal(deliver(), 'done');
});

test('the cleanup prompt names the same branch', () => {
  put('Plans/app/feat.md', '# Feat\n\n**Repo:** app\n**Stage:** Done\n\n## Tasks\n');
  const { cleanup } = feature('app/feat', { visit: false });
  assert.equal(cleanup.open, true);
  assert.match(cleanup.prompt, new RegExp(`\\b${made()}\\b`));
});
