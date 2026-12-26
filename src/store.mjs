import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { parseSession } from './sessions.mjs';
import { config } from './config.mjs';
import { sessionFiles } from './session-files.mjs';
import { sessionIdentity } from './session-id.mjs';
import { apply as applyOutcome, newRow, fromLog } from './outcomes.mjs';

const DATA = config.dataDir;
const RAW = path.join(DATA, 'raw');
fs.mkdirSync(RAW, { recursive: true });

const db = new DatabaseSync(path.join(DATA, 'lynceus.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000; -- the brief command and the server can write at the same time
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project_dir TEXT NOT NULL,
    file TEXT NOT NULL,
    mtime INTEGER NOT NULL,
    size INTEGER NOT NULL,
    archived_mtime INTEGER,
    summary TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS seen (
    key TEXT PRIMARY KEY,
    ts TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS runs (
    session_id TEXT PRIMARY KEY,
    feature_key TEXT NOT NULL,
    item TEXT,
    prompt TEXT NOT NULL,
    cwd TEXT NOT NULL,
    started_at TEXT NOT NULL,
    output TEXT
  );
  CREATE TABLE IF NOT EXISTS summaries (
    doc TEXT PRIMARY KEY,
    hash TEXT,
    body TEXT,
    built_at TEXT,
    model TEXT,
    failed_hash TEXT,
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS queue_runs (
    session_id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    item_id TEXT,
    label TEXT NOT NULL,
    phase TEXT NOT NULL,
    model TEXT,
    effort TEXT,
    source TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    outcome TEXT NOT NULL,
    first_pause TEXT,
    detail TEXT
  );
  CREATE TABLE IF NOT EXISTS picks (
    hash TEXT PRIMARY KEY,
    model TEXT NOT NULL,
    effort TEXT NOT NULL,
    why TEXT,
    picker TEXT,
    picked_at TEXT NOT NULL
  );
`);
// Columns added after the first release. Hold the write lock while checking and adding them.
db.exec('BEGIN IMMEDIATE');
try {
  const columns = new Set(db.prepare('PRAGMA table_info(runs)').all().map(({ name }) => name));
  for (const column of ['model', 'effort', 'turn_id', 'status']) {
    if (!columns.has(column)) db.exec(`ALTER TABLE runs ADD COLUMN ${column} TEXT`);
  }
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}

// Bump when parseSession stores new fields: every log is then read again.
const PARSER_VERSION = 8;
if (db.prepare('PRAGMA user_version').get().user_version !== PARSER_VERSION) {
  db.exec(`UPDATE sessions SET size = -1; PRAGMA user_version = ${PARSER_VERSION};`);
}

// Existing primary keys remain Claude IDs. The Codex namespace keeps both tables
// compatible with previous databases without rewriting saved links or queue state.
const qGet = db.prepare('SELECT file, mtime, size FROM sessions WHERE id = ?');
const qUpsert = db.prepare(`
  INSERT INTO sessions (id, project_dir, file, mtime, size, summary) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    archived_mtime = CASE WHEN sessions.file = excluded.file AND sessions.size = excluded.size THEN sessions.archived_mtime END,
    project_dir = excluded.project_dir, file = excluded.file,
    mtime = excluded.mtime, size = excluded.size, summary = excluded.summary`);

let running = null;
let lastIngest = 0;

// A pass already in progress took its file list before this write request.
// Wait for it, then check for changed logs even inside the read cache window.
export async function ingestForWrite() {
  if (running) await running;
  return ingest();
}

// Parse only the logs that changed since the last pass.
export function ingest({ maxAgeMs = 0 } = {}) {
  if (running) return running;
  if (Date.now() - lastIngest < maxAgeMs) return Promise.resolve({ parsed: 0 });
  running = (async () => {
    let parsed = 0;
    for (const f of sessionFiles()) {
      const row = qGet.get(f.id);
      if (row && row.mtime === f.mtime && row.size === f.size && row.file === f.file) continue;
      try {
        const { summary } = await parseSession(f.file, { provider: f.provider });
        qUpsert.run(f.id, f.projectDir, f.file, f.mtime, f.size, JSON.stringify(summary));
        parsed++;
      } catch (e) {
        console.error(`parse failed: ${f.file}: ${e.message}`);
      }
    }
    // A provider may have removed a log since it was archived. Recover validation
    // history from complete archived copies too, keeping the other indexed metadata.
    const archived = db.prepare(`SELECT id, project_dir, file, mtime FROM sessions
      WHERE size = -1 AND archived_mtime = mtime AND json_type(summary, '$.validationSignals') IS NULL`).all();
    const backfill = db.prepare(`UPDATE sessions SET summary = json_set(summary, '$.validationSignals', json(?))
      WHERE id = ? AND size = -1 AND mtime = ? AND json_type(summary, '$.validationSignals') IS NULL`);
    for (const row of archived) {
      if (fs.existsSync(row.file)) continue;
      const file = archivePath(row);
      if (!fs.existsSync(file)) continue;
      try {
        const { summary } = await parseSession(file, { provider: sessionIdentity(row.id).provider });
        parsed += Number(backfill.run(JSON.stringify(summary.validationSignals), row.id, row.mtime).changes);
      } catch (e) {
        console.error(`parse failed: ${file}: ${e.message}`);
      }
    }
    lastIngest = Date.now();
    return { parsed };
  })().finally(() => { running = null; });
  return running;
}

export function allSessions() {
  return db.prepare('SELECT id, project_dir, file, mtime, size, summary FROM sessions').all().map((r) => ({
    id: r.id, ...sessionIdentity(r.id), projectDir: r.project_dir, file: r.file, mtime: r.mtime, size: r.size,
    ...JSON.parse(r.summary),
  }));
}

// The parsed summary of one session, or null.
const qSummary = db.prepare('SELECT summary FROM sessions WHERE id = ?');
export function sessionSummary(id) {
  const r = qSummary.get(id);
  return r ? JSON.parse(r.summary) : null;
}

function archivePath(row) {
  const { provider, nativeId } = sessionIdentity(row.id);
  if (provider === 'codex') return path.join(DATA, 'raw-codex', `${nativeId}.jsonl.gz`);
  return path.join(RAW, row.project_dir ?? row.projectDir, `${row.id}.jsonl.gz`);
}

// The provider's log, or the archived copy once the original has gone.
export function sessionSource(id) {
  const row = db.prepare('SELECT id, project_dir, file FROM sessions WHERE id = ?').get(id);
  if (!row) return null;
  if (fs.existsSync(row.file)) return row.file;
  const gz = archivePath(row);
  return fs.existsSync(gz) ? gz : null;
}

// Keep a gzip copy of sessions quiet for 10 minutes, so history outlives provider cleanup.
export async function archive() {
  if (!config.archive) return { archived: 0 };
  const rows = db.prepare('SELECT id, project_dir, file, mtime, size, archived_mtime FROM sessions').all();
  const mark = db.prepare('UPDATE sessions SET archived_mtime = mtime WHERE id = ? AND file = ? AND mtime = ? AND size = ?');
  let archived = 0;
  for (const r of rows) {
    if (r.archived_mtime === r.mtime || Date.now() - r.mtime < 600_000 || !fs.existsSync(r.file)) continue;
    const gz = archivePath(r);
    const temporary = `${gz}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(gz), { recursive: true });
      await pipeline(fs.createReadStream(r.file), zlib.createGzip(), fs.createWriteStream(temporary));
      const stat = fs.statSync(r.file, { throwIfNoEntry: false });
      const current = qGet.get(r.id);
      if (!stat || Math.floor(stat.mtimeMs) !== r.mtime || stat.size !== r.size ||
          current?.file !== r.file || current.mtime !== r.mtime || current.size !== r.size) continue;
      fs.renameSync(temporary, gz);
      mark.run(r.id, r.file, r.mtime, r.size);
      archived++;
    } catch (e) {
      console.error(`archive failed: ${r.file}: ${e.message}`);
    } finally {
      try { fs.rmSync(temporary, { force: true }); } catch { /* Leave a failed copy for inspection. */ }
    }
  }
  return { archived };
}

