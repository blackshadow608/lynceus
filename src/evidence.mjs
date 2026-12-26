// Aggregate evidence of how a repository's queue runs went, as counts only: outcome kinds, first-pause
// kinds, restarted-run counts, check-failure and recovery counts, model/effort/pick-source counts per
// phase, and how long a paused run sat before the queue picked its item up again. No transcript, no
// prompt text, no note text, no file path, no session id, no label, and no other repository's name.
//
// Reads `queue_runs` through an injected `store` (an object with `allQueueRuns()`, the shape of
// `src/store.mjs`), and reuses the rules of `src/outcomes.mjs` (`KINDS`, `PAUSES`, `CLASSES`, `classify`)
// rather than copying them. `workflowEvidence` is pure: it writes nothing and makes no network or model
// call, so tests run it offline against a synthetic store. The CLI opens its own read-only connection.

import { closeSync, copyFileSync, existsSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { KINDS, PAUSES, CLASSES, classify } from './outcomes.mjs';
import { repoOfScope } from './repo-scope.mjs';

const zero = (keys) => Object.fromEntries(keys.map((k) => [k, 0]));

// Neither note settings nor backfilled log tokens are safe to publish as arbitrary keys.
const publicPicks = {
  model: ['haiku', 'sonnet', 'opus', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra'],
  effort: ['low', 'medium', 'high', 'xhigh', 'max'],
  source: ['note', 'picked', 'default'],
};

function countPick(phase, field, value) {
  if (!value) return;
  const key = publicPicks[field].includes(value) ? value : 'other';
  const counts = phase[field];
  counts[key] = (counts[key] || 0) + 1;
}

// Same item as the private `same` of `src/outcomes.mjs`: a research run and its build are two items.
const sameItem = (a, b) => a.scope === b.scope && (a.phase || 'build') === (b.phase || 'build')
  && (a.item_id && b.item_id ? a.item_id === b.item_id : a.label === b.label);

// Queue events have a time zone. Date.parse alone also accepts local dates and rolls
// some impossible days into the next month.
function eventTime(value) {
  if (typeof value !== 'string') return NaN;
  const day = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value)?.[1];
  const time = Date.parse(value);
  return day && Number.isFinite(time) && new Date(day).toISOString().startsWith(day) ? time : NaN;
}

// The optional since filter also accepts a calendar date, at midnight UTC.
export function evidenceSinceTime(value) {
  return eventTime(/^\d{4}-\d{2}-\d{2}$/.test(value) ? value + 'T00:00:00Z' : value);
}

function recoveredCheck(failed, rows) {
  const end = failed.ended_at;
  if (!(end > failed.started_at)) return false;

  // apply() keeps the first pause and replaces the last event. Only finish() records
  // done, so on this row the queue itself establishes failure before success.
  if (failed.outcome === 'done') return true;

  // A label can be reused. Across sessions require the same recorded item and a
  // fresh start strictly after the failed row's last event, even in unsorted input.
  if (!failed.item_id || !failed.session_id || !failed.phase || !KINDS.includes(failed.outcome)) return false;
  return rows.some((next) => {
    if (next.outcome !== 'done' || !next.session_id || next.session_id === failed.session_id) return false;
    if (next.scope !== failed.scope || next.phase !== failed.phase || next.item_id !== failed.item_id) return false;
    return next.started_at > end && next.ended_at > next.started_at;
  });
}

// How long a paused run sat before the queue started the next run of the same item.
const GAP_BUCKETS = [['under_5m', 5 * 60_000], ['5m_to_1h', 60 * 60_000], ['1h_to_1d', 24 * 60 * 60_000], ['over_1d', Infinity]];
const bucketOf = (ms) => GAP_BUCKETS.find(([, max]) => ms < max)[0];

function restartDelay(pause, rows) {
  const end = pause.ended_at;
  if (!(end > pause.started_at)) return NaN;
  let next = Infinity;
  for (const row of rows) {
    if (!sameItem(pause, row)) continue;
    const start = row.started_at;
    if (start >= end && start < next) next = start;
  }
  return next - end;
}

// Counts only, for one repository. Both sides of a recovery must be in the inclusive window.
export function workflowEvidence({ repo, since, store }) {
  // classify compares started_at directly. Use one window of instants for every
  // metric. Invalid times cannot establish order, even without a cutoff.
  const from = evidenceSinceTime(since);
  const rows = store.allQueueRuns()
    .filter((r) => repoOfScope(r.scope) === repo)
    .map((r) => ({ ...r, started_at: eventTime(r.started_at), ended_at: eventTime(r.ended_at) }))
    .filter((r) => !since || r.started_at >= from);

  const outcomes = zero(KINDS);
  const firstPause = zero(KINDS);
  const classified = zero(CLASSES);
  const picks = { build: { model: {}, effort: {}, source: {} }, research: { model: {}, effort: {}, source: {} } };
  const restartGap = zero(GAP_BUCKETS.map(([name]) => name));
  let checkFailed = 0, recovered = 0;

  for (const r of rows) {
    if (KINDS.includes(r.outcome)) outcomes[r.outcome]++;
    if (KINDS.includes(r.first_pause)) firstPause[r.first_pause]++;
    const known = KINDS.includes(r.outcome) || r.outcome === 'running';
    classified[known ? classify(r, rows) : 'unknown']++;

    const phase = picks[r.phase === 'research' ? 'research' : 'build'];
    countPick(phase, 'model', r.model);
    countPick(phase, 'effort', r.effort);
    countPick(phase, 'source', r.source);

    if (r.first_pause === 'check_failed') {
      checkFailed++;
      if (recoveredCheck(r, rows)) recovered++;
    }

    if (PAUSES.includes(r.outcome)) {
      const gap = restartDelay(r, rows);
      if (Number.isFinite(gap)) restartGap[bucketOf(gap)]++;
    }
  }

  return { repo, runs: rows.length, outcomes, firstPause, classified, checkFailures: { total: checkFailed, recovered }, picks, restartGap };
}

// Plain text rendering of `workflowEvidence`, for the CLI and for a quick look while developing.
export function evidenceText(e) {
  const kv = (obj) => Object.entries(obj).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
  const lines = [
    `repo: ${e.repo}`, `runs: ${e.runs}`, '',
    `outcome: ${kv(e.outcomes)}`,
    `first pause: ${kv(e.firstPause)}`,
    `classified: ${kv(e.classified)}`,
    `check failed: ${e.checkFailures.total}, recovered: ${e.checkFailures.recovered}`,
    '', 'build picks:', `  model: ${kv(e.picks.build.model)}`, `  effort: ${kv(e.picks.build.effort)}`, `  source: ${kv(e.picks.build.source)}`,
    '', 'research picks:', `  model: ${kv(e.picks.research.model)}`, `  effort: ${kv(e.picks.research.effort)}`, `  source: ${kv(e.picks.research.source)}`,
    '', `restart gap: ${kv(e.restartGap)}`,
  ];
  return lines.join('\n');
}

// Require whole index blocks, both initialized header copies and room for every
// committed frame. Layout: https://www.sqlite.org/walformat.html
function walFrames(file) {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    const blocks = size / 32768;
    if (!Number.isInteger(blocks) || blocks < 1) throw new Error('Incomplete WAL index');
    const header = Buffer.alloc(96);
    if (readSync(fd, header) !== header.length || header[12] !== 1
        || !header.subarray(0, 48).equals(header.subarray(48))) throw new Error('Invalid WAL header');
    const [frames] = new Uint32Array(header.buffer, header.byteOffset + 16, 1);
    if (frames > 4062 + (blocks - 1) * 4096) throw new Error('Missing WAL index block');
    return frames;
  } finally {
    closeSync(fd);
  }
}

