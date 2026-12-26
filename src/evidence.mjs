// Aggregate evidence of how a repository's queue runs went, as counts only: outcome kinds, first-pause
// kinds, restarted-run counts, check-failure and recovery counts, model/effort/pick-source counts per
// phase, and how long a paused run sat before the queue picked its item up again. No transcript, no
// prompt text, no note text, no file path, no session id, no label, and no other repository's name.
//
// Reads `queue_runs` through an injected `store` (an object with `allQueueRuns()`, the shape of
// `src/store.mjs`), and reuses the rules of `src/outcomes.mjs` (`KINDS`, `PAUSES`, `CLASSES`, `classify`)
// rather than copying them. `workflowEvidence` is pure: it writes nothing and makes no network or model
// call, so tests run it offline against a synthetic store. The CLI below passes the real `store.mjs`.

import { fileURLToPath } from 'node:url';
import { KINDS, PAUSES, CLASSES, classify } from './outcomes.mjs';
import { repoOfScope } from './model.mjs';

const zero = (keys) => Object.fromEntries(keys.map((k) => [k, 0]));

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
  const end = eventTime(failed.ended_at);
  if (!(end > eventTime(failed.started_at))) return false;

  // apply() keeps the first pause and replaces the last event. Only finish() records
  // done, so on this row the queue itself establishes failure before success.
  if (failed.outcome === 'done') return true;

  // A label can be reused. Across sessions require the same recorded item and a
  // fresh start strictly after the failed row's last event, even in unsorted input.
  if (!failed.item_id || !failed.session_id || !failed.phase || !KINDS.includes(failed.outcome)) return false;
  return rows.some((next) => {
    if (next.outcome !== 'done' || !next.session_id || next.session_id === failed.session_id) return false;
    if (next.scope !== failed.scope || next.phase !== failed.phase || next.item_id !== failed.item_id) return false;
    const start = eventTime(next.started_at);
    return start > end && eventTime(next.ended_at) > start;
  });
}

// How long a paused run sat before the queue started the next run of the same item.
const GAP_BUCKETS = [['under_5m', 5 * 60_000], ['5m_to_1h', 60 * 60_000], ['1h_to_1d', 24 * 60 * 60_000], ['over_1d', Infinity]];
const bucketOf = (ms) => GAP_BUCKETS.find(([, max]) => ms < max)[0];

// Counts only, for one repository. Both sides of a recovery must be in the inclusive window.
export function workflowEvidence({ repo, since, store }) {
  const all = store.allQueueRuns().filter((r) => repoOfScope(r.scope) === repo);
  const from = evidenceSinceTime(since);
  const rows = since ? all.filter((r) => eventTime(r.started_at) >= from) : all;

  const outcomes = zero(KINDS);
  const firstPause = zero(KINDS);
  const classified = zero(CLASSES);
  const picks = { build: { model: {}, effort: {}, source: {} }, research: { model: {}, effort: {}, source: {} } };
  const restartGap = zero(GAP_BUCKETS.map(([name]) => name));
  let checkFailed = 0, recovered = 0;

  const bump = (obj, key) => { if (key) obj[key] = (obj[key] || 0) + 1; };

  for (const r of rows) {
    if (KINDS.includes(r.outcome)) outcomes[r.outcome]++;
    if (KINDS.includes(r.first_pause)) firstPause[r.first_pause]++;
    classified[classify(r.outcome ? r : { ...r, outcome: 'unknown' }, all)]++;

    const phase = picks[r.phase === 'research' ? 'research' : 'build'];
    bump(phase.model, r.model);
    bump(phase.effort, r.effort);
    bump(phase.source, r.source);

    if (r.first_pause === 'check_failed') {
      checkFailed++;
      if (recoveredCheck(r, rows)) recovered++;
    }

    if (PAUSES.includes(r.outcome) && r.ended_at) {
      const next = all.filter((o) => o !== r && sameItem(r, o) && o.started_at > r.started_at)
        .sort((a, b) => a.started_at.localeCompare(b.started_at))[0];
      const gap = next && Date.parse(next.started_at) - Date.parse(r.ended_at);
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = process.argv[2] || '';
  if (!repo) { process.stderr.write('Usage: node src/evidence.mjs <repo>\n', () => process.exit(1)); }
  else {
    const store = await import('./store.mjs');
    const text = evidenceText(workflowEvidence({ repo, store }));
    // model.mjs (reached through repoOfScope) starts unref'd timers on import; exit after stdout is flushed.
    process.stdout.write(text + '\n', () => process.exit(0));
  }
}
