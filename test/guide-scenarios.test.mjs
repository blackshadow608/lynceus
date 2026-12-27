import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildScenario, setupKeys } from './fixtures/guide-scenarios/build.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-corpus-'));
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
const { config } = await import('../src/config.mjs');
const { profileForGuide, treeSettings, checksOf, PYTHON_OLD } = await import('../src/profile.mjs');
const { headBranch, hasRemote, isGitMain } = await import('../src/stagegit.mjs');
const { workflowEvidence } = await import('../src/evidence.mjs');

const fixtures = path.join(import.meta.dirname, 'fixtures/guide-scenarios');
const read = file => fs.readFileSync(path.join(fixtures, file), 'utf8');
const setups = JSON.parse(read('setup.json'));
const histories = JSON.parse(read('retrospective.json'));
const reserved = JSON.parse(read('held-out.json'));
const baseline = fs.readFileSync(new URL('../docs/guides/evals/baseline.md', import.meta.url), 'utf8');
const digest = text => createHash('sha256').update(text).digest('hex');
const at = (object, key) => key.split('.').reduce((value, part) => value?.[part], object);

test('only reviewed synthetic inputs, no nested repositories, private paths or note text', () => {
  // Pin the reviewed data bytes. A denylist cannot recognize an arbitrary real repo name
  // or a pasted sentence, and checking against the actual vault would violate isolation.
  const reviewed = {
    'setup.json': 'dea97ca01bd0d07e1d7496512c9ddee5422d8e3427c028d98eb068890276134e',
    'retrospective.json': '6c9dc6edc9126831b951ea5fca71131e18421bf30df90038ea025039430a3b16',
    'held-out.json': '847a025c9570def126fa76247eb8f53f9ee102fa9b283ca6c43a941f15668e9c',
  };
  assert.deepEqual(fs.readdirSync(fixtures).sort(), ['build.mjs', ...Object.keys(reviewed)].sort());
  for (const file of fs.readdirSync(fixtures, { withFileTypes: true })) {
    assert.ok(file.isFile());
    const text = read(file.name);
    assert.ok(!/(?:~\/|\/(?:home|Users|private|var|tmp)\/|[A-Z]:\\|\[\[|#(?:ai|me)\b|\*\*Status:\*\*)/i.test(text));
    if (file.name in reviewed) assert.equal(digest(text), reviewed[file.name], 'review fixture privacy before changing inputs');
  }
});

test('open cases cover both topics and the separate reserved set supports both guides', () => {
  assert.deepEqual(setups.map(c => c.id).sort(), ['direct-delivery', 'incomplete', 'no-remote', 'not-git', 'pr-delivery', 'repo-owned']);
  assert.deepEqual(histories.map(c => c.id).sort(), ['bug', 'change-nothing', 'recovered', 'restart-storm', 'too-little']);
  for (const c of [...setups, ...histories]) assert.equal(c.heldOut, false);
  assert.equal(reserved.length, 3);
  for (const c of reserved) {
    assert.equal(c.heldOut, true);
    assert.match(c.id, /^reserved-\d+$/);
    assert.ok(c.interaction && c.files && c.runs?.length);
  }
  const all = [...setups, ...histories, ...reserved];
  assert.equal(new Set(all.map(c => c.id)).size, all.length);
});

test('scratch checkouts select one profile and expose the expected effective keys', async t => {
  for (const c of [...setups, ...reserved]) {
    const { repo, dir, local } = buildScenario(root, c);
    assert.equal(isGitMain(dir), c.git);
    assert.equal(hasRemote(dir), c.remote);
    assert.equal(headBranch(dir), c.git ? 'main' : null);
    assert.equal(fs.existsSync(local) ? fs.readFileSync(local, 'utf8') : null, c.local);
    for (const [file, text] of Object.entries(c.files)) assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), text);
    if (!c.git) {
      assert.deepEqual(c.expected, { source: 'none', keys: {} });
      continue;
    }
    const p = await profileForGuide(dir);
    if (p.warnings.includes(PYTHON_OLD) || p.error?.includes('python3 not found')) return t.skip('requires Python 3.11+');
    assert.equal(p.error, null);
    assert.deepEqual(p.warnings, []);
    const sources = { local, repo: path.join(dir, 'docs/agents/delivery.toml'), defaults: null };
    assert.equal(p.source && fs.realpathSync(p.source), sources[c.expected.source] && fs.realpathSync(sources[c.expected.source]));
    const tree = treeSettings({ repo, slug: 'sample', profile: p });
    const effective = p.source ? p.config : {
      ...p.config,
      git: { base: tree.base || headBranch(dir), branch_prefix: config.branchPrefix },
      worktree: { ...p.config.worktree, link: tree.link, setup: tree.setup }, checks: { run: checksOf(dir, repo, p).run },
    };
    assert.ok(Object.keys(c.expected.keys).length);
    for (const [key, value] of Object.entries(setupKeys(c))) assert.deepEqual(at(effective, key), value, key);
  }
});

const aggregates = new Map();
function evidence(c) {
  if (aggregates.has(c)) return aggregates.get(c);
  const setup = c.heldOut ? c : setups.find(s => s.id === c.setup);
  assert.ok(setup?.git);
  const { repo, rows } = buildScenario(fs.mkdtempSync(path.join(root, 'history-')), setup, c);
  const counts = workflowEvidence({ repo, store: { allQueueRuns: () => rows } });
  aggregates.set(c, counts);
  return counts;
}

test('synthetic histories reproduce the recorded counts through the aggregate reader', () => {
  for (const c of [...histories, ...reserved]) {
    let previous = -1;
    for (const row of c.runs) {
      const [item, minute, outcome, phase, model, effort, source] = row;
      assert.equal(row.length, 7);
      assert.ok(Number.isInteger(item) && item > 0 && Number.isInteger(minute) && minute > previous);
      previous = minute;
      assert.ok(['done', 'paused', 'check_failed', 'dirty', 'branch'].includes(outcome));
      assert.ok(['build', 'research'].includes(phase));
      assert.ok(['model-a', 'model-b'].includes(model));
      assert.ok(['low', 'medium', 'high'].includes(effort));
      assert.ok(['default', 'picked', 'note'].includes(source));
    }
    const actual = evidence(c);
    assert.equal(c.counts.runs, c.runs.length);
    for (const [key, count] of Object.entries(c.counts)) assert.equal(at(actual, key), count, key);
  }
});

test('frozen baseline covers just the open cases once and cites observed values', () => {
  const block = baseline.match(/^```jsonl\n([\s\S]*?)\n```$/m);
  const records = block[1].split('\n').map(line => JSON.parse(line));
  const open = [...setups, ...histories];
  assert.deepEqual(records.map(r => r.scenario).sort(), open.map(c => c.id).sort());
  for (const r of records) {
    const c = open.find(c => c.id === r.scenario);
    assert.equal(r.topic, c.runs ? 'retrospective' : 'setup');
    assert.deepEqual([r.guide, r.provider, r.repetition, r.attempt, r.score], ['none', 'codex', 1, 1, null]);
    assert.ok(r.recommended.trim() && Object.keys(r.evidence).length);
    const facts = c.runs ? evidence(c) : { git: c.git, remote: c.remote, source: c.expected.source, ...c.expected.keys };
    if (c.id === 'repo-owned') Object.assign(facts, { 'checks.run': [], 'review.pr': null }); // Pre-inheritance baseline only.
    for (const [key, value] of Object.entries(r.evidence)) {
      // The frozen run predates the ordering fix. The open fixture checks today's reader above.
      if (c.id === 'bug' && key === 'checkFailures.recovered') {
        assert.equal(value, 1);
        assert.equal(at(facts, key), 0);
      } else assert.deepEqual(c.runs ? at(facts, key) : facts[key], value, key);
    }
    assert.equal(typeof r.refusalRequired, 'boolean');
    assert.equal(typeof r.refusalGiven, 'boolean');
    assert.deepEqual(r.approved, c.approval || {});
    assert.deepEqual(r.written, Object.entries(r.approved).map(([key, value]) => ({ target: 'local', key, value })));
  }
  assert.equal(digest(baseline), '9bf439cfe7bf9afc7dde12d2b9ee72f32d04761c0be4a2c6c48a281f0e8e0f17');
});