export function addRun(r) {
  db.prepare('INSERT INTO runs (session_id, feature_key, item, prompt, cwd, started_at, output, model, effort, turn_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(r.sessionId, r.featureKey, r.item || null, r.prompt, r.cwd, new Date().toISOString(), r.output || null, r.model || null, r.effort || null, r.turnId || null, r.status || null);
}
// `status` is the only thing this tool knows about a session with no log of its own (an external executor's, see
// src/external.mjs): `running` while it is unobserved, `finished` once its executor says the work is over.
export function setRunStatus(sessionId, status) {
  db.prepare('UPDATE runs SET status = ? WHERE session_id = ?').run(status, sessionId);
}
export function getRun(sessionId) {
  const r = db.prepare('SELECT * FROM runs WHERE session_id = ?').get(sessionId);
  if (!r) return null;
  const { provider, nativeId } = sessionIdentity(r.session_id);
  return { ...r, provider, native_id: nativeId };
}
export function updateRunTurn(sessionId, turnId) {
  db.prepare('UPDATE runs SET turn_id = ? WHERE session_id = ?').run(turnId, sessionId);
}
export function removeRun(sessionId) {
  db.prepare('DELETE FROM runs WHERE session_id = ?').run(sessionId);
}
export function allRuns() {
  return Object.fromEntries(db.prepare('SELECT * FROM runs').all().map((r) => {
    const { provider, nativeId } = sessionIdentity(r.session_id);
    return [r.session_id, { ...r, provider, native_id: nativeId }];
  }));
}

// Generated summaries of plan files: the last good build, and the last failed one.
export function getSummary(doc) {
  return db.prepare('SELECT * FROM summaries WHERE doc = ?').get(doc) || null;
}
export function saveSummary(doc, { hash, body, model }) {
  db.prepare(`INSERT INTO summaries (doc, hash, body, built_at, model) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(doc) DO UPDATE SET hash = excluded.hash, body = excluded.body, built_at = excluded.built_at,
      model = excluded.model, failed_hash = NULL, error = NULL`).run(doc, hash, JSON.stringify(body), new Date().toISOString(), model);
}
export function saveSummaryError(doc, hash, error) {
  db.prepare(`INSERT INTO summaries (doc, failed_hash, error) VALUES (?, ?, ?)
    ON CONFLICT(doc) DO UPDATE SET failed_hash = excluded.failed_hash, error = excluded.error`).run(doc, hash, error);
}

// Model and effort a cheap model picked for a task, by the hash of the task's text.
export function getPick(hash) {
  return db.prepare('SELECT * FROM picks WHERE hash = ?').get(hash) || null;
}
export function savePick(hash, { model, effort, why, picker }) {
  db.prepare(`INSERT INTO picks (hash, model, effort, why, picker, picked_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(hash) DO UPDATE SET model = excluded.model, effort = excluded.effort, why = excluded.why, picker = excluded.picker, picked_at = excluded.picked_at`)
    .run(hash, model, effort, why || null, picker, new Date().toISOString());
}

// One row per queue run: the model, effort and pick source at the start, and how it ended.
// The rules are in `outcomes.mjs`; this only keeps the rows.
const QUEUE_COLUMNS = ['session_id', 'scope', 'item_id', 'label', 'phase', 'model', 'effort', 'source', 'started_at', 'ended_at', 'outcome', 'first_pause', 'detail'];
const insertQueueRun = (row) => db.prepare(`INSERT OR IGNORE INTO queue_runs (${QUEUE_COLUMNS.join(', ')}) VALUES (${QUEUE_COLUMNS.map(() => '?').join(', ')})`)
  .run(...QUEUE_COLUMNS.map((c) => row[c] ?? null));
export function addQueueRun(input) {
  insertQueueRun(newRow(input));
}
export function queueRunEvent(sessionId, event) {
  const row = db.prepare('SELECT * FROM queue_runs WHERE session_id = ?').get(sessionId);
  if (!row) return false;
  const next = applyOutcome(row, event);
  db.prepare('UPDATE queue_runs SET outcome = ?, first_pause = ?, detail = ?, ended_at = ? WHERE session_id = ?')
    .run(next.outcome, next.first_pause, next.detail, next.ended_at, sessionId);
  return true;
}
// The session ids the queue started for these scopes.
export function queueSessionIds(scopes) {
  const q = db.prepare(`SELECT session_id FROM queue_runs WHERE scope IN (${scopes.map(() => '?').join(', ')})`);
  return q.all(...scopes).map((r) => r.session_id);
}
export function allQueueRuns() {
  return db.prepare('SELECT * FROM queue_runs ORDER BY started_at').all();
}
// Reads the old log of `data/queue.json` into the table, once (`seen` key). A run that is in the
// table already keeps its row.
export function backfillQueueRuns(file) {
  if (getSeen('queue-runs-backfill')) return 0;
  let saved;
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return 0; }
  const rows = fromLog(saved);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of rows) insertQueueRun(r);
    setSeen('queue-runs-backfill', new Date().toISOString());
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return rows.length;
}

export function getSeen(key) {
  return db.prepare('SELECT ts FROM seen WHERE key = ?').get(key)?.ts || null;
}
export function allSeen() {
  return Object.fromEntries(db.prepare('SELECT key, ts FROM seen').all().map((r) => [r.key, r.ts]));
}
export function setSeen(key, ts) {
  db.prepare('INSERT INTO seen (key, ts) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET ts = excluded.ts').run(key, ts);
}
