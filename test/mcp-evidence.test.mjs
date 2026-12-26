import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';

// Use the JSON-RPC dispatcher and a scratch SQLite store. No server, live logs or provider calls.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-mcp-evidence-'));
const at = (file) => path.join(root, file);
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
Object.assign(process.env, {
  HOME: root, LYNCEUS_CONFIG_LOCAL: at('none.json'), LYNCEUS_DATA: at('data'), LYNCEUS_VAULT: at('vault'),
  LYNCEUS_PROJECTS: at('projects'), LYNCEUS_SESSIONS: at('sessions'), LYNCEUS_USAGE_DIR: at('usage'),
  CODEX_HOME: at('codex'), LYNCEUS_CODEX_SESSIONS: at('codex/sessions'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: at('codex/archived_sessions'),
  LYNCEUS_PLUGINS: at('plugins'), LYNCEUS_PLUGIN_STAGING: at('staging'), LYNCEUS_PLUGIN_MANAGED: at('managed'),
  LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: at('state.json'), LYNCEUS_CODEX: path.resolve('test/stub-codex.mjs'),
});
const { handleMessage } = await import('../src/mcp.mjs');
const store = await import('../src/store.mjs');
const { workflowEvidence, evidenceText } = await import('../src/evidence.mjs');
const rpc = async (method, params) => (await handleMessage({ jsonrpc: '2.0', id: 1, method, params })).body.result;
const evidence = (args) => rpc('tools/call', { name: 'evidence', arguments: args });

for (const dir of ['vault/Plans/quiet', 'projects/fresh/.git', 'sessions/synthetic']) fs.mkdirSync(at(dir), { recursive: true });
fs.writeFileSync(at('vault/Plans/quiet/project.md'), '# Private note\n');
// An ordinary tool would index this log on the first call.
fs.writeFileSync(at('sessions/synthetic/unseen.jsonl'), '{"type":"user","message":{"content":"Private prompt"}}\n');
for (const [sessionId, scope, startedAt, kind] of [
  ['private-a', 'app/secret', '2026-12-01T10:00:00.000Z', 'blocked'],
  ['private-b', 'fix:app/secret', '2026-12-02T10:00:00.000Z', 'done'],
  ['private-c', 'elsewhere/secret', '2026-12-03T10:00:00.000Z', 'skipped'],
]) {
  store.addQueueRun({ sessionId, scope, startedAt, label: 'private label', model: 'sonnet', effort: 'high', source: 'note' });
  store.queueRunEvent(sessionId, { kind, detail: 'private detail' });
}

test('evidence is advertised as read-only with only repo required', async () => {
  const { tools } = await rpc('tools/list');
  const tool = tools.find((t) => t.name === 'evidence');
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(tool.inputSchema.required, ['repo']);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['repo', 'since']);
  for (const field of Object.values(tool.inputSchema.properties)) assert.equal(field.type, 'string');
});

test('evidence returns only the repository aggregate and includes runs at the since boundary', async () => {
  const all = await evidence({ repo: 'app' });
  assert.ok(!all.isError);
  assert.equal(all.content[0].text, evidenceText(workflowEvidence({ repo: 'app', store })));
  assert.match(all.content[0].text, /runs: 2\n/);
  assert.doesNotMatch(all.content[0].text, /private|secret|elsewhere|skipped/i);
  const recent = await evidence({ repo: 'app', since: '2026-12-02T11:00:00+01:00' });
  assert.match(recent.content[0].text, /runs: 1\n\noutcome: done 1\n/);
});

