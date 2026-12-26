import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { apply, newRow, KINDS, CLASSES } from '../src/outcomes.mjs';

// Keep even an accidental application store import inside the scratch root.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-evidence-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, {
  HOME: root, LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'), LYNCEUS_DATA: path.join(root, 'data'),
  LYNCEUS_PLUGINS: path.join(root, 'plugins'), LYNCEUS_PLUGIN_STAGING: path.join(root, 'staging'),
  LYNCEUS_PLUGIN_MANAGED: path.join(root, 'managed'), CODEX_HOME: path.join(root, 'codex'),
});
const { workflowEvidence, evidenceText } = await import('../src/evidence.mjs');

let n = 0;
const row = (over = {}) => ({
  session_id: `s${++n}`, scope: 'lynceus/feat', item_id: `a#t${n}`, label: `t${n}`, phase: 'build',
  model: 'sonnet', effort: 'high', source: 'picked', started_at: `2026-12-0${Math.min(n, 9)}T10:00:00Z`,
  ended_at: null, outcome: 'running', first_pause: null, detail: null, ...over,
});
const storeOf = (rows) => ({ allQueueRuns: () => rows });
const sumOf = (obj) => Object.values(obj).reduce((a, b) => a + b, 0);

function cli(data) {
  const tmp = fs.mkdtempSync(path.join(root, 'tmp #'));
  try {
    return execFileSync(process.execPath, ['src/evidence.mjs', 'sample'], {
      encoding: 'utf8', env: { ...process.env, LYNCEUS_DATA: data, TMPDIR: tmp }, stdio: 'pipe',
    });
  } finally {
    assert.deepEqual(fs.readdirSync(tmp), []);
  }
}

test('importing the reader and querying missing or empty data leave no files', () => {
  assert.equal(fs.existsSync(process.env.LYNCEUS_DATA), false);
  const data = path.join(root, 'empty');
  assert.match(cli(data), /runs: 0\n/);
  assert.equal(fs.existsSync(data), false);
  fs.mkdirSync(data);
  assert.match(cli(data), /runs: 0\n/);
  assert.deepEqual(fs.readdirSync(data), []);
});

test('CLI reads a closed WAL database without creating sidecars or migrating an older schema', () => {
  const data = fs.mkdtempSync(path.join(root, 'old #'));
  const file = path.join(data, 'lynceus.db');
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA user_version=1; CREATE TABLE runs (session_id TEXT)");
  db.close();
  const before = fs.readFileSync(file);
  assert.match(cli(data), /runs: 0\n/);
  assert.deepEqual(fs.readdirSync(data), ['lynceus.db']);
  assert.deepEqual(fs.readFileSync(file), before);
});

function assertRefused(data) {
  assert.throws(() => cli(data), { status: 1, stdout: '', stderr: /Cannot read queue history/ });
}

const committedRun = `PRAGMA journal_mode=WAL;
  CREATE TABLE queue_runs (scope TEXT, started_at TEXT, outcome TEXT);
  INSERT INTO queue_runs VALUES ('sample/feat', '2026-12-01T10:00:00Z', 'done')`;

test('CLI reads saved runs and refuses an orphan WAL without creating its missing index', () => {
  const data = fs.mkdtempSync(path.join(root, 'history-'));
  const file = path.join(data, 'lynceus.db');
  const db = new DatabaseSync(file);
  db.exec(committedRun);
  db.close();
  assert.match(cli(data), /runs: 1\n\noutcome: done 1/);
  assert.deepEqual(fs.readdirSync(data), ['lynceus.db']);
  fs.writeFileSync(file + '-wal', 'incomplete');
  assertRefused(data);
  assert.equal(fs.existsSync(file + '-shm'), false);
  assert.equal(fs.readFileSync(file + '-wal', 'utf8'), 'incomplete');
});

const suffixes = ['', '-wal', '-shm'];
const snapshot = file => suffixes.map(suffix => fs.readFileSync(file + suffix));

function assertUnchanged(file, before) {
  const after = snapshot(file);
  suffixes.forEach((suffix, i) => assert.ok(after[i].equals(before[i]), 'source changed: lynceus.db' + suffix));
}

