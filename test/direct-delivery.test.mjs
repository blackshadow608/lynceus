import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-direct-'));
const at = (...parts) => path.join(root, ...parts);
const repo = at('projects', 'app');
const key = 'app/ship';
const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
Object.assign(process.env, {
  LYNCEUS_CONFIG_LOCAL: at('none.json'), LYNCEUS_VAULT: at('vault'), LYNCEUS_DATA: at('data'),
  LYNCEUS_PROJECTS: at('projects'), LYNCEUS_SESSIONS: at('sessions'), LYNCEUS_PLUGINS: at('plugins'),
  CODEX_HOME: at('codex'), LYNCEUS_CODEX_SESSIONS: at('codex/sessions'), LYNCEUS_USAGE_DIR: at('usage'),
  LYNCEUS_GH: path.resolve('test/stub-gh.mjs'), STUB_GH_STATE: at('gh.json'),
  LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: at('state.json'),
  LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: at('profiles'),
});
const { scanVault } = await import('../src/vault.mjs');
const { board } = await import('../src/model.mjs');
const { featureWithSteps } = await import('../src/steps.mjs');
const { TOOLS } = await import('../src/mcp-tools.mjs');
const { settleProfiles } = await import('../src/profile.mjs');
const { settle, forget } = await import('../src/stagegit.mjs');
const next = () => TOOLS.find((t) => t.name === 'next').handler({ key });

