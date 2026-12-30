import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// The deliver step: "Deliver ›" in stage Deliver opens the start form; the prompt names the profile's `[deliver] doc` and
// `method` and carries the merge rule: merge only when `[deliver] merge` is `agent` or the form's box is ticked.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-deliver-'));
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const profiles = path.join(root, 'profiles');
fs.mkdirSync(profiles, { recursive: true });
fs.mkdirSync(vault, { recursive: true });
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-07', LYNCEUS_GH: path.resolve('test/stub-gh.mjs'), STUB_GH_STATE: path.join(root, 'gh.json'),
  LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: profiles, LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'),
});
const { feature } = await import('../src/model.mjs');
const { settleProfiles } = await import('../src/profile.mjs');

const PR = 'https://github.com/acme/app/pull/7';
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
const setProfile = (config, warnings = []) => fs.writeFileSync(path.join(profiles, 'app.json'), JSON.stringify({ config, warnings }));

const dir = path.join(projects, 'app');
fs.mkdirSync(dir, { recursive: true });
git(dir, 'init', '-q', '-b', 'main');
git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
git(dir, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
git(dir, 'worktree', 'add', '-q', '-b', 'me-feat', path.join(projects, 'app-feat'));

const feat = ({ stage = 'Deliver', extra = '' } = {}) => put('Plans/app/feat.md',
  `# Feat\n\n**Repo:** app\n**Stage:** ${stage}\n**PR:** ${PR}\n${extra}\n## Worktrees\n\n- app: ${path.join(projects, 'app-feat')} — branch me-feat\n`);
const page = async () => { feature('app/feat', { visit: false }); await settleProfiles(); return feature('app/feat', { visit: false }).deliver; };

after(() => fs.rmSync(root, { recursive: true, force: true }));

test('Deliver: merge `me` — the prompt names doc, method, PR and branch, and says stop; the box swaps in the merge rule', async () => {
  setProfile({ deliver: { merge: 'me', method: 'squash', doc: 'docs/agents/delivery-lifecycle.md' } });
  feat();
  const d = await page();
  assert.equal(d.open, true);
  assert.equal(d.item, 'deliver');
  assert.equal(d.merge, 'me');
  assert.equal(d.method, 'squash');
  assert.equal(d.doc, 'docs/agents/delivery-lifecycle.md');
  assert.match(d.prompt, /Merge method: `squash`/);
  assert.match(d.prompt, /the doc `docs\/agents\/delivery-lifecycle\.md`/);
  assert.match(d.prompt, new RegExp(`PR: ${PR}`));
  assert.match(d.prompt, /Branch: me-feat/);
  assert.match(d.prompt, new RegExp(`Home note: ${vault}/Plans/app/feat\\.md`));
  assert.match(d.prompt, /`\*\*Now:\*\* <what is done, and what is left for me>`/);
  assert.ok(d.prompt.includes(d.rules.stop));
  assert.match(d.prompt, /Do not merge\./);
  assert.match(d.prompt, /the checks pass, the branch is pushed, and the PR/); // app has a remote
  assert.doesNotMatch(d.prompt, /\{ready\}|no remote/);
  assert.match(d.prompt, /what is left for me to do/);
  assert.ok(!d.prompt.includes(d.rules.merge));
  assert.doesNotMatch(d.prompt, /You may merge/);
  // The box "Agent may merge": the page replaces the stop rule with the merge rule, nothing else changes.
  assert.ok(d.promptMerge.includes(d.rules.merge));
  assert.match(d.promptMerge, /You may merge, because I ticked "Agent may merge"/);
  assert.doesNotMatch(d.promptMerge, /Do not merge\./);
  assert.equal(d.prompt.replace(d.rules.stop, d.rules.merge), d.promptMerge);
});

test('Deliver: merge `agent` — the prompt lets the agent merge at once, and the box is fixed', async () => {
  setProfile({ deliver: { merge: 'agent', method: 'merge', doc: '/deliver' } });
  feat();
  const d = await page();
  assert.equal(d.merge, 'agent');
  assert.match(d.prompt, /Merge method: `merge`/);
  assert.match(d.prompt, /the doc `\/deliver`/);
  assert.match(d.prompt, /You may merge, because the profile says `\[deliver\] merge = agent`/);
  assert.doesNotMatch(d.prompt, /Do not merge\./);
  assert.equal(d.prompt, d.promptMerge);
});

test('Deliver: a profile with no [deliver] keys (or none at all) defaults to no merge and says what is missing', async () => {
  setProfile({ git: { base: 'origin/main' } });
  feat();
  let d = await page();
  assert.equal(d.merge, 'me');
  assert.equal(d.method, null);
  assert.equal(d.doc, null);
  assert.match(d.prompt, /Merge method: none named in the profile/);
  assert.match(d.prompt, /the doc none named in the profile: use the repo's CLAUDE\.md/);
  assert.match(d.prompt, /Do not merge\./);
  fs.rmSync(path.join(profiles, 'app.json'));
  d = await page();
  assert.equal(d.open, true);
  assert.equal(d.merge, 'me');
  assert.match(d.prompt, /Profile: none: defaults/);
});

test('Deliver: no PR line says deliver the branch; a profile warning is carried for the form', async () => {
  setProfile({ deliver: { merge: 'me', method: 'local' } }, ['copied rule moved: CLAUDE.md:10']);
  put('Plans/app/feat.md', `# Feat\n\n**Repo:** app\n**Stage:** Deliver\n\n## Worktrees\n\n- app: ${path.join(projects, 'app-feat')} — branch me-feat\n`);
  const d = await page();
  assert.match(d.prompt, /PR: none \(no PR: deliver the branch\)/);
  assert.deepEqual(d.profile.warningList, ['copied rule moved: CLAUDE.md:10']);
});

test('Deliver: offered only in stage Deliver, and not for a closed feature', async () => {
  setProfile({ deliver: { merge: 'me' } });
  feat({ stage: 'Build and review' });
  let d = await page();
  assert.equal(d.open, false);
  assert.equal(d.prompt, null);
  assert.equal(d.promptMerge, null);
  feat({ stage: 'Monitor' });
  assert.equal((await page()).open, false);
  feat({ extra: '**Closed:** 2026-12-07\n' });
  d = await page();
  assert.equal(d.open, false);
  assert.equal(d.prompt, null);
  feat();
  assert.equal((await page()).open, true);
});

test('Deliver: a repo with no remote is not asked to push; it must commit and leave the merge to me', async () => {
  const loc = path.join(projects, 'loc');
  fs.mkdirSync(loc, { recursive: true });
  git(loc, 'init', '-q', '-b', 'main');
  git(loc, 'commit', '-q', '--allow-empty', '-m', 'first');
  git(loc, 'worktree', 'add', '-q', '-b', 'me-feat', path.join(projects, 'loc-feat'));
  fs.writeFileSync(path.join(profiles, 'loc.json'), JSON.stringify({ config: { deliver: { merge: 'me', method: 'local' } }, warnings: [] }));
  put('Plans/loc/feat.md', `# Feat\n\n**Repo:** loc\n**Stage:** Deliver\n\n## Worktrees\n\n- loc: ${path.join(projects, 'loc-feat')} — branch me-feat\n`);
  feature('loc/feat', { visit: false });
  await settleProfiles();
  const d = feature('loc/feat', { visit: false }).deliver;
  assert.equal(d.open, true);
  assert.match(d.prompt, /Do not merge\./);
  assert.match(d.prompt, /every change is committed on the branch, ready for me to merge locally/);
  assert.match(d.prompt, /no remote: do not push and do not open a PR/);
  assert.doesNotMatch(d.prompt, /the branch is pushed|\{ready\}/);
  assert.ok(d.prompt.includes(d.rules.stop));
  assert.equal(d.prompt.replace(d.rules.stop, d.rules.merge), d.promptMerge, 'the box still swaps only the merge rule');
});

test('Deliver: the push rule follows the repo the session runs in, not another repo of the feature', async () => {
  // Own repo `loc` has no remote; a second worktree in `app` (a remote, and the PR) must not make the prompt say "pushed".
  const locTree = path.join(projects, 'loc-two'), appTree = path.join(projects, 'app-two');
  git(path.join(projects, 'loc'), 'worktree', 'add', '-q', '-b', 'me-two', locTree);
  git(dir, 'worktree', 'add', '-q', '-b', 'me-two', appTree);
  fs.writeFileSync(path.join(profiles, 'loc.json'), JSON.stringify({ config: { deliver: { merge: 'me', method: 'local' } }, warnings: [] }));
  put('Plans/loc/two.md', `# Two\n\n**Repo:** loc\n**Stage:** Deliver\n**PR:** ${PR}\n\n## Worktrees\n\n- loc: ${locTree} — branch me-two\n- app: ${appTree} — branch me-two\n`);
  feature('loc/two', { visit: false });
  await settleProfiles();
  const d = feature('loc/two', { visit: false }).deliver;
  assert.equal(d.open, true);
  assert.match(d.prompt, /every change is committed on the branch, ready for me to merge locally/);
  assert.match(d.prompt, /no remote: do not push and do not open a PR/);
  assert.doesNotMatch(d.prompt, /the branch is pushed/);
  // The other way round: own repo `app` has a remote, the second repo `loc` has none: still "pushed".
  put('Plans/app/two.md', `# Two\n\n**Repo:** app\n**Stage:** Deliver\n**PR:** ${PR}\n\n## Worktrees\n\n- app: ${appTree} — branch me-two\n- loc: ${locTree} — branch me-two\n`);
  setProfile({ deliver: { merge: 'me' } });
  feature('app/two', { visit: false });
  await settleProfiles();
  assert.match(feature('app/two', { visit: false }).deliver.prompt, /the branch is pushed, and the PR/);
});
