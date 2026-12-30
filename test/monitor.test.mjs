import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// The monitor step: "Monitor ›" in stage Monitor opens the start form; the prompt names the profile's `[monitor] success`,
// `tools` and `doc`, lets the agent choose how to check, and tells it how to write the `**Monitored:**` line and the `#me`
// task. An `ok` line ends stage Monitor, so the button goes away; a `failed` line keeps it.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-monitor-'));
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const profiles = path.join(root, 'profiles');
const ghState = path.join(root, 'gh.json');
fs.mkdirSync(profiles, { recursive: true });
fs.mkdirSync(vault, { recursive: true });
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-07', LYNCEUS_GH: path.resolve('test/stub-gh.mjs'), STUB_GH_STATE: ghState,
  LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: profiles, LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'),
});
const { feature } = await import('../src/model.mjs');
const { settleProfiles } = await import('../src/profile.mjs');
const { settle } = await import('../src/stagegit.mjs');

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

const TREES = `## Worktrees\n\n- app: ${path.join(projects, 'app-feat')} — branch me-feat\n`;
const feat = ({ stage = 'Monitor', extra = '' } = {}) => put('Plans/app/feat.md',
  `# Feat\n\n**Repo:** app\n${stage ? `**Stage:** ${stage}\n` : ''}**PR:** ${PR}\n${extra}\n## Tasks\n\n${TREES}`);
const page = async () => {
  feature('app/feat', { visit: false });
  await Promise.all([settleProfiles(), settle()]);
  const f = feature('app/feat', { visit: false });
  return { ...f.monitor, stage: f.stage };
};

after(() => fs.rmSync(root, { recursive: true, force: true }));

test('Monitor: the prompt names success, tools and doc of the profile, the ways to check, and how to write the result', async () => {
  setProfile({ monitor: { success: 'the first production run of the changed DAG after the merge succeeded', tools: ['DE-Pipeline MCP (list_dag_runs)', 'gh run list'], doc: 'docs/agents/delivery-lifecycle.md' } });
  feat();
  const m = await page();
  assert.equal(m.open, true);
  assert.equal(m.item, 'monitor');
  assert.equal(m.success, 'the first production run of the changed DAG after the merge succeeded');
  assert.deepEqual(m.tools, ['DE-Pipeline MCP (list_dag_runs)', 'gh run list']);
  assert.equal(m.doc, 'docs/agents/delivery-lifecycle.md');
  assert.match(m.prompt, /Success means: the first production run of the changed DAG after the merge succeeded\./);
  assert.match(m.prompt, /Tools for the check: `DE-Pipeline MCP \(list_dag_runs\)`, `gh run list`\./);
  assert.match(m.prompt, /Monitor doc: `docs\/agents\/delivery-lifecycle\.md`/);
  assert.match(m.prompt, new RegExp(`Home note: ${vault}/Plans/app/feat\\.md`));
  assert.match(m.prompt, new RegExp(`branch me-feat, PR ${PR}`));
  assert.match(m.prompt, /Today is 2026-12-07\./);
  // The agent chooses how to check: now, an MCP query, or a scheduled re-check with its own tools.
  assert.match(m.prompt, /look now/);
  assert.match(m.prompt, /query an MCP tool/);
  assert.match(m.prompt, /`CronCreate`, the `schedule` skill, `\/loop`/);
  // The result line, the `#me` task, the "not run yet" rule and the limits of a scheduled check.
  assert.match(m.prompt, /`\*\*Monitored:\*\* YYYY-MM-DD ok <what you saw>` or `\*\*Monitored:\*\* YYYY-MM-DD failed <what you saw>`/);
  assert.match(m.prompt, /Write `ok` only with proof/);
  assert.match(m.prompt, /- \[ \] #me <what to check or fix> 📅 YYYY-MM-DD/);
  assert.match(m.prompt, /has not happened yet: write no `\*\*Monitored:\*\*` line/);
  assert.match(m.prompt, /- \[ \] #me check the first run on <date> 📅 <date>/);
  assert.match(m.prompt, /it may only read, and write the `\*\*Monitored:\*\*` line, the `\*\*Now:\*\*` line and that `#me` task/);
  assert.match(m.prompt, /Always also write the `#me` task with its date/);
  assert.match(m.prompt, /Change no code, make no commit, do not push or merge/);
  assert.doesNotMatch(m.prompt, /\{\w+\}/, 'every placeholder is filled');
});

test('Monitor: a profile with no [monitor] keys (or none at all) gives the default success and says what is missing', async () => {
  setProfile({ git: { base: 'origin/main' } }, ['copied rule moved: CLAUDE.md:10']);
  feat();
  let m = await page();
  assert.equal(m.success, 'the first production run after the merge succeeded');
  assert.deepEqual(m.tools, []);
  assert.equal(m.doc, null);
  assert.match(m.prompt, /Tools for the check: none named in the profile/);
  assert.match(m.prompt, /Monitor doc: none named in the profile: use the repo's CLAUDE\.md/);
  assert.deepEqual(m.profile.warningList, ['copied rule moved: CLAUDE.md:10']);
  fs.rmSync(path.join(profiles, 'app.json'));
  m = await page();
  assert.equal(m.open, true);
  assert.match(m.prompt, /Success means: the first production run after the merge succeeded\./);
  assert.match(m.prompt, /Profile: none: defaults/);
});

test('Monitor: offered only in stage Monitor; a failed line keeps it, an ok line ends the stage', async () => {
  setProfile({ monitor: { success: 'it works' } });
  feat({ stage: 'Deliver' });
  let m = await page();
  assert.equal(m.open, false);
  assert.equal(m.prompt, null);
  feat({ extra: '**Monitored:** 2026-12-07 failed the run did not start\n' });
  m = await page();
  assert.equal(m.stage, 'Monitor');
  assert.equal(m.open, true, 'after a failed check "Monitor ›" shows again');
  feat({ extra: '**Monitored:** 2026-12-07 failed the run did not start\n**Monitored:** 2026-12-08 ok the run passed\n' });
  m = await page();
  assert.equal(m.stage, 'Done', 'the last line is ok: Monitor moves on by itself');
  assert.equal(m.open, false);
  assert.equal(m.why, null);
  feat({ extra: '**Closed:** 2026-12-07\n' });
  assert.equal((await page()).open, false);
});

test('Monitor: a computed stage (no **Stage:** line) reaches Monitor by the merged PR and ends by an ok line', async () => {
  setProfile({ monitor: { success: 'it works' } });
  fs.writeFileSync(ghState, JSON.stringify({ [PR]: { state: 'MERGED', reviewDecision: 'APPROVED' } }));
  put('Plans/app/feat/issues/01-a.md', '# 01 — a\n\n**Status:** done\n');
  put('Plans/app/feat/reviews/round-1.md', '# Review round 1\n\n## Comments\n\n- [x] fixed ✅ 2026-12-07\n');
  feat({ stage: '' });
  let m = await page();
  assert.equal(m.stage, 'Monitor');
  assert.equal(m.open, true);
  feat({ stage: '', extra: '**Monitored:** 2026-12-07 ok the first run passed\n' });
  m = await page();
  assert.equal(m.stage, 'Done');
  assert.equal(m.open, false);
});
