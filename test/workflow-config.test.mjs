import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// `workflowFor` reads the settings and the repo profile fresh on every call: a scratch projects folder, profiles
// folder and `config.local.json` (`LYNCEUS_CONFIG_LOCAL`), so this test depends on neither the checkout's own
// `config.local.json` nor the real profile loader (`CLAUDE.md` "Testing").
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-workflow-config-'));
const projects = path.join(root, 'projects');
const profiles = path.join(root, 'profiles');
const configLocal = path.join(root, 'config.local.json');
fs.mkdirSync(profiles, { recursive: true });
for (const name of ['app', 'default', 'fresh']) fs.mkdirSync(path.join(projects, name), { recursive: true });
fs.writeFileSync(configLocal, '{}');
Object.assign(process.env, {
  LYNCEUS_PROJECTS: projects, LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: profiles,
  LYNCEUS_CONFIG_LOCAL: configLocal,
});

const { FACTS, STAGE_KEYS, isFact, factProse, validateWorkflow, canMove, workflowFor } = await import('../src/workflow-config.mjs');
const { settleProfiles } = await import('../src/profile.mjs');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultStages = JSON.parse(fs.readFileSync(path.join(repoRoot, 'workflow.json'), 'utf8')).stages;

const setWorkflows = (value) => fs.writeFileSync(configLocal, value === undefined ? '{}' : JSON.stringify({ workflows: value }));
const setProfile = (cfg) => fs.writeFileSync(path.join(profiles, 'app.json'), JSON.stringify({ config: cfg, warnings: [] }));
// `profileOf` never waits: prime the cache for `repo` so the next call sees a loaded answer, not `reading`.
const primed = async (repo) => { workflowFor(repo); await settleProfiles(); };
// `app` and `default` have no profile file (the stub's defaults, no `review`: `pr` loaded and false); prime them
// once so the tests below start from a loaded answer, not the first call's `reading`.
await primed('app');
await primed('default');

// A second valid sequence, distinct from `fiveStage`, for the `workflows.default` entry.
const defaultEntry = [
  { id: 'start', label: 'Start', done: 'hasPlan' },
  { id: 'work', label: 'Work', done: 'reviewed' },
  { id: 'live', label: 'Live', done: 'delivered' },
  { id: 'wrapup', label: 'Wrap up', done: 'closed', final: true },
];

// A valid five-stage sequence of its own ids, with one `next` jump.
const fiveStage = [
  { id: 'plant', label: 'Plant', done: 'planted' },
  { id: 'plan', label: 'Plan', done: 'hasPlan', start: 'plan', startLabel: 'New planning session', next: ['build', 'ship'] },
  { id: 'build', label: 'Build', done: 'reviewed', start: 'review', startLabel: 'Start a review session' },
  { id: 'ship', label: 'Ship', done: 'delivered' },
  { id: 'closed', label: 'Closed', done: 'closed', final: true },
];

test('FACTS and STAGE_KEYS cover the published vocabulary and key table', () => {
  assert.deepEqual(Object.keys(FACTS), ['planted', 'hasPlan', 'hasTickets', 'allTicketsDone', 'reviewed', 'delivered', 'monitored', 'closed', 'end']);
  for (const fact of Object.keys(FACTS)) assert.equal(typeof FACTS[fact], 'string');
  assert.deepEqual(STAGE_KEYS, ['id', 'label', 'done', 'aliases', 'auto', 'final', 'next', 'start', 'startLabel', 'tab', 'view']);
});

test('isFact and factProse: named facts, file:/checks: globs, and the outside cases', () => {
  assert.equal(isFact('reviewed'), true);
  assert.equal(factProse('reviewed'), FACTS.reviewed);
  assert.equal(isFact('file:spec.md'), true);
  assert.equal(factProse('file:spec.md|plan.md'), 'a file exists: spec.md or plan.md');
  assert.equal(isFact('checks:tasks.md'), true);
  assert.equal(factProse('checks:a.md|b.md'), 'every check in a.md or b.md is ticked');
  assert.equal(isFact('file:'), false);
  assert.equal(isFact('file:a|'), false);
  assert.equal(isFact('checks:|a'), false);
  assert.equal(isFact('nope'), false);
  assert.equal(isFact(undefined), false);
  assert.equal(factProse('nope'), null);
});

test('validateWorkflow accepts the default seven-stage workflow, with pr true and false', () => {
  for (const pr of [false, true]) {
    const { stages, errors } = validateWorkflow(defaultStages, { pr });
    assert.deepEqual(errors, []);
    assert.equal(stages, defaultStages);
  }
});

