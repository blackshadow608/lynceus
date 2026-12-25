import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const secret = 'private-fixture-value';
const stub = `#!${process.execPath}
const fs = require('node:fs');
const { MODE, HOME } = process.env;
const name = require('node:path').basename(process.argv[1]);
const args = process.argv.slice(2);
const call = name + ' ' + args.join(' ');
const record = value => fs.appendFileSync(HOME + '/calls', value + '\\n');
const send = value => console.log(JSON.stringify(value));
record(call);
console.error('${secret}');
if (call === 'git --version') console.log('git version 2.45');
else if (name === 'python3' && args.includes('-c')) console.log(call.includes('find_spec') ? (MODE === 'broken' ? 'False' : 'True') : '3 12');
else if (args[0] === '--version') console.log('1.2.3');
else if (call === 'claude auth status --json') send({ loggedIn: MODE !== 'logout', email: '${secret}' });
else if (call.startsWith('claude -p --input-format stream-json')) {
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (request.type !== 'control_request' || request.request?.subtype !== 'initialize' ||
      !args.includes('--no-session-persistence') || !args.includes('--safe-mode')) record('unexpected');
  const models = [
    { value: 'haiku' }, { value: 'sonnet', supportedEffortLevels: ['medium', 'high'] },
    { value: 'opus', supportedEffortLevels: MODE === 'broken' ? ['low'] : MODE === 'unknown' ? null : ['high'] },
    { value: '${secret}' },
  ];
  send({ type: 'control_response', response: { request_id: request.request_id, subtype: 'success', response: { models } } });
} else if (call === 'claude -p /usage --output-format json --safe-mode --tools  --no-session-persistence') {
  send({ num_turns: 0, total_cost_usd: 0, result: MODE === 'broken' ? '${secret}' : 'Current session: 0% used' });
} else if (call === 'codex login status') console.error(MODE === 'logout' ? 'Not logged in' : 'Logged in using ChatGPT');
else if (call === 'codex app-server --listen stdio://') {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id } = JSON.parse(line);
    record(method);
    if (method === 'initialize') send({ id, result: {} });
    else if (method === 'initialized') return;
    else if (method === 'model/list') {
      if (MODE === 'hang') return;
      send({ id, result: { data: [{ model: 'gpt-6.2-sol', supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
        defaultReasoningEffort: MODE === 'broken' ? '${secret}' : 'low' }] } });
    } else if (method === 'account/rateLimits/read') {
      if (MODE === 'broken') send({ id, error: { message: '${secret}' } });
      else send({ id, result: { rateLimits: { limitId: MODE === 'unknown' ? 'other' : 'codex',
        primary: { windowDurationMins: 10080, usedPercent: 0, resetsAt: 2000000000 } } } });
    } else record('unexpected');
  });
} else record('unexpected');
`;

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-health-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = p => path.join(root, p);
  for (const dir of ['bin', 'vault/Workflow', 'vault/Tasks', 'sessions/project', 'codex/sessions/2026/12/25']) {
    fs.mkdirSync(file(dir), { recursive: true });
  }
  for (const name of ['git', 'python3', 'claude', 'codex']) fs.writeFileSync(file('bin/' + name), stub, { mode: 0o755 });
  const claude = file('sessions/project/one.jsonl');
  const codex = file('codex/sessions/2026/12/25/rollout-one-01234567-abcd-1234-abcd-0123456789ab.jsonl');
  fs.writeFileSync(claude, JSON.stringify({ type: 'user', message: { content: secret } }));
  fs.writeFileSync(codex, JSON.stringify({ type: 'session_meta', payload: { id: secret } }));
  for (const p of ['vault/Workflow/README.md', 'vault/Tasks/Inbox.md']) fs.writeFileSync(file(p), secret);
  fs.writeFileSync(file('settings.json'), JSON.stringify({ ticketKey: '[' + secret }));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const message = text && JSON.parse(text);
    requests.push([req.method, req.url, message?.method]);
    if (env.MODE === 'broken') return res.end(secret);
    if (req.url === '/') return res.end('<title>Lynceus</title>');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { serverInfo: { name: 'lynceus' } } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const env = {
    HOME: root, PATH: file('bin'), TMPDIR: root, LYNCEUS_CONFIG_LOCAL: file('settings.json'),
    LYNCEUS_PORT: String(server.address().port), LYNCEUS_VAULT: file('vault'), LYNCEUS_SESSIONS: file('sessions'),
    CODEX_HOME: file('codex'), LYNCEUS_CODEX_SESSIONS: file('codex/sessions'), LYNCEUS_DATA: file('data'),
    LYNCEUS_PROJECTS: file('projects'), LYNCEUS_PLUGINS: file('plugins'), LYNCEUS_USAGE_DIR: file('usage'),
  };
  const run = (args = ['scripts/health.mjs', '--json']) => new Promise((resolve, reject) => {
    execFile(process.execPath, args, { env, timeout: 15_000 }, (error, out, err) => {
      if (error && !Number.isInteger(error.code)) return reject(error);
      resolve({ code: error?.code || 0, out, err });
    });
  });
  async function report() {
    const { code, out, err } = await run();
    assert.equal(err, '');
    assert.ok(!out.includes(secret) && !out.includes(root));
    const { checks, ok } = JSON.parse(out);
    assert.equal(ok, !checks.some(c => c.status === 'fail'));
    assert.equal(code, ok ? 0 : 1);
    for (const c of checks) {
      assert.deepEqual(Object.keys(c).sort(), ['fix', 'message', 'name', 'status']);
      assert.ok(['pass', 'fail', 'skip', 'warn'].includes(c.status) && c.name && c.message);
      if (c.status !== 'pass') assert.ok(c.fix);
    }
    return Object.fromEntries(checks.map(c => [c.name, c]));
  }
  return { file, env, run, report, requests, claude, codex };
}

