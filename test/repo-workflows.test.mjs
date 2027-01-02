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
const { profileNow, settleProfiles, profileOf } = await import('../src/profile.mjs');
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
      if (f.reviewBlock) {
        assert.match(next, /^Do now: Reviewed code state is unknown\. Stop\./m);
        assert.doesNotMatch(next, /^Do now: .*do \{/m);
      } else assert.ok(lines(next, 'Do now: ').some(line => line.includes(`"step":"${step}"`)), next);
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
  for (const repo of ['cold', 'default']) profileOf(at('projects', repo));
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
  assert.match(guidance[0], /Reviewed code state is unknown\. Stop\./);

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

test('one scan crosses two satisfied auto stages and persists the final label in one write', async () => {
  const key = 'adjacent/work';
  configure({ adjacent });
  feature(key, { header: '**Stage:** Soak', reviewed: true, delivered: true });
  await profileNow(at('projects/adjacent'));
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
  put('Plans/constructor/project.md', '# Project\n');
  feature(key, { reviewed: true });
  assert.match(mcp('features'), /^- constructor · /m);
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
  await profileNow(at('projects/flags'));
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

const short = custom.filter(s => ['delivered', 'monitored', 'closed'].includes(s.done));
const profile = (repo, config) => fs.writeFileSync(at('profiles', repo + '.json'), JSON.stringify({ config }));

test('short workflows cannot deliver or finish with open tickets, tasks or review comments', async () => {
  const key = 'short/work';
  configure({ short: short.filter(s => !s.auto) });
  feature(key, { reviewed: true });
  page(key);
  await settleProfiles();
  const ticket = 'Plans/short/work/issues/01-change.md';
  put(ticket, '# Change\n**Status:** ready\n');
  const blocked = async () => {
    const f = page(key);
    checkStages(f, [short[0], short[2]], 'Ship');
    assert.equal(f.finished, false);
    assert.equal(f.deliver.prompt, null);
    assert.equal(f.deliver.open, false);
    assert.equal(f.steps.find(s => s.step === 'close').offered, false);
    assert.match(mcp('features'), /short\/work · Ship/);
    assert.doesNotMatch(await mcp('next', key), /^Do now: .*"step":"deliver"/m);
    assert.throws(() => pin(key, 'Archive'), /ticket|task|review/i);
    assert.throws(() => act({ action: 'close', file: home(key), tasks: 'keep' }), /ticket|task|review/i);
  };
  await blocked();
  feature(key, { delivered: true, header: '**Stage:** Archive' });
  put(ticket, '# Change\n**Status:** ready\n');
  await blocked();
  put(ticket, '# Change\n**Status:** done\n');
  const before = read(key);
  put(home(key), before + '\n## Tasks\n- [ ] Finish it\n');
  await blocked();
  put(home(key), before);
  put('Plans/short/work/reviews/round-2.md', '# Review\n- [/] Fix this\n');
  await blocked();
  put('Plans/short/work/reviews/round-2.md', '# Review\n- [x] Fixed\n');
  assert.equal(page(key).finished, true);
});

test('Close cannot use a cached non-PR profile during refresh', async () => {
  const key = 'refresh/work';
  configure({ refresh: short });
  profile('refresh', {});
  feature(key, { reviewed: true, delivered: true, header: monitored });
  page(key);
  await settleProfiles();
  assert.equal(page(key).finished, true);
  const before = read(key);
  profile('refresh', { review: { pr: 'open' } });
  assert.throws(() => act({ action: 'close', file: home(key), tasks: 'keep' }), /reviewed/);
  assert.match(page(key).workflowErrors.join(), /still being read/);
  await settleProfiles();
  assert.match(page(key).workflowErrors.join(), /reviewed/);
  assert.equal(page(key).finished, false);
  assert.equal(read(key), before);
});

test('a configured pin must match the entire name before an automatic move', async () => {
  const key = 'whole/work';
  configure({ whole: custom });
  for (const word of ['Soak test', 'monitor later', 'ship it']) {
    feature(key, { reviewed: true, delivered: true, header: '**Stage:** ' + word + '\n' + monitored });
    await profileNow(at('projects/whole'));
    const before = read(key);
    writeMovedStages();
    assert.equal(read(key), before);
    assert.equal(page(key).stalePin.word, word);
    assert.throws(() => pin(key, 'Inspect'), /Remove the unknown stage/);
    pin(key, '');
    assert.equal(page(key).stalePin, null);
  }
});

test('a removed worktree keeps the merged branch from the profile', async () => {
  const key = 'prefix/work';
  configure({ prefix: custom });
  profile('prefix', { git: { branch_prefix: 'local' } });
  feature(key, { reviewed: true, delivered: true, header: monitored });
  const dir = at('projects/prefix');
  execFileSync('git', ['-C', dir, 'branch', '-m', 'work', 'local-work']);
  const before = read(key);
  put(home(key), before + '\n## Worktrees\n- prefix: ' + dir + '-work — branch local-work\n');
  page(key);
  await settleProfiles();
  assert.equal(page(key).finished, true);
  put(home(key), before);
  assert.equal(page(key).finished, true);
  act({ action: 'close', file: home(key), tasks: 'keep' });
  assert.match(read(key), /\*\*Closed:\*\*/);
});

test('tickets CLI waits for the selected profile just like warm MCP tickets', async () => {
  const key = 'opt/work';
  configure({ opt: short });
  const dir = at('projects/opt-work');
  fs.mkdirSync(dir);
  feature(key, { reviewed: true, header: '\n## Worktrees\n- opt: ' + dir + ' — branch work' });
  page(key);
  await settleProfiles();
  const cli = execFileSync(process.execPath, ['src/tickets.mjs', 'work'], {
    env: { ...process.env, STUB_PROFILE_DELAY: '100' }, encoding: 'utf8', timeout: 15000,
  });
  assert.match(cli, /stage: Ship\nStages: Ship → Soak → Archive/);
  assert.deepEqual(lines(cli, 'stage'), lines(mcp('tickets', key), 'stage'));
});

test('the current stage selects an offered planning step and its label', async () => {
  const key = 'outline/work';
  configure({ outline: [{ ...custom[0], start: 'plan', startLabel: 'Write outline', tab: 'decisions' }, ...custom.slice(1)] });
  feature(key, { header: '**Stage:** Outline' });
  const f = page(key);
  const plan = f.steps.find(s => s.step === 'plan');
  assert.equal(plan.offered, true);
  assert.equal(plan.label, 'Write outline');
  assert.equal(plan.stage, true);
  assert.equal(f.stages[0].tab, 'decisions');
  assert.match(await mcp('next', key), /"Write outline"/);
});

test('settings reload errors block automatic and manual changes without leaking file contents', async () => {
  const key = 'reload/work';
  feature(key, { header: '**Stage:** Monitor\n' + monitored, reviewed: true, delivered: true });
  await profileNow(at('projects/reload'));
  const before = read(key);
  for (const broken of ['{"workflows":{"private text":', null]) {
    if (broken) fs.writeFileSync(settings, broken);
    else {
      fs.unlinkSync(settings);
      fs.mkdirSync(settings);
    }
    try {
      const row = page(key);
      assert.match(row.workflowErrors.join(), /reload workflow settings/);
      assert.doesNotMatch(row.workflowErrors.join(), /private text/);
      assert.equal(row.finished, false);
      assert.throws(() => pin(key, 'Done'), /settings/);
      writeMovedStages();
      assert.equal(read(key), before);
    } finally {
      if (!broken) fs.rmdirSync(settings);
    }
  }
  configure();
  writeMovedStages();
  assert.equal(read(key), before.replace('**Stage:** Monitor', '**Stage:** Done'));
});

test('the listed feature profile requires review while loading and after it settles', async () => {
  const key = 'policy/work';
  const dir = at('projects/policy-work');
  fs.mkdirSync(dir);
  profile('policy-work', { review: { pr: '/open-pr' } });
  configure({ policy: [short[0], short[2]] });
  feature(key, { header: '\n## Worktrees\n- policy: ' + dir + ' — branch work' });
  execFileSync('git', ['init', '-q', '--bare', at('origin.git')]);
  execFileSync('git', ['-C', at('projects/policy'), 'remote', 'add', 'origin', at('origin.git')]);
  await profileNow(at('projects/policy'));
  const cold = page(key);
  await settleProfiles();
  const warm = page(key);
  assert.equal(warm.review.pr.step, '/open-pr');
  for (const f of [warm, cold]) {
    assert.match(f.workflowErrors.join(), /reviewed/);
    assert.equal(f.deliver.open, false);
    assert.equal(f.steps.find(s => s.step === 'deliver').offered, false);
  }
  assert.match(cold.workflowErrors.join(), /still being read/);
  assert.doesNotMatch(await mcp('next', key), /^Do now: .*"step":"deliver"/m);
  assert.throws(() => pin(key, 'Ship'), /reviewed/);
  profile('policy-work', {});
  await profileNow(at('projects/policy'));
  assert.match(page(key).workflowErrors.join(), /reviewed/);
  await settleProfiles();
  assert.equal(page(key).deliver.open, true);
  profile('policy', { review: { pr: '/main-pr' } });
  page(key);
  await settleProfiles();
  assert.match(page(key).workflowErrors.join(), /reviewed/, 'the main checkout requirement remains in force');
});

test('legacy built-in pins accept punctuation and suffixes, configured names remain exact', () => {
  const key = 'legacy/pin';
  for (const word of ['Monitor: awaiting checks', 'monitoring', 'Review—later']) {
    put(home(key), '# Legacy\n**Stage:** ' + word + '\n');
    const f = page(key);
    assert.equal(f.stage, word.startsWith('Review') ? 'Build and review' : 'Monitor');
    assert.equal(f.stageSource, 'note');
    assert.equal(f.stalePin, null);
    assert.equal(f.stages.find(s => s.id === 'plan').allowed, true);
  }
  configure({ legacy: custom });
  put(home(key), '# Legacy\n**Stage:** Monitor: awaiting checks\n');
  assert.equal(page(key).stalePin.word, 'Monitor: awaiting checks');
});

test('a cancelled ticket cannot hide completed tasks or count as active work', async () => {
  const key = 'mixed/work';
  configure({ mixed: [short[0], short[2]] });
  const task = mark => put(home(key), '# Mixed\n**Kind:** feature\n\n## Tasks\n- [' + mark + '] Prepare\n');
  task('x');
  await profileNow(at('projects/mixed'));
  assert.equal(page(key).stage, 'Archive');
  put('Plans/mixed/work/issues/01-old.md', '# Old\n**Status:** cancelled\n');
  const f = page(key);
  assert.equal(f.stage, 'Archive');
  assert.equal(f.closeBlock, null);
  assert.deepEqual(f.progress, { unit: 'tasks', done: 1, total: 1 });
  task('-');
  assert.equal(page(key).stage, 'Ship');
  assert.throws(() => act({ action: 'close', file: home(key), tasks: 'keep' }), /Finish the tickets/);
  task('x');
  act({ action: 'close', file: home(key), tasks: 'keep' });
  assert.match(read(key), /\*\*Closed:\*\*/);
});

test('a done ticket and an open task hold configured Build, review and delivery', async () => {
  const key = 'mixbuild/work';
  feature(key, { reviewed: true, header: '\n## Tasks\n- [ ] Still open' });
  await profileNow(at('projects/mixbuild'));
  const build = { id: 'build', label: 'Build', done: 'allTicketsDone' };
  configure({ default: [build, ...custom] });
  const f = page(key);
  assert.equal(f.stage, 'Build');
  assert.equal(f.allDone, false);
  assert.deepEqual(f.progress, { unit: 'items', done: 1, total: 2 });
  assert.throws(() => pin(key, 'Outline'), /Complete Build/);
  configure({ mixbuild: custom });
  assert.equal(page(key).stage, 'Inspect');
  assert.equal(page(key).workState, 'Partly done');
  put(home(key), read(key).replace('[ ]', '[-]'));
  assert.equal(page(key).stage, 'Ship');
  configure();
  put(home(key), read(key).replace('[-]', '[ ]'));
  assert.equal(page(key).stage, 'Deliver', 'built-in review stays ticket-first');
});

test('unconfigured vault scans start no profile loaders for note-only projects', async () => {
  const { scanVault } = await import('../src/vault.mjs');
  await settleProfiles();
  const log = at('scan.log');
  const previous = process.env.STUB_PROFILE_LOG;
  process.env.STUB_PROFILE_LOG = log;
  try {
    for (let i = 0; i < 8; i++) put(`Plans/notes-${i}/project.md`, '# Notes\n');
    for (const entries of [undefined, {}, { unrelated: custom }]) {
      configure(entries);
      assert.equal(scanVault().features.filter(f => f.workflowSource === 'builtin').length, 8);
      await settleProfiles();
      assert.equal(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', '');
    }
  } finally {
    if (previous === undefined) delete process.env.STUB_PROFILE_LOG;
    else process.env.STUB_PROFILE_LOG = previous;
  }
});

test('a session-derived PR folder requires review before delivery, including on a cold read', async t => {
  const key = 'prior/work';
  const dir = at('projects/prior-session');
  fs.mkdirSync(dir);
  profile('prior-session', { review: { pr: '/open-pr' } });
  configure({ prior: [short[0], short[2]] });
  feature(key);
  execFileSync('git', ['init', '-q', '--bare', at('prior.git')]);
  execFileSync('git', ['-C', at('projects/prior'), 'remote', 'add', 'origin', at('prior.git')]);
  const id = '01550000-1234-4321-8123-000000000044';
  const timestamp = '2026-12-01T10:00:00Z';
  const log = at('codex/sessions', 'rollout-test-' + id + '.jsonl');
  t.after(() => fs.unlinkSync(log));
  fs.writeFileSync(log, [
    { type: 'session_meta', payload: { id, cwd: dir, timestamp } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Review ' + at('vault', home(key)) } },
  ].map(row => JSON.stringify({ timestamp, ...row })).join('\n') + '\n');
  const { ingest } = await import('../src/store.mjs');
  await ingest();
  await profileNow(at('projects/prior'));
  const cold = page(key);
  await settleProfiles();
  const warm = page(key);
  assert.equal(warm.startDirs[0], dir);
  assert.equal(warm.review.pr.step, '/open-pr');
  for (const f of [warm, cold]) {
    assert.match(f.workflowErrors.join(), /reviewed/);
    assert.equal(f.deliver.open, false);
    assert.equal(f.steps.find(s => s.step === 'deliver').offered, false);
  }
  assert.match(cold.workflowErrors.join(), /still being read/);
  assert.doesNotMatch(await mcp('next', key), /^Do now: .*"step":"deliver"/m);
  assert.throws(() => pin(key, 'Ship'), /reviewed/);
  // A standalone automatic scan must resolve the same folder as the page.
  configure({ prior: [{ id: 'plan', label: 'Plan', done: 'hasPlan', auto: true }, short[0], short[2]] });
  const pinned = read(key) + '**Stage:** Plan\n';
  put(home(key), pinned);
  writeMovedStages();
  assert.equal(read(key), pinned);
  configure({ prior: [short[0], short[2]] });
  put(home(key), pinned.replace('**Stage:** Plan\n', ''));
  profile('prior-session', {});
  await profileNow(at('projects/prior'));
  assert.equal(page(key).deliver.open, false);
  await settleProfiles();
  assert.equal(page(key).deliver.open, true);
  assert.match(execFileSync(process.execPath, ['src/tickets.mjs', key], { encoding: 'utf8' }), /Stages: Ship → Archive/);
});
