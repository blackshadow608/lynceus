import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { startRun, promptFor } from '../public/provider.js';

// Exercise the real page and MCP handlers against disposable notes, projects and CLI fixtures.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-integrity-')));
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const data = path.join(root, 'data');
const codexLogs = path.join(root, 'codex', 'sessions');
const state = path.join(root, 'claude.json');
const failCheck = path.join(root, 'fail-check');
const key = 'app/integrity';
const home = 'Plans/app/integrity.md';
const taskLine = '- [ ] #ai Prevent duplicate writers';
const taskId = `${home}#Prevent duplicate writers`;
const queueKey = 'queue-app/recovery';
const queueTicket = (n) => `Plans/queue-app/recovery/issues/${n}.md`;
const choice = { model: 'gpt-6.2-astra', effort: 'xhigh' };
const codexBin = path.join(root, 'codex-fixture.mjs');
const estimateCalls = path.join(root, 'estimate-calls.jsonl');
const failEstimate = path.join(root, 'fail-estimate');
const put = (rel, text) => {
  const file = path.join(vault, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const read = (rel) => fs.readFileSync(path.join(vault, rel), 'utf8');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', ...args], { cwd, encoding: 'utf8' }).trim();
const featureNote = (title, stage = 'Build') => `# ${title}\n\n**Kind:** feature\n**Stage:** ${stage}\n\n## Tasks\n\n`;
const ticketNote = (n) => `# ${n} — Recovery ${n}\n\n**Status:** ready-for-agent\n**Model:** haiku\n**Effort:** low\n\n## Done when\n\n- [ ] Fixture checked\n`;

for (const dir of ['projects/app', 'projects/queue-app', 'profiles', 'sessions', 'codex/sessions', 'codex/archive', 'usage']) {
  fs.mkdirSync(path.join(root, dir), { recursive: true });
}
const queueDir = path.join(projects, 'queue-app');
git(queueDir, 'init', '-q', '-b', 'main');
git(queueDir, 'commit', '-q', '--allow-empty', '-m', 'Initial fixture');
git(queueDir, 'checkout', '-qb', 'recovery');
fs.writeFileSync(path.join(root, 'profiles', 'queue-app.json'), JSON.stringify({ config: { git: { base: 'main' }, checks: { run: [`test ! -e '${failCheck}'`] } } }));
fs.writeFileSync(path.join(root, 'local.json'), JSON.stringify({ summaryModel: null }));
// Reuse the app-server fixture; provide its separate exec entry point with a deterministic estimator.
fs.writeFileSync(codexBin, `#!${process.execPath}
import fs from 'node:fs';
if (process.argv[2] === '--version') { console.log('0.1.0'); process.exit(0); }
if (process.argv[2] === 'login' && process.argv[3] === 'status') { console.error('Logged in using ChatGPT'); process.exit(0); }
if (process.argv[2] === 'app-server') {
  await import(${JSON.stringify(new URL('./stub-codex.mjs', import.meta.url).href)});
} else if (process.argv[2] === 'exec') {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const { items } = JSON.parse(prompt.slice(prompt.indexOf('Input:\\n') + 7));
  fs.appendFileSync(${JSON.stringify(estimateCalls)}, JSON.stringify(items) + '\\n');
  if (fs.existsSync(${JSON.stringify(failEstimate)})) process.exit(1);
  const output = process.argv[process.argv.indexOf('--output-last-message') + 1];
  fs.writeFileSync(output, JSON.stringify({ estimates: items.map(({ id }) => ({
    id, model: 'gpt-6.2-sol', effort: 'medium', complexity: 'medium', why: 'Fixture estimate.'
  })) }));
} else process.exit(1);
`, { mode: 0o700 });
put(home, featureNote('Integrity') + `${taskLine}\n  - repo: app\n  - done when: one writer\n`);
put('Tasks/Stale.md', '# Stale\n\n- [ ] #ai Original words\n  - repo: app\n  - done when: verified\n- [ ] #ai Neighbour\n');
put('Plans/queue-app/recovery.md', featureNote('Recovery'));
put(queueTicket('01'), ticketNote('01') + '\nstub: leave uncommitted\n');
put(queueTicket('02'), ticketNote('02'));
put('Plans/app/review.md', featureNote('Review'));
put('Plans/app/review/issues/01.md', ticketNote('01').replace('ready-for-agent', 'done'));
put('Plans/queue-app/check.md', featureNote('Check failure'));
put('Plans/queue-app/check/issues/01.md', ticketNote('01'));
put('Plans/queue-app/check/issues/02.md', ticketNote('02'));
put('Plans/app/monitor.md', featureNote('Monitor', 'Monitor'));
put('Plans/app/closed.md', featureNote('Closed', 'Done') + '**Closed:** 2026-12-01\n');

let server, base, rpcId = 0;
async function startServer() {
  const port = await new Promise((resolve, reject) => {
    const socket = net.createServer();
    socket.on('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const port = socket.address().port;
      socket.close(() => resolve(port));
    });
  });
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.resolve('src/server.mjs')], {
    env: { ...process.env, HOME: root, CODEX_HOME: path.join(root, 'codex'),
      LYNCEUS_PORT: String(port), LYNCEUS_POLL: '500', LYNCEUS_VAULT: vault, LYNCEUS_PROJECTS: projects,
      LYNCEUS_DATA: data, LYNCEUS_CONFIG_LOCAL: path.join(root, 'local.json'), LYNCEUS_PLUGINS: path.join(root, 'no-plugins'),
      LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: state, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
      LYNCEUS_CODEX: codexBin, LYNCEUS_CODEX_SESSIONS: codexLogs,
      LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex/archive'), LYNCEUS_USAGE_DIR: path.join(root, 'usage'),
      LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
    }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error(`Scratch server did not start: ${log}`)), 20_000);
    server.stderr.on('data', (c) => { log += c; });
    server.stdout.on('data', (c) => {
      log += c;
      if (log.includes('Lynceus →')) { clearTimeout(timer); resolve(); }
    });
    server.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Scratch server exited (${code}): ${log}`)); });
  });
}
async function stopServer() {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
}
before(startServer);
after(async () => { await stopServer(); fs.rmSync(root, { recursive: true, force: true }); });

async function call(route, body) {
  const response = await fetch(base + route, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json', ...(route === '/mcp' ? {} : { origin: base }) },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}
async function get(route) {
  const result = await call(route);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}
async function mcp(name, args) {
  const result = await call('/mcp', { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(result.status, 200);
  assert.ok(result.body.result, JSON.stringify(result.body));
  return result.body.result;
}
const feature = (k = key) => get(`/api/feature?key=${encodeURIComponent(k)}`);
const session = (id) => get(`/api/session?id=${encodeURIComponent(id)}`);
const queue = () => get(`/api/queue?scope=${encodeURIComponent(queueKey)}`);
const launch = (k, step, prompt = step.prompt) => ({ key: k, item: step.item, claim: step.claim, provider: step.provider, cwd: step.folder, model: step.model, effort: step.effort, prompt });
const runs = (k) => {
  const db = new DatabaseSync(path.join(data, 'lynceus.db'), { readOnly: true });
  try { return db.prepare('SELECT * FROM runs WHERE feature_key = ?').all(k); }
  finally { db.close(); }
};
const rollouts = () => fs.readdirSync(codexLogs, { recursive: true }).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(codexLogs, f));
const rollout = (id) => rollouts().find((file) => file.endsWith(`${id.replace('codex:', '')}.jsonl`));
const events = (id) => fs.readFileSync(rollout(id), 'utf8').trim().split('\n').map(JSON.parse);
async function until(fn, description, ms = 40_000) {
  const deadline = Date.now() + ms;
  do {
    const result = await fn();
    if (result) return result;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}
async function save(k, stepId, selection = choice) {
  const result = await call('/api/estimate', { key: k, id: stepId, choice: selection });
  assert.equal(result.status, 200, JSON.stringify(result.body));
}

// B1/B3: two independent page submissions followed by MCP, using the reopened saved form.
test('double start and an MCP retry create exactly one Codex turn, run and task claim', async () => {
  const initial = (await feature()).steps.find((s) => s.id === taskId);
  assert.equal(initial.provider, 'claude');
  await save(key, initial.estimateId);
  const step = (await feature()).steps.find((s) => s.id === taskId);
  assert.deepEqual([step.provider, step.model, step.effort], ['codex', choice.model, choice.effort]);
  const body = launch(key, step, `${step.prompt}\n[stub:slow]`);
  const results = await Promise.all([call('/api/start', body), call('/api/start', body)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
  assert.match(results.find((r) => r.status === 400).body.error, /already starting|already open/);
  const started = results.find((r) => r.status === 200).body;
  const repeat = await mcp('do', { key, step: 'start_item', item: taskId });
  assert.equal(repeat.isError, true, repeat.content[0].text);
  assert.match(repeat.content[0].text, /already open|already starting/);
  assert.equal(runs(key).length, 1);
  assert.equal(rollouts().length, 1);
  assert.equal(read(home).split('\n').filter((line) => line === taskLine.replace('[ ]', '[/]')).length, 1);
  const context = events(started.sessionId).find((event) => event.type === 'turn_context').payload;
  assert.deepEqual([context.cwd, context.model, context.effort], [step.folder, choice.model, choice.effort]);
  assert.deepEqual([runs(key)[0].model, runs(key)[0].effort, runs(key)[0].turn_id], [choice.model, choice.effort, started.turnId]);
  assert.equal((await session(started.sessionId)).agent, 'working');
  assert.equal((await call('/api/stop', { id: started.sessionId, turnId: started.turnId })).status, 200);
});

// B2: edits made outside the board after it rendered must not affect a different line.
test('stale and duplicate task edits are refused byte for byte', async () => {
  const file = 'Tasks/Stale.md';
  const line = '- [ ] #ai Original words';
  const revised = read(file).replace(line, '- [ ] #ai Revised words');
  put(file, revised);
  const stale = await call('/api/act', { action: 'task', file, line, to: 'done' });
  assert.equal(stale.status, 409);
  assert.match(stale.body.error, /changed|not found|0 times/i);
  assert.equal(read(file), revised);
  const duplicate = `${revised}\n- [ ] #ai Neighbour\n`;
  put(file, duplicate);
  const conflict = await call('/api/act', { action: 'task', file, line: '- [ ] #ai Neighbour', to: 'done' });
  assert.equal(conflict.status, 409);
  assert.match(conflict.body.error, /2 times/);
  assert.equal(read(file), duplicate);
});