test('validateWorkflow accepts a valid five-stage sequence with next', () => {
  const { stages, errors } = validateWorkflow(fiveStage);
  assert.deepEqual(errors, []);
  assert.equal(stages.length, 5);
});

test('validateWorkflow: the list is empty or not a list', () => {
  assert.deepEqual(validateWorkflow([]), { stages: [], errors: ['the workflow has no stages'] });
  assert.deepEqual(validateWorkflow(null), { stages: [], errors: ['the workflow has no stages'] });
  assert.deepEqual(validateWorkflow('x'), { stages: [], errors: ['the workflow has no stages'] });
});

test('validateWorkflow: a stage is not an object', () => {
  const { stages, errors } = validateWorkflow(['x', ...fiveStage.slice(1)]);
  assert.deepEqual(stages, []);
  assert.ok(errors.includes('stage 1 is not an object'));
});

test('validateWorkflow: id missing, malformed, or twice', () => {
  const missing = fiveStage.map((s) => ({ ...s }));
  delete missing[0].id;
  assert.ok(validateWorkflow(missing).errors.some((e) => /has no id/.test(e)));

  const bad = fiveStage.map((s) => ({ ...s }));
  bad[0] = { ...bad[0], id: 'Plant 1' };
  assert.ok(validateWorkflow(bad).errors.some((e) => /not lowercase letters/.test(e)));

  const twice = fiveStage.map((s) => ({ ...s }));
  twice[1] = { ...twice[1], id: twice[0].id };
  assert.ok(validateWorkflow(twice).errors.some((e) => /used by another stage/.test(e)));
});

test('validateWorkflow: label missing or too long', () => {
  const missing = fiveStage.map((s) => ({ ...s }));
  delete missing[0].label;
  assert.ok(validateWorkflow(missing).errors.some((e) => /has no label/.test(e)));

  const long = fiveStage.map((s) => ({ ...s }));
  long[0] = { ...long[0], label: 'x'.repeat(25) };
  assert.ok(validateWorkflow(long).errors.some((e) => /longer than 24 characters/.test(e)));
});

test('validateWorkflow: done missing or outside the vocabulary', () => {
  const missing = fiveStage.map((s) => ({ ...s }));
  delete missing[0].done;
  assert.ok(validateWorkflow(missing).errors.some((e) => /outside the vocabulary/.test(e)));

  const outside = fiveStage.map((s) => ({ ...s }));
  outside[0] = { ...outside[0], done: 'invented' };
  assert.ok(validateWorkflow(outside).errors.some((e) => /outside the vocabulary/.test(e)));

  const emptyGlob = fiveStage.map((s) => ({ ...s }));
  emptyGlob[0] = { ...emptyGlob[0], done: 'file:' };
  assert.ok(validateWorkflow(emptyGlob).errors.some((e) => /outside the vocabulary/.test(e)));
});

test('validateWorkflow: a next entry is not an id of the list, or is the stage itself', () => {
  const unknown = fiveStage.map((s) => ({ ...s }));
  unknown[1] = { ...unknown[1], next: ['nowhere'] };
  assert.ok(validateWorkflow(unknown).errors.some((e) => /workflow does not have/.test(e)));

  const self = fiveStage.map((s) => ({ ...s }));
  self[1] = { ...self[1], next: [self[1].id] };
  assert.ok(validateWorkflow(self).errors.some((e) => /naming itself/.test(e)));
});

test('validateWorkflow: final missing, on more than one stage, or not the last entry', () => {
  const noFinal = fiveStage.map((s) => ({ ...s, final: false }));
  assert.ok(validateWorkflow(noFinal).errors.includes('no stage is marked final'));

  const twoFinals = fiveStage.map((s) => ({ ...s }));
  twoFinals[0] = { ...twoFinals[0], final: true };
  assert.ok(validateWorkflow(twoFinals).errors.includes('more than one stage is marked final'));

  const early = fiveStage.map((s) => ({ ...s }));
  early[2] = { ...early[2], final: true };
  early[4] = { ...early[4], final: false };
  assert.ok(validateWorkflow(early).errors.includes('the final stage is not the last entry'));
});

test('validateWorkflow: the final stage\'s done is not closed', () => {
  const wrong = fiveStage.map((s) => ({ ...s }));
  wrong[4] = { ...wrong[4], done: 'monitored' };
  assert.ok(validateWorkflow(wrong).errors.includes('the final stage is not bound to the fact "closed"'));
});

