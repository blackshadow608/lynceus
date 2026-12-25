import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The tool has no tracker sync and no proposed-ticket list: their routes are gone (404), the Tasks data has no group of
// them, and the MCP job list and the server instructions name no sync job. A scratch server on the fixture vault.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-tracker-out-'));
const vault = path.join(root, 'vault');
fs.cpSync(path.join(here, 'fixtures/vault'), vault, { recursive: true });
for (const d of ['sessions', 'projects', 'codex']) fs.mkdirSync(path.join(root, d), { recursive: true });

let child, base;
before(async () => {
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.resolve(here, '../src/server.mjs')], {
    cwd: path.resolve(here, '..'),
    env: {
      ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'),
      LYNCEUS_PLUGINS: path.join(root, 'no-plugins'), LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
      LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex-archived'),
      LYNCEUS_CODEX: path.join(here, 'stub-codex.mjs'), LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'), LYNCEUS_POLL: '1000', LYNCEUS_CLAUDE: path.join(here, 'stub-claude.mjs'), STUB_STATE: path.join(root, 'state.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 20_000).unref();
  });
  child.removeAllListeners('exit');
});
after(async () => {
  if (child && child.exitCode === null) await new Promise((r) => { child.once('exit', r); child.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const post = (route, body) => fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) });
const rpc = async (method, params = {}) => (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();

test('the sync and proposed routes answer 404, GET and POST from the page', async () => {
  for (const r of ['/api/jira-sync', '/api/proposed-start']) {
    assert.equal((await fetch(base + r)).status, 404, `GET ${r}`);
    assert.equal((await post(r, {})).status, 404, `POST ${r}`);
  }
  assert.equal((await post('/api/no-such-route', {})).status, 404, 'an unknown POST route from the page is "not found"');
  assert.equal((await fetch(`${base}/api/no-such-route`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body: '{}' })).status, 403, 'a foreign page is still refused');
});

test('the Tasks data has no tracker group and no proposed group; no "proposed" need', async () => {
  const d = await (await fetch(`${base}/api/board-tasks`)).json();
  assert.ok(Array.isArray(d.needs), 'the Tasks data loaded');
  assert.equal('jira' in d, false);
  assert.equal('proposed' in d, false);
  assert.ok(!d.needs.some((n) => n.kind === 'proposed'));
  assert.ok(!JSON.stringify(d).includes('Proposed tickets'));
});

test('the MCP job list and the server instructions name no jira_sync; note_act names no proposed write', async () => {
  const { tools } = (await rpc('tools/list')).result;
  const job = tools.find((t) => t.name === 'job');
  assert.doesNotMatch(JSON.stringify(job), /jira/i);
  assert.match(job.inputSchema.properties.name.description, /^The job: plugin_run, summary_rebuild, usage_refresh, codex_estimate, health\.$/);
  assert.doesNotMatch(JSON.stringify(tools.find((t) => t.name === 'note_act')), /proposed/i);
  const text = (await rpc('initialize')).result.instructions;
  assert.doesNotMatch(text, /jira/i);
  const out = await rpc('tools/call', { name: 'job', arguments: { name: 'jira_sync' } });
  assert.match(out.result.content[0].text, /Unknown job "jira_sync"\. Jobs: plugin_run, summary_rebuild, usage_refresh, codex_estimate, health\./);
});

test('dependency checks require an explicit local request and work via MCP', async () => {
  assert.equal((await fetch(base + '/api/health')).status, 404);
  assert.equal((await fetch(base + '/api/health', {method:'POST', headers:{origin:'https://example.org','content-type':'application/json'},body:'{}'})).status,403);
  const report = await (await post('/api/health', {})).json();
  assert.ok(report.checks?.length, JSON.stringify(report));
  const result = await rpc('tools/call', {name:'job',arguments:{name:'health'}});
  assert.ok(!result.result.isError, JSON.stringify(result));
  for (const check of report.checks) assert.ok(result.result.content[0].text.includes(check.name), check.name);
});