// B3: provider switching must clear the other provider's settings and slash command.
test('changing provider and folder yields a provider-specific dry-run command', async () => {
  const defaults = { model: 'sonnet', effort: 'medium' };
  const prompt = '/implement fixture\nTicket file: fixture.md';
  const run = { provider: 'claude', model: 'opus', effort: 'high' };
  const switched = startRun('ticket', run, defaults, 'codex');
  assert.deepEqual(switched, { provider: 'codex', model: '', effort: '' });
  const body = { key: 'app/switch', item: 'Switch', cwd: queueDir, prompt: promptFor('codex', prompt), ...switched, ...choice, dryRun: true };
  const codex = await call('/api/start', body);
  assert.equal(codex.status, 200);
  assert.equal(codex.body.cwd, queueDir);
  assert.deepEqual(codex.body.args.slice(0, 4), ['--model', choice.model, '-c', `model_reasoning_effort="${choice.effort}"`]);
  assert.doesNotMatch(codex.body.args.at(-1), /^\/implement/);
  const claude = await call('/api/start', { ...body, cwd: path.join(projects, 'app'), prompt, ...startRun('ticket', run, defaults, 'claude') });
  assert.equal(claude.status, 200);
  assert.equal(claude.body.command, 'claude');
  assert.ok(claude.body.args.includes('opus'));
  assert.ok(claude.body.args.includes('high'));
  assert.equal(claude.body.args.at(-1), prompt);
  assert.equal(runs('app/switch').length, 0);
});

