import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-claude-pick-'));
const callsFile = path.join(root, 'calls.jsonl');
const stub = path.join(root, 'claude.mjs');
fs.writeFileSync(stub, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
const text = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.PICK_CALLS, JSON.stringify({ args, text, schema: JSON.parse(value('--json-schema')), system: value('--system-prompt') }) + '\\n');
console.log(JSON.stringify({ structured_output: JSON.parse(process.env.PICK_ANSWER) }));
`, { mode: 0o755 });
Object.assign(process.env, {
  LYNCEUS_CONFIG_LOCAL: path.join(root, 'no-settings.json'),
  LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_CLAUDE: stub, PICK_CALLS: callsFile,
  LYNCEUS_VAULT: path.join(root, 'vault'), LYNCEUS_PROJECTS: path.join(root, 'projects'),
  LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_PLUGINS: path.join(root, 'plugins'),
  CODEX_HOME: path.join(root, 'codex'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex', 'sessions'),
  LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex', 'archived_sessions'),
});
const { claudeStageChoice, runConf, runOf, runNow } = await import('../src/pick.mjs');
const { pendingCalls } = await import('../src/claude.mjs');
const calls = () => fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(JSON.parse) : [];
const answer = (model, effort) => { process.env.PICK_ANSWER = JSON.stringify({ model, effort, why: 'stub response' }); };
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('stage defaults cover the six stages without asking Claude', () => {
  for (const step of ['plan', 'ticket_review', 'review']) {
    assert.deepEqual(claudeStageChoice(step), { model: 'opus', effort: 'high' });
  }
  for (const step of ['monitor', 'cleanup']) {
    assert.deepEqual(claudeStageChoice(step), { model: 'sonnet', effort: 'medium' });
  }
  assert.deepEqual(claudeStageChoice('deliver'), { model: 'sonnet', effort: 'high' });
  for (const step of ['build', 'research', 'ticketReview', 'toString', '__proto__', undefined]) {
    assert.equal(claudeStageChoice(step), null);
  }
  const choice = claudeStageChoice('plan');
  choice.model = 'fable';
  assert.equal(claudeStageChoice('plan').model, 'opus');
  assert.equal(pendingCalls(), 0);
  assert.equal(calls().length, 0);
});

test('stage defaults respect available models and effort options without substituting a paid alias', () => {
  assert.equal(claudeStageChoice('plan', { models: ['sonnet', 'fable'] }), null);
  assert.equal(claudeStageChoice('review', { models: [] }), null);
  assert.equal(claudeStageChoice('deliver', { efforts: ['medium'] }), null);
  assert.deepEqual(claudeStageChoice('monitor', { models: ['sonnet'], efforts: ['medium'] }), { model: 'sonnet', effort: 'medium' });
});

test('automatic candidate models are configured Claude Code aliases; explicit defaults and picker options survive', () => {
  assert.deepEqual(runConf({ models: ['fable', 'opus', 'claude-sonnet-4-5', 'sonnet'], picker: null }).models, ['opus', 'sonnet']);
  assert.equal(runConf({ picker: null }).picker, null);
  assert.equal(runConf({ picker: 'sonnet' }).picker, 'sonnet');
  for (const models of [[], ['fable'], ['claude-opus-4-5']]) {
    assert.deepEqual(runConf({ models }).models, []);
    assert.equal(runConf({ models }).picker, null);
  }
  assert.equal(runConf({ default: { model: 'custom-model', effort: 'max' } }).model, 'custom-model');
  assert.equal(runConf({ default: { model: 'custom-model', effort: 'max' } }).effort, 'max');
});

test('ticket picks send the revised rubric once, cache it and preserve complete and partial overrides', async () => {
  const before = calls().length;
  answer('sonnet', 'medium');
  const item = { text: 'Implement a scoped feature with tests', note: {} };
  assert.equal(runOf(item).source, 'default');
  const picked = await runNow(item);
  assert.equal(picked.model, 'sonnet');
  assert.equal(picked.effort, 'medium');
  assert.equal(picked.source, 'picked');
  assert.deepEqual(await runNow(item), picked);
  assert.equal(calls().length, before + 1);
  const call = calls().at(-1);
  assert.deepEqual(call.schema.properties.model.enum, ['haiku', 'sonnet', 'opus']);
  assert.ok(!call.schema.properties.effort.enum.includes('max'));
  assert.match(call.system, /sonnet, medium is the default/);
  assert.match(call.system, /sonnet, high: complex but bounded/);
  assert.match(call.system, /opus, high: cross-cutting changes with concurrency/);
  assert.match(call.system, /data migration\/integrity risks/);
  assert.match(call.system, /release, deployment and rollback risks/);
  assert.match(call.system, /haiku, low: only a trivial mechanical edit/);
  assert.match(call.system, /never fable/);
  assert.ok(call.args.includes('--safe-mode'));
  assert.equal(call.args[call.args.indexOf('--max-budget-usd') + 1], '0.1');
  assert.equal((await runNow({ ...item, note: { model: 'opus' } })).model, 'opus');
  assert.equal((await runNow({ ...item, note: { effort: 'high' } })).effort, 'high');
  for (const model of ['opus', 'fable', 'custom-model']) {
    const explicit = await runNow({ text: `Explicit ${model}`, note: { model, effort: 'max' } });
    assert.equal(explicit.model, model);
    assert.equal(explicit.effort, 'max');
    assert.equal(explicit.source, 'note');
  }
  assert.equal((await runNow({ text: 'Codex task', note: { provider: 'codex', model: 'gpt-5.3-codex' } })).provider, 'codex');
  assert.equal(calls().length, before + 1);
});

test('out-of-range automatic answers fall back without saving a bad pick or retrying on a page view', async () => {
  for (const [model, effort] of [['fable', 'high'], ['claude-opus-4-5', 'high'], ['sonnet', 'max']]) {
    answer(model, effort);
    const item = { text: `Invalid response ${model}/${effort}`, note: {} };
    const before = calls().length;
    const result = await runNow(item);
    assert.equal(result.source, 'default');
    assert.equal(result.model, 'sonnet');
    assert.equal(result.effort, 'medium');
    assert.match(result.how, /answer out of range/);
    assert.equal(runOf(item, { build: true }).source, 'default');
    assert.equal(calls().length, before + 1);
    assert.equal(pendingCalls(), 0);
  }
});

test('concurrent requests for the same ticket share one paid pick', async () => {
  answer('opus', 'high');
  const before = calls().length;
  const item = { text: 'Coordinate a data migration with concurrent release jobs', note: {} };
  const results = await Promise.all([runNow(item), runNow(item), runNow(item)]);
  for (const result of results) {
    assert.equal(result.model, 'opus');
    assert.equal(result.effort, 'high');
    assert.equal(result.source, 'picked');
  }
  assert.equal(calls().length, before + 1);
});

test('automatic Haiku picks omit unsupported effort in the worker and form', async () => {
  const { startRun } = await import('../public/provider.js');
  answer('haiku','low');
  const picked = await runNow({text:'Correct one literal in the widget caption',note:{}});
  assert.equal(picked.model,'haiku');
  assert.equal(picked.effort,'');
  assert.equal(startRun('ticket', picked, runConf()).effort,'');
});
