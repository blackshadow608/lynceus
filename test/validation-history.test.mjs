import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { checkStatus } from '../src/signals.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-validation-'));
const data = path.join(root, 'data');
const claude = path.join(root, 'claude');
const codex = path.join(root, 'codex');
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
process.env.LYNCEUS_DATA = data;
process.env.LYNCEUS_SESSIONS = claude;
process.env.LYNCEUS_CODEX_SESSIONS = codex;
process.env.LYNCEUS_CODEX_ARCHIVED_SESSIONS = path.join(root, 'codex-archive');
const { parseSession } = await import('../src/sessions.mjs');
const events = [
  { type: 'validation', result: 'fail', check: 'tests', revision: 'abc', text: 'Tests interrupted' },
  { type: 'input', text: 'Continue?' },
  ...Array.from({ length: 41 }, () => ({ type: 'validation', result: 'pass', check: 'lint', revision: 'abc', text: 'Lint passed' })),
].map((event, i) => ({ ...event, ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }));

function log(provider) {
  return events.map(({ ts, ...event }, i) => {
    const text = `::signal ${JSON.stringify(event)}`;
    return JSON.stringify(provider === 'claude'
      ? { type: 'assistant', timestamp: ts, message: { content: [{ type: 'text', text }] } }
      : { type: 'event_msg', timestamp: ts, payload: { type: 'item_completed', turn_id: 'turn', item: { id: `reply-${i}`, type: 'agent_message', text } } });
  }).join('\n') + '\n';
}

function assertHistory(summary) {
  assert.deepEqual(summary.signals, events.slice(-40));
  assert.deepEqual(summary.validationSignals, events.filter((event) => event.type === 'validation'));
  // The driver wires this evidence into checkStatus through the session brief.
  const session = { id: 'build', signals: summary.validationSignals };
  assert.deepEqual(checkStatus([session]).failed.map((s) => s.signal.validation), [events[0]]);
  const pass = { ...events.at(-1), ts: '2026-01-01T00:01:00.000Z', check: 'tests' };
  assert.deepEqual(checkStatus([session, { id: 'retry', signals: [pass] }]), { failed: [], passed: pass });
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

for (const provider of ['claude', 'codex']) {
  test(`${provider}: unrelated passes cannot evict validation evidence`, async () => {
    const file = path.join(root, `${provider}.jsonl`);
    write(file, log(provider));
    assertHistory((await parseSession(file, { provider })).summary);
  });
}

test('parser upgrade reindexes existing Claude and Codex logs, including archived sessions', async () => {
  fs.mkdirSync(data);
  const database = new DatabaseSync(path.join(data, 'lynceus.db'));
  database.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, project_dir TEXT NOT NULL, file TEXT NOT NULL, mtime INTEGER NOT NULL,
    size INTEGER NOT NULL, archived_mtime INTEGER, summary TEXT NOT NULL
  ); PRAGMA user_version = 7;`);
  const insert = database.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)');
  const ids = [];
  for (const [provider, input] of [['claude', claude], ['codex', codex]]) {
    for (const archived of [false, true]) {
      const nativeId = `11111111-2222-3333-4444-${archived ? '555555555555' : '666666666666'}`;
      const id = provider === 'claude' ? nativeId : `codex:${nativeId}`;
      const projectDir = provider === 'claude' ? 'project' : 'codex';
      const file = provider === 'claude' ? path.join(input, projectDir, `${nativeId}.jsonl`)
        : path.join(input, `rollout-2026-01-01-${nativeId}.jsonl`);
      const content = log(provider);
      const oldSummary = { signals: events.slice(-40), title: 'Saved metadata' };
      let mtime = 123;
      if (archived) {
        const archive = provider === 'claude' ? path.join(data, 'raw', projectDir) : path.join(data, 'raw-codex');
        write(path.join(archive, `${nativeId}.jsonl.gz`), gzipSync(content));
      } else {
        write(file, content);
        mtime = Math.floor(fs.statSync(file).mtimeMs);
      }
      insert.run(id, projectDir, file, mtime, Buffer.byteLength(content), archived ? mtime : null, JSON.stringify(oldSummary));
      ids.push({ id, archived });
    }
  }
  database.close();

  const { ingest, sessionSummary, allSessions } = await import('../src/store.mjs');
  assert.equal((await ingest()).parsed, 4);
  for (const { id, archived } of ids) {
    const summary = sessionSummary(id);
    assertHistory(summary);
    if (archived) assert.equal(summary.title, 'Saved metadata');
  }
  for (const session of allSessions()) assertHistory(session);
  assert.equal((await ingest()).parsed, 0);
});

test('a workflow write sees logs added after an in-flight index pass took its file list', async () => {
  const { ingest, ingestForWrite, sessionSummary } = await import('../src/store.mjs');
  const id = '11111111-2222-3333-4444-777777777777';
  write(path.join(claude, 'project', 'first.jsonl'), log('claude'));
  const reading = ingest();
  write(path.join(codex, `rollout-test-${id}.jsonl`), log('codex'));
  const writing = ingestForWrite();
  assert.equal((await reading).parsed, 1);
  assert.equal((await writing).parsed, 1);
  assertHistory(sessionSummary('codex:' + id));
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));