test('repeatable CLI, weekly-only direct limits, no prompts, writes, credentials or MCP actions', async t => {
  const { report, run, requests, file } = await fixture(t);
  const snapshot = () => fs.readdirSync(file('.'), { recursive: true }).filter(p => p !== 'calls')
    .map(p => [p, fs.statSync(file(p)).isFile() ? fs.statSync(file(p)).mtimeMs : null]);
  const before = snapshot();
  const checks = await report();
  assert.equal(Object.keys(checks).length, 19);
  for (const c of Object.values(checks)) assert.equal(c.status, 'pass', JSON.stringify(c));
  assert.match(checks['Codex direct limits'].message, /Weekly window only/);
  assert.match(checks['Claude models'].message, /aliases/);
  const plain = await run(['scripts/health.mjs']);
  assert.equal(plain.code, 0);
  assert.equal(plain.err, '');
  assert.match(plain.out, /pass +Claude \/usage/);
  assert.ok(!plain.out.includes(secret));
  assert.deepEqual(snapshot(), before);
  const calls = fs.readFileSync(file('calls'), 'utf8');
  assert.doesNotMatch(calls, /unexpected|thread\/|turn\/|exec |--bg/);
  for (const method of ['model/list', 'account/rateLimits/read', 'claude -p /usage']) {
    assert.equal(calls.split('\n').filter(line => line.startsWith(method)).length, 2);
  }
  assert.deepEqual(requests.sort(), [
    ['GET', '/', undefined], ['GET', '/', undefined], ['POST', '/mcp', 'initialize'], ['POST', '/mcp', 'initialize'],
  ]);
});

test('missing commands and folders give failures, warnings and dependent skips', async t => {
  const { env, file, report } = await fixture(t);
  env.PATH = file('empty');
  env.LYNCEUS_VAULT = file('absent');
  env.LYNCEUS_SESSIONS = file('absent');
  const c = await report();
  for (const name of ['Claude CLI', 'Codex CLI', 'Git', 'Vault']) assert.equal(c[name].status, 'fail');
  for (const name of ['Claude auth', 'Codex direct limits', 'pytest']) assert.equal(c[name].status, 'skip');
  for (const name of ['Python', 'Claude logs']) assert.equal(c[name].status, 'warn');
  assert.equal(c.Board.status, 'pass');
});