for (const writer of ['interrupted', 'live']) {
  test(`CLI counts committed WAL rows without changing any bytes (${writer} writer)`, (t) => {
    const data = fs.mkdtempSync(path.join(root, writer + '-'));
    const file = path.join(data, 'lynceus.db');
    if (writer === 'interrupted') {
      // Leave SQLite's original, complete index behind without a close or checkpoint.
      const child = spawnSync(process.execPath, ['-e', `
        const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
        db.exec(${JSON.stringify(committedRun)});
        process.kill(process.pid, 'SIGKILL');
      `, file]);
      assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
    } else {
      const db = new DatabaseSync(file);
      t.after(() => db.close());
      db.exec(committedRun);
    }
    const before = snapshot(file);
    assert.ok(before[1].length > 32);
    assert.equal(before[2].length, 32768);
    assert.match(cli(data), /runs: 1\n\noutcome: done 1/);
    assertUnchanged(file, before);
  });
}

test('CLI ignores uncommitted spills and removes the private copy even after a truncated commit', () => {
  const data = fs.mkdtempSync(path.join(root, 'spill-'));
  const file = path.join(data, 'lynceus.db');
  const db = new DatabaseSync(file);
  db.exec(committedRun);
  const [main, wal, index] = snapshot(file);
  try {
    db.exec(`PRAGMA cache_size=2; BEGIN;
      INSERT INTO queue_runs VALUES ('sample/feat', '2026-12-01T11:00:00Z', zeroblob(100000))`);
    const before = snapshot(file);
    assert.ok(before[1].length > wal.length);
    assert.match(cli(data), /runs: 1\n\noutcome: done 1/);
    assertUnchanged(file, before);
  } finally {
    db.close();
  }
  fs.writeFileSync(file, main);
  fs.writeFileSync(file + '-wal', wal.subarray(0, -1));
  fs.writeFileSync(file + '-shm', index);
  const before = snapshot(file);
  assertRefused(data);
  assertUnchanged(file, before);
});

test('CLI refuses an incomplete WAL index without repairing any source file', () => {
  const data = fs.mkdtempSync(path.join(root, 'interrupted-'));
  const file = path.join(data, 'lynceus.db');
  // Capture the committed WAL before close checkpoints it, as after a writer crash.
  const db = new DatabaseSync(file);
  db.exec(committedRun);
  const [main, wal, index] = snapshot(file);
  db.close();
  assert.ok(wal.length > 0);
  fs.writeFileSync(file, main);
  fs.writeFileSync(file + '-wal', wal);
  const torn = Buffer.from(index);
  torn[48] ^= 1;
  const missingBlock = Buffer.from(index);
  for (const offset of [16, 64]) new Uint32Array(missingBlock.buffer, missingBlock.byteOffset + offset, 1)[0] = 4063;
  for (const incomplete of [Buffer.alloc(0), index.subarray(0, -1), Buffer.alloc(index.length), torn, missingBlock]) {
    fs.writeFileSync(file + '-shm', incomplete);
    const before = snapshot(file);
    assertRefused(data);
    assertUnchanged(file, before);
  }
});

test('an empty store: every count is zero', () => {
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf([]) });
  assert.equal(e.runs, 0);
  assert.equal(sumOf(e.outcomes), 0);
  assert.equal(sumOf(e.firstPause), 0);
  assert.equal(sumOf(e.classified), 0);
  assert.deepEqual(e.checkFailures, { total: 0, recovered: 0 });
  assert.deepEqual(e.picks.build.model, {});
  assert.equal(sumOf(e.restartGap), 0);
  assert.deepEqual(Object.keys(e.outcomes).sort(), [...KINDS].sort());
  assert.deepEqual(Object.keys(e.classified).sort(), [...CLASSES].sort());
});

test('counts only the asked repository, across every scope form', () => {
  const rows = [
    row({ scope: 'lynceus/feat-a', outcome: 'done' }),
    row({ scope: 'other/feat-b', outcome: 'done' }),
    row({ scope: 'fix:lynceus/feat-a', outcome: 'blocked' }),
    row({ scope: 'fixall:lynceus/feat-a', outcome: 'skipped' }),
    row({ scope: 'repo:lynceus', outcome: 'by_hand' }),
  ];
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf(rows) });
  assert.equal(e.runs, 4);
  assert.deepEqual([e.outcomes.done, e.outcomes.blocked, e.outcomes.skipped, e.outcomes.by_hand], [1, 1, 1, 1]);
  // The other repository is never named: nothing in the rendered text mentions it.
  assert.doesNotMatch(evidenceText(e), /other/);
});