fs.mkdirSync(repo, { recursive: true });
fs.mkdirSync(at('sessions'));
put(at('profiles/app.json'), JSON.stringify({ config: { review: { pr: '/open-pr' } } }));
const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=t@example.com', ...args],
  { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
git('init', '-q', '-b', 'main');
git('remote', 'add', 'origin', at('offline'));
function snapshot(version) {
  put(at('projects/app/package.json'), JSON.stringify({ version }));
  git('add', 'package.json');
  git('commit', '-qm', version);
  return git('rev-parse', 'HEAD');
}
const prerelease = snapshot('1.2.3-rc.1');
git('tag', 'v1.2.3-rc.1');
const base = snapshot('0.9.0');
const commit = snapshot('1.2.3');
git('tag', 'v1.2.3');
const tip = snapshot('1.2.4');
git('tag', '-a', 'v1.2.4', '-m', 'annotated');
git('tag', 'v9.9.9', commit);
const direct = `**Delivery:** direct v1.2.3 ${commit}`;
const ok = '**Monitored:** 2026-12-25 ok checked';
const home = (head) => put(at('vault/Plans/app/ship.md'), `# Ship\n\n**Kind:** feature\n${head}\n`);
const ticket = (status) => put(at('vault/Plans/app/ship/issues/01.md'), `# One\n**Status:** ${status}\n`);
const round = (text) => put(at('vault/Plans/app/ship/reviews/round-1.md'), `# Review\n${text}\n`);
const scan = () => scanVault().features.find((f) => f.key === key);
const page = () => featureWithSteps(key, { visit: false });
const row = () => board().features.find((f) => f.key === key);
const offered = (f, name) => f.steps.find((s) => s.step === name).offered;

beforeEach(() => {
  forget();
  home(direct);
  ticket('done');
  round('**Repo:** app\n- [x] fixed');
});
after(async () => {
  await Promise.all([settle(), settleProfiles()]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('Board, feature and MCP agree on Monitor and Done without a PR or a second delivery', async () => {
  assert.equal(row().workState, 'Monitor');
  assert.equal(row().nextStep.text, 'Monitor v1.2.3');
  page();
  await settleProfiles();
  const f = page();
  assert.equal(offered(f, 'monitor'), true);
  assert.ok(f.monitor.prompt.includes(`v1.2.3 at ${commit}`));
  for (const step of ['open_pr', 'read_pr_comments', 'deliver']) assert.equal(offered(f, step), false);
  assert.match(await next(), /Do now: .*"step":"monitor"/);
  home(`${direct}\n${ok}\n**Monitored:** 2026-12-26 failed check`);
  assert.equal(scan().current, 'Monitor');
  home(`${direct}\n${ok}`);
  assert.equal(row().workState, 'Done');
  assert.equal(row().finished, true);
  assert.equal(offered(page(), 'monitor'), false);
  assert.match(await next(), /Do now: .*"step":"close"/);
  assert.equal(fs.existsSync(at('gh.json.calls')), false);
  assert.equal(fs.existsSync(at('state.json.p.log')), false);
});

test('only an exact stable tag, matching full commit and version at that commit count', () => {
  home(`**Delivery:** direct v1.2.4 ${tip}`);
  assert.equal(scan().current, 'Monitor', 'annotated tag peels to its commit');
  home(direct);
  assert.equal(scan().current, 'Monitor', 'a valid older tag survives a later package bump');
  for (const bad of [
    '', `**Release:** v1.2.3 ${commit}`, '**Delivery:** direct', direct.slice(0, -1), direct + ' extra',
    `**Delivery:** direct v1.2.3-rc.1 ${prerelease}`,
    direct.replace(commit, tip), direct.replace(commit, 'HEAD'), direct.replace('v1.2.3', 'v9.9.9'),
    ...['1.2.3', 'v1.2', 'v01.2.3', 'v1.2.3-rc.1', 'v1.2.3+build', 'v1.2.3^{}', 'v5.6.7'].map((t) => direct.replace('v1.2.3', t)),
    `${direct}\n${direct}`, `~~~\n${direct}\n~~~`, `## Notes\n${direct}`,
  ]) {
    home(bad);
    assert.equal(scan().current, 'Build and review', bad);
  }
});

test('an old monitor result cannot conceal a moved tag or rolled back main, even without a worktree', async () => {
  home(`${direct}\n${ok}`);
  assert.equal(page().stage, 'Done');
  await settleProfiles();
  try {
    git('tag', '-f', 'v1.2.3', base);
    assert.equal(scan().current, 'Build and review');
    assert.equal(row().workState, 'Release unverified');
    assert.match(row().nextStep.text, /Check the direct release/);
    assert.match(await next(), /Do now: Reviewed code state is unknown\. Stop\./);
    git('tag', '-d', 'v1.2.3');
    assert.equal(scan().current, 'Build and review');
    git('tag', 'v1.2.3', commit);
    assert.equal(scan().current, 'Done');
    git('update-ref', 'refs/remotes/origin/main', tip);
    assert.equal(scan().current, 'Done');
    git('update-ref', 'refs/remotes/origin/main', base);
    assert.equal(scan().current, 'Build and review', 'local main cannot overrule origin/main');
  } finally {
    git('update-ref', '-d', 'refs/remotes/origin/main');
    git('tag', '-f', 'v1.2.3', commit);
  }
});

test('the release covers the recorded branch tip, including changes within the tag cache window', () => {
  const branch = 'feature/ship';
  const trees = `## Worktrees\n- app: ${at('projects/app-ship')} — branch ${branch}`;
  assert.equal(scan().current, 'Monitor', 'cache a release without a recorded branch');
  home(`${direct}\n${trees}`);
  try {
    git('branch', branch, tip);
    assert.equal(scan().current, 'Build and review', 'the older tag does not contain the feature tip');
    home(`**Delivery:** direct v1.2.4 ${tip}\n${trees}`);
    assert.equal(scan().current, 'Monitor', 'the newer annotated tag contains the tip');
    home(`${direct}\n${trees}`);
    git('branch', '-f', branch, base);
    assert.equal(scan().current, 'Monitor', 'the feature tip is an ancestor of the tag');
    git('branch', '-f', branch, commit);
    assert.equal(scan().current, 'Monitor', 'the feature tip is the tagged commit');
    git('branch', '-f', branch, tip);
    assert.equal(scan().current, 'Build and review', 'advancing the branch invalidates cached proof');
    git('branch', '-f', branch, commit);
    assert.equal(scan().current, 'Monitor');
    git('branch', '-D', branch);
    assert.equal(scan().current, 'Build and review', 'a recorded branch with a missing ref cannot be verified');
  } finally {
    if (git('branch', '--list', branch)) git('branch', '-D', branch);
  }
});

test('only completed single-repo work with a clean code round qualifies, and manual stages still win', () => {
  ticket('ready-for-agent');
  assert.equal(row().workState, 'Ready to start');
  ticket('done\n**Repo:** lib');
  assert.equal(scan().current, 'Build and review');
  ticket('done');
  for (const comment of ['**Kind:** tickets', '- [ ] open', '- [/] fixing', '**Repo:** lib']) {
    round(comment);
    assert.equal(scan().current, 'Build and review');
  }
  round('- [-] dropped');
  home(`${direct}\n## Worktrees\n- app: ${repo}`);
  assert.equal(scan().current, 'Monitor');
  home(`${direct}\n## Worktrees\n- app: ${repo}\n- lib: ${at('projects/lib')}`);
  assert.equal(scan().current, 'Build and review');
  home(`${direct}\n**Stage:** Deliver`);
  assert.equal(scan().current, 'Deliver');
  home(`${direct}\n**Next:** Check the first production run`);
  assert.equal(row().nextStep.text, 'Check the first production run');
  home(`${direct}\n## Tasks\n- [x] ready\n  - repo: lib`);
  assert.equal(scan().current, 'Build and review');
  fs.unlinkSync(at('vault/Plans/app/ship/issues/01.md'));
  home(`${direct}\n## Tasks\n- [x] ready\n- [-] skipped`);
  assert.equal(scan().current, 'Monitor');
  home(`${direct}\n**Approach:** small changes\n## Tasks\n- [-] skipped`);
  assert.equal(scan().current, 'Tickets');
});

test('default remote rules and any recorded PR still require approval and merge', async () => {
  home('');
  page();
  await settleProfiles();
  assert.equal(offered(page(), 'open_pr'), true);
  assert.match(await next(), /Do now: Reviewed code state is unknown\. Stop\./);
  home(`${direct}\n**PR:** pending`);
  assert.equal(scan().current, 'Build and review');
  const url = 'https://github.com/example/app/pull/42';
  home(`${direct}\n**PR:** ${url}`);
  for (const [state, reviewDecision, expected] of [
    ['OPEN', 'REVIEW_REQUIRED', 'Build and review'], ['OPEN', 'APPROVED', 'Deliver'], ['MERGED', '', 'Monitor'],
  ]) {
    forget();
    put(at('gh.json'), JSON.stringify({ [url]: { state, reviewDecision } }));
    fs.rmSync(at('data/pr.json'), { force: true });
    scan();
    await settle();
    assert.equal(scan().current, expected);
  }
});

test('only real header PR and delivery fields count across fenced headings', async () => {
  const url = 'https://github.com/example/app/pull/42';
  const example = `\`\`\`markdown\n## Example\n**PR:** ${url}\n**Delivery:** direct invalid\n\`\`\``;
  home(`${example}\n${direct}\n## Notes\n**PR:** pending`);
  assert.equal(scan().current, 'Monitor', 'the real delivery follows a fenced example');
  home(`${direct}\n${example}\n**PR:** pending`);
  assert.equal(scan().current, 'Build and review', 'the real PR field follows the fenced example');
  home(`${direct}\n~~~markdown\n## Another example\n~~~\n**PR:** ${url}`);
  for (const [state, reviewDecision, expected] of [
    ['OPEN', 'REVIEW_REQUIRED', 'Build and review'], ['OPEN', 'APPROVED', 'Deliver'], ['MERGED', '', 'Monitor'],
  ]) {
    forget();
    put(at('gh.json'), JSON.stringify({ [url]: { state, reviewDecision } }));
    fs.rmSync(at('data/pr.json'), { force: true });
    scan();
    await settle();
    assert.equal(scan().current, expected);
    assert.equal(scan().release, null);
  }
});

test('opt-in stable gate binds real CI evidence, installation and smoke to the exact release', async () => {
  const { saveReceipt, setBootCommit } = await import('../src/stable-monitor.mjs');
  setBootCommit(commit);
  const policy = '**Monitoring:** github-stable org/app';
  home([direct, policy, ok].join('\n'));
  assert.equal(scan().current, 'Monitor');
  assert.match(page().monitor.prompt, /external coordinator/);
  const runs = ['main'].map((ref, i) => ({ ref, id: i+1, attempt: 1, url: 'https://github.com/org/app/actions/runs/' + (i+1) }));
  const proof = { mac:{ platform:'darwin', status:'passed', sha:commit }, repo:'org/app', key, sha: commit, tag:'v1.2.3', installed:commit, smoke:true, status:'passed', runs, at:new Date().toISOString() };
  for (const change of [{ installed:base }, { status:'failed' }, { status:'waiting' }, { runs:[] }, { mac:null }, { mac:{ platform:'darwin', status:'passed', sha:tip } }, { smoke:false }, {sha:tip}]) {
    saveReceipt(at('data'), { ...proof, ...change });
    assert.equal(scan().current, 'Monitor');
  }
  saveReceipt(at('data'), proof);
  assert.equal(row().workState, 'Done');
  assert.match(await next(), /Do now: .*"step":"close"/);
  home([direct, policy, '**Stage:** Monitor'].join('\n'));
  assert.equal(scan().current, 'Done');
  setBootCommit(base);
  assert.equal(scan().current, 'Monitor');
  home([direct, policy, '**Stage:** Done'].join('\n'));
  assert.equal(scan().current, 'Monitor');
  home([direct, policy, '**Closed:** 2026-12-25'].join('\n'));
  assert.equal(scan().current, 'Done');
  setBootCommit(tip);
  home(['**Delivery:** direct v1.2.4 ' + tip, policy, ok].join('\n'));
  assert.equal(scan().current, 'Monitor');
  home([direct, '**Monitoring:** external service', ok].join('\n'));
  assert.equal(scan().current,'Done');
});
