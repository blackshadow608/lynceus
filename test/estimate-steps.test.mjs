import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-estimate-steps-')));
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const bin = path.join(root, 'codex.mjs');
const callsPath = path.join(root, 'estimator.jsonl');
const key = 'app/export';
const home = 'Plans/app/export.md';
const ticket = (n) => `Plans/app/export/issues/${n}-ticket.md`;
const put = (rel, text) => {
  const file = path.join(vault, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
for (const dir of [path.join(projects, 'app'), 'sessions', 'profiles', 'codex', 'usage'].map((d) => path.resolve(root, d))) {
  fs.mkdirSync(dir, { recursive: true });
}
const settings = path.join(root, 'local.json');
fs.writeFileSync(settings, JSON.stringify({ summaryModel: null }));
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_PROJECTS: projects, LYNCEUS_DATA: path.join(root, 'data'),
  LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'),
  LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'), LYNCEUS_CODEX: bin,
  LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: path.join(root, 'claude.json'),
  LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
  LYNCEUS_CONFIG_LOCAL: settings, LYNCEUS_PLUGINS: path.join(root, 'plugins'), LYNCEUS_USAGE_DIR: path.join(root, 'usage'),
  STUB_CODEX_MS: '50',
});

// Use the existing app-server fixture for catalog and session calls. The exec branch
// records the real estimator input and returns one supported choice for each item.
fs.writeFileSync(bin, `#!${process.execPath}
import fs from 'node:fs';
if (process.argv[2] === '--version') { console.log('0.1.0'); process.exit(0); }
if (process.argv[2] === 'login' && process.argv[3] === 'status') { console.error('Logged in using ChatGPT'); process.exit(0); }
if (process.argv[2] === 'app-server') {
  await import(${JSON.stringify(new URL('./stub-codex.mjs', import.meta.url).href)});
} else if (process.argv[2] === 'exec') {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const { items } = JSON.parse(prompt.slice(prompt.indexOf('Input:\\n') + 7));
  fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(items) + '\\n');
  const output = process.argv[process.argv.indexOf('--output-last-message') + 1];
  fs.writeFileSync(output, JSON.stringify({ estimates: items.map(({ id }) => ({
    id, model: 'gpt-6.2-sol', effort: 'medium', complexity: 'medium', why: 'Fixture estimate.'
  })) }));
} else process.exit(1);
`, { mode: 0o700 });
const calls = () => fs.existsSync(callsPath) ? fs.readFileSync(callsPath, 'utf8').trim().split('\n').map(JSON.parse) : [];

put(home, '# Export service\n\n**Kind:** feature\n**Stage:** Tickets\n**Goal:** Export large reports safely\n\n## Tasks\n\n- [ ] #ai [DEV] Migrate indexes\n  - repo: app\n  - done when: queries use the new index\n- [x] #ai [DEV] Duplicate task\n- [ ] #ai [DEV] Duplicate task\n  - done when: verify duplicate label\n- [-] #ai [DEV] Cancelled task\n');
put(ticket('01'), '# 01 — CSV export\n\n**Status:** ready-for-agent\n\n## Acceptance criteria\n\nStream one million rows without buffering.\n');
put(ticket('02'), '# 02 — Claude ticket\n\n**Status:** ready-for-agent\n**Provider:** claude\n**Model:** opus\n**Effort:** high\n');
put(ticket('03'), '# 03 — Codex ticket\n\n**Status:** ready-for-agent\n**Provider:** codex\n**Model:** gpt-6.2-astra\n');
put(ticket('04'), '# 04 — Done ticket\n\n**Status:** done\n');
put(ticket('05'), '# 05 — Cancelled ticket\n\n**Status:** cancelled\n');
put('Plans/app/shut.md', '# Closed feature\n\n**Kind:** feature\n**Closed:** 2026-12-25\n');

const { estimateItems, attachEstimates, estimateFeature } = await import('../src/estimate-steps.mjs');
const { feature } = await import('../src/model.mjs');
const { featureSteps } = await import('../src/steps.mjs');
const { savedEstimate } = await import('../src/codex-estimates.mjs');
let server;
after(async () => {
  if (server && server.exitCode === null) await new Promise((resolve) => { server.once('exit', resolve); server.kill(); });
  fs.rmSync(root, { recursive: true, force: true });
});