// B5: stage starts must pass the saved settings into the actual provider, and a closed monitor is refused.
test('MCP review and monitor use the saved Codex choices; closed monitor is refused', async () => {
  for (const stage of ['review', 'monitor']) {
    const k = `app/${stage}`;
    await save(k, `stage:${stage}`);
    const step = (await feature(k)).steps.find((s) => s.step === stage);
    assert.equal(step.offered, true, step.why);
    const result = await mcp('do', { key: k, step: stage, extra: '[stub:slow]' });
    assert.ok(!result.isError, result.content[0].text);
    assert.match(result.content[0].text, /model gpt-6\.2-astra, effort xhigh/);
    const [run] = runs(k);
    assert.deepEqual([run.model, run.effort, run.cwd], [step.model, step.effort, step.folder]);
    const context = events(run.session_id).find((event) => event.type === 'turn_context').payload;
    assert.deepEqual([context.model, context.effort, context.cwd], [step.model, step.effort, step.folder]);
    assert.equal((await call('/api/stop', { id: run.session_id, turnId: run.turn_id })).status, 200);
  }
  const closed = await mcp('do', { key: 'app/closed', step: 'monitor' });
  assert.equal(closed.isError, true, closed.content[0].text);
  assert.equal(runs('app/closed').length, 0);
});

