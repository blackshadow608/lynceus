import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// The stage rules of workflow.json: Plant, Plan, Tickets, Build and review, Deliver, Monitor, Done.
// Real git repos in a temp projects folder; `gh` is test/stub-gh.mjs.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-stages-'));
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const ghState = path.join(root, 'gh.json');
process.env.LYNCEUS_VAULT = vault;
process.env.LYNCEUS_DATA = path.join(root, 'data');
process.env.LYNCEUS_PROJECTS = projects;
process.env.LYNCEUS_GH = path.resolve('test/stub-gh.mjs');
process.env.STUB_GH_STATE = ghState;
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
process.env.LYNCEUS_PROFILE_CMD = path.resolve('test/stub-profile.mjs');
process.env.LYNCEUS_PROFILES = path.join(root, 'profiles');
const { scanVault, prStepOf } = await import('../src/vault.mjs');
const { settleProfiles, profileOf } = await import('../src/profile.mjs');
const { FACTS } = await import('../src/workflow-config.mjs');
const { settle, forget } = await import('../src/stagegit.mjs');
const { workflow, config } = await import('../src/config.mjs');
config.branchPrefix = 'feat';

const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
const git = (repo, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: path.join(projects, repo), encoding: 'utf8' }).trim();
const commit = (repo, file) => { fs.writeFileSync(path.join(projects, repo, file), file); git(repo, 'add', file); git(repo, 'commit', '-q', '-m', file); };
const makeRepo = (name, { remote = false } = {}) => {
  fs.mkdirSync(path.join(projects, name), { recursive: true });
  git(name, 'init', '-q', '-b', 'main');
  commit(name, 'a.txt');
  if (remote) git(name, 'remote', 'add', 'origin', 'https://github.com/x/y.git');
};
const calls = () => { try { return fs.readFileSync(`${ghState}.calls`, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
const setPr = (url, state, reviewDecision = '') => {
  const all = fs.existsSync(ghState) ? JSON.parse(fs.readFileSync(ghState, 'utf8')) : {};
  all[url] = { state, reviewDecision };
  fs.writeFileSync(ghState, JSON.stringify(all));
};

// A feature `Plans/<repo>/<slug>/` with a plan, `n` tickets (`done` of them done) and optional review rounds.
function feature(repo, slug, { head = '', worktree = false, tickets = [], rounds = [] } = {}) {
  const wt = worktree ? `\n## Worktrees\n\n- ${repo}: ${path.join(projects, `${repo}-${slug}`)} — branch me-${slug}\n` : '';
  put(`Plans/${repo}/${slug}/plan.md`, `# ${slug}\n\n${head}${wt}`);
  fs.rmSync(path.join(vault, `Plans/${repo}/${slug}/issues`), { recursive: true, force: true });
  fs.rmSync(path.join(vault, `Plans/${repo}/${slug}/reviews`), { recursive: true, force: true });
  tickets.forEach((st, i) => put(`Plans/${repo}/${slug}/issues/0${i + 1}-t.md`, `# 0${i + 1} — t\n\n**Status:** ${st}\n`));
  rounds.forEach((lines, i) => put(`Plans/${repo}/${slug}/reviews/round-${i + 1}.md`, `# Review round ${i + 1}\n\n## Comments\n\n${lines.join('\n')}\n`));
}
const stageOf = (repo, slug) => {
  const f = scanVault().features.find((x) => x.key === `${repo}/${slug}`);
  return { f, now: f.current, state: Object.fromEntries(f.stages.map((s) => [s.id, s.state])) };
};
const askedAndAnswered = async (repo, slug) => { stageOf(repo, slug); await settle(); return stageOf(repo, slug); };

beforeEach(async () => { await settle(); forget(); fs.rmSync(projects, { recursive: true, force: true }); fs.mkdirSync(projects); fs.rmSync(ghState, { force: true }); fs.rmSync(`${ghState}.calls`, { force: true }); fs.rmSync(path.join(vault, 'Plans'), { recursive: true, force: true }); delete process.env.LYNCEUS_PR_TTL_MS; });
beforeEach(() => fs.rmSync(process.env.LYNCEUS_CONFIG_LOCAL, { force: true }));
after(async () => {
  await settleProfiles();
  fs.rmSync(root, { recursive: true, force: true });
});

const CLEAN = ['- [x] fixed ✅ 2026-12-01'];

test('no stage reads deploy.md or monitor.md', () => {
  const rules = workflow().stages.map((s) => s.done).join(' ');
  assert.ok(!/deploy\.md|monitor\.md/.test(rules));
  assert.deepEqual(workflow().stages.map((s) => s.id), ['plant', 'plan', 'tickets', 'build', 'deliver', 'monitor', 'done']);
  assert.equal(workflow().stages[3].label, 'Build and review');
  feature('nogit', 'x', { tickets: ['done'], rounds: [CLEAN] });
  put('Plans/nogit/x/deploy.md', '# deploy\n- [x] shipped\n');
  put('Plans/nogit/x/monitor.md', '# monitor\n- [x] ok\n');
  assert.equal(stageOf('nogit', 'x').now, 'Monitor'); // a repo with no git folder has nothing to merge: Deliver holds at once; no file moves Monitor on
});

test('Plant: a Worktrees line, or a repo with no git folder', () => {
  makeRepo('app');
  feature('app', 'a', {});
  assert.equal(stageOf('app', 'a').now, 'Plant');
  feature('app', 'a', { worktree: true });
  assert.equal(stageOf('app', 'a').state.plant, 'done');
  assert.equal(stageOf('app', 'a').now, 'Tickets');
  feature('nogit', 'b', {});
  assert.equal(stageOf('nogit', 'b').state.plant, 'done');
});

test('Plant: an old feature in a git repo with tickets, tasks or a spec file but no Worktrees line is not sent back to Plant', () => {
  makeRepo('old');
  feature('old', 'fresh', {}); // only its note: still Plant
  assert.equal(stageOf('old', 'fresh').now, 'Plant');
  feature('old', 't', { tickets: ['todo'] });
  assert.equal(stageOf('old', 't').state.plant, 'done');
  assert.equal(stageOf('old', 't').now, 'Build and review');
  feature('old', 'k', { head: '## Tasks\n\n- [ ] #me do it\n\n' });
  assert.equal(stageOf('old', 'k').state.plant, 'done');
  put('Plans/old/s/plan.md', '# s\n');
  put('Plans/old/s/spec.md', '# spec\n');
  assert.equal(stageOf('old', 's').state.plant, 'done');
  assert.equal(stageOf('old', 's').now, 'Tickets');
});

test('Plan: a feature with no plan file is in Plan; Tickets: no tickets or tasks yet', () => {
  fs.mkdirSync(path.join(vault, 'Plans/nogit/empty'), { recursive: true });
  assert.equal(stageOf('nogit', 'empty').now, 'Plan');
  feature('nogit', 'c', {});
  assert.equal(stageOf('nogit', 'c').now, 'Tickets');
  feature('nogit', 'c', { tickets: ['todo'] });
  assert.equal(stageOf('nogit', 'c').now, 'Build and review');
});

test('Build and review: every ticket done and the last round has no open comment', () => {
  feature('nogit', 'd', { tickets: ['done', 'todo'], rounds: [CLEAN] });
  assert.equal(stageOf('nogit', 'd').now, 'Build and review');
  feature('nogit', 'd', { tickets: ['done', 'done'] }); // no round yet
  assert.equal(stageOf('nogit', 'd').now, 'Build and review');
  feature('nogit', 'd', { tickets: ['done'], rounds: [['- [ ] open one']] });
  assert.equal(stageOf('nogit', 'd').now, 'Build and review');
  feature('nogit', 'd', { tickets: ['done'], rounds: [['- [x] fixed'], ['- [ ] doing', '  - blocked: why']] }); // blocked is open
  assert.equal(stageOf('nogit', 'd').now, 'Build and review');
  feature('nogit', 'd', { tickets: ['done'], rounds: [['- [ ] open one'], CLEAN] }); // Earlier findings stay open.
  assert.equal(stageOf('nogit', 'd').now, 'Build and review');
  feature('nogit', 'd', { tickets: ['done'], rounds: [['- [-] dropped one']] });
  assert.equal(stageOf('nogit', 'd').state.build, 'done');
  feature('nogit', 'd', { tickets: ['done'], rounds: [[]] }); // a round with no comment
  assert.equal(stageOf('nogit', 'd').state.build, 'done');
});

test('Build and review in a repo with a remote needs a PR line and an approved PR; the PR is asked in the background, once', async () => {
  makeRepo('rem', { remote: true });
  const url = 'https://github.com/x/y/pull/7';
  feature('rem', 'p', { worktree: true, tickets: ['done'], rounds: [CLEAN] });
  assert.equal(stageOf('rem', 'p').now, 'Build and review'); // no PR line
  assert.equal(calls(), 0);

  feature('rem', 'p', { head: `**PR:** ${url}\n\n`, worktree: true, tickets: ['done'], rounds: [CLEAN] });
  setPr(url, 'OPEN', 'REVIEW_REQUIRED');
  const first = stageOf('rem', 'p'); // the page load answers at once, from what the cache knows
  assert.equal(first.now, 'Build and review');
  await settle();
  for (let i = 0; i < 5; i++) stageOf('rem', 'p');
  assert.equal(calls(), 1, 'five more page loads ask nothing');
  assert.equal(stageOf('rem', 'p').now, 'Build and review'); // asked: not approved

  setPr(url, 'OPEN', 'APPROVED');
  process.env.LYNCEUS_PR_TTL_MS = '1';
  await new Promise((r) => setTimeout(r, 5));
  stageOf('rem', 'p');
  await settle();
  assert.equal(calls(), 2, 'after the cache time it asks again');
  assert.equal(stageOf('rem', 'p').now, 'Deliver'); // approved, not merged
});

test('Deliver in a repo with a remote: the PR is merged; the answer survives a restart and a failed ask', async () => {
  makeRepo('rem', { remote: true });
  const url = 'https://github.com/x/y/pull/8';
  feature('rem', 'm', { head: `**PR:** ${url}\n\n`, worktree: true, tickets: ['done'], rounds: [CLEAN] });
  setPr(url, 'MERGED');
  assert.equal((await askedAndAnswered('rem', 'm')).now, 'Monitor');
  assert.equal(calls(), 1);

  forget(); // a restart: the file data/pr.json holds the answer
  assert.equal(stageOf('rem', 'm').now, 'Monitor');
  assert.equal(calls(), 1, 'no new ask within the cache time');

  // An unknown PR: gh fails, the stage does not move, nothing throws.
  const bad = 'https://github.com/x/y/pull/99';
  feature('rem', 'n', { head: `**PR:** ${bad}\n\n`, worktree: true, tickets: ['done'], rounds: [CLEAN] });
  assert.equal((await askedAndAnswered('rem', 'n')).now, 'Build and review');
  // A PR line with no URL is never approved.
  feature('rem', 'o', { head: '**PR:** to open\n\n', worktree: true, tickets: ['done'], rounds: [CLEAN] });
  assert.equal(stageOf('rem', 'o').now, 'Build and review');
});

test('a closed feature asks gh nothing', async () => {
  makeRepo('rem', { remote: true });
  feature('rem', 'k', { head: '**PR:** https://github.com/x/y/pull/5\n**Closed:** 2026-12-01\n\n', worktree: true, tickets: ['done'], rounds: [CLEAN] });
  stageOf('rem', 'k');
  await settle();
  assert.equal(calls(), 0);
});

test('a closed feature in a repo with a remote reaches Done without asking gh', async () => {
  makeRepo('rem', { remote: true });
  const url = 'https://github.com/x/y/pull/6';
  feature('rem', 'cl', { head: `**PR:** ${url}\n**Monitored:** 2026-12-08 ok fine\n**Closed:** 2026-12-09\n\n`, worktree: true, tickets: ['done'], rounds: [CLEAN] });
  setPr(url, 'MERGED');
  const s = stageOf('rem', 'cl');
  await settle();
  assert.equal(calls(), 0);
  assert.equal(s.now, 'Done');
  assert.equal(s.f.finished, true);
});

test('Build and review: open tickets open the Work tab and offer no review session; all done opens the Review tab and offers it', () => {
  makeRepo('nogit2');
  fs.rmSync(path.join(projects, 'nogit2'), { recursive: true, force: true }); // no git folder: Plant and Deliver hold
  feature('nogit2', 'b', { tickets: ['done', 'doing'], rounds: [CLEAN] });
  const open = stageOf('nogit2', 'b').f.stages.find((x) => x.id === 'build');
  assert.equal(open.state, 'current');
  assert.equal(open.tab, 'work');
  assert.equal(open.view, 'open');
  assert.equal(open.start, null);
  assert.equal(open.startLabel, null);

  feature('nogit2', 'b', { tickets: ['done', 'done'], rounds: [['- [ ] open comment']] });
  const built = stageOf('nogit2', 'b').f.stages.find((x) => x.id === 'build');
  assert.equal(built.state, 'current'); // a comment is still open
  assert.equal(built.tab, 'review');
  assert.equal(built.start, 'review');
  assert.equal(built.startLabel, 'Start a review session');
  assert.deepEqual(built.files, ['Plans/nogit2/b/reviews/round-1.md']);
});

test('Deliver in a local repo: the feature branch is an ancestor of the main checkout branch', () => {
  makeRepo('loc');
  git('loc', 'branch', 'me-l'); // as `git worktree add -b` does: a reflog that says "Created from"
  fs.writeFileSync(path.join(projects, 'loc', '.git', 'logs', 'refs', 'heads', 'me-l'), `${'0'.repeat(40)} ${git('loc', 'rev-parse', 'me-l')} t <t@t> 1 +0000\tbranch: Created from HEAD\n`);
  feature('loc', 'l', { worktree: true, tickets: ['done'], rounds: [CLEAN] });
  assert.equal(stageOf('loc', 'l').now, 'Deliver'); // no work of its own: not delivered, though "in" main

  git('loc', 'checkout', '-q', 'me-l');
  commit('loc', 'work.txt');
  git('loc', 'checkout', '-q', 'main');
  forget();
  assert.equal(stageOf('loc', 'l').now, 'Deliver'); // not merged

  git('loc', 'merge', '-q', '--no-edit', 'me-l');
  forget();
  assert.equal(stageOf('loc', 'l').now, 'Monitor');

  git('loc', 'checkout', '-q', 'me-l'); // the main checkout stands on the feature branch
  forget();
  assert.equal(stageOf('loc', 'l').now, 'Deliver');
});

test('no Worktrees line: a repo with a remote still needs its PR (approved, then merged)', async () => {
  makeRepo('rem', { remote: true });
  const url = 'https://github.com/x/y/pull/21';
  feature('rem', 'nw', { tickets: ['done'], rounds: [CLEAN] });
  assert.equal(stageOf('rem', 'nw').now, 'Build and review', 'no PR line: not past review');

  feature('rem', 'nw', { head: `**PR:** ${url}\n\n`, tickets: ['done'], rounds: [CLEAN] });
  setPr(url, 'OPEN', 'APPROVED');
  assert.equal((await askedAndAnswered('rem', 'nw')).now, 'Deliver');
  setPr(url, 'MERGED');
  process.env.LYNCEUS_PR_TTL_MS = '1';
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await askedAndAnswered('rem', 'nw')).now, 'Monitor');
});

test('no Worktrees line: a local repo needs its branch feat-<slug> merged; a worktree removed after delivery stays Done', () => {
  makeRepo('loc');
  git('loc', 'branch', 'feat-nl');
  fs.writeFileSync(path.join(projects, 'loc', '.git', 'logs', 'refs', 'heads', 'feat-nl'), `${'0'.repeat(40)} ${git('loc', 'rev-parse', 'feat-nl')} t <t@t> 1 +0000\tbranch: Created from HEAD\n`);
  const base = { tickets: ['done'], rounds: [CLEAN] };
  feature('loc', 'nl', base);
  assert.equal(stageOf('loc', 'nl').now, 'Deliver', 'a branch with no work of its own is not delivered');

  git('loc', 'checkout', '-q', 'feat-nl');
  commit('loc', 'work.txt');
  git('loc', 'checkout', '-q', 'main');
  forget();
  assert.equal(stageOf('loc', 'nl').now, 'Deliver', 'not merged');

  git('loc', 'merge', '-q', '--no-edit', 'feat-nl');
  forget();
  assert.equal(stageOf('loc', 'nl').now, 'Monitor');

  // No branch at all (an old feature that worked in main): Deliver waits for a **Stage:** line, but a monitored or closed one is not sent back.
  feature('loc', 'old', base);
  assert.equal(stageOf('loc', 'old').now, 'Deliver');
  feature('loc', 'old', { ...base, head: '**Monitored:** 2026-12-08 ok fine\n\n' });
  assert.equal(stageOf('loc', 'old').now, 'Done');
});

test('Deliver caches the git answer for a short time', () => {
  makeRepo('loc');
  git('loc', 'branch', 'me-q');
  feature('loc', 'q', { worktree: true, tickets: ['done'], rounds: [CLEAN] });
  git('loc', 'checkout', '-q', 'me-q');
  commit('loc', 'w.txt');
  git('loc', 'checkout', '-q', 'main');
  assert.equal(stageOf('loc', 'q').now, 'Deliver');
  git('loc', 'merge', '-q', '--no-edit', 'me-q');
  assert.equal(stageOf('loc', 'q').now, 'Deliver', 'still the old answer, not asked again at once');
  forget();
  assert.equal(stageOf('loc', 'q').now, 'Monitor');
});

test('Monitor: a **Monitored:** line with a date and ok; the last line wins', () => {
  const base = { tickets: ['done'], rounds: [CLEAN] };
  feature('nogit', 'e', base);
  assert.equal(stageOf('nogit', 'e').now, 'Monitor');
  feature('nogit', 'e', { ...base, head: '**Monitored:** 2026-12-08 failed the run did not start\n\n' });
  assert.equal(stageOf('nogit', 'e').now, 'Monitor');
  feature('nogit', 'e', { ...base, head: '**Monitored:** 2026-12-08 ok first run passed\n\n' });
  assert.equal(stageOf('nogit', 'e').now, 'Done');
  feature('nogit', 'e', { ...base, head: '**Monitored:** 2026-12-08 ok first run passed\n**Monitored:** 2026-12-09 failed again\n\n' });
  assert.equal(stageOf('nogit', 'e').now, 'Monitor');
  feature('nogit', 'e', { ...base, head: '**Monitored:** ok\n\n' }); // no date
  assert.equal(stageOf('nogit', 'e').now, 'Monitor');
});

test('Done: a **Closed:** line', () => {
  const base = { tickets: ['done'], rounds: [CLEAN] };
  feature('nogit', 'g', { ...base, head: '**Monitored:** 2026-12-08 ok fine\n\n' });
  assert.equal(stageOf('nogit', 'g').state.done, 'current');
  feature('nogit', 'g', { ...base, head: '**Monitored:** 2026-12-08 ok fine\n**Closed:** 2026-12-09\n\n' });
  const s = stageOf('nogit', 'g');
  assert.equal(s.state.done, 'done');
  assert.equal(s.f.finished, true);
});

test('a **Stage:** line still wins, also by an old word; Monitor moves on by itself on an ok line', () => {
  const all = { tickets: ['done'], rounds: [CLEAN] };
  feature('nogit', 'h', { ...all, head: '**Stage:** Plan\n\n' });
  let s = stageOf('nogit', 'h');
  assert.equal(s.now, 'Plan');
  assert.equal(s.f.source, 'note');
  feature('nogit', 'h', { ...all, head: '**Stage:** Review\n\n' });
  assert.equal(stageOf('nogit', 'h').now, 'Build and review');
  feature('nogit', 'h', { ...all, head: '**Stage:** Plant\n\n' });
  assert.equal(stageOf('nogit', 'h').now, 'Plant');
  feature('nogit', 'h', { ...all, head: '**Stage:** Monitor\n\n' });
  assert.equal(stageOf('nogit', 'h').now, 'Monitor');
  feature('nogit', 'h', { ...all, head: '**Stage:** Monitor\n**Monitored:** 2026-12-08 ok fine\n\n' });
  s = stageOf('nogit', 'h');
  assert.equal(s.now, 'Done');
  assert.deepEqual(s.f.moved, { from: 'Monitor', to: 'Done' });
  // A Stage line asks neither gh nor git: Deliver is not computed.
  feature('rem2', 'i', { head: '**Stage:** Build\n**PR:** https://github.com/x/y/pull/3\n\n' });
  stageOf('rem2', 'i');
  assert.equal(calls(), 0);
});

// ---- a feature note marked by `**Kind:** feature`, with no Stage line ----------------

const loose = (repo, slug, text) => put(`Plans/${repo}/${slug}.md`, text);
const looseStage = (repo, slug) => { const f = scanVault().features.find((x) => x.key === `${repo}/${slug}`); return f && { f, now: f.current }; };

test('a new feature (Kind line, no Stage line): Plant, then Plan, then Tickets by an Approach line, a decision or a spec file', () => {
  makeRepo('kapp');
  const head = '# Fresh\n\n**Kind:** feature\n\n**Now:** x\n\n';
  loose('kapp', 'fresh', `${head}## Decisions\n\n## Open questions\n\n## Tasks\n\n`);
  const s = looseStage('kapp', 'fresh');
  assert.equal(s.f.kind, 'feature');
  assert.equal(s.f.source, 'files');
  assert.equal(s.now, 'Plant');
  const wt = `\n## Worktrees\n\n- kapp: ${path.join(projects, 'kapp-fresh')} — branch me-fresh\n`;
  loose('kapp', 'fresh', `${head}## Decisions\n\n## Open questions\n\n## Tasks\n${wt}`);
  assert.equal(looseStage('kapp', 'fresh').now, 'Plan');
  loose('kapp', 'fresh', `${head.replace('**Now:**', '**Approach:** \n\n**Now:**')}## Tasks\n${wt}`);
  assert.equal(looseStage('kapp', 'fresh').now, 'Plan');
  loose('kapp', 'fresh', `${head.replace('**Now:**', '**Approach:** split it in two\n\n**Now:**')}## Tasks\n${wt}`);
  assert.equal(looseStage('kapp', 'fresh').now, 'Tickets');
  loose('kapp', 'fresh', `${head}## Decisions\n\n- 2026-12-09 use X — why: simple\n\n## Tasks\n${wt}`);
  assert.equal(looseStage('kapp', 'fresh').now, 'Tickets');
  loose('kapp', 'fresh', `${head}## Tasks\n${wt}`);
  put('Plans/kapp/fresh/spec.md', '# Spec\n');
  assert.equal(looseStage('kapp', 'fresh').now, 'Tickets');
  // a review round alone is not a plan
  fs.rmSync(path.join(vault, 'Plans/kapp/fresh'), { recursive: true });
  put('Plans/kapp/fresh/reviews/round-1.md', '# Review round 1\n**Review:** No findings\n');
  assert.equal(looseStage('kapp', 'fresh').now, 'Plan');
});

test('a loose note with a Stage line is a feature; with neither line it is a doc', () => {
  loose('nogit', 'old', '# Old\n\n**Stage:** Build\n');
  loose('nogit', 'bare', '# Bare\n');
  loose('nogit', 'kind', '# Kind\n\n**Kind:** feature\n');
  const kinds = Object.fromEntries(scanVault().features.map((f) => [f.key, f.kind]));
  assert.equal(kinds['nogit/old'], 'feature');
  assert.equal(kinds['nogit/bare'], 'doc');
  assert.equal(kinds['nogit/kind'], 'feature');
});

test('a folder feature whose home is spec.md still has a plan; a loose doc note keeps the old Plan rule', () => {
  put('Plans/nogit/sp/spec.md', '# Spec\n');
  assert.equal(stageOf('nogit', 'sp').state.plan, 'done');
  // No Stage line, no Kind line, no project.md, no folder: kind `doc`. A feature with only this would be in Plan.
  loose('nogit', 'plainnote', '# Plain note\n');
  const d = scanVault().features.find((x) => x.key === 'nogit/plainnote');
  assert.equal(d.kind, 'doc');
  assert.equal(d.stages.find((x) => x.id === 'plan').state, 'done');
});

test('a tickets round is no code review: Build and review needs a code round; no "Open PR" from a tickets round', () => {
  const ticketsRound = (n, lines) => put(`Plans/nogit/tr/reviews/round-${n}.md`, `# Review round ${n}\n\n**Round:** ${n}\n**Kind:** tickets\n\n## Comments\n\n${lines}\n`);
  feature('nogit', 'tr', { tickets: ['done'] });
  ticketsRound(1, '- [x] fixed ✅ 2026-12-01');
  assert.equal(stageOf('nogit', 'tr').state.build, 'current', 'a clean tickets round alone does not hold it');
  assert.equal(prStepOf(stageOf('nogit', 'tr').f).clean, false);
  put('Plans/nogit/tr/reviews/round-2.md', '# Review round 2\n\n**Round:** 2\n\n## Comments\n\n- [x] fixed ✅ 2026-12-01\n');
  assert.equal(stageOf('nogit', 'tr').state.build, 'done', 'a clean code round holds it');
  assert.equal(prStepOf(stageOf('nogit', 'tr').f).clean, true);
  ticketsRound(3, '- [ ] open tickets comment');
  assert.equal(stageOf('nogit', 'tr').state.build, 'done', 'a later tickets round, even open, does not undo the code review');
  assert.equal(prStepOf(stageOf('nogit', 'tr').f).clean, true);
});

const five = [
  { id: 'scope', label: 'Outline', done: 'hasTickets', next: ['ship'] },
  { id: 'audit', label: 'Code check', done: 'reviewed', aliases: ['Inspect'], view: 'all' },
  { id: 'ship', label: 'Publish', done: 'delivered' },
  { id: 'soak', label: 'Observe', done: 'monitored', auto: true },
  { id: 'archive', label: 'Complete', done: 'closed', final: true },
];
const workflows = (entries) => fs.writeFileSync(process.env.LYNCEUS_CONFIG_LOCAL, JSON.stringify({ workflows: entries }));

test('one scan resolves five custom stages and the unchanged seven built-in stages independently', () => {
  workflows({ custom: five });
  for (const repo of ['custom', 'plain']) feature(repo, 'x', { tickets: ['todo'] });
  const [custom, plain] = scanVault().features;
  assert.equal(custom.workflowSource, 'repo');
  assert.equal(custom.source, 'files');
  assert.equal(custom.current, 'Code check');
  assert.deepEqual(custom.stages.map(({ id, label, done }) => ({ id, label, done })),
    five.map(({ id, label, done }) => ({ id, label, done })));
  assert.equal(custom.stages[1].view, 'all');
  assert.deepEqual(custom.stages[0].next, ['ship']);
  assert.equal(plain.workflowSource, 'builtin');
  assert.equal(plain.source, 'files');
  assert.equal(plain.current, 'Build and review');
  assert.equal(plain.stages[3].view, 'open');
  assert.deepEqual(plain.stages.map(s => [s.id, s.done, s.rule]), workflow().stages.map(s => [s.id, s.done, FACTS[s.done]]));
});

test('a stale pin reports the original word and accepted labels, while ids, labels and aliases pin the stage', () => {
  workflows({ custom: five });
  const pin = (word) => {
    feature('custom', 'x', { head: `**Stage:** ${word}\n` });
    return stageOf('custom', 'x').f;
  };
  const stale = pin('Build and review');
  assert.equal(stale.current, 'Outline');
  assert.equal(stale.source, 'files');
  assert.deepEqual(stale.stalePin, { word: 'Build and review', labels: five.map(s => s.label) });
  assert.equal(stale.moved, null);
  for (const word of ['audit', 'Code check', 'INSPECT']) {
    const f = pin(word);
    assert.equal(f.current, 'Code check');
    assert.equal(f.source, 'note');
    assert.equal(f.stalePin, null);
  }
});

test('an invalid entry retains errors on the default workflow and cannot auto-advance a pin', () => {
  workflows({ broken: [], default: five });
  feature('broken', 'x');
  const fallback = stageOf('broken', 'x').f;
  assert.equal(fallback.workflowSource, 'default');
  assert.equal(fallback.current, 'Outline');
  assert.ok(fallback.workflowErrors.includes('the workflow has no stages'));
  feature('broken', 'x', { tickets: ['done'], rounds: [CLEAN], head: '**Stage:** Observe\n**Monitored:** 2026-12-26 ok tested\n' });
  assert.equal(stageOf('broken', 'x').f.moved, null);
  workflows({ default: five });
  assert.deepEqual(stageOf('broken', 'x').f.moved, { from: 'Observe', to: 'Complete' });
});

test('cold profile and reserved name notices alone do not block built-in auto moves', () => {
  feature('default', 'x', { head: '**Stage:** Monitor\n**Monitored:** 2026-12-26 ok tested\n' });
  profileOf(path.join(projects, 'default'));
  const f = stageOf('default', 'x').f;
  assert.equal(f.workflowSource, 'builtin');
  assert.equal(f.workflowErrors.length, 2);
  assert.deepEqual(f.moved, { from: 'Monitor', to: 'Done' });
});

test('direct release proof and monitoring follow renamed pins and their rule text stays local to the feature', () => {
  workflows({ custom: five });
  makeRepo('custom');
  fs.writeFileSync(path.join(projects, 'custom/package.json'), '{"version":"1.2.3"}');
  git('custom', 'add', 'package.json');
  git('custom', 'commit', '-qm', 'version');
  git('custom', 'tag', 'v1.2.3');
  const sha = git('custom', 'rev-parse', 'HEAD');
  const facts = { ...FACTS };
  const base = { tickets: ['done'], rounds: [CLEAN] };
  const head = `**Delivery:** direct v1.2.3 ${sha}\n**Monitoring:** github-stable x/y\n`;
  feature('custom', 'a', { ...base, head: head + '**Stage:** Complete\n' });
  feature('custom', 'b', { ...base, head: head + '**Stage:** Observe\n' });
  feature('plain', 'c', base);
  const [final, monitor, plain] = scanVault().features;
  for (const f of [final, monitor]) {
    assert.equal(f.current, 'Observe');
    assert.equal(f.release.commit, sha);
    assert.equal(f.stages[1].rule, 'work is complete and the last code review has no open comments');
    assert.equal(f.stages[2].rule, `Git confirms direct release v1.2.3 at ${sha} on main`);
    assert.equal(f.stages[3].rule, 'Start stable at v1.2.3');
  }
  assert.deepEqual(FACTS, facts);
  for (const s of plain.stages) assert.equal(s.rule, facts[s.done]);

  feature('custom', 'a', { ...base, head: '**Delivery:** direct invalid\n' });
  const unverified = stageOf('custom', 'a').f;
  assert.equal(unverified.current, 'Publish');
  assert.equal(unverified.unverified, true);
  makeRepo('remote', { remote: true });
  workflows({ remote: five });
  feature('remote', 'x', { ...base, head: '**Delivery:** direct invalid\n' });
  const review = stageOf('remote', 'x').f;
  assert.equal(review.current, 'Code check');
  assert.equal(review.unverified, true);
});

test('a configured final pin distinguishes approval, merge and successful monitoring', async () => {
  workflows({ remote: five });
  makeRepo('remote', { remote: true });
  const pr = 'https://github.com/x/y/pull/201';
  const base = { tickets: ['done'], rounds: [CLEAN], head: `**Stage:** Complete\n**PR:** ${pr}\n` };
  feature('remote', 'work', base);
  setPr(pr, 'OPEN', 'APPROVED');
  assert.equal((await askedAndAnswered('remote', 'work')).now, 'Publish');
  const merged = 'https://github.com/x/y/pull/202';
  setPr(merged, 'MERGED');
  const head = base.head.replace(pr, merged);
  feature('remote', 'work', { ...base, head });
  assert.equal((await askedAndAnswered('remote', 'work')).now, 'Observe');
  feature('remote', 'work', { ...base, head: head + '**Monitored:** 2026-12-26 ok verified\n' });
  assert.equal(stageOf('remote', 'work').f.finished, true);
  feature('remote', 'work', { ...base, head: head + '**Monitored:** 2026-12-26 failed\n' });
  assert.equal(stageOf('remote', 'work').f.finished, false);
});

test('pinned direct releases recheck the tag, and a missing monitor cannot bypass a stable policy', () => {
  workflows({ local: five });
  makeRepo('local');
  fs.writeFileSync(path.join(projects, 'local/package.json'), '{"version":"1.0.0"}');
  git('local', 'add', 'package.json');
  git('local', 'commit', '-qm', 'version');
  git('local', 'tag', 'v1.0.0');
  const head = `**Stage:** Complete\n**Delivery:** direct v1.0.0 ${git('local', 'rev-parse', 'HEAD')}\n**Monitored:** 2026-12-26 ok\n`;
  const base = { tickets: ['done'], rounds: [CLEAN], head };
  feature('local', 'work', base);
  assert.equal(stageOf('local', 'work').f.finished, true);
  workflows({ local: five.filter(s => s.done !== 'monitored') });
  feature('local', 'work', { ...base, head: head + '**Monitoring:** github-stable x/y\n' });
  const f = stageOf('local', 'work').f;
  assert.equal(f.finished, false);
  assert.match(f.workflowBlock, /stable monitoring/);
  workflows({ local: five });
  feature('local', 'work', base);
  git('local', 'tag', '-d', 'v1.0.0');
  const lost = stageOf('local', 'work').f;
  assert.equal(lost.finished, false);
  assert.equal(lost.current, 'Publish');
});
