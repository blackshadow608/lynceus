import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildScenario } from './fixtures/guide-scenarios/build.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guide-setup-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, {
  HOME: root, WORKTREE_BRANCH_PREFIX: 'fx', LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'),
  LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
  LYNCEUS_VAULT: path.join(root, 'vault'), LYNCEUS_DATA: path.join(root, 'data'),
  LYNCEUS_SESSIONS: path.join(root, 'sessions'), CODEX_HOME: path.join(root, 'codex'),
  LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex/sessions'), LYNCEUS_USAGE_DIR: path.join(root, 'usage'),
  LYNCEUS_PLUGINS: path.join(root, 'plugins'), LYNCEUS_PLUGIN_STAGING: path.join(root, 'staging'),
  LYNCEUS_PLUGIN_MANAGED: path.join(root, 'managed'),
});
delete process.env.LYNCEUS_PROFILE_CMD;
const { profileForGuide, profileNow, PYTHON_OLD } = await import('../src/profile.mjs');
const read = file => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
const setups = JSON.parse(read('./fixtures/guide-scenarios/setup.json'));
const guide = read('../docs/guides/workflow-setup.md');

for (const setup of setups.filter(s => s.git)) {
  test(`setup profile: ${setup.id} reports key origins and leaves both candidates alone`, async t => {
    const { dir, local } = buildScenario(root, setup);
    const own = path.join(dir, 'docs/agents/delivery.toml');
    const { localProfileNotice, ...profile } = await profileForGuide(dir);
    if (profile.warnings.includes(PYTHON_OLD) || profile.error?.includes('python3 not found')) return t.skip('requires Python 3.11+');
    assert.equal(profile.error, null);
    assert.deepEqual(profile.warnings, []);
    assert.deepEqual(profile, await profileNow(dir));
    assert.equal(profile.source, { local, repo: own, defaults: null }[setup.expected.source]);
    if (setup.expected.source === 'repo') {
      assert.equal(localProfileNotice, 'Repository keys unavailable for local override: git.base');
      assert.equal(profile.origins['checks.run'], 'local');
      assert.equal(profile.origins['deliver.merge'], 'default');
    } else {
      assert.equal(localProfileNotice, null);
    }
    if (profile.source) {
      for (const [key, value] of Object.entries(setup.expected.keys)) {
        const [section, field] = key.split('.');
        assert.deepEqual(profile.config[section][field], value, key);
      }
    } else {
      // The helper preserves the loader result even though the app falls back to the checkout branch.
      assert.equal(profile.config.git.base, 'origin/main');
      assert.equal(profile.config.git.branch_prefix, 'fx');
    }
    assert.equal(fs.existsSync(own) ? fs.readFileSync(own, 'utf8') : undefined, setup.files['docs/agents/delivery.toml']);
    assert.equal(fs.existsSync(local) ? fs.readFileSync(local, 'utf8') : null, setup.local);
  });
}

test('setup guide rules out ineffective edits before asking questions', () => {
  const before = guide.slice(0, guide.indexOf('## 1. Planning'));
  assert.match(before, /non-Git folder.*source=none.*stop/);
  assert.match(before, /source of each key[\s\S]*explicitly owned keys.*empty lists.*Local keys can fill gaps/);
  assert.match(before, /Never write workflow configuration into the managed repository/);
});

test('setup guide collects answers, previews the actual local diff, asks, then applies and verifies', () => {
  const cleanup = guide.indexOf('## 9. Cleanup steps');
  assert.ok(cleanup >= 0);
  const [collect, preview, consent, apply, verify] = guide.slice(cleanup).split(/^\d+\. \*\*/m).slice(1);
  assert.match(collect, /^Collect the answers.*all nine topics/);
  assert.doesNotMatch(collect, /finish with advice only/);
  assert.match(preview, /^Show the exact final diff.*profiles\/<repo>\.toml.*current bytes.*effective configuration and the source of each key/);
  assert.match(consent, /^Ask for approval in words.*Wait\. Silence is not approval/);
  assert.match(consent, /show the revised diff and effects, and ask again/);
  assert.match(consent, /Partial approval.*only the named keys at their approved values.*refuse the other edits/);
  assert.match(consent, /Rejection, silence or unclear consent.*Write nothing\. Record the refusal and reason in the reply/);
  assert.match(apply, /^Apply only the approved edits.*after the user approves in words/);
  assert.match(apply, /If anything changed, write nothing.*fresh approval/);
  assert.match(verify, /^Verify and report.*unapproved key.*byte-for-byte.*every other repository’s profile.*untouched/);
});

test('setup guide starts from the detector and asks only about what it left open', () => {
  const at = (text) => { const i = guide.indexOf(text); assert.ok(i >= 0, text); return i; };
  assert.ok(at('npm run -s profile:detect -- <checkout root>') < at('## Settled by the repository'));
  assert.ok(at('## Settled by the repository') < at('## 1. Planning'));
  assert.match(guide, /Never replace a detector value.*both values and why/);
  assert.match(guide, /one table.*key, value, source.*effect on the next task\. Ask no question for these rows/);
  assert.match(guide, /Ask only about a `# not detected:` key.*topics 1 and 2/);
  const { scripts } = JSON.parse(read('../package.json'));
  assert.ok(scripts['profile:detect'] && scripts['profile:agree']);
});

test('setup guide decides checks.run by a rule and checks that a skill resolves before proposing it', () => {
  const checks = guide.slice(guide.indexOf('## 5. Checks'), guide.indexOf('## 6. Review'));
  assert.match(checks, /static checks the repository documents.*test suite goes in only when its runtime is known.*10 minutes.*CI or the PR step, and your reply says so/);
  assert.match(guide, /Before you propose `review\.pr` or `done\.steps`.*resolves in this checkout.*exact fix.*separate step with its own approval.*which step will fail/);
});

test('setup guide writes the source of each value and runs the checks only after a separate yes', () => {
  assert.match(guide, /Above each value write where it comes from: the detector’s `# source:` line unchanged.*`# detected:`.*`# decided: <YYYY-MM-DD> by the user in setup`/);
  assert.match(guide, /Never run a command found in the repository.*only exception is the timing run after approval, with its own consent/);
  const timing = guide.split('6. **Offer to time the checks**')[1];
  assert.match(timing, /new question.*each command, the folder and the side effects.*only after an explicit yes.*Never edit the profile from the result.*goes back to the user as a question/);
  assert.ok(guide.indexOf('5. **Verify and report.**') < guide.indexOf('6. **Offer to time the checks**'));
});