function fileVersion(file) {
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
  return [dev, ino, size, mtimeNs, ctimeNs].join(':');
}

function queryRuns(db, frames = 0) {
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='queue_runs'").get();
    // Recovery can silently stop at the last valid commit of a truncated log.
    if (frames && walFrames(db.location() + '-shm') < frames) throw new Error('Incomplete WAL');
    return table ? db.prepare('SELECT * FROM queue_runs ORDER BY started_at').all() : [];
  } finally {
    db.close();
  }
}

// Loading the application store would create directories, migrate tables and invalidate caches.
async function readQueueRuns() {
  const { config } = await import('./config.mjs');
  const file = join(config.dataDir, 'lynceus.db');
  if (!existsSync(file)) return [];
  const { DatabaseSync } = await import('node:sqlite');
  if (!existsSync(file + '-wal')) {
    const uri = pathToFileURL(file);
    uri.searchParams.set('immutable', '1');
    return queryRuns(new DatabaseSync(uri.href, { readOnly: true }));
  }

  // Even a read-only SQLite connection may update reader marks or rebuild a
  // complete index. Let SQLite recover the WAL using only a private copy.
  const main = fileVersion(file);
  const wal = fileVersion(file + '-wal');
  const frames = walFrames(file + '-shm');
  const dir = mkdtempSync(join(tmpdir(), 'lynceus-evidence-'));
  try {
    const copy = join(dir, 'lynceus.db');
    copyFileSync(file, copy);
    copyFileSync(file + '-wal', copy + '-wal');
    // A concurrent checkpoint, append or replacement can mix two generations.
    if (main !== fileVersion(file) || wal !== fileVersion(file + '-wal')) throw new Error('Queue history changed');
    return queryRuns(new DatabaseSync(copy, { readOnly: true }), frames);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = process.argv[2] || '';
  if (!repo) {
    console.error('Usage: node src/evidence.mjs <repo>');
    process.exitCode = 1;
  } else {
    try {
      const rows = await readQueueRuns();
      console.log(evidenceText(workflowEvidence({ repo, store: { allQueueRuns: () => rows } })));
    } catch {
      console.error('Cannot read queue history. Open Lynceus to check the database and retry.');
      process.exitCode = 1;
    }
  }
}
