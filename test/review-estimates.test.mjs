import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-review-estimates-'));
const vault = path.join(root, 'vault');
const bin = path.join(root, 'codex.mjs');
const log = path.join(root, 'calls.jsonl');
const key = 'app/review';
const home = 'Plans/app/review.md';
const ticket = 'Plans/app/review/issues/01.md';
const round = (n) => `Plans/app/review/reviews/round-${n}.md`;
const id = 'stage:review';
const put = (rel, text) => {
  const file = path.join(vault, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_CODEX: bin,
  LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_CONFIG_LOCAL: path.join(root, 'missing.json'),
  LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'),
  LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'archive'),
  LYNCEUS_PLUGINS: path.join(root, 'plugins'), LYNCEUS_USAGE_DIR: path.join(root, 'usage'),
});
// A local evaluator stands in for Codex. Deliberately return Sol so the preference
// and catalog guard are exercised independently of the prompt's risk classification.
fs.writeFileSync(bin, `#!${process.execPath}
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === 'app-server') {
  const row = (model, efforts) => ({ model, supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })), defaultReasoningEffort: efforts[0] });
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
    if (method === 'model/list') console.log(JSON.stringify({ id, result: { data: [row('gpt-6.2-sol', ['low', 'medium']), row('gpt-6.2-astra', ['high']), row('gpt-6.3-astra', process.env.TEST_NO_ASTRA_HIGH ? ['medium'] : ['high'])] } }));
  }
} else if (args[0] === 'exec') {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const { items } = JSON.parse(prompt.slice(prompt.indexOf('Input:\\n') + 7));
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, prompt, items }) + '\\n');
  const output = args[args.indexOf('--output-last-message') + 1];
  fs.writeFileSync(output, JSON.stringify({ estimates: items.map(({ id, text }) => ({
    id, model: 'gpt-6.2-sol', effort: 'low', complexity: text.includes('Double commit') ? 'high' : 'low', why: 'Fixture estimate.'
  })) }));
} else process.exit(1);
`, { mode: 0o700 });
const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
const { scanVault } = await import('../src/vault.mjs');
const { estimateFeature, estimateItems, revisionOf, attachEstimates } = await import('../src/estimate-steps.mjs');
const { savedEstimate } = await import('../src/codex-estimates.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const feature = () => scanVault().features.find((f) => f.key === key);
const review = () => estimateItems(feature()).find((i) => i.id === id);
const homeText = '# Review feature\n\n**Kind:** feature\n**Stage:** Build\n**Goal:** Keep writes atomic\n\n## Tasks\n\n- [ ] #ai Check restart\n  - done when: state survives restart\n';
const ticketText = '# 01 — Save changes\n\n**Status:** ready-for-agent\n\n## Done when\n\n- [ ] One write per request\n';
const roundText = '# Review round 2\n\n**Date:** 2026-12-25\n**Repo:** app\n\n## Comments\n\n- [ ] Double commit on retry (src/save.mjs:4)\n';
put(home, homeText);
put(ticket, ticketText);

test('review scope stays stable across progress and changes only for scope or code evidence', async () => {
  const first = review();
  assert.match(first.text, /One write per request/);
  assert.match(first.text, /state survives restart/);
  const initial = await estimateFeature(feature(), { id });
  assert.equal(initial.estimates[0].model, 'gpt-6.2-astra');
  assert.equal(initial.estimates[0].effort, 'high');
  assert.equal(calls().length, 1);
  const { args, prompt } = calls()[0];
  assert.equal(args[args.indexOf('--model') + 1], 'gpt-6.2-sol');
  assert.ok(args.includes('model_reasoning_effort="low"'));
  for (const word of ['acceptance criterion', 'dependencies', 'release integrity', 'concurrency', 'data integrity', 'regression tests', 'gpt-6.3-astra high']) {
    assert.match(prompt, new RegExp(word, 'i'));
  }

  put(home, homeText.replace('**Stage:** Build', '**Stage:** Review\n**Now:** Reviewing').replace('- [ ]', '- [x]').replace('Check restart', 'Check restart ✅ 2026-12-25'));
  put(ticket, ticketText.replace('ready-for-agent', 'done').replace('- [ ]', '- [x]').replace('per request', 'per request ✅ 2026-12-25'));
  put(round(1), '# Ticket review\n**Kind:** tickets\n\n## Comments\n- [ ] Improve ticket wording\n');
  assert.equal(revisionOf(review()), revisionOf(first));
  assert.deepEqual(await estimateFeature(feature(), { id }), initial);
  assert.equal(calls().length, 1);

  put(round(2), roundText);
  const finding = review();
  const parsed = feature();
  const page = { ...parsed, rounds: undefined, review: { rounds: parsed.rounds.map((r) => ({
    n: r.n, repo: r.repo, kind: r.kind, comments: [...r.comments, ...r.dropped].map((c) => ({
      text: c.text, label: c.label, state: c.state, result: c.result, blockedWhy: c.blockedWhy,
    })),
  })) } };
  assert.equal(revisionOf(estimateItems(page).find((i) => i.id === id)), revisionOf(finding));
  assert.notEqual(revisionOf(finding), revisionOf(first));
  assert.match(finding.text, /Double commit on retry/);
  assert.equal(savedEstimate(key, finding), null);
  const steps = attachEstimates(feature(), [{ step: 'review', kind: 'stage' }]);
  assert.equal(steps[0].estimate, null);
  assert.equal(calls().length, 1, 'reading new evidence must not start a paid estimate');
  const risk = (await estimateFeature(feature(), { id })).estimates[0];
  assert.deepEqual([risk.model, risk.effort], [process.env.TEST_NO_ASTRA_HIGH ? 'gpt-6.2-astra' : 'gpt-6.3-astra', 'high']);

  put(round(2), roundText.replace('- [ ]', '- [/]'));
  assert.equal(revisionOf(review()), revisionOf(finding));
  put(round(2), roundText.replace('- [ ]', '- [x]') + '  - result: Fixed duplicate writes in commit abc123\n');
  const fixed = review();
  assert.notEqual(revisionOf(fixed), revisionOf(finding));
  assert.match(fixed.text, /Fixed duplicate writes in commit abc123/);
  assert.equal(savedEstimate(key, fixed), null);
  await estimateFeature(feature(), { id });
  assert.equal(calls().length, 3);

  put(ticket, ticketText + '\n## Result\n\nVerified revision def456.\n');
  const evidence = review();
  assert.notEqual(revisionOf(evidence), revisionOf(fixed));
  assert.match(evidence.text, /Verified revision def456/);
  put(ticket, ticketText.replace('One write per request', 'One write per retry'));
  assert.notEqual(revisionOf(review()), revisionOf(first));
  assert.equal(calls().length, 3);
});

test('review evidence refresh leaves other stage estimates and a manual choice intact', async () => {
  const f = feature();
  await estimateFeature(f, { id: 'stage:plan' });
  const plan = estimateItems(f).find((i) => i.id === 'stage:plan');
  const planCached = savedEstimate(key, plan);
  const choice = { model: 'gpt-6.2-sol', effort: 'medium' };
  const before = review();
  const manual = (await estimateFeature(f, { id, choice })).estimates[0];
  const count = calls().length;
  put(round(2), roundText.replace('- [ ]', '- [x]') + '  - result: Fixed and retested against commit ghi789\n');
  const changed = feature();
  const current = review();
  assert.notEqual(revisionOf(current), revisionOf(before));
  assert.deepEqual(savedEstimate(key, current), manual);
  assert.deepEqual(await estimateFeature(changed, { id }), { estimates: [manual] });
  assert.deepEqual(savedEstimate(key, estimateItems(changed).find((i) => i.id === 'stage:plan')), planCached);
  assert.equal(calls().length, count);
  await assert.rejects(estimateFeature(changed, { id, revision: revisionOf(before), choice: null }), /Work changed/);
  assert.deepEqual(await estimateFeature(changed, { id, revision: revisionOf(current), choice: null }), { estimates: [] });
  assert.equal(savedEstimate(key, current), null);
  await estimateFeature(changed, { id });
  assert.equal(calls().length, count + 1);
});

const choicesFile = 'Lynceus model choices.md';
const completedHome = homeText.replace('- [ ]', '- [x]').replace('Check restart', 'Check restart ✅ 2026-12-25');
const legacyText = [
  'Feature: Review feature\nRepository: app\nGoal: Keep writes atomic',
  'Objective: Review the implemented changes against the feature goals and tickets, run checks and record findings.',
  'Ticket: 01 Save changes\nDone when\n\n- [] One write per request\n',
].join('\n\n');
const legacyManual = { id, model: 'gpt-6.2-sol', effort: 'medium', complexity: 'low', why: 'Selected manually.', manual: true };
const legacyToken = createHash('sha256').update(JSON.stringify([key, id, legacyText])).digest('hex');
const choicesNote = () => fs.readFileSync(path.join(vault, choicesFile), 'utf8');

function seedLegacyChoice() {
  put(home, completedHome);
  put(ticket, ticketText);
  // The actual v0.3.2 Markdown record uses the old scope hash, omitting the completed task.
  put(choicesFile, `# Lynceus model choices\n\n- ${legacyToken} ${JSON.stringify({ key, choice: legacyManual })}\n`);
}

test('v0.3.2 manual review choice survives an upgrade and reset removes the legacy row', async () => {
  seedLegacyChoice();
  const first = review();
  assert.equal(first.legacyChoiceText, legacyText);
  assert.match(first.choiceText, /state survives restart/);
  const before = choicesNote();
  const count = calls().length;
  assert.deepEqual(savedEstimate(key, first), legacyManual);
  assert.deepEqual(attachEstimates(feature(), [{ step: 'review', kind: 'stage' }])[0].estimate, legacyManual);
  assert.equal(choicesNote(), before, 'reads leave the vault untouched');
  assert.equal(calls().length, count);

  put(ticket, ticketText.replace('One write per request', 'One write per transaction'));
  assert.equal(savedEstimate(key, review()), null, 'edited acceptance criteria invalidate the old hash');
  put(ticket, ticketText);
  assert.deepEqual(savedEstimate(key, review()), legacyManual);
  assert.deepEqual(await estimateFeature(feature(), { id, choice: null }), { estimates: [] });
  assert.equal(savedEstimate(key, review()), null);
  assert.ok(!choicesNote().includes(legacyToken));
});

test('explicit estimation upgrades a legacy review choice to the complete scope', async () => {
  seedLegacyChoice();
  const count = calls().length;
  assert.deepEqual(await estimateFeature(feature(), { id }), { estimates: [legacyManual] });
  assert.equal(calls().length, count);
  assert.ok(!choicesNote().includes(legacyToken));
  assert.deepEqual(savedEstimate(key, review()), legacyManual);

  put(home, completedHome.replace('state survives restart', 'state survives two restarts'));
  assert.equal(savedEstimate(key, review()), null, 'completed task requirements are part of the migrated scope');
  put(home, completedHome);
  assert.deepEqual(savedEstimate(key, review()), legacyManual);
  assert.deepEqual(await estimateFeature(feature(), { id, choice: null }), { estimates: [] });
  assert.equal(savedEstimate(key, review()), null);
});

test('replacement choices cannot be recovered as legacy choices for expanded scope', async () => {
  seedLegacyChoice();
  const replacement = { model: 'gpt-6.2-astra', effort: 'high' };
  const { estimates: [manual] } = await estimateFeature(feature(), { id, choice: replacement });
  assert.equal(manual.model, replacement.model);
  assert.ok(!choicesNote().includes(legacyToken));
  assert.deepEqual(savedEstimate(key, review()), manual);
  put(home, completedHome.replace('state survives restart', 'state survives two restarts'));
  assert.equal(savedEstimate(key, review()), null);
  put(home, completedHome);
  await estimateFeature(feature(), { id, choice: null });

  // A new choice whose scope happens to equal the old hash must also reject new completed tasks.
  put(home, completedHome.split('\n## Tasks')[0] + '\n');
  const { estimates: [newManual] } = await estimateFeature(feature(), { id, choice: replacement });
  assert.deepEqual(savedEstimate(key, review()), newManual);
  put(home, completedHome);
  assert.equal(savedEstimate(key, review()), null);
  await estimateFeature(feature(), { id, choice: null });
  assert.equal(savedEstimate(key, review()), null);
  put(home, completedHome.split('\n## Tasks')[0] + '\n');
  assert.deepEqual(savedEstimate(key, review()), newManual, 'reset does not erase a choice for another scope');
});