// B7: disconnected turns retain their durable run identity even across a server restart.
test('a lost Codex turn cannot be duplicated before or after a restart', async () => {
  const k = 'app/lost';
  const file = 'Plans/app/lost.md';
  put(file, featureNote('Lost') + '- [ ] #ai Recover interrupted work\n  - repo: app\n  - done when: inspect session\n');
  const body = { key: k, item: 'Recover interrupted work', cwd: path.join(projects, 'app'), provider: 'codex', ...choice, prompt: '[stub:disconnect]' };
  const started = await call('/api/start', body);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const id = started.body.sessionId;
  await until(async () => (await session(id))?.agent === 'unknown', 'disconnected session');
  const refused = async () => {
    const retry = await call('/api/start', { ...body, prompt: '[stub:slow]' });
    assert.equal(retry.status, 400);
    assert.match(retry.body.error, /unknown outcome.*Inspect its session/);
    assert.equal(runs(k).length, 1);
    assert.match(read(file), /- \[ \] #ai Recover interrupted work/);
  };
  await refused();
  await stopServer();
  await startServer();
  await until(async () => (await session(id))?.agent === 'unknown', 'lost session after restart');
  await refused();
  // Evidence of a terminal turn from the provider makes inspection and a fresh launch safe.
  fs.appendFileSync(rollout(id), JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'turn_aborted', turn_id: started.body.turnId, reason: 'interrupted' } }) + '\n');
  await until(async () => (await session(id))?.agent === 'stopped', 'indexed terminal evidence');
  const retry = await call('/api/start', { ...body, prompt: '[stub:slow]' });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(runs(k).length, 2);
  assert.equal((await call('/api/stop', { id: retry.body.sessionId, turnId: retry.body.turnId })).status, 200);
});

// Queue failure/recovery: a dirty checkout must pause before the next provider start.
test('a dirty queue pause survives restart and resumes once after explicit recovery', async () => {
  const first = await call('/api/queue', { op: 'start', scope: queueKey, count: 2 });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const paused = await until(async () => { const { run } = await queue(); return run.status === 'paused' && run; }, 'dirty queue pause', 30_000);
  assert.match(paused.reason, /uncommitted change/i);
  assert.match(read(queueTicket('01')), /\*\*Status:\*\* done/);
  assert.match(read(queueTicket('02')), /\*\*Status:\*\* ready-for-agent/);
  assert.equal(runs(queueKey).length, 1);
  await stopServer();
  await startServer();
  assert.equal((await queue()).run.status, 'paused');
  assert.equal(runs(queueKey).length, 1);
  const duplicate = await call('/api/queue', { op: 'start', scope: queueKey, count: 2 });
  assert.equal(duplicate.status, 400);
  git(queueDir, 'add', '.');
  git(queueDir, 'commit', '-qm', 'Recover fixture work');
  const resumed = await call('/api/queue', { op: 'resume', scope: queueKey });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  await until(async () => (await queue()).run.status === 'idle', 'queue completion', 30_000);
  assert.match(read(queueTicket('02')), /\*\*Status:\*\* done/);
  assert.equal(runs(queueKey).length, 2);
  assert.equal(git(queueDir, 'status', '--porcelain'), '');
});

