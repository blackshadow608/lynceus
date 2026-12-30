import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// The step list (`src/steps.mjs`): what a feature offers now, for the page and the MCP. `stepsOf` is pure: most tests
// give it a hand-made feature as `feature()` returns it; the last ones read a scratch vault (open work for `close`,
// worktree steps per repo).
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-steps-'));
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const profiles = path.join(root, 'profiles');
for (const d of [vault, projects, profiles, path.join(root, 'sessions')]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, {
  LYNCEUS_CONFIG_LOCAL: path.join(root, 'config.local.json'),
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-09', LYNCEUS_GH: path.resolve('test/stub-gh.mjs'), STUB_GH_STATE: path.join(root, 'gh.json'),
  LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: profiles, LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'),
});
const { stepsOf, featureSteps, openWorkOf, STEPS } = await import('../src/steps.mjs');
const { feature } = await import('../src/model.mjs');
const { act } = await import('../src/write.mjs');
const { settleProfiles, profileOf } = await import('../src/profile.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const V = '/vault';
const TREE = '/p/app-feat';
const STAGES = ['plant', 'plan', 'tickets', 'build', 'deliver', 'monitor', 'done'];
const LABEL = { plant: 'Plant', plan: 'Plan', tickets: 'Tickets', build: 'Build and review', deliver: 'Deliver', monitor: 'Monitor', done: 'Done' };

// A feature as `feature()` returns it, in stage `at`. `over` replaces parts of it.
function feat(at, over = {}) {
  const i = STAGES.indexOf(at);
  const stages = STAGES.map((id, j) => ({ id, label: LABEL[id], state: j < i ? 'done' : j === i ? 'current' : 'todo', start: id === 'build' && over.built ? 'review' : id === 'plan' ? 'plan' : null }));
  const closed = over.closed || null;
  return {
    key: 'app/feat', kind: 'feature', repo: 'app', title: 'Feat', stage: LABEL[at], stages, closed, finished: at === 'done', home: 'Plans/app/feat.md', vaultPath: V,
    startDirs: [TREE], runDefault: { model: 'sonnet', effort: 'medium', models: [], efforts: [] }, prompts: { review: 'Review {title} from {base} into {roundPath}. {profile}' },
    worktree: { list: [{ repo: 'app', folder: '~/p/app-feat', dir: TREE, branch: 'me-feat', exists: true }], canRemove: !!closed || at === 'done', choices: [], main: '~/p/app' },
    ticketReview: { open: !closed && ['tickets', 'build'].includes(at), why: null, primary: at === 'tickets', item: 'review tickets', prompt: 'TR prompt', rules: {} },
    queue: [], tickets: [], tasks: [], startRules: {},
    review: {
      canWrite: true, folder: 'Plans/app/feat', nextRound: 2, item: 'review round 2: app', items: { [TREE]: 'review round 2: app' }, base: 'main', bases: { [TREE]: { base: 'main' } },
      rules: { [TREE]: { profile: 'none: defaults', worktree: '' } }, rulesMain: { profile: 'none: defaults', worktree: '' },
      pr: { step: null, remote: false, urls: [], open: false, why: null, item: 'open PR', prompt: null, reading: false },
    },
    deliver: { open: at === 'deliver' && !closed, why: null, item: 'deliver', merge: 'me', prompt: at === 'deliver' ? 'D prompt' : null },
    monitor: { open: at === 'monitor' && !closed, why: null, item: 'monitor', prompt: at === 'monitor' ? 'M prompt' : null },
    cleanup: at === 'done' ? { open: false, why: 'remove the worktree first', item: 'clean up', dir: null, prompt: null } : null,
    ...over,
  };
}
const one = (list, name, match = () => true) => list.find((s) => s.step === name && match(s));
const offeredNames = (list) => [...new Set(list.filter((s) => s.offered).map((s) => s.step))].sort();
const ticket = (num, state, extra = {}) => ({ num, title: `Ticket ${num}`, rel: `Plans/app/feat/issues/${num}-t.md`, state, status: state, note: {}, startPrompt: `fallback ${num}`, ...extra });
const item = (t, extra = {}) => ({ id: t.rel, label: `${t.num} ${t.title}`, ready: true, why: null, dir: TREE, after: [], prompt: `queue ${t.num}`, run: { model: 'opus', effort: 'high', how: 'set in the note' }, ...extra });

test('every step is in the list, and a step that is not offered always says why', () => {
  for (const at of STAGES) {
    const list = stepsOf(feat(at));
    // `start_item` is one entry per ticket or task: this feature has none.
    assert.deepEqual([...new Set(list.map((s) => s.step))].sort(), STEPS.filter((n) => n !== 'start_item').sort(), at);
    for (const s of list) {
      assert.equal(typeof s.offered, 'boolean');
      if (!s.offered) assert.ok(s.why && typeof s.why === 'string', `${at}: ${s.step} has no reason`);
      else assert.equal(s.why, null);
    }
  }
});

test('stage Plant: make worktree is offered in the repo with no worktree; plan and close too', () => {
  const f = feat('plant', { worktree: { list: [], canRemove: false, main: '~/p/app', choices: [{ repo: 'app', folder: '~/p/app-feat', branch: 'me-feat' }, { repo: 'lib', folder: '~/p/lib-feat', branch: 'me-feat', why: 'lib has uncommitted changes' }] } });
  const list = stepsOf(f);
  assert.deepEqual(offeredNames(list), ['close', 'plan', 'review', 'worktree_make']);
  assert.equal(one(list, 'worktree_make', (s) => s.repo === 'app').own, true);
  assert.equal(one(list, 'worktree_make', (s) => s.repo === 'lib').why, 'lib has uncommitted changes');
  assert.equal(one(list, 'worktree_remove').why, 'this feature has no worktree');
  assert.equal(one(list, 'deliver').why, 'the stage is Plant, not Deliver');
  assert.equal(one(list, 'monitor').why, 'the stage is Plant, not Monitor');
  assert.equal(one(list, 'cleanup').why, 'the stage is Plant, not Done');
  assert.equal(one(list, 'build').why, 'no item is ready');
  assert.equal(one(list, 'fix_all').why, 'no review round yet');
  assert.equal(one(list, 'open_pr').why, 'the repo profile has no [review] pr step');
  assert.equal(one(list, 'read_pr_comments').why, 'the home note has no **PR:** link');
  assert.equal(one(list, 'ticket_review').why, 'no ticket is open');
});

test('stage Plan: the planning session keeps the user\'s model; its prompt is the resume brief, built at the start', () => {
  const s = one(stepsOf(feat('plan')), 'plan');
  assert.equal(s.offered, true);
  assert.deepEqual([s.kind, s.item, s.folder, s.model, s.effort, s.prompt, s.brief], ['plan', 'planning', TREE, '', '', null, true]);
  assert.equal(one(stepsOf(feat('plan', { home: null })), 'plan').why, 'this feature has no home note');
  assert.equal(one(stepsOf(feat('plan')), 'worktree_make').why, 'this feature already has a worktree of app');
});

test('stage Tickets: ticket review is offered with its form; a ticket is started from its queue item', () => {
  const t1 = ticket('01', 'todo'), t2 = ticket('02', 'blocked');
  const f = feat('tickets', { tickets: [t1, t2], queue: [item(t1), item(t2, { ready: false, why: 'blocked by 01', after: [t1.rel] })] });
  const list = stepsOf(f);
  const tr = one(list, 'ticket_review');
  assert.equal(tr.offered, true);
  assert.deepEqual([tr.kind, tr.item, tr.prompt, tr.folder, tr.model, tr.effort, tr.primary], ['ticketReview', 'review tickets', 'TR prompt', TREE, 'sonnet', 'medium', true]);
  const s1 = one(list, 'start_item', (s) => s.id === t1.rel);
  assert.deepEqual([s1.offered, s1.ready, s1.kind, s1.item, s1.prompt, s1.model, s1.effort, s1.rules], [true, true, 'ticket', '01 Ticket 01', 'queue 01', 'opus', 'high', null]);
  const s2 = one(list, 'start_item', (s) => s.id === t2.rel);
  assert.deepEqual([s2.offered, s2.ready, s2.readyWhy], [true, false, 'blocked by 01']);
  // "Run all": the ready item and the ticket that waits only for it.
  const b = one(list, 'build');
  assert.deepEqual([b.offered, b.count, b.ready, b.folder, b.scope], [true, 2, 1, TREE, 'app/feat']);
});

test('a ticket with no queue item gets the server prompt and the rules per folder; one that waits for answers is not offered', () => {
  const done = ticket('03', 'done'), wait = ticket('04', 'todo', { research: { phase: 'answers' } });
  const rules = { [TREE]: { profile: 'p.toml', worktree: 'W' } };
  const list = stepsOf(feat('build', { tickets: [done, wait], startRules: rules }));
  const d = one(list, 'start_item', (s) => s.id === done.rel);
  assert.deepEqual([d.offered, d.prompt, d.rules, d.model], [true, 'fallback 03', rules, 'sonnet']);
  assert.equal(one(list, 'start_item', (s) => s.id === wait.rel).why, 'it waits for your answers to its research questions');
  const codex = ticket('05', 'todo', { note: { provider: 'codex', model: 'gpt-5' } });
  const c = one(stepsOf(feat('build', { tickets: [codex] })), 'start_item');
  assert.deepEqual([c.provider, c.model, c.effort], ['codex', 'gpt-5', '']);
});

test('a task: a todo task is claimed, a research session is not, a done task is not offered', () => {
  const t = (label, state, extra = {}) => ({ file: 'Plans/app/feat.md', label, line: `- [ ] #ai ${label}`, state, startPrompt: `fallback ${label}`, ...extra });
  const tasks = [t('A', 'todo'), t('B', 'todo'), t('C', 'done')];
  const queue = [{ id: 'Plans/app/feat.md#A', ready: true, prompt: 'queue A', run: { model: 'haiku', effort: 'low' }, dir: TREE, after: [] },
    { id: 'Plans/app/feat.md#B', ready: true, phase: 'research', prompt: 'research B', run: { model: 'haiku', effort: 'low' }, dir: TREE, after: [] }];
  const list = stepsOf(feat('build', { tasks, queue }));
  const a = one(list, 'start_item', (s) => s.task === 0);
  assert.deepEqual([a.item, a.claim, a.prompt, a.model], ['A', { file: 'Plans/app/feat.md', line: '- [ ] #ai A' }, 'queue A', 'haiku']);
  const b = one(list, 'start_item', (s) => s.task === 1);
  assert.deepEqual([b.item, b.claim, b.prompt], ['Research: B', null, 'research B']);
  assert.equal(one(list, 'start_item', (s) => s.task === 2).why, 'the task is done');
});

test('stage Build and review: a queue that runs, or another queue in the folder, takes "Run all" away', () => {
  const t1 = ticket('01', 'todo');
  const f = feat('build', { tickets: [t1], queue: [item(t1)] });
  assert.equal(one(stepsOf(f, { runs: [{ scope: 'app/feat', status: 'paused', dir: TREE }] }), 'build').why, 'a queue of this feature is paused already');
  assert.equal(one(stepsOf(f, { runs: [{ scope: 'other/x', title: 'Other', status: 'running', dir: TREE }] }), 'build').why, `another queue works in ${TREE}: Other`);
  assert.equal(one(stepsOf(f, { runs: [{ scope: 'other/x', status: 'running', dir: '/elsewhere' }] }), 'build').offered, true);
  assert.equal(one(stepsOf(feat('build', { closed: '2026-12-01', tickets: [t1], queue: [item(t1)] })), 'build').why, 'the feature is closed');
  assert.equal(one(stepsOf(feat('build', { queue: [item(t1, { ready: false, why: 'needs you' })] })), 'build').why, 'no item is ready (needs you)');
  // A folder with no git: the queue runs one item per run, so "Run all" takes one.
  const t2 = ticket('02', 'todo');
  const two = feat('build', { tickets: [t1, t2], queue: [item(t1), item(t2)] });
  assert.equal(one(stepsOf(two), 'build').count, 2);
  assert.deepEqual([one(stepsOf(two, { hasGit: () => false }), 'build').count, one(stepsOf(two, { hasGit: () => false }), 'build').git], [1, false]);
});

test('stage Build and review, every ticket done: the stage names the review session; its prompt is filled for the first folder', () => {
  const list = stepsOf(feat('build', { built: true }));
  const r = one(list, 'review');
  assert.equal(r.offered, true);
  assert.equal(r.stage, true);
  assert.deepEqual([r.kind, r.item, r.folder, r.model], ['stage', 'review round 2: app', TREE, 'sonnet']);
  assert.equal(r.prompt, `Review Feat from main into ${V}/Plans/app/feat/reviews/round-2.md. none: defaults`);
  assert.deepEqual(r.bases, { [TREE]: 'main' });
  assert.equal(one(stepsOf(feat('build')), 'review').stage, false, 'an open ticket: the stage strip has no review button');
  const noFolder = feat('build');
  noFolder.review = { ...noFolder.review, canWrite: false };
  assert.equal(one(stepsOf(noFolder), 'review').why, 'this feature has no folder for review rounds');
});

test('fix all: one entry per round, offered while the round has open comments a session can take', () => {
  const rounds = [
    { kind: 'batch', round: 1, id: 'fixall:app/feat#round-1', done: true, ready: false, why: null, dir: TREE, label: 'Review round 1: 2 comments', prompt: 'p1' },
    { kind: 'batch', round: 2, id: 'fixall:app/feat#round-2', done: false, ready: true, why: null, dir: TREE, label: 'Review round 2: 3 comments', prompt: 'p2', run: { model: 'sonnet', effort: 'high' } },
    { kind: 'task', id: 'research-item' },
  ];
  const list = stepsOf(feat('build', { built: true }), { rounds });
  const all = list.filter((s) => s.step === 'fix_all');
  assert.equal(all.length, 2);
  assert.equal(all[0].why, 'every comment of the round is fixed, blocked or dropped');
  assert.deepEqual([all[1].offered, all[1].round, all[1].item, all[1].prompt, all[1].folder, all[1].model, all[1].effort], [true, 2, 'Review round 2: 3 comments', 'p2', TREE, 'sonnet', 'high']);
  assert.deepEqual([all[0].model, all[0].effort], ['sonnet', 'medium'], 'no pick: the run default, as the start form');
  const busy = stepsOf(feat('build', { built: true }), { rounds, runs: [{ scope: 'fixall:app/feat', status: 'running', dir: TREE }] });
  assert.equal(one(busy, 'fix_all', (s) => s.round === 2).why, 'a fix queue of this feature is running already');
});

test('fix all: the page button asks for any offered round, not the first entry (an older round that is done must not hide it)', async () => {
  const rounds = [
    { kind: 'batch', round: 1, id: 'fixall:app/feat#round-1', done: true, ready: false, why: null, dir: TREE, label: 'Review round 1: 2 comments', prompt: 'p1' },
    { kind: 'batch', round: 2, id: 'fixall:app/feat#round-2', done: false, ready: true, why: null, dir: TREE, label: 'Review round 2: 1 comment', prompt: 'p2' },
  ];
  const steps = stepsOf(feat('build', { built: true }), { rounds });
  // The same helpers as public/app.js: `stepOf` takes the first entry that matches.
  const stepOf = (name, match = () => true) => steps.find((s) => s.step === name && match(s)) || null;
  assert.equal(!!stepOf('fix_all')?.offered, false, 'the first entry is round 1, which is done');
  assert.equal(!!stepOf('fix_all', (s) => s.offered)?.offered, true);
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'));
  assert.match(src, /offered\(f, 'fix_all', \(s\) => s\.offered\)/, 'reviewTab uses the any-round check');
});

test('the PR step: open PR with a profile step and a clean round; read PR comments once the PR line is there', () => {
  const f = feat('build', { built: true });
  f.review = { ...f.review, pr: { ...f.review.pr, step: '/prepare-pr', remote: true, open: true, prompt: 'PR prompt' } };
  const pr = one(stepsOf(f), 'open_pr');
  assert.deepEqual([pr.offered, pr.kind, pr.item, pr.prompt, pr.folder], [true, 'pr', 'open PR', 'PR prompt', TREE]);
  assert.equal(one(stepsOf(f), 'read_pr_comments').offered, false);
  f.review.pr = { ...f.review.pr, open: false, urls: ['https://github.com/a/b/pull/1'] };
  const list = stepsOf(f);
  assert.equal(one(list, 'open_pr').why, 'the PR exists already: https://github.com/a/b/pull/1');
  const read = one(list, 'read_pr_comments');
  assert.deepEqual([read.offered, read.expect], [true, 2]);
  f.review.pr = { ...f.review.pr, urls: [], why: 'the last review round has open comments, or there is no round yet' };
  assert.equal(one(stepsOf(f), 'open_pr').why, 'the last review round has open comments, or there is no round yet');
});

test('stage Deliver: deliver is offered with its prompt; review steps of the build stay as the page shows them', () => {
  const list = stepsOf(feat('deliver'));
  const d = one(list, 'deliver');
  assert.deepEqual([d.offered, d.kind, d.item, d.prompt, d.folder, d.merge], [true, 'deliver', 'deliver', 'D prompt', TREE, 'me']);
  assert.equal(one(list, 'monitor').why, 'the stage is Deliver, not Monitor');
  assert.equal(one(list, 'ticket_review').why, 'no ticket is open');
  const f = feat('deliver');
  f.deliver = { ...f.deliver, open: false, why: 'folder not found' };
  assert.equal(one(stepsOf(f), 'deliver').why, 'folder not found');
});

test('stage Monitor and Done: monitor, then clean up in the main checkout and close', () => {
  const m = one(stepsOf(feat('monitor')), 'monitor');
  assert.deepEqual([m.offered, m.kind, m.item, m.prompt], [true, 'monitor', 'monitor', 'M prompt']);
  const done = stepsOf(feat('done'));
  assert.equal(one(done, 'cleanup').why, 'remove the worktree first');
  assert.equal(one(done, 'worktree_remove').offered, true);
  const f = feat('done', { worktree: { list: [], choices: [], canRemove: true, main: '~/p/app' } });
  f.cleanup = { open: true, why: null, item: 'clean up', dir: '/p/app', prompt: 'C prompt' };
  const c = one(stepsOf(f), 'cleanup');
  assert.deepEqual([c.offered, c.kind, c.folder, c.folders, c.prompt], [true, 'cleanup', '/p/app', ['/p/app'], 'C prompt']);
  f.cleanup = { open: false, why: null, item: 'clean up', dir: null, prompt: null };
  assert.equal(one(stepsOf(f), 'cleanup').why, 'nothing is left to clean up');
  assert.equal(one(stepsOf(f), 'close').offered, true);
});

test('a closed feature: nothing starts, close says so; remove worktree is offered', () => {
  const list = stepsOf(feat('build', { closed: '2026-12-01' }));
  assert.equal(one(list, 'close').why, 'the feature is closed already');
  assert.equal(one(list, 'ticket_review').why, 'the feature is closed');
  assert.equal(one(list, 'deliver').why, 'the feature is closed');
  assert.equal(one(list, 'worktree_remove').offered, true);
});

test('a project (no worktree info): worktree steps say only a feature gets one', () => {
  const list = stepsOf(feat('build', { worktree: null, ticketReview: null, kind: 'project' }));
  assert.equal(one(list, 'worktree_make').why, 'only a feature with a home note gets its own worktree');
  assert.equal(one(list, 'ticket_review').why, 'only a feature has a ticket review');
});

// ---- on a scratch vault ------------------------------------------------------------------------------------------

const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true }); fs.writeFileSync(path.join(vault, rel), text); };
const read = (rel) => fs.readFileSync(path.join(vault, rel), 'utf8');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
for (const repo of ['app', 'lib']) {
  const dir = path.join(projects, repo);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
}