test('a later run of the same item is restarted, and its restart gap is bucketed', () => {
  const first = row({ item_id: 'x#t', label: 'same', started_at: '2026-12-01T10:00:00Z', ended_at: '2026-12-01T10:30:00Z', outcome: 'paused', first_pause: 'paused' });
  const second = row({ item_id: 'x#t', label: 'same', started_at: '2026-12-01T11:00:00Z', outcome: 'done' });
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf([first, second]) });
  assert.equal(e.classified.restarted, 1);
  assert.equal(e.classified.done, 1);
  assert.deepEqual(e.restartGap, { under_5m: 0, '5m_to_1h': 1, '1h_to_1d': 0, over_1d: 0 });
});

const at = minute => new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString();
const attempt = (minute, kind) => apply(newRow({
  sessionId: 'attempt-' + minute, scope: 'lynceus/feat', itemId: 'x', label: 'same', startedAt: at(minute),
}), { kind }, at(minute + 1));
const failed = attempt(10, 'check_failed');
const done = attempt(20, 'done');
const counts = (rows, since) => workflowEvidence({ repo: 'lynceus', since, store: storeOf(rows) });

test('classification orders starts by instant within the inclusive window', () => {
  const pause = { ...attempt(0, 'paused'), started_at: '2026-12-01T11:00:00+01:00', ended_at: '2026-12-01T11:30:00+01:00' };
  const finish = { ...attempt(35, 'done'), started_at: '2026-12-01T10:35:00Z' };
  const rows = [finish, pause];
  const all = counts(rows);
  assert.deepEqual([all.runs, all.classified.restarted, all.classified.done], [2, 1, 1]);
  const recent = counts(rows, finish.started_at);
  assert.deepEqual([recent.runs, recent.classified.restarted, recent.classified.done], [1, 0, 1]);
  for (const started_at of ['2026-12-01T11:35:00+01:00', 'invalid']) {
    assert.equal(counts([finish, { ...pause, started_at }]).classified.restarted, 0);
  }
  assert.equal(pause.started_at, '2026-12-01T11:00:00+01:00');
});

test('restart gaps skip overlapping and invalid times and use the earliest eligible instant', () => {
  const pause = { ...attempt(0, 'paused'), ended_at: at(30) };
  const overlap = attempt(15, 'done');
  assert.equal(sumOf(counts([pause, overlap]).restartGap), 0);
  assert.equal(counts([pause, attempt(30, 'done')]).restartGap.under_5m, 1);
  assert.equal(sumOf(counts([{ ...pause, started_at: 'invalid' }, attempt(35, 'done')]).restartGap), 0);
  for (const started_at of ['2026-12-01T10:31:00', '2026-12-31T12:99:00Z', null]) {
    assert.equal(sumOf(counts([pause, { ...done, started_at }]).restartGap), 0);
  }
  for (const ended_at of [at(-1), '2026-12-01T10:05:00', null]) {
    assert.equal(sumOf(counts([{ ...pause, ended_at }, done]).restartGap), 0);
  }
  const first = { ...attempt(35, 'done'), started_at: '2026-12-01T09:35:00-01:00' };
  const later = attempt(100, 'done');
  assert.deepEqual(counts([later, overlap, first, pause]).restartGap,
    { under_5m: 0, '5m_to_1h': 1, '1h_to_1d': 0, over_1d: 0 });
});

test('only fixed keys reach the counts, even for malformed rows and inherited property names', () => {
  const e = counts([
    row({ model: '__proto__', effort: 'constructor', source: 'toString', outcome: 'private' }),
    row({ model: 'gpt-6.2-sol', effort: 'xhigh', source: 'note' }),
    row({ model: null, effort: null, source: null }),
  ]);
  assert.deepEqual(e.picks.build, {
    model: { other: 1, 'gpt-6.2-sol': 1 }, effort: { other: 1, xhigh: 1 }, source: { other: 1, note: 1 },
  });
  assert.equal(e.classified.unknown, 1);
  assert.deepEqual(Object.keys(e.classified), CLASSES);
});

test('a prior success cannot recover a later failure, including at the inclusive since boundary', () => {
  const rows = [attempt(0, 'done'), failed];
  assert.deepEqual(counts(rows).checkFailures, { total: 1, recovered: 0 });
  const recent = counts(rows, '2026-12-01T11:10:00+01:00');
  assert.equal(recent.runs, 1);
  assert.deepEqual(recent.checkFailures, { total: 1, recovered: 0 });
  assert.deepEqual(counts([failed, done], at(10)).checkFailures, { total: 1, recovered: 1 });
  assert.deepEqual(counts([failed, done], at(11)).checkFailures, { total: 0, recovered: 0 });
});

