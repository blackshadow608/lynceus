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

// How long a paused run sat before the queue started the next run of the same item.
const GAP_BUCKETS = [['under_5m', 5 * 60_000], ['5m_to_1h', 60 * 60_000], ['1h_to_1d', 24 * 60 * 60_000], ['over_1d', Infinity]];
const bucketOf = (ms) => GAP_BUCKETS.find(([, max]) => ms < max)[0];

// Counts only, for one repository. `since` (an ISO timestamp) keeps only runs started at or after it;
// a check failure's recovery, and a paused run's next run, are looked up in the repo's full history.
export function workflowEvidence({ repo, since, store }) {
  const all = store.allQueueRuns().filter((r) => repoOfScope(r.scope) === repo);
  const rows = since ? all.filter((r) => r.started_at >= since) : all;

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
      if (all.some((o) => o !== r && sameItem(r, o) && o.outcome === 'done')) recovered++;
    }

    if (PAUSES.includes(r.outcome) && r.ended_at) {
      const next = all.filter((o) => o !== r && sameItem(r, o) && o.started_at > r.started_at)
        .sort((a, b) => a.started_at.localeCompare(b.started_at))[0];
      if (next) restartGap[bucketOf(Date.parse(next.started_at) - Date.parse(r.ended_at))]++;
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