// A failed check is a different pause from dirty work: a clean checkout does not prove the check passed.
test('a failed-check pause survives page reads and restart until the check passes', async () => {
  const k = 'queue-app/check';
  fs.writeFileSync(failCheck, 'fail');
  try {
    const started = await call('/api/queue', { op: 'start', scope: k, count: 2 });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const paused = await until(() => {
      let saved;
      try { saved = JSON.parse(fs.readFileSync(path.join(data, 'queue.json'), 'utf8')); }
      catch (error) {
        if (error instanceof SyntaxError || error.code === 'ENOENT') return null;
        throw error;
      }
      return saved.runs.find((r) => r.scope === k && r.status === 'paused');
    }, 'saved failed check', 30_000);
    assert.match(paused.reason, /check.*fails/i);
    assert.equal(runs(k).length, 1);
    assert.match(read('Plans/queue-app/check/issues/02.md'), /ready-for-agent/);
    const readQueue = () => get(`/api/queue?scope=${encodeURIComponent(k)}`);
    const opened = await readQueue();
    assert.equal(opened.run.status, 'paused', opened.run.reason);
    assert.equal(opened.run.reason, paused.reason);
    await stopServer();
    await startServer();
    assert.equal((await readQueue()).run.reason, paused.reason);
    const retry = await call('/api/queue', { op: 'resume', scope: k });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.run.status, 'paused');
    assert.match(retry.body.run.reason, /check.*fails/i);
    assert.equal(runs(k).length, 1);
    assert.match(read('Plans/queue-app/check/issues/02.md'), /ready-for-agent/);
    fs.unlinkSync(failCheck);
    assert.equal((await call('/api/queue', { op: 'resume', scope: k })).status, 200);
    await until(async () => (await readQueue()).run.status === 'idle', 'queue completion after check recovery', 30_000);
    assert.equal(runs(k).length, 2);
    assert.match(read('Plans/queue-app/check/issues/02.md'), /\*\*Status:\*\* done/);
  } finally { fs.rmSync(failCheck, { force: true }); }
});

// A stale start form is also a write: launching the provider before validating the claim can run obsolete work.
test('stale and duplicate start form claims are rejected before creating a provider turn or run', async () => {
  const k = 'app/stale-launch';
  const file = 'Plans/app/stale-launch.md';
  const line = '- [ ] #ai Launch this work';
  put(file, featureNote('Stale launch') + `${line}\n  - repo: app\n  - done when: work confirmed\n`);
  const original = (await feature(k)).steps.find((s) => s.step === 'start_item');
  await save(k, original.estimateId);
  const step = (await feature(k)).steps.find((s) => s.step === 'start_item');
  assert.equal(step.claim.line, line);
  const revised = read(file).replace(line, '- [ ] #ai Different work');
  put(file, revised);
  const before = rollouts().length;
  const result = await call('/api/start', launch(k, step, `${step.prompt}\n[stub:slow]`));
  assert.equal(read(file), revised);
  if (result.status === 200) {
    assert.equal(runs(k).length, 1);
    assert.equal(rollouts().length, before + 1);
    assert.equal((await call('/api/stop', { id: result.body.sessionId, turnId: result.body.turnId })).status, 200);
  }
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal(runs(k).length, 0);
  assert.equal(rollouts().length, before);
  const duplicate = `${revised.replace('- [ ] #ai Different work', line)}\n${line}\n`;
  put(file, duplicate);
  const repeated = await call('/api/start', launch(k, step, `${step.prompt}\n[stub:slow]`));
  assert.equal(repeated.status, 409, JSON.stringify(repeated.body));
  assert.match(repeated.body.error, /2 times/);
  assert.equal(read(file), duplicate);
  assert.equal(runs(k).length, 0);
  assert.equal(rollouts().length, before);
});