test('MCP and CLI expose only fixed pick buckets from legacy logs and live WAL rows', async () => {
  const scope = 'legacy/secret', startedAt = '2026-12-01T10:00:00Z';
  const file = at('legacy.json');
  fs.writeFileSync(file, JSON.stringify({ scope, log: [{
    sessionId: 'private-run', ts: startedAt, text: 'Started: task · /private/other-project/model, effort high (set in the note)',
  }] }));
  assert.equal(store.backfillQueueRuns(file), 1);
  store.addQueueRun({ sessionId: 'private-research', scope, startedAt, phase: 'research', label: 'private label',
    model: 'secret-model', effort: 'secret-effort', source: 'secret-source' });
  const result = await evidence({ repo: 'legacy' });
  assert.ok(!result.isError);
  const cli = execFileSync(process.execPath, ['src/evidence.mjs', 'legacy'], { encoding: 'utf8' });
  assert.equal(cli, result.content[0].text + '\n');
  assert.doesNotMatch(cli, /private|other-project|secret/);
  assert.match(cli, /build picks:\n  model: other 1\n  effort: high 1\n  source: note 1/);
  assert.match(cli, /research picks:\n  model: other 1\n  effort: other 1\n  source: other 1/);
});

test('evidence counts ordered retries once and excludes earlier or unrelated successes', async (t) => {
  const at = minute => Date.UTC(2026, 11, 1, 10, minute);
  t.mock.timers.enable({ apis: ['Date'], now: at(0) });
  function run(minute, itemId, kind, scope = 'sample/secret') {
    const sessionId = 'private-' + minute;
    store.addQueueRun({ sessionId, scope, itemId, label: 'private label', startedAt: new Date(at(minute)).toISOString() });
    t.mock.timers.setTime(at(minute + 1));
    store.queueRunEvent(sessionId, { kind });
    return sessionId;
  }
  run(0, 'old', 'done');
  run(2, 'old', 'check_failed');
  run(4, 'old', 'done', 'elsewhere/secret');
  run(6, 'old', 'done', 'fix:sample/secret');
  run(8, 'retry', 'check_failed');
  run(10, 'retry', 'done');
  run(12, 'retry', 'done');
  const id = run(14, 'continue', 'check_failed');
  t.mock.timers.setTime(at(16));
  store.queueRunEvent(id, { kind: 'done' });

  for (const [since, runs, failures, recovered] of [
    [undefined, 7, 3, 2], ['2026-12-01T11:02:00+01:00', 6, 3, 2], ['2026-12-01T10:09:00Z', 3, 1, 1],
  ]) {
    const result = await evidence({ repo: 'sample', since });
    assert.ok(!result.isError);
    const text = result.content[0].text;
    assert.ok(text.includes(`runs: ${runs}\n`));
    assert.ok(text.includes(`check failed: ${failures}, recovered: ${recovered}\n`));
    assert.doesNotMatch(text, /private|secret|elsewhere|continue|retry/);
  }
});

test('evidence distinguishes zero runs from an unknown repository without listing other names', async () => {
  for (const repo of ['quiet', 'fresh', 'app']) {
    const empty = await evidence({ repo, since: '2027-01-01' });
    assert.ok(!empty.isError);
    assert.match(empty.content[0].text, /runs: 0\n/);
  }
  const unknown = await evidence({ repo: 'missing' });
  assert.equal(unknown.isError, true);
  assert.equal(unknown.content[0].text, 'Unknown repository "missing".');
});

test('evidence refuses missing repo and invalid filters', async () => {
  for (const args of [{}, { repo: 1 }, { repo: 'app', since: 1 }, { repo: 'app', since: '2026-02-30' }]) {
    assert.equal((await evidence(args)).isError, true);
  }
});

test('evidence leaves notes, queue history and the session index untouched and starts no model prompt', async (t) => {
  // A second connection observes any commit made by the tool, including log indexing.
  const db = new DatabaseSync(at('data/lynceus.db'), { readOnly: true });
  t.after(() => db.close());
  const version = db.prepare('PRAGMA data_version');
  const before = version.get();
  const notes = () => fs.readdirSync(at('vault'), { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile()).map((d) => [d.name, fs.readFileSync(path.join(d.parentPath, d.name), 'utf8')]);
  const original = notes();
  await evidence({ repo: 'quiet' });
  await evidence({ repo: 'app' });
  await evidence({ repo: 'missing' });
  assert.deepEqual(version.get(), before);
  assert.deepEqual(notes(), original);
  assert.deepEqual(store.allSessions(), []);
  assert.equal(fs.existsSync(at('state.json.p.log')), false);
});