test('each failed row counts once even with unsorted, repeated or multiple later successes', () => {
  const rows = [done, attempt(15, 'check_failed'), { ...done }, failed, attempt(30, 'done')];
  assert.deepEqual(counts(rows).checkFailures, { total: 2, recovered: 2 });
  assert.deepEqual(counts([failed, { ...done, label: 'renamed' }]).checkFailures, { total: 1, recovered: 1 });
});

test('a matching label cannot prove recovery across different or unidentified items', () => {
  for (const change of [
    { scope: 'other/feat' }, { scope: 'fix:lynceus/feat' }, { scope: 'lynceus/other' },
    { phase: 'research' }, { item_id: 'other' }, { item_id: null }, { session_id: failed.session_id },
    { outcome: 'by_hand' }, { outcome: 'skipped' }, { outcome: 'stopped' },
  ]) {
    assert.equal(counts([failed, { ...done, ...change }]).checkFailures.recovered, 0, JSON.stringify(change));
  }
  assert.equal(counts([{ ...failed, item_id: null }, { ...done, item_id: null }]).checkFailures.recovered, 0);
});

test('separate attempts need complete times and a start strictly after the failed run ends', () => {
  for (const change of [
    { started_at: at(10) }, { started_at: '2026-12-01T10:10:30Z' },
    { started_at: '2026-12-01T11:11:00+01:00' }, { started_at: null }, { started_at: 'unknown' },
    { ended_at: null }, { ended_at: '2026-12-01T10:30:00' }, { ended_at: '2027-02-30T10:30:00Z' },
    { ended_at: at(19) },
  ]) {
    assert.equal(counts([failed, { ...done, ...change }]).checkFailures.recovered, 0, JSON.stringify(change));
  }
  for (const change of [{ ended_at: null }, { ended_at: 'bad' }, { started_at: null }, { ended_at: at(9) }]) {
    assert.equal(counts([{ ...failed, ...change }, done]).checkFailures.recovered, 0, JSON.stringify(change));
  }
});

test('the first failed pause and final done establish same-run recovery once', () => {
  const retry = apply(failed, { kind: 'done' }, at(12));
  const e = counts([retry]);
  assert.equal(e.classified.done_after_pause, 1);
  assert.deepEqual(e.checkFailures, { total: 1, recovered: 1 });
  assert.deepEqual(counts([retry, done]).checkFailures, { total: 1, recovered: 1 });
  for (const ended_at of [null, 'bad', at(9), at(10)]) {
    assert.deepEqual(counts([{ ...retry, ended_at }]).checkFailures, { total: 1, recovered: 0 });
  }
  assert.deepEqual(counts([{ ...retry, first_pause: 'dirty' }]).checkFailures, { total: 0, recovered: 0 });
});

test('a run whose outcome field is missing is left out of the raw and pause counts, and classified unknown', () => {
  const broken = row({ outcome: 'running' });
  delete broken.outcome;
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf([broken]) });
  assert.equal(e.runs, 1);
  assert.equal(sumOf(e.outcomes), 0);
  assert.equal(sumOf(e.firstPause), 0);
  assert.equal(e.classified.unknown, 1);
});

test('model, effort and source counts are kept per phase, build apart from research', () => {
  const rows = [
    row({ phase: 'build', model: 'sonnet', effort: 'high', source: 'note' }),
    row({ phase: 'build', model: 'opus', effort: 'low', source: 'picked' }),
    row({ phase: 'research', model: 'haiku', effort: 'low', source: 'default' }),
  ];
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf(rows) });
  assert.deepEqual(e.picks.build.model, { sonnet: 1, opus: 1 });
  assert.deepEqual(e.picks.build.effort, { high: 1, low: 1 });
  assert.deepEqual(e.picks.build.source, { note: 1, picked: 1 });
  assert.deepEqual(e.picks.research.model, { haiku: 1 });
});

test('evidenceText renders every section without crashing', () => {
  const e = workflowEvidence({ repo: 'lynceus', store: storeOf([row({ outcome: 'done' })]) });
  const text = evidenceText(e);
  assert.match(text, /repo: lynceus/);
  assert.match(text, /runs: 1/);
  assert.match(text, /outcome: done 1/);
  assert.match(text, /build picks:/);
  assert.match(text, /research picks:/);
  assert.match(text, /restart gap:/);
});