// B4: a failed partial re-estimate must preserve current valid recommendations and manual choices.
test('batch estimates reuse unchanged inputs and preserve valid choices when a changed item fails', async () => {
  const k = 'app/estimate';
  const first = 'Plans/app/estimate/issues/01.md';
  const second = 'Plans/app/estimate/issues/02.md';
  const third = 'Plans/app/estimate/issues/03.md';
  put('Plans/app/estimate.md', featureNote('Estimate'));
  put(first, ticketNote('01'));
  put(second, ticketNote('02'));
  put(third, ticketNote('03'));
  const calls = () => fs.readFileSync(estimateCalls, 'utf8').trim().split('\n').map(JSON.parse);
  const batch = () => call('/api/estimate', { key: k });
  const firstBatch = await batch();
  assert.equal(firstBatch.status, 200, JSON.stringify(firstBatch.body));
  assert.equal(calls().length, 1);
  assert.deepEqual(await batch(), firstBatch);
  assert.equal(calls().length, 1);
  const staleIds = calls()[0].map((item) => item.id).filter((id) => id === `ticket:${first}` || id.startsWith('stage:')).sort();
  const initialSteps = (await feature(k)).steps;
  const unchanged = initialSteps.find((s) => s.id === second);
  const cached = initialSteps.find((s) => s.id === third).estimate;
  await save(k, unchanged.estimateId);
  const manual = (await feature(k)).steps.find((s) => s.id === second).estimate;
  put(first, read(first).replace('Fixture checked', 'Fixture checked with revised criteria'));
  fs.writeFileSync(failEstimate, 'fail');
  try {
    const failed = await batch();
    assert.equal(failed.status, 400, JSON.stringify(failed.body));
    assert.equal(calls().length, 2);
    assert.deepEqual(calls().at(-1).map((item) => item.id).sort(), staleIds);
    const current = (await feature(k)).steps;
    assert.deepEqual(current.find((s) => s.id === second).estimate, manual);
    assert.deepEqual(current.find((s) => s.id === third).estimate, cached);
    assert.equal(current.find((s) => s.id === first).estimate, null);
  } finally { fs.unlinkSync(failEstimate); }
  assert.equal((await batch()).status, 200);
  assert.equal(calls().length, 3);
  assert.deepEqual(calls().at(-1).map((item) => item.id).sort(), staleIds);
});

// B8: model a stable checkout using only a local bare remote and an external vault.
test('stable update and offline rollback preserve notes, configuration and history', () => {
  const source = path.join(root, 'release-source');
  const remote = path.join(root, 'release-origin.git');
  const stable = path.join(root, 'release-stable');
  const stableVault = path.join(root, 'release-vault');
  fs.mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(source, 'scripts'));
  fs.copyFileSync('scripts/release.mjs', path.join(source, 'scripts/release.mjs'));
  fs.writeFileSync(path.join(source, '.gitignore'), 'config.local.json\ndata/\n');
  for (const version of ['0.1.0', '0.2.0']) {
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ version }));
    git(source, 'add', '.');
    git(source, 'commit', '-qm', `Fixture ${version}`);
    git(source, 'tag', `v${version}`);
  }
  git(root, 'clone', '-q', '--bare', source, remote);
  git(root, 'clone', '-q', remote, stable);
  git(stable, 'checkout', '-q', '--detach', 'v0.1.0');
  const original = git(stable, 'rev-parse', 'HEAD');
  fs.mkdirSync(path.join(stable, 'data'));
  fs.mkdirSync(stableVault);
  const localFiles = new Map([
    [path.join(stable, 'config.local.json'), JSON.stringify({ vault: stableVault })],
    [path.join(stable, 'data/history'), 'Existing session history\n'],
    [path.join(stableVault, 'Feature.md'), '# Feature\n\n- [ ] Existing work\n'],
  ]);
  for (const [file, contents] of localFiles) fs.writeFileSync(file, contents);
  const run = (action) => execFileSync(process.execPath, ['scripts/release.mjs', action], { cwd: stable, stdio: 'pipe' });
  const packageFile = path.join(stable, 'package.json');
  const packageText = fs.readFileSync(packageFile, 'utf8');
  fs.writeFileSync(packageFile, `${packageText}\n`);
  assert.throws(() => run('update'), /local changes/);
  assert.equal(git(stable, 'rev-parse', 'HEAD'), original);
  assert.equal(fs.readFileSync(packageFile, 'utf8'), `${packageText}\n`);
  fs.writeFileSync(packageFile, packageText);
  run('update');
  assert.equal(JSON.parse(fs.readFileSync(packageFile, 'utf8')).version, '0.2.0');
  run('update');
  assert.equal(git(stable, 'rev-parse', 'refs/lynceus/previous'), original);
  fs.renameSync(remote, `${remote}-offline`);
  run('rollback');
  assert.equal(git(stable, 'rev-parse', 'HEAD'), original);
  for (const [file, contents] of localFiles) assert.equal(fs.readFileSync(file, 'utf8'), contents);
});