test('close gets the open tasks and tickets from the step list; the close write cancels exactly those', async () => {
  put('Plans/app/shut.md', '# Shut\n\n**Stage:** Build\n\n## Tasks\n\n- [ ] #ai [DEV] open one\n- [/] #ai [DEV] doing one\n- [x] #ai [DEV] done one ✅ 2026-12-01\n- [ ] #me [DEV] blocked one\n  - blocked: waits\n');
  put('Plans/app/shut/issues/01-open.md', '# 01 — Open\n\n**Status:** ready-for-agent\n');
  put('Plans/app/shut/issues/02-done.md', '# 02 — Done\n\n**Status:** done\n');
  const f = feature('app/shut', { visit: false });
  const close = featureSteps(f).find((s) => s.step === 'close');
  assert.equal(close.offered, true);
  assert.deepEqual(close.choices, ['cancel', 'delete', 'keep']);
  assert.deepEqual(close.open, openWorkOf(f));
  assert.deepEqual(close.open.tasks.map((t) => t.line), ['- [ ] #ai [DEV] open one', '- [/] #ai [DEV] doing one', '- [ ] #me [DEV] blocked one']);
  assert.deepEqual(close.open.tickets, [{ file: 'Plans/app/shut/issues/01-open.md', was: 'ready-for-agent' }]);
  act({ action: 'close', file: f.home, tasks: 'cancel', items: close.open.tasks, tickets: close.open.tickets });
  const note = read('Plans/app/shut.md');
  assert.match(note, /^\*\*Closed:\*\* 2026-12-09$/m);
  assert.match(note, /^- \[-\] #ai \[DEV\] open one/m);
  assert.match(note, /^- \[-\] #ai \[DEV\] doing one/m);
  assert.match(note, /^- \[x\] #ai \[DEV\] done one/m);
  assert.match(read('Plans/app/shut/issues/01-open.md'), /^\*\*Status:\*\* cancelled \(feature closed 2026-12-09\)$/m);
  assert.match(read('Plans/app/shut/issues/02-done.md'), /^\*\*Status:\*\* done$/m);
  const after = featureSteps(feature('app/shut', { visit: false })).find((s) => s.step === 'close');
  assert.equal(after.why, 'the feature is closed already');
});

test('a feature with two repos: make and remove worktree, one entry per repo', async () => {
  git(path.join(projects, 'app'), 'worktree', 'add', '-q', '-b', 'me-two', path.join(projects, 'app-two'));
  put('Plans/app/two.md', `# Two\n\n**Kind:** feature\n**Approach:** two repos\n\n## Worktrees\n\n- app: ${path.join(projects, 'app-two')} — branch me-two\n`);
  feature('app/two', { visit: false });
  await settleProfiles();
  let list = featureSteps(feature('app/two', { visit: false }));
  const make = list.filter((s) => s.step === 'worktree_make');
  assert.deepEqual(make.map((s) => [s.repo, s.offered]).sort(), [['app', false], ['lib', true]]);
  assert.equal(make.find((s) => s.repo === 'app').why, 'this feature already has a worktree of app');
  assert.deepEqual(list.filter((s) => s.step === 'worktree_remove').map((s) => [s.repo, s.offered, s.why]), [['app', false, 'only a done or closed feature can have its worktree removed']]);

  git(path.join(projects, 'lib'), 'worktree', 'add', '-q', '-b', 'me-two', path.join(projects, 'lib-two'));
  put('Plans/app/two.md', `${read('Plans/app/two.md')}- lib: ${path.join(projects, 'lib-two')} — branch me-two\n`.replace('**Approach:**', '**Closed:** 2026-12-08\n**Approach:**'));
  list = featureSteps(feature('app/two', { visit: false }));
  assert.deepEqual(list.filter((s) => s.step === 'worktree_make').map((s) => [s.repo, s.offered]).sort(), [['app', false], ['lib', false]]);
  assert.deepEqual(list.filter((s) => s.step === 'worktree_remove').map((s) => [s.repo, s.offered]).sort(), [['app', true], ['lib', true]]);
});

test('Board keeps the built-in moves during profile loading and for a repo named default', async () => {
  const { board } = await import('../src/model.mjs');
  for (const repo of ['cold', 'default']) put(`Plans/${repo}/fresh.md`, '# Fresh\n\n**Stage:** Plan\n');
  for (const repo of ['cold', 'default']) profileOf(path.join(projects, repo));
  const rows = board().features.filter((f) => f.key.endsWith('/fresh'));
  assert.equal(rows.length, 2);
  for (const f of rows) {
    assert.ok(f.workflowErrors.includes('the repo profile is still being read'));
    assert.deepEqual(f.stages.map((s) => s.id), STAGES);
    assert.deepEqual(f.stages.filter((s) => s.allowed).map((s) => s.id), ['plant', 'plan', 'tickets']);
    assert.equal(f.stages[3].why, '"plan" may not move to "build"');
  }
  await settleProfiles();
  const f = feature('default/fresh', { visit: false });
  assert.match(f.workflowErrors.join(' '), /always means the fallback/);
  assert.equal(f.stages[2].allowed, true);
});

test('Board word and step refusals follow facts even when a built-in id is reused', () => {
  const stages = [
    { id: 'make', label: 'Make', done: 'reviewed', next: ['wait'] },
    { id: 'build', label: 'Ship', done: 'delivered' },
    { id: 'wait', label: 'Soak', done: 'monitored' },
    { id: 'end', label: 'Closed', done: 'closed', final: true },
  ];
  const configure = () => fs.writeFileSync(process.env.LYNCEUS_CONFIG_LOCAL, JSON.stringify({ workflows: { app: stages } }));
  configure();
  put('Plans/app/custom.md', '# Custom\n\n**Stage:** Make\n');
  put('Plans/app/custom/issues/01-ready.md', '# 01 — Ready\n\n**Status:** ready-for-agent\n');
  const readFeature = () => feature('app/custom', { visit: false });
  const f = readFeature();
  assert.equal(f.workState, 'Ready to start');
  assert.deepEqual(f.stages.map((s) => s.allowed), [true, false, false, false]);
  assert.equal(f.stages.at(-1).why, '"make" may not move to "end"');
  const list = stepsOf(f);
  assert.equal(one(list, 'deliver').why, 'the stage is Make, not Ship');
  assert.equal(one(list, 'monitor').why, 'the stage is Make, not Soak');
  assert.equal(one(list, 'cleanup').why, 'the stage is Make, not Closed');
  put('Plans/app/custom.md', '# Custom\n\n**Stage:** Ship\n');
  assert.equal(readFeature().workState, 'Ready to start');
  assert.match(readFeature().blockedPin, /Make/);
  put('Plans/app/custom/issues/01-ready.md', '# 01 — Ready\n\n**Status:** done\n');
  put('Plans/app/custom/reviews/round-1.md', '# Review\n- [x] Checked\n');
  assert.equal(readFeature().workState, 'Ship');
  stages.splice(2, 1);
  delete stages[0].next;
  configure();
  const monitor = one(stepsOf(readFeature()), 'monitor');
  assert.equal(monitor.offered, false);
  assert.match(monitor.why, /no stage for "monitored"/);
});

test('a configured stage selects an existing prompt without overriding its admission', () => {
  const f = feat('plan');
  const stage = f.stages.find(s => s.state === 'current');
  for (const [start, step, kind] of [['review', 'review', 'stage'], ['openPr', 'open_pr', 'pr'],
    ['ticketReview', 'ticket_review', 'ticketReview'], ['deliver', 'deliver', 'deliver'], ['monitor', 'monitor', 'monitor']]) {
    Object.assign(stage, { start, startLabel: 'Custom label' });
    const selected = stepsOf(f).filter(s => s.stage);
    assert.deepEqual(selected.map(s => [s.step, s.kind, s.label]), [[step, kind, 'Custom label']]);
    assert.equal(selected[0].offered, start === 'review');
  }
});