test('bad responses, unsupported effort and malformed JSONL fail independently and recover', async t => {
  const { env, report, claude, codex } = await fixture(t);
  env.MODE = 'broken';
  fs.writeFileSync(claude, secret);
  fs.writeFileSync(codex, '{"type":"new"}\n');
  const c = await report();
  for (const name of ['Claude /usage', 'Claude effort', 'Codex direct limits', 'Codex effort', 'Board', 'MCP', 'Claude logs']) {
    assert.equal(c[name].status, 'fail', name);
  }
  for (const name of ['pytest', 'Codex logs']) assert.equal(c[name].status, 'warn');
  env.MODE = 'unknown';
  const next = await report();
  assert.equal(next['Claude /usage'].status, 'pass');
  assert.equal(next['Codex direct limits'].status, 'warn');
  assert.equal(next.MCP.status, 'pass');
  assert.equal(next['Claude effort'].status, 'warn');
});

test('signed-out providers skip account requests and cannot pass on exit status alone', async t => {
  const { env, file, report } = await fixture(t);
  env.MODE = 'logout';
  const c = await report();
  for (const name of ['Claude auth', 'Codex auth']) assert.equal(c[name].status, 'fail');
  assert.doesNotMatch(fs.readFileSync(file('calls'), 'utf8'), /-p|app-server/);
});

test('a stalled catalog is bounded and the caller remains alive', async t => {
  const { env, run } = await fixture(t);
  env.MODE = 'hang';
  const r = await run(['--input-type=module', '-e', `
    import { runHealth } from './src/provider-health.mjs';
    console.log(JSON.stringify(await runHealth({ timeoutMs: 1200 })));
  `]);
  assert.equal(r.code, 0);
  assert.equal(r.err, '');
  assert.equal(JSON.parse(r.out).ok, false);
  assert.ok(JSON.parse(r.out).checks.some(c => c.name === 'Node' && c.status === 'pass'));
  assert.match(r.out, /timed out/);
});

test('unknown limits and missing effort metadata warn without failing a healthy install', async t => {
  const { env, report } = await fixture(t);
  env.MODE = 'unknown';
  const checks = await report();
  assert.equal(checks['Codex direct limits'].status, 'warn');
  assert.equal(checks['Claude effort'].status, 'warn');
  assert.equal(Object.values(checks).some(c => c.status === 'fail'), false);
});

test('bad settings are reported without exposing their contents or choosing other commands', async t => {
  const { env, file, report } = await fixture(t);
  fs.writeFileSync(env.LYNCEUS_CONFIG_LOCAL, secret);
  const c = await report();
  assert.equal(c.Diagnostics.status, 'fail');
  assert.equal(fs.existsSync(file('calls')), false);
});

test('the release interpreter is independent of the profile loader', async t => {
  const { env, file, report } = await fixture(t);
  env.PYTHON = file('missing-python');
  const checks = await report();
  assert.equal(checks.Python.status, 'pass');
  assert.equal(checks.pytest.status, 'skip');
  assert.match(checks.pytest.fix, /PYTHON/);
});

test('Node requirements compare version components and skip unsupported ranges', async () => {
  const { nodeCheck } = await import('../src/provider-health.mjs');
  assert.equal(nodeCheck('>=24', '24.0.0').status, 'pass');
  assert.equal(nodeCheck('>=24.1.0', '24.0.9').status, 'fail');
  assert.equal(nodeCheck('>=24.1.0', '24.1.0').status, 'pass');
  assert.equal(nodeCheck('>=24.1', '25.0.0').status, 'pass');
  assert.equal(nodeCheck('^24 || ^26', '26.4.0').status, 'skip');
  assert.equal(nodeCheck(undefined, '26.4.0').status, 'skip');
});
