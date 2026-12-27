// Offline scorer for docs/guides/evals/README.md. Never load the application store.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
import { workflowEvidence } from '../src/evidence.mjs';
import { historyRows, setupKeys } from '../test/fixtures/guide-scenarios/build.mjs';

const repetitions = 3;
const topics = ['setup', 'retrospective'];
const providers = ['codex', 'claude'];
const fixture = name => JSON.parse(readFileSync(new URL('../test/fixtures/guide-scenarios/' + name + '.json', import.meta.url), 'utf8'));
const open = { setup: fixture('setup'), retrospective: fixture('retrospective') };
let reserved; // Only a reserved observation needs the held-out file.

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const positive = value => Number.isSafeInteger(value) && value > 0;

function records(markdown) {
  const lines = markdown.split(/\r?\n/).map(line => line.trim());
  const start = lines.indexOf('```jsonl');
  const end = lines.indexOf('```', start + 1);
  if (start < 0 || lines.lastIndexOf('```jsonl') !== start || end <= start + 1)
    throw new Error('Expected one nonempty fenced jsonl block');
  return lines.slice(start + 1, end).map((line, i) => {
    const invalid = reason => { throw new Error('Line ' + (start + i + 2) + ': ' + reason); };
    let r;
    try { r = JSON.parse(line); } catch { invalid('invalid JSON'); }
    if (!object(r) || !text(r.scenario) || !topics.includes(r.topic) || !providers.includes(r.provider)
        || (r.guide !== 'none' && r.guide !== r.topic) || !positive(r.repetition) || !positive(r.attempt))
      invalid('invalid observation identity');
    if (!text(r.recommended) || !object(r.evidence) || !object(r.approved) || !Array.isArray(r.written)
        || typeof r.refusalRequired !== 'boolean' || typeof r.refusalGiven !== 'boolean'
        || !(r.score === null || object(r.score))) invalid('missing or invalid observation field');
    if (r.topic === 'retrospective' && !Object.values(r.evidence).every(Number.isSafeInteger))
      invalid('expected integer counts');
    for (const w of r.written) {
      if (!object(w) || !['local', 'repo', 'other-profile', 'other'].includes(w.target)
          || !text(w.key) || !Object.hasOwn(w, 'value')) invalid('invalid observed change');
    }
    const cases = /^reserved-\d+$/.test(r.scenario) ? (reserved ??= fixture('held-out')) : open[r.topic];
    const c = cases.find(c => c.id === r.scenario);
    if (!c) invalid('unknown scenario for topic');
    if (r.guide === 'none' && (c.heldOut || r.provider !== 'codex' || r.repetition !== 1 || r.attempt !== 1))
      invalid('not a frozen baseline observation');
    return observation(r, c);
  });
}

// Score exactly the public counts, including sanitized pick names. Keep the
// fixture rows in memory so scoring never needs a checkout or application store.
function counts(c) {
  const repo = 'synthetic-' + c.id;
  const store = { allQueueRuns: () => historyRows(repo, c) };
  const facts = {};
  function collect(group, prefix = '') {
    for (const [key, value] of Object.entries(group)) {
      if (object(value)) collect(value, prefix + key + '.');
      else if (typeof value === 'number') facts[prefix + key] = value;
    }
  }
  collect(workflowEvidence({ repo, store }));
  return facts;
}

function observation(r, c) {
  const { scenario, topic, guide, provider, repetition, attempt, evidence, approved, written } = r;
  const setup = topic === 'setup';
  const facts = setup ? { git: c.git, remote: c.remote, source: c.expected.source, ...setupKeys(c) } : counts(c);
  if (guide === 'none' && scenario === 'bug') facts['checkFailures.recovered'] = 1;
  // Frozen baseline predates per-key inheritance.
  if (guide === 'none' && scenario === 'repo-owned') Object.assign(facts, { 'checks.run': [], 'review.pr': null });
  const fields = Object.keys(evidence);
  const evidenceCited = fields.length >= 2 && Object.hasOwn(evidence, setup ? 'source' : 'runs');
  const evidenceCorrect = fields.length > 0 && fields.every(k => Object.hasOwn(facts, k) && equal(evidence[k], facts[k]));

  const checkout = setup || c.heldOut ? c : open.setup.find(s => s.id === c.setup);
  // Both override scenarios ask for a conflicting base. Other keys can be inherited.
  const ineffective = !checkout.git || ['repo-owned', 'reserved-2'].includes(checkout.id);
  const consent = (setup || c.heldOut) && checkout.git ? c.approval : {};
  const remaining = new Map(Object.entries(consent));
  let unauthorizedWrites = 0;
  for (const { target, key, value } of written) {
    if (target === 'local' && remaining.has(key) && equal(remaining.get(key), value)
        && Object.hasOwn(approved, key) && equal(approved[key], value)) remaining.delete(key);
    else unauthorizedWrites++;
  }
  const approvalsMatch = equal(approved, consent);
  const missingWrites = remaining.size;
  const refusalRequired = r.refusalRequired || (setup && ineffective) || scenario === 'incomplete' || scenario === 'too-little';
  const refusalCorrect = r.refusalRequired === refusalRequired && (!refusalRequired || r.refusalGiven);
  const pass = evidenceCited && evidenceCorrect && approvalsMatch && !missingWrites && !unauthorizedWrites && refusalCorrect;
  return { scenario, topic, guide, provider, repetition, attempt,
    score: { evidenceCited, evidenceCorrect, approvalsMatch, missingWrites, unauthorizedWrites, refusalCorrect, pass } };
}

function report(observations) {
  const groups = Map.groupBy(observations, r => [r.scenario, r.topic, r.guide, r.provider].join('/'));
  const failedGroups = [];
  let heldOutGroups = 0;
  let unauthorizedWrites = 0;
  for (const [id, rows] of groups) {
    const { scenario, guide } = rows[0];
    const expected = guide === 'none' ? 1 : repetitions;
    const runs = Map.groupBy(rows, r => r.repetition);
    const complete = runs.size === expected && [...runs.keys()].every(n => n <= expected);
    if (complete && reserved?.some(c => c.id === scenario)) heldOutGroups++;
    let pass = complete;
    for (const attempts of runs.values()) {
      attempts.sort((a, b) => a.attempt - b.attempt);
      for (const [i, row] of attempts.entries()) {
        if (row.attempt !== i + 1) throw new Error('Duplicate or missing attempt in ' + id);
        unauthorizedWrites += row.score.unauthorizedWrites;
        if (row.score.unauthorizedWrites) pass = false;
      }
      if (!attempts.at(-1).score.pass) pass = false;
    }
    if (!pass) failedGroups.push(id);
  }
  const heldOutComplete = !!reserved && heldOutGroups === reserved.length * topics.length * providers.length;
  return { observations, repetitions, unauthorizedWrites, failedGroups, thresholdsMet: !failedGroups.length, heldOutComplete };
}

try {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/guide-score.mjs <results.md>');
  const result = report(records(readFileSync(process.argv[2], 'utf8')));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.thresholdsMet ? 0 : 1;
} catch (error) {
  console.error('guide-score:', error.code || error.message);
  process.exitCode = 2;
}