test('validateWorkflow: no stage is bound to delivered', () => {
  const noDelivered = fiveStage.map((s) => ({ ...s }));
  noDelivered[3] = { ...noDelivered[3], done: 'monitored' };
  assert.ok(validateWorkflow(noDelivered).errors.includes('no stage is bound to the fact "delivered"'));
});

test('validateWorkflow: no stage is bound to reviewed while pr is true', () => {
  const noReviewed = fiveStage.map((s) => ({ ...s }));
  noReviewed[2] = { ...noReviewed[2], done: 'allTicketsDone' };
  assert.deepEqual(validateWorkflow(noReviewed, { pr: false }).errors, []);
  assert.ok(validateWorkflow(noReviewed, { pr: true }).errors.some((e) => /reviews by pull request/.test(e)));
});

test('validateWorkflow: a stage holds a key STAGE_KEYS does not name', () => {
  const typo = fiveStage.map((s) => ({ ...s }));
  typo[0] = { ...typo[0], lable: 'Plant' };
  assert.ok(validateWorkflow(typo).errors.some((e) => /key "lable"/.test(e)));
});

test('canMove: the default path (forward one, and back to any earlier stage)', () => {
  assert.deepEqual(canMove(fiveStage, 'plan', 'build'), { ok: true });
  assert.deepEqual(canMove(fiveStage, 'build', 'plant'), { ok: true });
  assert.deepEqual(canMove(fiveStage, 'closed', 'plan'), { ok: true });
});

test('canMove: a stage\'s own next adds extra jumps, refused without it', () => {
  assert.deepEqual(canMove(fiveStage, 'plan', 'ship'), { ok: true });
  assert.deepEqual(canMove(fiveStage, 'plant', 'ship'), { ok: false, why: '"plant" may not move to "ship"' });
});

test('canMove: an unknown from or to is refused by name', () => {
  assert.deepEqual(canMove(fiveStage, 'nowhere', 'plan'), { ok: false, why: '"nowhere" is not a stage of this workflow' });
  assert.deepEqual(canMove(fiveStage, 'plan', 'nowhere'), { ok: false, why: '"nowhere" is not a stage of this workflow' });
});

test('workflowFor: no workflows key, and an empty one, both fall to the built-in workflow with no error', () => {
  setWorkflows(undefined);
  assert.deepEqual(workflowFor('app'), { stages: defaultStages, source: 'builtin', errors: [] });
  setWorkflows({});
  assert.deepEqual(workflowFor('app'), { stages: defaultStages, source: 'builtin', errors: [] });
});

test('workflowFor: a repo entry wins when it validates', () => {
  setWorkflows({ app: fiveStage });
  assert.deepEqual(workflowFor('app'), { stages: fiveStage, source: 'repo', errors: [] });
});

test('workflowFor: the default entry is used when the repo has none of its own', () => {
  setWorkflows({ default: defaultEntry });
  assert.deepEqual(workflowFor('app'), { stages: defaultEntry, source: 'default', errors: [] });
});

test('workflowFor: a repo named "default" cannot override; it gets the fallback and the sentence', () => {
  setWorkflows({ default: defaultEntry });
  const r = workflowFor('default');
  assert.equal(r.source, 'default');
  assert.deepEqual(r.stages, defaultEntry);
  assert.ok(r.errors.some((e) => /cannot have its own workflow/.test(e)));
});

test('workflowFor: a repo named "default" with no default entry falls to the built-in workflow, with the sentence', () => {
  setWorkflows({ app: fiveStage });
  const r = workflowFor('default');
  assert.deepEqual(r.stages, defaultStages);
  assert.equal(r.source, 'builtin');
  assert.ok(r.errors.some((e) => /cannot have its own workflow/.test(e)));
});

test('workflowFor: an invalid repo entry falls back to the default entry, keeping its errors', () => {
  const noFinal = fiveStage.map((s) => ({ ...s, final: false }));
  setWorkflows({ app: noFinal, default: defaultEntry });
  const r = workflowFor('app');
  assert.deepEqual(r.stages, defaultEntry);
  assert.equal(r.source, 'default');
  assert.ok(r.errors.includes('no stage is marked final'));
});

test('workflowFor: an invalid repo entry with no default entry falls back to the built-in workflow, keeping its errors', () => {
  const noFinal = fiveStage.map((s) => ({ ...s, final: false }));
  setWorkflows({ app: noFinal });
  const r = workflowFor('app');
  assert.deepEqual(r.stages, defaultStages);
  assert.equal(r.source, 'builtin');
  assert.ok(r.errors.includes('no stage is marked final'));
});

