import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

// The ticket review step: "Review tickets ›" on the Work tab opens the start form with `prompts.ticketReview`. A round file
// with `**Kind:** tickets` is read as kind `tickets`; its fix prompts say the fix is a change to notes, not code.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-ticket-review-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const profiles = path.join(root, 'profiles');
fs.mkdirSync(path.join(vault, 'Workflow'), { recursive: true });
fs.mkdirSync(profiles, { recursive: true });
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
fs.writeFileSync(path.join(vault, 'Workflow/README.md'), '# Workflow\n');
Object.assign(process.env, {
  HOME: root, LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-09', LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: profiles,
  LYNCEUS_CLAUDE: path.join(here, 'stub-claude.mjs'), STUB_STATE: path.join(root, 'state.json'),
});
const { feature, fixItems, fixRounds, startSession, TICKETS_RULE, TREE_RULE, fillTpl } = await import('../src/model.mjs');
const { profileNow } = await import('../src/profile.mjs');
const { workflow } = await import('../src/config.mjs');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
after(() => fs.rmSync(root, { recursive: true, force: true }));

const dir = path.join(projects, 'app');
const tree = path.join(projects, 'app-feat');
fs.mkdirSync(dir, { recursive: true });
git(dir, 'init', '-q', '-b', 'main');
git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
git(dir, 'worktree', 'add', '-q', '-b', 'me-feat', tree);
fs.writeFileSync(path.join(profiles, 'app.json'), JSON.stringify({ config: { git: { base: 'main' } } }));
await profileNow(dir);
await profileNow(tree);

const home = (extra = '') => put('Plans/app/feat.md', `# Feat\n\n**Repo:** app\n${extra}\n## Tasks\n\n## Worktrees\n\n- app: ${tree} — branch me-feat\n`);
const ticket = (n, status) => put(`Plans/app/feat/issues/0${n}-t.md`, `# 0${n} — Ticket ${n}\n\n**Status:** ${status}\n\n## Done when\n\n- [ ] it works\n`);
const tr = () => feature('app/feat', { visit: false }).ticketReview;
const ROUND1 = '# Review round 1 — tickets of Feat\n\n**Round:** 1\n**Date:** 2026-12-09\n**Kind:** tickets\n**Repo:** app\n\n## Comments\n\n- [ ] blocker: 01-t.md: bad grain. Change: fix\n';

test('shows for a feature with an open ticket and a folder; primary while nothing is started and no review exists', () => {
  home();
  ticket(1, 'ready-for-agent');
  ticket(2, 'todo');
  const t = tr();
  assert.equal(t.open, true);
  assert.equal(t.primary, true);
  assert.equal(t.item, 'review tickets');
  assert.deepEqual(Object.keys(t.rules), [tree]);
});