test('estimate inputs include acceptance criteria and all stage objectives with unique, stable IDs', () => {
  const f = feature(key, { visit: false });
  const items = estimateItems(f);
  assert.equal(items.length, 12);
  assert.equal(new Set(items.map((i) => i.id)).size, items.length);
  assert.match(items.find((i) => i.id === `ticket:${ticket('01')}`).text, /Stream one million rows without buffering/);
  assert.match(items.find((i) => i.id.includes('Migrate indexes')).text, /done when: queries use the new index/);
  assert.ok(items.every((i) => i.text.includes('Export large reports safely')));
  const stages = ['plan', 'ticket_review', 'review', 'open_pr', 'deliver', 'monitor', 'cleanup'];
  assert.deepEqual(items.filter((i) => i.id.startsWith('stage:')).map((i) => i.id), stages.map((s) => `stage:${s}`));
  assert.ok(items.filter((i) => i.id.startsWith('stage:')).every((i) => i.text.includes('Objective:')));
  assert.deepEqual(items, estimateItems({ ...f, stage: 'Monitor', queue: [], cleanup: { open: true } }));
  assert.deepEqual(estimateItems({ ...f, closed: '2026-12-25' }), []);
  const steps = featureSteps(f);
  assert.deepEqual(steps.filter((s) => s.estimateId).map((s) => s.estimateId).sort(), items.map((i) => i.id).sort());
  assert.equal(steps.find((s) => s.step === 'cleanup').offered, false);
  assert.equal(steps.find((s) => s.step === 'cleanup').estimate, null);
  assert.equal(calls().length, 0);
});

test('duplicate task labels stay distinct and optional input fields and step labels are safe', () => {
  const task = { file: 'Note.md', label: 'Same' };
  const f = { key: 'app/minimal', tasks: [{ ...task, state: 'done' }, task, { ...task, doneWhen: 'check it' }] };
  const items = estimateItems(f).filter((i) => i.id.startsWith('task:'));
  assert.equal(items.length, 2);
  assert.notEqual(items[0].id, items[1].id);
  assert.match(items[1].text, /done when: check it/);
  const steps = [{ step: 'start_item', task: 1 }, { step: 'start_item', task: 2 }, { step: 'monitor' }];
  attachEstimates(f, steps);
  assert.deepEqual(steps.map((s) => s.estimateId), [...items.map((i) => i.id), 'stage:monitor']);
  const changed = { ...f, tasks: [{ ...task, state: 'done' }, { ...task, state: 'done' }, f.tasks[2]] };
  assert.equal(estimateItems(changed).find((i) => i.id.startsWith('task:')).id, items[1].id);
  assert.equal(calls().length, 0);
});

test('single estimate, manual choice and clear use the same inputs as the feature steps', async () => {
  const f = feature(key, { visit: false });
  const id = 'stage:plan';
  const { estimates: [estimate] } = await estimateFeature(f, { id });
  assert.equal(estimate.id, id);
  assert.equal(calls().at(-1).length, 1);
  const choice = { model: 'gpt-6.2-astra', effort: 'high' };
  const { estimates: [saved] } = await estimateFeature(f, { id, choice });
  assert.equal(saved.model, choice.model);
  const plan = featureSteps(f).find((s) => s.step === 'plan');
  assert.deepEqual(plan.estimate, saved);
  assert.equal(plan.run.provider, 'codex');
  assert.deepEqual([plan.provider, plan.model, plan.effort], ['codex', choice.model, choice.effort]);
  assert.deepEqual(await estimateFeature(f, { id, choice: null }), { estimates: [] });
  assert.equal(savedEstimate(key, estimateItems(f).find((i) => i.id === id)), null);
  assert.equal(featureSteps(f).find((s) => s.step === 'plan').provider, 'claude');
  await assert.rejects(estimateFeature(f, { choice }), /ID is required/);
  await assert.rejects(estimateFeature(f, { id: 'missing' }), /Unknown estimate item/);
});

