import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-codex-estimates-test-'));
const bin = path.join(root, 'codex.mjs');
const log = path.join(root, 'calls.jsonl');
const reply = path.join(root, 'reply.json');
const release = path.join(root, 'release');
process.env.LYNCEUS_DATA = path.join(root, 'data');
process.env.LYNCEUS_CODEX = bin;
process.env.LYNCEUS_SESSIONS = path.join(root, 'claude-sessions');
process.env.LYNCEUS_CODEX_SESSIONS = path.join(root, 'codex', 'sessions');
process.env.LYNCEUS_CODEX_ARCHIVED_SESSIONS = path.join(root, 'codex', 'archive');
process.env.LYNCEUS_VAULT = path.join(root, 'vault');
fs.mkdirSync(process.env.LYNCEUS_VAULT, { recursive: true });
process.env.ESTIMATE_STUB_LOG = log;
process.env.ESTIMATE_STUB_REPLY = reply;

// Both the real catalog protocol and the estimator's CLI are exercised by a local stub.
fs.writeFileSync(bin, `#!/usr/bin/env node
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
if (args[0] === 'app-server') {
  const row = (model, efforts) => ({ model, supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })), defaultReasoningEffort: efforts[0] });
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
    if (method === 'model/list') console.log(JSON.stringify({ id, result: { data: [row('gpt-6.2-sol', ['low', 'medium']), row('gpt-6.2-astra', ['high', 'xhigh'])] } }));
  }
} else if (args[0] === 'exec') {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const input = JSON.parse(prompt.slice(prompt.indexOf('Input:\\n') + 7));
  const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
  const output = args[args.indexOf('--output-last-message') + 1];
  fs.appendFileSync(process.env.ESTIMATE_STUB_LOG, JSON.stringify({ args, input, schema, cwd: process.cwd(), entries: fs.readdirSync('.') }) + '\\n');
  const reply = fs.existsSync(process.env.ESTIMATE_STUB_REPLY) ? JSON.parse(fs.readFileSync(process.env.ESTIMATE_STUB_REPLY, 'utf8')) : {};
  if (reply.waitFor) {
    for (let i = 0; !fs.existsSync(reply.waitFor) && i < 500; i++) await delay(10);
    if (!fs.existsSync(reply.waitFor)) process.exit(1);
  }
  if (reply.fail) process.exit(1);
  if (reply.missing) process.exit(0);
  const estimates = input.items.map(({ id }) => ({ id, model: 'gpt-6.2-sol', effort: 'low', complexity: 'low', why: 'Small change.' })).reverse();
  fs.writeFileSync(output, reply.raw ?? JSON.stringify(reply.result ?? { estimates }));
  console.log('CLI output can contain diagnostics.');
} else process.exit(2);
`, { mode: 0o700 });

