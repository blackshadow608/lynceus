import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import builtin from '../workflow.json' with { type: 'json' };
import workflows from './fixtures/repo-workflows.json' with { type: 'json' };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-repo-workflows-'));
const at = (...parts) => path.join(root, ...parts);
const stub = (name) => path.join(import.meta.dirname, `stub-${name}.mjs`);
const settings = at('config.local.json');
Object.assign(process.env, {
  LYNCEUS_CONFIG_LOCAL: settings, LYNCEUS_VAULT: at('vault'), LYNCEUS_DATA: at('data'),
  LYNCEUS_PROJECTS: at('projects'), LYNCEUS_SESSIONS: at('sessions'), LYNCEUS_USAGE_DIR: at('usage'),
  LYNCEUS_PLUGINS: at('plugins'), LYNCEUS_PLUGIN_STAGING: at('staging'), LYNCEUS_PLUGIN_MANAGED: at('managed'),
  CODEX_HOME: at('codex'), LYNCEUS_CODEX_SESSIONS: at('codex/sessions'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: at('codex/archive'),
  LYNCEUS_CODEX: stub('codex'), LYNCEUS_CLAUDE: stub('claude'), STUB_STATE: at('state.json'),
  LYNCEUS_PROFILE_CMD: stub('profile'), LYNCEUS_PROFILES: at('profiles'),
  LYNCEUS_GH: stub('gh'), STUB_GH_STATE: at('gh.json'),
});
for (const dir of ['vault/Workflow', 'sessions', 'codex/sessions', 'projects', 'profiles']) fs.mkdirSync(at(dir), { recursive: true });

const { board, writeMovedStages, startSession } = await import('../src/model.mjs');
const { featureWithSteps } = await import('../src/steps.mjs');
const { TOOLS } = await import('../src/mcp-tools.mjs');
const { act } = await import('../src/write.mjs');
const { canMove, validateWorkflow } = await import('../src/workflow-config.mjs');
const { settleProfiles } = await import('../src/profile.mjs');
const { settle } = await import('../src/stagegit.mjs');

const configure = (entries) => fs.writeFileSync(settings, JSON.stringify({ workflows: entries }));
const home = (key) => `Plans/${key}.md`;
const read = (key) => fs.readFileSync(at('vault', home(key)), 'utf8');
const pin = (key, value) => act({ action: 'key', file: home(key), key: 'Stage', value });
const page = (key) => featureWithSteps(key, { visit: false });
const mcp = (name, key) => TOOLS.find(t => t.name === name).handler({ key });
const lines = (text, prefix) => text.split('\n').filter(line => line.startsWith(prefix));
const monitored = '**Monitored:** 2026-12-26 ok verified';

function put(rel, text) {
  const file = at('vault', rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function feature(key, { header = '', reviewed = false, delivered = false } = {}) {
  const [repo] = key.split('/');
  const dir = at('projects', repo);
  if (!fs.existsSync(dir)) execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  if (delivered) {
    const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=t@t', ...args]);
    git('commit', '-q', '--allow-empty', '-m', 'delivered work');
    git('update-ref', 'refs/heads/' + key.split('/')[1], 'HEAD');
  }
  put(home(key), `# ${key}\n\n**Kind:** feature\n${header}\n`);
  put(`Plans/${key}/issues/01-change.md`, `# Change\n\n**Status:** done\n**Repo:** ${repo}\n`);
  if (reviewed) put(`Plans/${key}/reviews/round-1.md`, `# Review\n\n**Repo:** ${repo}\n- [x] Checked\n`);
}

beforeEach(() => {
  fs.rmSync(at('vault/Plans'), { recursive: true, force: true });
  configure(); // No workflows key.
});
after(async () => {
  await Promise.all([settleProfiles(), settle()]);
  try {
    assert.equal(fs.existsSync(at('gh.json.calls')), false);
    assert.equal(fs.existsSync(at('state.json.p.log')), false);
    assert.deepEqual(fs.readdirSync(at('sessions')), []);
    assert.deepEqual(fs.readdirSync(at('codex/sessions')), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function checkStages(f, defs, current) {
  const shape = ({ id, label, done }) => ({ id, label, done });
  assert.deepEqual(f.stages.map(shape), defs.map(shape), f.key);
  assert.equal(f.stage, current);
  assert.deepEqual(f.stages.filter(s => s.state === 'current').map(s => s.label), [current]);
}

// MCP calls its resume brief "feature". Each read reports the current label.
// The open-features list drops a feature as soon as it reaches the final stage.
async function checkReads(f, list) {
  const { key, stage, finished } = f;
  const rows = lines(list, `- ${key} · `);
  assert.deepEqual(rows.map(row => row.split(' · ')[1]), finished ? [] : [stage]);
  const brief = mcp('feature', key);
  assert.ok(brief.includes(`- Stage: ${stage} (`), brief);
  const tickets = mcp('tickets', key);
  assert.deepEqual(lines(tickets, 'stage: '), [`stage: ${stage}`]);
  assert.ok(tickets.includes(`Plans/${key}/issues/01-change.md`), tickets);
  const next = await mcp('next', key);
  assert.equal(next.split('\n')[0], `${key} · stage ${stage}${f.stageSource === 'note' ? ' (set by hand in the note)' : ''}`);
  const sequence = 'Stages: ' + f.stages.map(s => s.label).join(' → ');
  for (const text of [brief, next, tickets, ...rows]) assert.ok(text.includes(sequence), text);
  const current = f.stages.find(s => s.state === 'current');
  assert.ok(next.includes(`To leave ${stage}: ${current.rule}`));
  for (const [step, fact] of [['deliver', 'delivered'], ['monitor', 'monitored']]) {
    const action = f.steps.find(s => s.step === step);
    assert.equal(action.offered, current.done === fact);
    if (action.offered) {
      assert.ok(lines(next, 'Do now: ').some(line => line.includes(`"step":"${step}"`)), next);
    } else {
      const label = f.stages.find(s => s.done === fact).label;
      assert.equal(action.why, `the stage is ${stage}, not ${label}`);
      assert.ok(next.includes(`- ${step}: ${action.why}`));
    }
  }
  return next;
}

test('cold profiles and the reserved repo name leave built-in steps and writes available', async () => {
  const keys = ['cold/work', 'default/work'];
  for (const key of keys) feature(key, { reviewed: true });
  const rows = board().features;
  const list = mcp('features');
  for (const key of keys) {
    const row = rows.find(f => f.key === key);
    checkStages(row, builtin.stages, 'Deliver');
    assert.ok(row.workflowErrors.includes('the repo profile is still being read'));
    assert.equal(row.stages.find(s => s.id === 'monitor').allowed, true);
    assert.ok(list.includes(`- ${key} · Deliver`));
    assert.match(mcp('feature', key), /^Workflow: the repo profile is still being read$/m);
    assert.match(mcp('tickets', key), /^stage: Deliver$/m);
    pin(key, 'Monitor');
  }
  await settleProfiles();
  for (const key of keys) {
    const f = page(key);
    checkStages(f, builtin.stages, 'Monitor');
    const next = await checkReads(f, mcp('features'));
    if (key === 'default/work') assert.match(next, /^Workflow: .*always means the fallback/m);
    else assert.deepEqual(f.workflowErrors, []);
    put(home(key), read(key) + monitored + '\n');
    writeMovedStages();
    assert.match(read(key), /^\*\*Stage:\*\* Done$/m);
    assert.equal(page(key).finished, true);
  }
});

const a = 'plain/work';
const b = 'custom/work';
const { custom, broken, adjacent } = workflows;

test('one Board and MCP list keep two workflows separate, including the same manual destination', async () => {
  feature(a, { reviewed: true });
  feature(b);
  board();
  await settleProfiles();
  const baseline = page(a);
  assert.equal(baseline.stages.length, 7);
  const guidance = lines(await mcp('next', a), 'Do now: ');
  assert.match(guidance[0], /"step":"deliver"/);

  configure({ custom });
  const rows = board().features;
  const list = mcp('features');
  assert.equal(rows.length, 2);
  const plain = page(a);
  const other = page(b);
  assert.equal(other.stages.length, 5);
  for (const [f, defs, stage, source] of [[plain, builtin.stages, 'Deliver', 'builtin'], [other, custom, 'Inspect', 'repo']]) {
    const row = rows.find(r => r.key === f.key);
    checkStages(row, defs, stage);
    checkStages(f, defs, stage);
    assert.equal(row.workflowSource, source);
    assert.equal(f.workflowSource, source);
    assert.equal(f.stageSource, 'files');
    assert.deepEqual(row.stages, f.stages);
    assert.deepEqual(f.workflowErrors, []);
  }
  assert.equal(plain.workState, 'Deliver');
  assert.equal(other.workState, 'Ready for review');
  assert.deepEqual(plain.stages, baseline.stages);
  assert.equal(plain.stage, baseline.stage);
  assert.deepEqual(plain.steps, baseline.steps);
  assert.deepEqual(lines(await checkReads(plain, list), 'Do now: '), guidance);
  assert.match(await checkReads(other, list), /^Do now: .*"step":"review".*for stage Inspect$/m);

  const soak = other.stages.find(s => s.id === 'soak');
  assert.equal(soak.allowed, false);
  assert.equal(soak.why, '"inspect" may not move to "soak"');
  const before = read(b);
  assert.throws(() => pin(b, 'Monitor'), { message: soak.why });
  assert.equal(read(b), before);
  pin(a, 'Monitor');
  assert.equal(page(a).stage, 'Monitor');
  assert.match(read(a), /^\*\*Stage:\*\* Monitor$/m);
});

test('each step of both sequences reaches the page and the four MCP reads in order', async () => {
  feature(a, { reviewed: true });
  const walk = 'walk/work';
  feature(walk, { reviewed: true, delivered: true });
  const manual = custom.map(s => ({ ...s, auto: false }));
  configure({ walk: { stages: manual } });
  for (const [key, defs] of [[a, builtin.stages], [walk, manual]]) {
    for (const stage of defs) {
      if (stage.final && key === walk) put(home(key), read(key) + monitored + '\n');
      pin(key, stage.label);
      const f = page(key);
      checkStages(f, defs, stage.label);
      assert.equal(f.stageSource, 'note');
      assert.equal(f.finished, !!stage.final);
      await checkReads(f, mcp('features'));
    }
  }
});

// Exercise the actual Stage writer for every destination, including the
// current stage (inspectable on the page), ids and old names.
function checkBlocked(f, reason, message) {
  const before = read(f.key);
  for (const stage of f.stages) {
    if (stage.state !== 'current') {
      assert.equal(stage.allowed, false);
      assert.equal(stage.why, reason);
    }
    for (const name of [stage.id, stage.label, ...(stage.aliases || [])]) {
      assert.throws(() => pin(f.key, name), { message });
      assert.equal(read(f.key), before);
    }
  }
  writeMovedStages();
  assert.equal(read(f.key), before);
  pin(f.key, '');
  assert.equal(read(f.key), before.replace(/^\*\*Stage:\*\* .*\n\n?/m, ''));
  const computed = page(f.key);
  assert.equal(computed.stageSource, 'files');
  assert.equal(computed.stalePin, null);
  return computed;
}

test('a malformed third entry reports every error and blocks automatic and manual fallback moves', async () => {
  const key = 'broken/work';
  feature(a, { reviewed: true });
  feature(b);
  feature(key, { header: `**Stage:** Monitor\n${monitored}` });
  configure({ custom, broken });
  board();
  await settleProfiles();
  const rows = board().features;
  checkStages(rows.find(f => f.key === a), builtin.stages, 'Deliver');
  checkStages(rows.find(f => f.key === b), custom, 'Inspect');
  const f = page(key);
  const errors = validateWorkflow(broken).errors;
  assert.equal(errors.length, 2);
  assert.equal(f.workflowSource, 'builtin');
  assert.deepEqual(f.workflowErrors, errors);
  assert.equal(f.stageMoved, null);
  checkStages(f, builtin.stages, 'Build and review');
  const next = await checkReads(f, mcp('features'));
  assert.deepEqual(lines(next, 'Workflow: '), errors.map(e => `Workflow: ${e}`));
  const computed = checkBlocked(f, errors[0], `Cannot set the stage because ${errors[0]}.`);
  checkStages(computed, builtin.stages, 'Build and review');
  assert.throws(() => pin(key, 'Deliver'), { message: `Cannot set the stage because ${errors[0]}.` });
  assert.throws(() => pin(b, 'Ship'), /Inspect/);
  feature(b, { reviewed: true, header: '**Stage:** Inspect' });
  pin(b, 'Ship');
  assert.equal(page(b).stage, 'Ship');
});

test('dropping a pinned stage keeps the computed label and blocks changes until Compute it', async () => {
  feature(b);
  pin(b, 'Tickets');
  assert.equal(page(b).stage, 'Tickets');
  configure({ custom });
  await settleProfiles();
  const f = page(b);
  checkStages(f, custom, 'Inspect');
  assert.equal(f.stageSource, 'files');
  assert.deepEqual(f.workflowErrors, []);
  const labels = custom.map(s => s.label);
  assert.deepEqual(f.stalePin, { word: 'Tickets', labels });
  const next = await checkReads(f, mcp('features'));
  assert.deepEqual(lines(next, 'Stale pin: '), [`Stale pin: "Tickets". This workflow accepts ${labels.join(', ')}.`]);
  const why = 'Remove the unknown stage "Tickets" first.';
  const computed = checkBlocked(f, why, why);
  assert.equal(computed.stage, 'Inspect');
  assert.throws(() => pin(b, 'Ship'), /Inspect/);
  feature(b, { reviewed: true, header: '**Stage:** Inspect' });
  pin(b, 'Ship');
  assert.equal(page(b).stage, 'Ship');
});

for (const [invalid, error] of [
  [custom.filter(s => s.done !== 'delivered'), 'no stage is bound to the fact "delivered"'],
  [custom.map(s => s.final ? { ...s, done: 'end' } : s), 'the final stage is not bound to the fact "closed"'],
]) {
  test(`unsafe workflow falls back without advancing Monitor when ${error}`, () => {
    assert.deepEqual(validateWorkflow(invalid), { stages: [], errors: [error] });
    feature(b, { header: `**Stage:** Monitor\n${monitored}` });
    configure({ custom: invalid });
    const f = page(b);
    assert.equal(f.workflowSource, 'builtin');
    assert.ok(f.workflowErrors.includes(error));
    assert.equal(f.finished, false);
    assert.equal(f.stageMoved, null);
    checkStages(f, builtin.stages, 'Build and review');
    checkBlocked(f, error, `Cannot set the stage because ${error}.`);
  });
}

test('one scan crosses two satisfied auto stages and persists the final label in one write', () => {
  const key = 'adjacent/work';
  configure({ adjacent });
  feature(key, { header: '**Stage:** Soak', reviewed: true, delivered: true });
  const audit = `Plans/${key}/audit.md`;
  put(audit, '- [ ] Check the release\n');
  const before = read(key);
  const move = canMove(adjacent, 'soak', 'archive');
  assert.equal(move.ok, false);
  assert.throws(() => pin(key, 'Archive'), { message: move.why });
  assert.equal(read(key), before);

  const verified = before + monitored + '\n';
  put(home(key), verified);
  assert.deepEqual(page(key).stageMoved, { from: 'Soak', to: 'Audit' });
  assert.equal(read(key), verified);
  put(audit, '- [x] Check the release\n');
  const f = board().features.find(row => row.key === key);
  checkStages(f, adjacent, 'Archive');
  assert.equal(f.finished, true);
  assert.deepEqual(f.stageMoved, { from: 'Soak', to: 'Archive' });
  assert.equal(read(key), verified);
  writeMovedStages();
  assert.equal(read(key), verified.replace('**Stage:** Soak', '**Stage:** Archive'));
  assert.equal(page(key).stageMoved, null);
});

test('constructor gets the ordinary Board and MCP workflow and can still move', async () => {
  const key = 'constructor/work';
  configure({ custom });
  feature(key, { reviewed: true });
  const row = board().features.find(f => f.key === key);
  checkStages(row, builtin.stages, 'Deliver');
  await settleProfiles();
  await checkReads(page(key), mcp('features'));
  pin(key, 'Monitor');
  checkStages(page(key), builtin.stages, 'Monitor');
});

test('bad flags leave pins alone, boolean false holds a pin, true advances with proof', async () => {
  const key = 'flags/work';
  feature(key, { reviewed: true, delivered: true, header: '**Stage:** Monitor\n' + monitored });
  const before = read(key);
  for (const auto of ['false', false, true]) {
    configure({ flags: custom.map(s => s.auto ? { ...s, auto } : s) });
    const f = page(key);
    const next = await mcp('next', key);
    if (auto === 'false') {
      assert.match(next, /boolean for "auto"/);
      assert.equal(f.monitor.open, false);
      assert.equal(f.finished, false);
      assert.throws(() => pin(key, 'Done'), /boolean/);
    } else {
      assert.equal(f.stage, auto ? 'Archive' : 'Soak');
      assert.equal(f.finished, auto);
      assert.equal(f.monitor.open, !auto);
    }
    writeMovedStages();
    assert.equal(read(key), auto === true ? before.replace('**Stage:** Monitor', '**Stage:** Archive') : before);
  }
});

test('remote review, delivery and monitoring cannot be inferred from next, manual or automatic pins', async () => {
  const key = 'unsafe/work';
  const dir = at('projects/unsafe');
  feature(key);
  execFileSync('git', ['init', '-q', '--bare', at('remote.git')]);
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', at('remote.git')]);
  const jumps = custom.map(s => s.id === 'inspect' ? { ...s, next: ['archive', 'soak'] } : s);
  configure({ unsafe: { stages: jumps } });
  for (const [header, reviewed] of [
    ['', false], ['**Stage:** Ship', false], ['**Stage:** Archive', false],
    ['**Stage:** Monitor\n' + monitored, true], ['**Stage:** Archive\n' + monitored, true],
  ]) {
    feature(key, { header, reviewed });
    const before = read(key);
    const f = page(key);
    checkStages(f, jumps, 'Inspect');
    assert.equal(f.finished, false);
    assert.equal(f.cleanup, null);
    assert.equal(f.worktree.canRemove, false);
    assert.equal(f.cleanupEligible, false);
    assert.deepEqual(board().features.find(r => r.key === key).stages, f.stages);
    const next = await checkReads(f, mcp('features'));
    if (header) assert.match(next, /Cannot use the stage/);
    for (const action of ['deliver', 'monitor', 'cleanup', 'close']) {
      assert.equal(f.steps.find(s => s.step === action).offered, false);
    }
    for (const stage of f.stages.slice(2)) {
      assert.equal(stage.allowed, false);
      assert.match(stage.why, /Inspect/);
      assert.throws(() => pin(key, stage.label), { message: stage.why });
    }
    assert.throws(() => act({ action: 'key', file: home(key), key: 'Stage', auto: true, value: 'archive' }), /Inspect/);
    assert.throws(() => act({ action: 'close', file: home(key), tasks: 'keep' }), /Inspect/);
    writeMovedStages();
    assert.equal(read(key), before);
  }
  for (const kind of ['deliver', 'monitor', 'cleanup']) {
    await assert.rejects(startSession({ key, kind, cwd: dir, prompt: 'obsolete form', provider: 'codex', dryRun: true }), /no longer available/);
  }
  pin(key, '');
  assert.equal(page(key).blockedPin, null);
});

test('each outstanding fact stops a configured jump, including a default override and an audit', async () => {
  const key = 'proved/work';
  const stages = adjacent.map(s => ({ ...s, next: s.final ? [] : ['archive'] }));
  configure({ default: { stages } });
  feature(key, { reviewed: true, header: '**Stage:** Soak\n' + monitored });
  const before = read(key);
  let f = page(key);
  checkStages(f, stages, 'Ship');
  assert.equal(f.monitor.open, false);
  assert.equal(f.deliver.open, true);
  assert.throws(() => pin(key, 'Soak'), /Ship/);
  assert.throws(() => pin(key, 'Archive'), /Ship/);
  writeMovedStages();
  assert.equal(read(key), before);
  await checkReads(f, mcp('features'));

  const other = 'proved/verified';
  feature(other, { reviewed: true, delivered: true, header: '**Stage:** Archive' });
  f = page(other);
  checkStages(f, stages, 'Soak');
  assert.equal(f.finished, false);
  assert.throws(() => pin(other, 'Archive'), /Soak/);
  await checkReads(f, mcp('features'));
  put(home(other), read(other) + monitored + '\n');
  assert.equal(page(other).stage, 'Audit');
  assert.throws(() => pin(other, 'Archive'), /Audit/);
  pin(other, 'Inspect');
  put('Plans/' + other + '/audit.md', '- [x] Verified\n');
  pin(other, 'Archive');
  assert.equal(page(other).finished, true);
  assert.equal(page(other).steps.find(s => s.step === 'close').offered, true);
  put('Plans/' + other + '/audit.md', '- [ ] Recheck\n');
  assert.equal(page(other).finished, false);
  assert.equal(page(other).stage, 'Audit');
});