// Separate feature worktrees make an accidental fallback to the main checkout visible.
test('reading the queue leaves the worktree index untouched', async () => {
  const scope = 'queue-app/index-read', dir = path.join(projects, 'queue-app-index-read');
  git(queueDir, 'worktree', 'add', '-q', '-b', 'index-read', dir);
  put('Plans/' + scope + '.md', featureNote('Index read') + '\n## Worktrees\n\n- queue-app: ' + dir + ' — branch index-read\n');
  put('Plans/' + scope + '/issues/01.md', ticketNote('01'));
  const file = path.join(dir, 'tracked.txt');
  fs.writeFileSync(file, 'original');
  git(dir, 'add', 'tracked.txt');
  git(dir, 'commit', '-qm', 'Fixture');
  const index = git(dir, 'rev-parse', '--git-path', 'index');
  const before = fs.readFileSync(index);
  fs.utimesSync(file, 1000000000, 1000000000);
  const view = () => get('/api/queue?scope=' + encodeURIComponent(scope));
  assert.equal((await view()).safety.dirty, 0);
  assert.ok(before.equals(fs.readFileSync(index)), 'the queue refreshed the index');
  fs.writeFileSync(file, 'changed');
  assert.equal((await view()).safety.dirty, 1);
});

test('a mixed queue waits for Codex input between two Claude tickets in the same worktree', async () => {
  const scope = 'queue-app/mixed', dir = path.join(projects, 'queue-app-mixed');
  const baseCommit = git(queueDir, 'rev-parse', 'HEAD');
  git(queueDir, 'worktree', 'add', '-q', '-b', 'mixed', dir);
  put('Plans/queue-app/mixed.md', featureNote('Mixed') + '\n## Worktrees\n\n- queue-app: ' + dir + ' — branch mixed\n');
  const issue = n => 'Plans/queue-app/mixed/issues/' + n + '.md';
  for (const n of ['01', '02', '03']) {
    const body = ticketNote(n).replace('ready-for-agent', 'ready');
    put(issue(n), n === '02' ? body.replace('Recovery 02', 'Choose [stub:input]')
      .replace('**Model:** haiku', '**Provider:** codex\n**Model:** gpt-6.2-sol') : body);
  }
  const view = () => get('/api/queue?scope=' + encodeURIComponent(scope));
  assert.deepEqual((await view()).order, ['01', '02', '03'].map(issue));
  const started = await call('/api/queue', { op: 'start', scope, count: 3 });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const request = await until(async () => {
    const run = runs(scope).find(r => r.session_id.startsWith('codex:'));
    if (!run?.turn_id) return;
    const screen = await call('/api/screen?id=' + encodeURIComponent(run.session_id));
    if (screen.status === 200 && screen.body.kind === 'input') return screen.body;
  }, 'middle ticket waiting for input');
  // Leave the request pending across several idle polls used to detect completion, checked as they
  // occur rather than after one fixed sleep: a slow full-suite run just stretches each wait, not the
  // number of polls observed, so the assertion still holds under load.
  for (let i = 0; i < 6; i += 1) {
    await delay(500);
    assert.equal((await view()).run.status, 'running');
  }
  assert.match(read(issue('01')), /\*\*Status:\*\* done/);
  assert.match(read(issue('03')), /\*\*Status:\*\* ready/);
  assert.equal(runs(scope).length, 2);
  assert.equal((await view()).run.current.sessionId, request.id);
  assert.equal((await view()).run.canReply, true);
  assert.ok((await view()).safety.busy.includes(request.id));
  const { id, turnId, requestId, token } = request;
  const reply = await call('/api/reply', { id, turnId, requestId, token, answers: { choice: 'Blue' } });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  await until(async () => (await view()).run.status === 'idle', 'mixed queue completion', 60_000);
  for (const n of ['01', '02', '03']) assert.match(read(issue(n)), /\*\*Status:\*\* done/);
  assert.equal(runs(scope).length, 3);
  assert.equal(runs(scope).filter(r => r.session_id.startsWith('codex:')).length, 1);
  assert.equal(git(dir, 'rev-list', '--count', baseCommit + '..HEAD'), '3');
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.equal(git(queueDir, 'rev-parse', 'HEAD'), baseCommit);
  assert.equal(git(queueDir, 'status', '--porcelain'), '');
});