const { estimateRuns, savedEstimate, saveChoice } = await import('../src/codex-estimates.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const item = (id, text = `Implement ${id}`) => ({ id, text });
const estimate = (id) => ({ id, model: 'gpt-6.2-sol', effort: 'low', complexity: 'low', why: 'Small change.' });
const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
const respond = (response) => fs.writeFileSync(reply, JSON.stringify(response));
const reset = () => fs.rmSync(reply, { force: true });

test('a batch uses one isolated structured exec through stdin and returns results in item order', async () => {
  const items = [item('01', 'Change "value"\nThen test'), item('02')];
  assert.equal(savedEstimate('app/batch', items[0]), null);
  assert.deepEqual(await estimateRuns('app/batch', items), items.map(({ id }) => estimate(id)));
  assert.deepEqual(savedEstimate('app/batch', items[0]), estimate('01'));
  assert.equal(calls().length, 1);
  const [call] = calls();
  assert.deepEqual(call.input.items, items);
  assert.deepEqual(call.input.models.map(({ model, efforts }) => ({ model, efforts })), [
    { model: 'gpt-6.2-sol', efforts: ['low', 'medium'] }, { model: 'gpt-6.2-astra', efforts: ['high', 'xhigh'] },
  ]);
  for (const flag of ['--ephemeral', '--ignore-user-config', '--no-subagents', '--skip-git-repo-check', '--output-schema']) {
    assert.ok(call.args.includes(flag), flag);
  }
  assert.equal(call.args[call.args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(call.args[call.args.indexOf('--model') + 1], 'gpt-6.2-sol');
  assert.ok(call.args.includes('model_reasoning_effort="low"'));
  assert.equal(call.args.at(-1), '-');
  assert.ok(!call.args.some((arg) => arg.includes(items[0].text)));
  assert.deepEqual(call.entries, []);
  assert.ok(!fs.existsSync(call.cwd), 'temporary cwd is removed');
  const shape = call.schema.properties.estimates.items;
  assert.equal(shape.additionalProperties, false);
  assert.deepEqual(shape.required, ['id', 'model', 'effort', 'complexity', 'why']);
  assert.deepEqual(shape.properties.id.enum, ['01', '02']);
});

test('the disk cache is scoped by feature, ID and exact text and only misses are evaluated', async () => {
  const key = 'app/../cache';
  const a = item('01'), b = item('02', a.text);
  const count = calls().length;
  await estimateRuns(key, [a, b]);
  assert.deepEqual(await estimateRuns(key, [b, a]), [estimate('02'), estimate('01')]);
  assert.equal(calls().length, count + 1);
  const fresh = await import('../src/codex-estimates.mjs?fresh');
  assert.deepEqual(fresh.savedEstimate(key, a), estimate('01'));
  const changed = { ...a, text: a.text + ' ' };
  assert.equal(savedEstimate(key, changed), null);
  assert.equal(savedEstimate('app/other', a), null);
  assert.equal(savedEstimate(key, item('03', a.text)), null);
  await estimateRuns(key, [b, changed]);
  assert.deepEqual(calls().at(-1).input.items, [changed]);
  assert.deepEqual(savedEstimate(key, changed), estimate('01'));
  await estimateRuns('app/other', [a]);
  assert.equal(calls().length, count + 3);
});

test('manual selections validate the pair, are cached, and can be cleared without an exec', async () => {
  const key = 'app/manual', a = item('01'), b = item('02');
  const count = calls().length;
  const choice = { model: 'gpt-6.2-astra', effort: 'high' };
  const manual = await saveChoice(key, a, choice);
  assert.match(fs.readFileSync(path.join(process.env.LYNCEUS_VAULT, 'Lynceus model choices.md'), 'utf8'), /app\/manual/);
  assert.deepEqual(manual, { id: a.id, ...choice, complexity: 'unknown', why: 'Selected manually.', manual: true });
  assert.deepEqual(savedEstimate(key, a), manual);
  assert.deepEqual(await estimateRuns(key, [a]), [manual]);
  assert.equal(calls().length, count);
  for (const invalid of [{ model: 'missing', effort: 'high' }, { model: choice.model, effort: 'low' }, { model: choice.model }, {}]) {
    await assert.rejects(saveChoice(key, a, invalid), /supported/);
    assert.deepEqual(savedEstimate(key, a), manual);
  }
  await estimateRuns(key, [b]);
  assert.equal((await saveChoice(key, b, choice)).complexity, 'low');
  await saveChoice(key, a, null);
  assert.equal(savedEstimate(key, a), null);
  assert.equal(savedEstimate(key, b).model, choice.model);
  assert.equal(calls().length, count + 1);
  assert.deepEqual(await estimateRuns(key, [a]), [estimate('01')]);
  assert.equal(calls().length, count + 2);
});

test('a corrupt or unsupported disk entry is rebuilt and leaves no temporary files', async () => {
  const key = 'app/repair', a = item('01');
  const cache = path.join(process.env.LYNCEUS_DATA, 'codex-estimates');
  const before = new Set(fs.readdirSync(cache));
  await estimateRuns(key, [a]);
  const [created] = fs.readdirSync(cache).filter((entry) => !before.has(entry));
  const dir = path.join(cache, created);
  const [name] = fs.readdirSync(dir);
  const file = path.join(dir, name);
  const count = calls().length;

  fs.writeFileSync(file, '{');
  assert.equal(savedEstimate(key, a), null);
  assert.deepEqual(await estimateRuns(key, [a]), [estimate('01')]);
  fs.writeFileSync(file, JSON.stringify({ ...estimate('01'), effort: 'high' }));
  assert.deepEqual(await estimateRuns(key, [a]), [estimate('01')]);
  assert.equal(calls().length, count + 2);
  assert.deepEqual(fs.readdirSync(dir), [name]);
});

test('invalid, missing, duplicate and unsupported output rejects the batch without caching any result', async () => {
  const key = 'app/invalid', items = [item('01'), item('02')];
  const a = estimate('01'), b = estimate('02');
  const bad = [
    { estimates: [a] }, { estimates: [a, b, estimate('03')] }, { estimates: [a, a] },
    { estimates: [a, estimate('03')] }, { estimates: [a, { ...b, effort: 'high' }] },
    { estimates: [a, { ...b, model: 'missing' }] }, { estimates: [a, { ...b, why: '' }] },
    { estimates: [a, { ...b, complexity: 3 }] }, { estimates: [a, { ...b, extra: true }] },
    { estimates: [a, { id: '02', model: b.model, effort: b.effort, why: b.why }] },
    { estimates: null }, { estimates: [a, b], extra: true },
  ];
  try {
    for (const result of bad) {
      respond({ result });
      await assert.rejects(estimateRuns(key, items), /estimate/);
      assert.deepEqual(items.map((entry) => savedEstimate(key, entry)), [null, null]);
    }
    for (const response of [{ raw: '{' }, { missing: true }, { fail: true }]) {
      respond(response);
      await assert.rejects(estimateRuns(key, items), /estimate/);
      assert.deepEqual(items.map((entry) => savedEstimate(key, entry)), [null, null]);
      assert.ok(!fs.existsSync(calls().at(-1).cwd));
    }
  } finally { reset(); }
  assert.deepEqual(await estimateRuns(key, items), [a, b]);
});

test('empty and invalid input never starts an estimator', async () => {
  const count = calls().length;
  assert.deepEqual(await estimateRuns('app/empty', []), []);
  await assert.rejects(estimateRuns('app/empty', [item('01'), item('01', 'Different text')]), /unique/);
  await assert.rejects(estimateRuns('app/empty', [{ id: '01' }]), /text/);
  await assert.rejects(estimateRuns('app/empty', null), /array/);
  assert.equal(calls().length, count);
});

test('a manual selection made during an evaluation takes precedence', async () => {
  const key = 'app/concurrent', a = item('01'), b = item('02');
  const count = calls().length;
  respond({ waitFor: release });
  const pending = estimateRuns(key, [a, b]);
  try {
    // Wait until the stub has recorded the call and is waiting to return its result.
    for (let i = 0; calls().length === count && i < 500; i++) await delay(10);
    assert.equal(calls().length, count + 1);
    const manual = await saveChoice(key, a, { model: 'gpt-6.2-astra', effort: 'high' });
    fs.writeFileSync(release, '');
    assert.deepEqual(await pending, [manual, estimate('02')]);
    assert.deepEqual(savedEstimate(key, a), manual);
    assert.deepEqual(savedEstimate(key, b), estimate('02'));
  } finally {
    fs.writeFileSync(release, '');
    await pending.catch(() => {});
    reset();
  }
});