test('the prompt: standard lines, key, folders, round file, Kind line, the two reviewers, the blocker status', () => {
  const { prompt } = tr();
  assert.match(prompt, /Workflow\/README\.md/);
  assert.ok(prompt.includes(`Follow this repo's rules: its CLAUDE.md / AGENTS.md and its profile ${path.join(profiles, 'app.json')}.`), prompt);
  assert.ok(prompt.includes("This folder is already this feature's git worktree"), prompt);
  assert.doesNotMatch(prompt, /\{\w+\}/, 'every placeholder is filled');
  assert.doesNotMatch(prompt, /^- *$/m);
  assert.match(prompt, /Review the tickets of "Feat" before the build\. Change no code\./);
  assert.match(prompt, /npm run -s tickets -- app\/feat/);
  assert.ok(prompt.includes(`one new file in ${vault}/Plans/app/feat/reviews, named round-N.md`), prompt);
  assert.match(prompt, /\(it is 1 now\)/);
  assert.match(prompt, /\*\*Kind:\*\* tickets/);
  assert.match(prompt, /# Review round N — tickets of Feat/);
  assert.match(prompt, /Run two reviewers as subagents, at the same time/);
  assert.match(prompt, /F13 in .*02 Task format\.md and W8 in .*04 Flows\.md/);
  assert.match(prompt, /`needs-human \(ticket review round N\)`/);
  assert.match(prompt, /whose `\*\*Status:\*\*` is `ready-for-agent`/);
  assert.match(prompt, /any other status keeps it/);
  assert.match(prompt, /A `missing:` line or a `Cannot start` line is a finding\. `starts when …` and `waits: …` lines are normal/);
  assert.match(prompt, /one sentence that says so/);
});

test('plain button once a ticket is started or a tickets round exists', () => {
  ticket(1, 'in-progress');
  assert.deepEqual([tr().open, tr().primary], [true, false], 'a ticket is started');
  ticket(1, 'ready-for-agent');
  assert.equal(tr().primary, true);
  put('Plans/app/feat/reviews/round-1.md', ROUND1);
  assert.deepEqual([tr().open, tr().primary], [true, false], 'a tickets round exists');
  fs.rmSync(path.join(vault, 'Plans/app/feat/reviews'), { recursive: true });
  assert.equal(tr().primary, true);
});

test('hidden: closed feature, no open ticket, no folder to run in, not a feature', () => {
  home('**Closed:** 2026-12-08\n');
  assert.equal(tr().open, false);
  home();
  ticket(1, 'done');
  ticket(2, 'cancelled');
  assert.equal(tr().open, false, 'every ticket is done or cancelled');
  assert.equal(tr().why, null);
  ticket(2, 'todo');
  fs.renameSync(tree, `${tree}-away`);
  const t = tr();
  assert.equal(t.open, false);
  assert.match(t.why, /not there/);
  fs.renameSync(`${tree}-away`, tree);
  put('Plans/app/doc.md', '# A plan file\n\n**Repo:** app\n');
  assert.equal(feature('app/doc', { visit: false })?.ticketReview ?? null, null, 'a plan file is not a feature');
});

test('the start form starts only in the feature worktree', async () => {
  const dry = { key: 'app/feat', cwd: tree, name: 'x', item: 'review tickets', prompt: tr().prompt, kind: 'ticketReview', dryRun: true };
  const out = await startSession(dry);
  assert.equal(out.dryRun, true);
  assert.equal(out.cwd, tree);
  await assert.rejects(startSession({ ...dry, cwd: dir }), /works in its worktree/);
});

test('a second open session of the item is refused', async () => {
  const body = { key: 'app/feat', cwd: tree, name: 'review tickets', item: 'review tickets', prompt: tr().prompt, kind: 'ticketReview' };
  await startSession(body);
  await assert.rejects(startSession({ ...body, name: 'again' }), /already open/);
});

test('the parser reads **Kind:** tickets; no line = a code round', () => {
  put('Plans/app/feat/reviews/round-1.md', ROUND1);
  put('Plans/app/feat/reviews/round-2.md', '# Review round 2 — Feat\n\n**Round:** 2\n**Date:** 2026-12-09\n**Repo:** app\n\n## Comments\n\n- [ ] fix the bug\n');
  const rounds = feature('app/feat', { visit: false }).review.rounds;
  assert.equal(rounds.find((r) => r.n === 1).kind, 'tickets');
  assert.equal(rounds.find((r) => r.n === 2).kind, 'code');
  assert.equal(tr().primary, false);
});

test('fix prompts: a tickets round says notes only, no commit, no push; a code round has no such bullet', () => {
  const prompts = (n) => [fixItems('app/feat').items.find((i) => i.round === n).prompt, fixRounds('app/feat').items.find((i) => i.round === n && i.kind === 'batch').prompt];
  for (const p of prompts(1)) {
    assert.ok(p.includes(TICKETS_RULE.replace('round N)', 'round 1)')), p);
    assert.match(p, /Make no code change, no commit and no push in the repo/);
    assert.match(p, /only on a ticket whose status is exactly `needs-human \(ticket review round 1\)`, and only when no open `blocker:` line of this round is left for that ticket/);
    assert.doesNotMatch(p, /commit your work on a branch|One commit per comment/);
    assert.doesNotMatch(p, /\{\w+\}/);
  }
  for (const p of prompts(2)) {
    assert.doesNotMatch(p, /ticket and spec files/);
    assert.doesNotMatch(p, /^- *$/m, 'no empty bullet');
    assert.match(p, /Do not push\./);
  }
  assert.match(workflow().prompts.fix, /\{ticketsRule\}/);
  assert.match(workflow().prompts.fix, /\{commitRule\}/);
  assert.match(workflow().prompts.fixAll, /\{ticketsRule\}/);
});

test('a code round: both fix prompts are consistent with main plus the MCP rule and scoped validation guidance', (t) => {
  // A CI checkout has no local `main` (a pull request is a detached merge commit): `origin/main` if it is there, else no check.
  const repoDir = path.resolve(here, '..');
  const ref = ['main', 'origin/main'].find((r) => spawnSync('git', ['rev-parse', '--verify', '--quiet', `${r}:workflow.json`], { cwd: repoDir }).status === 0);
  if (!ref) return t.skip('no main branch in this checkout');
  // Before the rename is merged, main still says the old name in that line (built from parts: the leak test).
  const oldName = ['agent', 'ui'].join('-');
  const main = JSON.parse(execFileSync('git', ['show', `${ref}:workflow.json`], { cwd: repoDir, encoding: 'utf8' }).replaceAll(`The ${oldName} MCP`, 'The Lynceus MCP')).prompts;
  const vars = { profile: path.join(profiles, 'app.json'), worktree: TREE_RULE, vault, push: 'Do not push.', ticketsRule: '' };
  // Account for the two guide actions in the existing worker restriction until main includes them.
  const noAct = (tpl) => {
    const line = workflow().prompts.fix.match(/^- The Lynceus MCP tools that act .* are not for this session.*$/m)?.[0];
    assert.ok(line, 'the fix prompt has the MCP line');
    const evidence = workflow().prompts.fix.match(/\n\nValidation evidence: [^\n]+$/)?.[0];
    assert.match(evidence, /"check".*"revision".*full-suite/);
    if (!tpl.includes(evidence)) tpl += evidence;
    tpl = tpl.replace('`job`, `wait`', '`job`, `guide_setup`, `guide_retrospective`, `wait`');
    if (tpl.includes(line)) return tpl;
    return tpl.replace(/^(- Workflow rules: .*)$/m, `$1\n${line}`);
  };
  const commit = (name) => fillTpl(workflow().prompts[name], { push: vars.push });
  const item = (list, f) => list.items.find(f);
  const one = item(fixItems('app/feat'), (i) => i.round === 2).prompt;
  const all = item(fixRounds('app/feat'), (i) => i.round === 2 && i.kind === 'batch').prompt;
  const fill = (tpl, extra) => fillTpl(tpl, { ...vars, round: 2, feature: 'Feat', ...extra });
  const rel = (i) => `${vault}/${i.doc}`;
  const oneItem = item(fixItems('app/feat'), (i) => i.round === 2), allItem = item(fixRounds('app/feat'), (i) => i.round === 2 && i.kind === 'batch');
  assert.equal(one, fill(noAct(main.fix), { path: rel(oneItem), title: oneItem.label, commitRule: commit('fixCommit') }));
  const list = allItem.prompt.match(/Open comments:\n([\s\S]*?)\n\nRules/)[1];
  assert.equal(all, fill(noAct(main.fixAll), { path: rel(allItem), list, commitRule: commit('fixAllCommit') }));
});
