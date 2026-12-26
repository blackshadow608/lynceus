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
  test(`setup profile: ${setup.id} reports one source and leaves both candidates alone`, async t => {
    const { dir, local } = buildScenario(root, setup);
    const own = path.join(dir, 'docs/agents/delivery.toml');
    const { localProfileNotice, ...profile } = await profileForGuide(dir);
    if (profile.warnings.includes(PYTHON_OLD) || profile.error?.includes('python3 not found')) return t.skip('requires Python 3.11+');
    assert.equal(profile.error, null);
    assert.deepEqual(profile.warnings, []);
    assert.deepEqual(profile, await profileNow(dir));
    assert.equal(profile.source, { local, repo: own, defaults: null }[setup.expected.source]);
    if (setup.expected.source === 'repo') {
      assert.match(localProfileNotice, /entire local profiles\/<repo>\.toml has no effect/i);
      assert.match(localProfileNotice, /propose no profile keys/i);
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
  assert.match(before, /one source for the whole TOML profile.*never merges files or reports a source per key/);
  assert.match(before, /docs\/agents\/delivery\.toml` wins.*Every key.*has no effect.*Continue all nine questions.*Propose no profile key/);
  assert.match(before, /Never write workflow configuration into the managed repository/);
  assert.match(before, /Propose no profile key.*Check local stages independently/);
});

test('setup guide collects answers, previews the actual local diff, asks, then applies and verifies', () => {
  const cleanup = guide.indexOf('## 9. Cleanup steps');
  assert.ok(cleanup >= 0);
  const [collect, preview, consent, apply, verify] = guide.slice(cleanup).split(/^\d+\. \*\*/m).slice(1);
  assert.match(collect, /^Collect the answers.*all nine questions/);
  assert.doesNotMatch(collect, /finish with advice only/);
  assert.match(preview, /^Show the exact final diff.*profiles\/<repo>\.toml.*current bytes.*effective configuration and its single source/);
  assert.match(consent, /^Ask for approval in words.*Wait\. Silence is not approval/);
  assert.match(consent, /show the revised diff and effects, and ask again/);
  assert.match(consent, /Partial approval.*only the named keys at their approved values.*refuse the other edits/);
  assert.match(consent, /Rejection, silence or unclear consent.*Write nothing\. Record the refusal and reason in the reply/);
  assert.match(apply, /^Apply only the approved edits.*after the user approves in words/);
  assert.match(apply, /If anything changed, write nothing.*fresh approval/);
  assert.match(verify, /^Verify and report.*unapproved key.*byte-for-byte.*every other repository’s profile.*untouched/);
});
