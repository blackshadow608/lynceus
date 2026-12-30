import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Every prompt points to Workflow/README.md; the prompts that work in a repo fill `{profile}` (the profile file, or
// "none: defaults") and, inside a feature worktree, `{worktree}`.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-prompts-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const profiles = path.join(root, 'profiles');
fs.mkdirSync(path.join(vault, 'Workflow'), { recursive: true });
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
fs.mkdirSync(profiles, { recursive: true });
fs.writeFileSync(path.join(vault, 'Workflow/README.md'), '# Workflow\n');
Object.assign(process.env, {
  HOME: root, LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-07', LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: profiles,
});
const { feature, featureItems, fixItems, fixRounds, looseItems, forPage, TREE_RULE } = await import('../src/model.mjs');
const { workflow } = await import('../src/config.mjs');
const { profileNow } = await import('../src/profile.mjs');
const { rulesView, pointsTo, sayNoActTools, NO_ACT_EXEMPT, PROMPT_PARTS } = await import('../src/rules.mjs');
const { swapProfile, swapRules, swapFolder, launchPrompt, fillPrompt } = await import('../public/swapbase.js');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
after(() => fs.rmSync(root, { recursive: true, force: true }));

// `app` has a profile and a feature worktree; `plain` has no profile and no worktree.
for (const name of ['app', 'plain']) {
  const dir = path.join(projects, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'c0');
}
const tree = path.join(projects, 'app-feat');
git(path.join(projects, 'app'), 'worktree', 'add', '-q', '-b', 'me-feat', tree);
const profileFile = path.join(profiles, 'app.json');
fs.writeFileSync(profileFile, JSON.stringify({ config: { git: { base: 'main' } } }));
await profileNow(path.join(projects, 'app'));
await profileNow(tree);
await profileNow(path.join(projects, 'plain'));

put('Plans/app/feat.md', `# Feat\n\n**Repo:** app\n\n## Worktrees\n\n- app: ${tree} — branch me-feat\n\n## Tasks\n\n- [ ] #ai [DEV] build the thing\n  - repo: app\n  - done when: it works\n- [ ] #ai [DEV] research the thing\n  - repo: app\n  - done when: it is known\n  - research: first\n- [ ] #me look at the thing myself\n  - done when: I looked\n`);
put('Plans/app/feat/issues/01-t.md', '# 01 — Ticket one\n\n**Status:** todo\n\n## Done when\n\n- [ ] it works\n');
put('Plans/app/feat/reviews/round-1.md', '# Review round 1 — Feat\n\n**Round:** 1\n**Date:** 2026-12-06\n**Repo:** app\n\n## Comments\n\n- [ ] fix the bug\n');
put('Tasks/Inbox.md', '# Inbox\n\n## Tasks\n\n- [ ] #ai loose chore\n  - repo: plain\n  - done when: done\n');

const README = /Workflow\/README\.md/;
const profileLine = (p) => `Follow this repo's rules: its CLAUDE.md / AGENTS.md and its profile ${p}.`;
const inTree = (prompt, p) => {
  assert.match(prompt, README);
  assert.ok(prompt.includes(profileLine(p)), prompt);
  assert.ok(prompt.includes(TREE_RULE), prompt);
  assert.doesNotMatch(prompt, /\{\w+\}/);
  assert.doesNotMatch(prompt, /^- *$/m, 'no empty bullet');
};

test('every prompt of workflow.json points to the rules, except the two merge rules that deliver takes in', () => {
  for (const [k, v] of Object.entries(workflow().prompts)) {
    if (PROMPT_PARTS.includes(k)) assert.doesNotMatch(v, /Workflow/, k);
    else assert.equal(pointsTo(v), true, `prompt ${k} does not point to Workflow/README.md`);
  }
  for (const k of ['guide', 'ticket', 'task', 'fix', 'fixAll', 'research', 'researched', 'review', 'plan', 'ticketReview']) assert.match(workflow().prompts[k], README, k);
});

test('the shared guide prompt takes only the guide, repository, folder and workflow pointer', () => {
  const { guide } = workflow().prompts;
  assert.match(guide, /\{vault\}\/Workflow\/README\.md/);
  assert.deepEqual([...guide.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort(), ['folder', 'guide', 'repo', 'vault']);
});

test('every prompt but plan and the parts says the Lynceus MCP tools that act are not for this session; plan names next, tickets and rule', () => {
  for (const [k, v] of Object.entries(workflow().prompts)) {
    if (NO_ACT_EXEMPT.includes(k)) {
      assert.equal(sayNoActTools(v), false, `${k} is exempt`);
      continue;
    }
    assert.equal(sayNoActTools(v), true, `prompt ${k} does not say the MCP tools that act are not for this session`);
    for (const t of ['do', 'feature_new', 'job', 'guide_setup', 'guide_retrospective', 'wait', 'queue_op', 'agent_reply', 'agent_stop']) assert.ok(v.includes(`\`${t}\``), `${k} does not name ${t}`);
  }
  const plan = workflow().prompts.plan;
  for (const t of ['next', 'tickets', 'rule']) assert.ok(plan.includes(`\`${t}\``), `plan does not name ${t}`);
  assert.ok(plan.includes('npm run -s tickets'), 'the npm script stays');
});

test('the filled prompts keep the line: the queue and the start forms send it', async () => {
  const items = featureItems('app/feat').items;
  for (const i of items) assert.equal(sayNoActTools(i.prompt), true, `${i.kind}: ${i.label}`);
  assert.equal(sayNoActTools(fixItems('app/feat').items[0].prompt), true);
  assert.equal(sayNoActTools(fixRounds('app/feat').items.find((i) => i.kind === 'batch').prompt), true);
  assert.equal(sayNoActTools(feature('app/feat', { visit: false }).ticketReview.prompt), true);
  const { stepsOf } = await import('../src/steps.mjs');
  const withPrompt = stepsOf(feature('app/feat', { visit: false })).filter((x) => typeof x.prompt === 'string');
  assert.ok(withPrompt.length >= 2, 'the step list has prompts to check');
  for (const e of withPrompt) assert.equal(sayNoActTools(e.prompt), true, `step ${e.step}`);
});

test('the Rules page says "N of N point" for the prompts', () => {
  const e = rulesView().entries.find((x) => x.name.startsWith('Lynceus session prompts'));
  const [, n, all] = e.name.match(/\((\d+) of (\d+) point\)/).map(Number);
  assert.equal(n, all);
  assert.equal(e.points, true);
});

test('ticket, task and research prompts in a feature worktree: README, the profile file, the worktree rule', () => {
  const items = featureItems('app/feat').items;
  const ticket = items.find((i) => i.kind === 'ticket');
  inTree(ticket.prompt, profileFile);
  assert.match(ticket.prompt, /Build progress goes into the ticket file/);
  inTree(items.find((i) => /build the thing/.test(i.label)).prompt, profileFile);
  const research = items.find((i) => /research the thing/.test(i.label));
  assert.equal(research.phase, 'research');
  inTree(research.prompt, profileFile);
});

test('fix prompts (one comment, and the whole round) in a feature worktree', () => {
  inTree(fixItems('app/feat').items[0].prompt, profileFile);
  inTree(fixRounds('app/feat').items.find((i) => i.kind === 'batch').prompt, profileFile);
});

test('the ticket review prompt (a repo prompt) names the profile and the worktree rule, and gets them per folder', () => {
  const t = feature('app/feat', { visit: false }).ticketReview;
  assert.equal(t.open, true);
  inTree(t.prompt, profileFile);
  assert.deepEqual(t.rules[tree], { profile: profileFile, worktree: TREE_RULE });
  assert.match(workflow().prompts.ticketReview, /its profile \{profile\}/);
  assert.match(workflow().prompts.ticketReview, /\{worktree\}/);
  const tpl = workflow().prompts.ticketReview, none = { profile: 'none: defaults', worktree: '' };
  const vars = { title: 'T', key: 'a/b', path: '/p', folder: '/f', reviewsDir: '/r', round: 2, vault };
  assert.equal(swapRules(fillPrompt(tpl, { ...vars, ...t.rules[tree] }), t.rules[tree], none), fillPrompt(tpl, { ...vars, ...none }));
});

test('the review form gets the profile and the worktree rule per folder', () => {
  const r = feature('app/feat', { visit: false }).review;
  assert.deepEqual(r.rules[tree], { profile: profileFile, worktree: TREE_RULE });
  assert.deepEqual(r.rulesMain, r.rules[tree]);
  assert.match(workflow().prompts.review, /its profile \{profile\}/);
});

test('a task outside a feature: the profile line says "none: defaults", no worktree rule, no empty bullet', () => {
  const [item] = looseItems('plain');
  assert.match(item.prompt, README);
  assert.ok(item.prompt.includes(profileLine('none: defaults')), item.prompt);
  assert.ok(!item.prompt.includes('git worktree'), item.prompt);
  assert.doesNotMatch(item.prompt, /^- *$/m);
  assert.equal('vars' in forPage(item), false);
});

test('swapProfile swaps the profile file in the one phrase, nothing else', () => {
  const p = `a ${profileFile} b\n- ${profileLine(profileFile)}`;
  assert.equal(swapProfile(p, profileFile, 'none: defaults'), `a ${profileFile} b\n- ${profileLine('none: defaults')}`);
  assert.equal(swapProfile(p, null, 'x'), p);
});

test('the planning prompt names the profile and the worktree rule, filled for the first folder; the brief is not touched', async () => {
  const { planPrompt } = await import('../src/brief.mjs');
  const out = planPrompt('app/feat');
  assert.equal(out.dir, tree);
  assert.deepEqual(out.rules, { [tree]: { profile: profileFile, worktree: TREE_RULE } });
  assert.match(out.prompt, README);
  assert.ok(out.prompt.includes(profileLine(profileFile)), out.prompt);
  assert.ok(out.prompt.includes(TREE_RULE), out.prompt);
  assert.doesNotMatch(out.prompt.split('## Open questions')[0].split('First reply')[0], /^- *$/m, 'no empty bullet in the rules');
  assert.match(out.prompt, /## Open questions/);
});

test('the plan and ticket review prompts name the folder of this clone for `npm run -s tickets`, found at run time', async () => {
  const { planPrompt } = await import('../src/brief.mjs');
  const { ROOT } = await import('../src/config.mjs');
  for (const k of ['plan', 'ticketReview']) assert.match(workflow().prompts[k], /cd "\{tool\}" && npm run -s tickets/, k);
  for (const p of [planPrompt('app/feat').prompt, feature('app/feat', { visit: false }).ticketReview.prompt]) {
    assert.ok(p.includes(`cd "${ROOT}" && npm run -s tickets`), p);
    assert.doesNotMatch(p, /\{tool\}/);
  }
});

test('the planning prompt of a feature with no worktree: the profile line, no worktree rule, no empty bullet', async () => {
  const { planPrompt } = await import('../src/brief.mjs');
  put('Plans/plain/solo.md', '# Solo\n\n**Repo:** plain\n\n## Tasks\n\n- [ ] #me think\n');
  const out = planPrompt('plain/solo');
  assert.ok(out.prompt.includes(profileLine('none: defaults')), out.prompt);
  assert.ok(!out.prompt.includes('git worktree'), out.prompt);
  assert.doesNotMatch(out.prompt.split('First reply')[0], /^- *$/m);
});

test('the planning prompt: no tool-only steps by hand; tickets follow F13 and are checked with `npm run -s tickets`', async () => {
  const { planPrompt } = await import('../src/brief.mjs');
  for (const key of ['app/feat', 'plain/solo']) {
    const rules = planPrompt(key).prompt.split('First reply')[0];
    assert.match(rules, /Make no worktree, move or reset no branch, and delete no note or ticket file by yourself/);
    assert.match(rules, /A worktree is made or removed by a button on the feature page of Lynceus \("Make worktree", "Remove worktree"\): name the button and wait\. For a branch or a file: ask me and wait for my answer\./);
    assert.doesNotMatch(rules, /A button of Lynceus does it/);
    assert.match(rules, /fix every `missing:` line and every `Cannot start` line\. `starts when …` and `waits: …` lines are normal: leave them\./);
    assert.match(rules, /F13 in .*Workflow\/02 Task format\.md/);
    assert.match(rules, /the last ticket is verify; never a PR, deliver, monitor step or a step of mine/);
    assert.ok(rules.includes(`npm run -s tickets -- ${key}`), rules);
    assert.doesNotMatch(rules, /\{\w+\}/);
  }
});

test('"Start session" on a #me task and on a ticket with no queue item: the page gets a prompt with the profile and the worktree rule', () => {
  const f = feature('app/feat', { visit: false });
  assert.equal(featureItems('app/feat').items.some((i) => /look at the thing myself/.test(i.label)), false, 'a #me task has no queue item');
  const me = f.tasks.find((t) => /look at the thing myself/.test(t.label));
  inTree(me.startPrompt, profileFile);
  assert.match(me.startPrompt, /Done when: I looked/);
  inTree(f.tickets[0].startPrompt, profileFile);
  assert.deepEqual(f.startRules, { [tree]: { profile: profileFile, worktree: TREE_RULE } });
});

test('the page and the server fill a prompt by one helper: an empty bullet is dropped, in the review prompt too', () => {
  assert.equal(fillPrompt('a\n- {x}\n- b {y}\nc', { y: 'Y' }), 'a\n- b Y\nc');
  const none = { profile: 'none: defaults', worktree: '' };
  const vars = { title: 'T', path: '/p', round: 2, base: 'main', folder: '/f', reviewsDir: '/r', vault, ...none };
  const review = fillPrompt(workflow().prompts.review, vars);
  assert.doesNotMatch(review, /^- *$/m, 'no bare bullet');
  assert.ok(review.includes(profileLine('none: defaults')));
  assert.ok(!review.includes('git worktree'));
  assert.doesNotMatch(fillPrompt(workflow().prompts.review, { ...vars, worktree: TREE_RULE }), /^- *$/m);
});

test('swapRules: a folder change swaps the profile file and adds, drops or keeps the worktree bullet', () => {
  const inT = { profile: profileFile, worktree: TREE_RULE }, out = { profile: 'none: defaults', worktree: '' };
  const tpl = workflow().prompts.review;
  const vars = { title: 'T', path: '/p', round: 2, base: 'main', folder: '/f', reviewsDir: '/r', vault };
  const a = fillPrompt(tpl, { ...vars, ...inT }), b = fillPrompt(tpl, { ...vars, ...out });
  assert.equal(swapRules(a, inT, out), b);
  assert.equal(swapRules(b, out, inT), a);
  const other = { profile: '/x/other.json', worktree: TREE_RULE };
  assert.equal(swapRules(a, inT, other), fillPrompt(tpl, { ...vars, ...other }));
  assert.equal(swapRules(a, null, out), a);
  assert.equal(swapRules(a, inT, inT), a);
});

test('swapFolder: A → B → A keeps a manual edit', () => {
  const tpl = workflow().prompts.review;
  const inT = { profile: profileFile, worktree: TREE_RULE }, out = { profile: 'none: defaults', worktree: '' };
  const vars = { title: 'T', path: '/p', round: 2, folder: '/f', reviewsDir: '/r', vault };
  const maps = { bases: { A: 'aaa111', B: 'bbb222' }, rules: { A: inT, B: out }, items: { A: 'item-a', B: 'item-b' } };
  const a = fillPrompt(tpl, { ...vars, base: maps.bases.A, ...inT });
  const b = fillPrompt(tpl, { ...vars, base: maps.bases.B, ...out });

  // A -> B: base, rules and item all take B's. No paid call, no DOM: a pure function of the maps.
  const toB = swapFolder({ prompt: a, base: maps.bases.A, rule: inT, item: maps.items.A }, 'B', maps);
  assert.equal(toB.prompt, b);
  assert.equal(toB.item, 'item-b');
  assert.equal(toB.base, maps.bases.B);
  assert.deepEqual(toB.rule, out);

  // A hand edit while in B must survive the trip back.
  const edited = { ...toB, prompt: `${toB.prompt}\n\nHand-added note.` };
  const back = swapFolder(edited, 'A', maps);
  assert.equal(back.prompt, `${a}\n\nHand-added note.`);
  assert.equal(back.item, 'item-a');
  assert.equal(back.base, maps.bases.A);
  assert.deepEqual(back.rule, inT);
});

test('launchPrompt preserves edits and appends only nonempty instructions', () => {
  assert.equal(launchPrompt('  edited\n\n', '   '), '  edited');
  assert.equal(launchPrompt('edited\n'), 'edited');
  assert.equal(launchPrompt('edited\n', '  extra\nline  '), 'edited\n\nAlso:\nextra\nline');
});