test('HTTP catalog and estimate routes persist choices for UI and MCP without changing queue picks', async () => {
  const port = await new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.on('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const { port } = listener.address();
      listener.close(() => resolve(port));
    });
  });
  server = spawn(process.execPath, [path.resolve('src/server.mjs')], {
    env: { ...process.env, LYNCEUS_PORT: String(port), LYNCEUS_POLL: '1000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    server.once('exit', (code) => reject(new Error(`Server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`Server did not start: ${log}`)), 20_000).unref();
  });
  const base = `http://127.0.0.1:${port}`;
  const get = async (route) => {
    const res = await fetch(base + route);
    assert.equal(res.status, 200);
    return res.json();
  };
  const post = (body, route = '/api/estimate') => fetch(base + route, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(route === '/mcp' ? {} : { origin: base }) },
    body: JSON.stringify(body),
  });
  const page = () => get(`/api/feature?key=${encodeURIComponent(key)}`);
  const before = calls().length;
  const models = await get('/api/codex-models');
  assert.deepEqual(models.map((m) => m.model), ['gpt-6.2-sol', 'gpt-6.2-astra']);
  const initial = await page();
  assert.equal(calls().length, before, 'reads do not invoke the estimator');
  const response = await post({ key });
  assert.equal(response.status, 200);
  const { estimates } = await response.json();
  assert.equal(estimates.length, 12);
  assert.equal(calls().length, before + 1);
  const f = await page();
  const step = (n) => f.steps.find((s) => s.step === 'start_item' && s.id === ticket(n));
  assert.deepEqual([step('01').provider, step('01').model, step('01').effort], ['codex', 'gpt-6.2-sol', 'medium']);
  assert.deepEqual([step('02').provider, step('02').model, step('02').effort], ['claude', 'opus', 'high']);
  assert.deepEqual([step('03').provider, step('03').model, step('03').effort], ['codex', 'gpt-6.2-astra', 'medium']);
  const taskStep = f.steps.find((s) => s.kind === 'task' && s.item === 'Migrate indexes');
  assert.deepEqual([taskStep.provider, taskStep.model, taskStep.effort], ['codex', 'gpt-6.2-sol', 'medium']);
  assert.equal(taskStep.claim.file, home);
  assert.deepEqual([taskStep.run.provider, taskStep.run.model, taskStep.run.effort], ['codex', 'gpt-6.2-sol', 'medium']);
  assert.equal(step('04').estimateId, undefined);
  assert.equal(step('05').estimateId, undefined);
  assert.equal(f.queue.find((q) => q.id === ticket('01')).run.provider, initial.queue.find((q) => q.id === ticket('01')).run.provider);
  assert.equal(f.queue.find((q) => q.id === ticket('01')).ready, true);
  assert.equal(f.steps.find((s) => s.step === 'cleanup').estimate.model, 'gpt-6.2-sol');
  const explicit = step('03').estimateId;
  const override = await post({ key, id: explicit, choice: { model: 'gpt-6.2-sol', effort: 'medium' } });
  assert.equal(override.status, 200);
  assert.equal((await page()).steps.find((s) => s.estimateId === explicit).model, 'gpt-6.2-sol');
  const id = step('01').estimateId;
  assert.deepEqual(await (await post({ key, id })).json(), { estimates: [step('01').estimate] });
  const chosen = await post({ key, id, choice: { model: 'gpt-6.2-astra', effort: 'xhigh' } });
  assert.equal(chosen.status, 200);
  assert.equal((await chosen.json()).estimates[0].effort, 'xhigh');
  assert.equal((await post({ key, id: 'missing' })).status, 400);
  assert.equal((await post({ key: 'missing' })).status, 400);
  assert.deepEqual(await (await post({ key: 'app/shut' })).json(), { estimates: [] });
  const mcp = await post({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'do', arguments: { key, step: 'start_item', item: ticket('01') } } }, '/mcp');
  const result = (await mcp.json()).result;
  assert.ok(!result.isError, result.content[0].text);
  assert.match(result.content[0].text, /model gpt-6\.2-astra, effort xhigh/);
  assert.match(result.content[0].text, /\(codex\)/);
  const cleared = await post({ key, id, choice: null });
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { estimates: [] });
  assert.equal((await page()).steps.find((s) => s.estimateId === id).provider, 'claude');
  assert.equal(calls().length, before + 1);
});

test('owned Codex turns appear before the first log is indexed', async () => {
  const { startSession, sessions, session, board } = await import('../src/model.mjs');
  const { codexStop } = await import('../src/codex-runtime.mjs');
  const { sessionId: id, turnId } = await startSession({
    key, item: 'Test live activity', cwd: path.join(projects, 'app'), provider: 'codex', prompt: '[stub:slow]',
  });
  try {
    assert.equal(sessions().find((s) => s.id === id)?.agent, 'working');
    assert.equal((await session(id)).pendingLog, true);
    assert.equal(board().totals.active, 1);
  } finally { await codexStop({ id, turnId }); }
});

test('stale edits and malformed MCP choices are refused before estimation', async () => {
  await import('../src/mcp-tools.mjs');
  const { job } = await import('../src/mcp-act.mjs');
  const f = feature(key, { visit: false });
  const id = 'stage:review';
  const before = calls().length;
  await assert.rejects(estimateFeature(f, { id, revision: 'old', choice: null }), /Work changed/);
  for (const fields of [{ reset: 'false' }, { model: '', effort: '' }, { model: null }]) {
    await assert.rejects(job({ name: 'codex_estimate', key, id, ...fields }), /boolean|model and effort/);
  }
  assert.equal(calls().length, before);
  const scope = estimateItems(f).find((i) => i.id === id).text;
  assert.doesNotMatch(scope, /Cancelled task|Cancelled ticket/);
  assert.match(scope, /Stream one million/);
});

test('a closed feature keeps planning unavailable in MCP and the form', () => {
  const closed = feature('app/shut', { visit: false });
  const plan = featureSteps(closed).find((s) => s.step === 'plan');
  assert.equal(plan.offered, false);
  assert.match(plan.why, /closed/);
});