// The note and a clean tree alone cannot prove that the queued turn succeeded.
for (const outcome of ['completed', 'mismatched', 'interrupted', 'failed', 'switched']) {
  test('a mixed queue verifies the original Codex turn: ' + outcome, async () => {
    const slug = 'turn-' + outcome, scope = 'queue-app/' + slug;
    const dir = path.join(projects, 'queue-app-' + slug);
    git(queueDir, 'worktree', 'add', '-q', '-b', slug, dir);
    put('Plans/' + scope + '.md', featureNote(slug) + '\n## Worktrees\n\n- queue-app: ' + dir + ' — branch ' + slug + '\n');
    const first = 'Plans/' + scope + '/issues/01.md', second = 'Plans/' + scope + '/issues/02.md';
    put(first, ticketNote('01').replace('Recovery 01', 'Wait [stub:slow]')
      .replace('**Model:** haiku', '**Provider:** codex\n**Model:** gpt-6.2-sol'));
    put(second, ticketNote('02'));
    const view = async () => (await get('/api/queue?scope=' + encodeURIComponent(scope))).run;
    const launch = await call('/api/queue', { op: 'start', scope, count: 2 });
    assert.equal(launch.status, 200, JSON.stringify(launch.body));
    const current = await until(async () => (await view()).current, 'queued Codex turn');
    const { session_id: id, turn_id: turnId } = runs(scope)[0];
    assert.match(id, /^codex:/);
    assert.ok(turnId);
    assert.equal(current.sessionId, id);
    put(first, read(first).replace('ready-for-agent', 'done'));
    git(dir, 'commit', '-qm', 'Fixture work', '--allow-empty');
    if (outcome === 'interrupted') {
      assert.equal((await call('/api/stop', { id, turnId })).status, 200);
    } else {
      await stopServer();
      const payload = { type: 'task_complete', turn_id: outcome === 'mismatched' ? 'another-turn' : turnId };
      if (outcome === 'failed') payload.error = 'Fixture failed';
      if (outcome === 'switched') git(dir, 'switch', '-qc', 'unrelated-work');
      fs.appendFileSync(rollout(id), JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload }) + '\n');
      await startServer();
    }
    await until(async () => (await view()).status !== 'running', 'queue decision', 30_000);
    const ok = outcome === 'completed';
    assert.equal((await view()).status, ok ? 'idle' : 'paused', (await view()).reason);
    if (outcome === 'switched') assert.equal((await view()).pauseKind, 'branch');
    assert.equal(runs(scope).length, ok ? 2 : 1);
    assert.match(read(second), ok ? /Status:\*\* done/ : /Status:\*\* ready-for-agent/);
    if (!ok) assert.equal((await call('/api/queue', { op: 'stop', scope })).status, 200);
  });
}