test('workflowFor: an entry that is not an object (or list) falls back, never throwing', () => {
  setWorkflows({ app: 'oops' });
  const r = workflowFor('app');
  assert.equal(r.source, 'builtin');
  assert.ok(r.errors.includes('the workflow has no stages'));
});

test('workflowFor: a still-reading profile counts as pr true and says so in the errors', () => {
  const noReviewed = fiveStage.map((s) => (s.id === 'build' ? { ...s, done: 'allTicketsDone' } : s));
  setWorkflows({ fresh: noReviewed });
  // `fresh` has never been asked before: the first call is always `reading`.
  const r = workflowFor('fresh');
  assert.ok(r.errors.includes('the repo profile is still being read'));
  assert.equal(r.source, 'builtin');
  assert.ok(r.errors.some((e) => /reviews by pull request/.test(e)));
});

test('workflowFor: pr true from a loaded profile requires a "reviewed" stage, even for a custom entry', async () => {
  setProfile({ review: { pr: '/open-pr' } });
  await primed('app');
  const noReviewed = fiveStage.map((s) => (s.id === 'build' ? { ...s, done: 'allTicketsDone' } : s));
  setWorkflows({ app: noReviewed });
  const r = workflowFor('app');
  assert.equal(r.source, 'builtin');
  assert.ok(r.errors.some((e) => /reviews by pull request/.test(e)));
  assert.ok(!r.errors.includes('the repo profile is still being read'));
});

test('workflowFor: pr false from a loaded profile with no review.pr does not require "reviewed"', async () => {
  setProfile({});
  await primed('app');
  const noReviewed = fiveStage.map((s) => (s.id === 'build' ? { ...s, done: 'allTicketsDone' } : s));
  setWorkflows({ app: noReviewed });
  assert.deepEqual(workflowFor('app'), { stages: noReviewed, source: 'repo', errors: [] });
});

test('only own settings keys select a workflow, including a literal constructor or __proto__', () => {
  for (const repo of ['constructor', 'toString', '__proto__']) {
    setWorkflows({ app: fiveStage });
    assert.equal(workflowFor(repo).source, 'builtin');
    assert.ok(!workflowFor(repo).errors.includes('the workflow has no stages'));
    setWorkflows({ default: { stages: defaultEntry } });
    assert.equal(workflowFor(repo).source, 'default');
    setWorkflows({ [repo]: { stages: fiveStage } });
    assert.equal(workflowFor(repo).source, 'repo');
  }
  assert.match(validateWorkflow({ stages: fiveStage, automatic: true }).errors.join(), /automatic/);
  assert.ok(validateWorkflow([Object.create(fiveStage[0]), ...fiveStage.slice(1)]).errors.length);
});

test('reject malformed optional fields, ambiguous pin names and out-of-order evidence', () => {
  for (const [key, values] of Object.entries({
    auto: ['false', 1, null, {}], final: ['true', 0, []], aliases: ['word', [1], [' '], {}],
    next: [false, [null]], start: [false, ''], startLabel: [2, 'x\ny'], tab: [{}], view: [[]],
  })) {
    for (const value of values) {
      const bad = [{ ...fiveStage[0], [key]: value }, ...fiveStage.slice(1)];
      const { errors, stages } = validateWorkflow(bad);
      assert.deepEqual(stages, []);
      assert.ok(errors.some(e => e.includes('plant') && e.includes(key)), errors.join());
    }
  }
  const override = (patch) => validateWorkflow([{ ...fiveStage[0], ...patch }, ...fiveStage.slice(1)]).errors;
  assert.ok(override({ aliases: ['SHIP'] }).length);
  assert.ok(override({ done: 'delivered' }).length);
  assert.ok(override({ done: 'monitored' }).length);
  assert.deepEqual(override({ auto: false, final: false }), []);
});

test('names round-trip through one-line writes and signals, and controls need real destinations', () => {
  const errors = patch => validateWorkflow([{ ...fiveStage[0], ...patch }, ...fiveStage.slice(1)]).errors.join();
  for (const [field, value] of [['label', 'Code  check'], ['aliases', ['Code\tcheck']], ['tab', 'invalid'],
    ['view', 'closed'], ['start', 'unknown'], ['start', 'ticket'], ['startLabel', 'Unused']]) {
    assert.match(errors({ [field]: value }), new RegExp(field));
  }
  assert.match(errors({ tab: 'plan', view: 'map' }), /view/);
  assert.equal(errors({ start: 'plan', startLabel: 'Write outline', tab: 'work', view: 'map' }), '');
});
