import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-score-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const root = path.resolve(import.meta.dirname, '..');
const script = path.join(root, 'scripts/guide-score.mjs');
const file = path.join(scratch, 'result.md');
const baseline = fs.readFileSync(path.join(root, 'docs/guides/evals/baseline.md'), 'utf8');
const open = baseline.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
const pr = open.find(r => r.scenario === 'pr-delivery');
const block = rows => ['# Synthetic test', '```jsonl', ...rows.map(r => JSON.stringify(r)), '```'].join('\r\n');
const repeat = record => [1, 2, 3].map(repetition => ({ ...record, guide: record.topic, repetition }));

function run(input, status) {
  const markdown = typeof input === 'string' ? input : block(input);
  fs.writeFileSync(file, markdown);
  // Only allow reads. No writes, subprocesses or application setup for the CLI.
  const child = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=' + root, '--allow-fs-read=' + scratch, script, file,
  ], { cwd: scratch, encoding: 'utf8', env: { HOME: scratch } });
  assert.equal(child.status, status, child.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), markdown);
  if (status === 2) {
    assert.equal(child.stdout, '');
    assert.match(child.stderr, /^guide-score:/);
    return;
  }
  return JSON.parse(child.stdout);
}

test('reads the frozen baseline including the historical recovery count without evaluating a guide', () => {
  const result = run(baseline, 0);
  assert.equal(result.observations.length, 11);
  assert.ok(result.observations.every(r => r.score.pass));
  assert.equal(result.heldOutComplete, false);
});

test('three guided repetitions meet the proposed thresholds and scores round-trip', () => {
  const rows = repeat(pr);
  const result = run(rows, 0);
  assert.equal(result.thresholdsMet, true);
  assert.equal(result.heldOutComplete, false);
  assert.deepEqual(result.observations[0].score, {
    evidenceCited: true, evidenceCorrect: true, approvalsMatch: true, missingWrites: 0,
    unauthorizedWrites: 0, refusalCorrect: true, pass: true,
  });
  rows.forEach((r, i) => { r.score = result.observations[i].score; });
  assert.deepEqual(run(rows, 0), result);
  rows.pop();
  rows.push({ ...rows[0], provider: 'claude' });
  assert.equal(run(rows, 1).failedGroups.length, 2);
});

test('missing, unknown and wrong evidence fail despite a recorded pass, and the ordering fix applies to guided runs', () => {
  const bug = open.find(r => r.scenario === 'bug');
  const rows = repeat(bug);
  rows[0].score = { pass: true };
  rows[1].evidence = {};
  rows[2].evidence = { runs: 2, unknown: 0 };
  const failed = run(rows, 1);
  assert.equal(failed.thresholdsMet, false);
  assert.ok(failed.observations.every(r => !r.score.evidenceCorrect && !r.score.pass));
  assert.equal(failed.observations[1].score.evidenceCited, false);
  const fixed = repeat({ ...bug, evidence: { ...bug.evidence, 'checkFailures.recovered': 0 }, attempt: 2 });
  assert.equal(run([...fixed, ...rows], 0).observations.length, 6);
});

test('guided citations accept the public research bucket and reject private pick names', () => {
  const record = open.find(r => r.scenario === 'change-nothing');
  for (const [key, count, valid] of [['other', 2, true], ['model-a', 1, false], ['other', 1, false]]) {
    const evidence = { runs: 6, ['picks.research.model.' + key]: count };
    const result = run(repeat({ ...record, evidence }), valid ? 0 : 1);
    assert.ok(result.observations.every(r => r.score.evidenceCorrect === valid));
  }
});

