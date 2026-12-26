import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// A profile that is still being read (after a restart, a slow loader) must not reach a session as "none: defaults".
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-reading-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault'), projects = path.join(root, 'projects'), profiles = path.join(root, 'profiles');
for (const d of [path.join(vault, 'Workflow'), path.join(root, 'sessions'), profiles]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(vault, 'Workflow/README.md'), '# Workflow\n');
Object.assign(process.env, {
  HOME: root, LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-07', LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: profiles, STUB_PROFILE_DELAY: '400',
});
const { featureItems, startSession, READING_REF } = await import('../src/model.mjs');
const { settleProfiles } = await import('../src/profile.mjs');
const { treeFolders } = await import('../src/worktree.mjs');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
after(() => fs.rmSync(root, { recursive: true, force: true }));

const main = path.join(projects, 'app'), tree = path.join(projects, 'app-feat');
fs.mkdirSync(main, { recursive: true });
git(main, 'init', '-q', '-b', 'main');
git(main, 'commit', '-q', '--allow-empty', '-m', 'c0');
git(main, 'worktree', 'add', '-q', '-b', 'me-feat', tree);
const profileFile = path.join(profiles, 'app.json');
fs.writeFileSync(profileFile, JSON.stringify({ config: { git: { base: 'main' } } }));
fs.mkdirSync(path.join(vault, 'Plans/app'), { recursive: true });
fs.writeFileSync(path.join(vault, 'Plans/app/feat.md'), `# Feat\n\n**Repo:** app\n\n## Worktrees\n\n- app: ${tree} — branch me-feat\n\n## Tasks\n\n- [ ] #ai [DEV] build the thing\n  - repo: app\n  - done when: it works\n`);

test('the worktree folders of the features are listed for the warm-up', () => {
  assert.deepEqual(treeFolders(), [tree]);
});

test('a prompt built while the profile is being read names no "none: defaults"; the start fills in the real file', async () => {
  const [item] = featureItems('app/feat').items;
  assert.ok(item.prompt.includes(`its profile ${READING_REF}.`), item.prompt);
  assert.ok(!item.prompt.includes('none: defaults'), item.prompt);
  const out = await startSession({ key: 'app/feat', cwd: tree, prompt: item.prompt, item: item.label, dryRun: true });
  const sent = out.args.at(-1);
  assert.ok(!sent.includes(READING_REF), sent);
  assert.ok(sent.includes(`its profile ${profileFile}.`), sent);
  await settleProfiles();
});

test('a profile that really is none: the start puts "none: defaults" in', async () => {
  fs.rmSync(profileFile);
  const dir = path.join(projects, 'plain');
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  const prompt = `Follow this repo's rules: its profile ${READING_REF}.`;
  const out = await startSession({ cwd: dir, prompt, dryRun: true });
  assert.equal(out.args.at(-1), "Follow this repo's rules: its profile none: defaults.");
});