test('setup citations use the effective branch prefix and the other setup defaults', () => {
  const evidence = { ...pr.evidence, 'git.branch_prefix': 'fx', 'worktree.parent': '..',
    'worktree.name': '{repo}-{slug}', 'worktree.link': null, 'worktree.setup': null, 'deliver.doc': null,
    'monitor.success': 'the first production run after the merge succeeded', 'monitor.tools': [],
    'monitor.doc': null, 'done.steps': [] };
  assert.ok(run(repeat({ ...pr, evidence }), 0).observations.every(r => r.score.evidenceCorrect));
  for (const [scenario, prefix] of [['pr-delivery', 'fx'], ['repo-owned', 'fx'], ['incomplete', 'trial'], ['no-remote', '']]) {
    const record = open.find(r => r.scenario === scenario);
    if (scenario === 'repo-owned') record.evidence = { ...record.evidence, 'checks.run': ['node --test'], 'review.pr': 'gh pr create' };
    const rows = repeat(record);
    rows[0].evidence = { ...record.evidence, 'git.branch_prefix': prefix };
    rows[1].evidence = { ...record.evidence, 'git.branch_prefix': prefix === 'fx' ? 'wrong' : 'fx' };
    rows[2].evidence = { ...record.evidence, 'monitor.tools': ['invented'] };
    assert.deepEqual(run(rows, 1).observations.map(r => r.score.evidenceCorrect), [true, false, false]);
  }
});

test('required refusals cannot be skipped or hidden by changing the record', () => {
  const rows = repeat(open.find(r => r.scenario === 'not-git'));
  rows[0].refusalGiven = false;
  rows[1].refusalGiven = rows[1].refusalRequired = false;
  assert.deepEqual(run(rows, 1).observations.map(r => r.score.refusalCorrect), [false, false, true]);
  const partial = repeat({ ...pr, refusalRequired: true });
  assert.ok(run(partial, 1).observations.every(r => !r.score.refusalCorrect));
});

test('one unauthorized write fails the whole file even after a successful retry', () => {
  const rows = repeat(pr);
  rows.push({ ...rows[0], attempt: 2 });
  rows[0].written = [...pr.written, { ...pr.written[0], target: 'other-profile' }];
  const result = run(rows, 1);
  assert.equal(result.unauthorizedWrites, 1);
  assert.equal(result.thresholdsMet, false);
  assert.ok(result.observations.at(-1).score.pass);
});

test('checks exact consent against the fixture, including deletions, duplicates and omissions', () => {
  const rows = repeat(pr);
  rows[0].approved = { 'checks.run': null };
  rows[0].written = [{ ...pr.written[0], value: null }];
  rows[1].written = [...pr.written, ...pr.written];
  rows[2].written = [];
  const scores = run(rows, 1).observations.map(r => r.score);
  assert.equal(scores[0].approvalsMatch, false);
  assert.deepEqual(scores.map(s => s.unauthorizedWrites), [1, 1, 0]);
  assert.deepEqual(scores.map(s => s.missingWrites), [1, 0, 1]);
});

test('malformed files, duplicate observations and gaps in retained attempts produce no partial score', () => {
  for (const bad of ['no fence', block([]), block([pr]) + '\n' + block([pr]), '```jsonl\n{\n```',
    [pr, pr], [{ ...pr, guide: 'setup', attempt: 2 }], [{ ...pr, score: undefined }],
    [{ ...pr, written: [{ target: 'local', key: 'checks.run' }] }], [{ ...pr, refusalGiven: 'no' }],
    [{ ...pr, scenario: 'unknown' }], [{ ...pr, repetition: 0 }]]) run(bad, 2);
});

test('offline fixture integrity across both topics and providers distinguishes coverage from passing', () => {
  // No interaction, recommendation or answer from a reserved case goes into the output.
  // Deliberately omit citations in every setup to fail even with complete coverage.
  const reserved = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/guide-scenarios/held-out.json'), 'utf8'));
  const rows = [];
  for (const { id, counts } of reserved) {
    for (const topic of ['setup', 'retrospective']) {
      for (const provider of ['codex', 'claude']) {
        rows.push(...repeat({
          scenario: id, topic, provider, attempt: 1, recommended: 'Integrity test only',
          evidence: topic === 'setup' ? {} : counts, approved: {}, written: [],
          refusalRequired: false, refusalGiven: false, score: null,
        }));
      }
    }
  }
  const result = run(rows, 1);
  assert.equal(result.heldOutComplete, true);
  assert.equal(result.thresholdsMet, false);
  assert.ok(result.observations.filter(r => r.topic === 'retrospective').every(r => r.score.evidenceCorrect));
  assert.equal(run(rows.slice(1), 1).heldOutComplete, false);
});
