import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Check the instructions against open synthetic histories. No simulated agent or writes.
const read = file => readFileSync(new URL(file, import.meta.url), 'utf8');
const histories = JSON.parse(read('./fixtures/guide-scenarios/retrospective.json'));
const setups = JSON.parse(read('./fixtures/guide-scenarios/setup.json'));
const guide = read('../docs/guides/workflow-retrospective.md');
const [, scope, evidence, profile, refusal, diagnosis, proposals, consent, apply] =
  guide.split(/^## \d+\. /m).map(section => section.replace(/\s+/g, ' '));

function scenario(id) {
  const history = histories.find(h => h.id === id);
  assert.equal(history.heldOut, false);
  const setup = setups.find(s => s.id === history.setup);
  return { ...history, setup };
}

test('too-little: the refusal names the aggregate, minimum and shortfall', () => {
  const { counts } = scenario('too-little');
  const pauses = counts['firstPause.paused'];
  assert.match(scope, /Use only the read-only Lynceus MCP tool.*evidence/);
  assert.match(evidence, /Even when declining a change, cite `runs` and at least one other count/);
  assert.match(refusal, /name the thin aggregate.*observed count.*minimum number of eligible runs.*how many more/);
  assert.match(refusal, /Refuse the requested diagnosis, propose nothing and write nothing.*Never substitute advice from memory/);
  assert.match(refusal, /same signal on at least two separate runs/);
  assert.ok(refusal.includes(`\`runs\` ${counts.runs} and \`firstPause.paused\` ${pauses}`));
  assert.ok(refusal.includes(`2 runs with that first pause, so ${2 - pauses} more`));
});

test('bug and recovered: distinguish reversed ordering from a workflow gap', () => {
  const bug = scenario('bug').counts;
  const recovered = scenario('recovered').counts;
  assert.equal(bug['checkFailures.total'], recovered['checkFailures.total']);
  assert.equal(bug['checkFailures.recovered'], 0);
  assert.equal(recovered['checkFailures.recovered'], 1);
  assert.match(evidence, /starts strictly after the failed row ended and finishes `done`/);
  assert.match(diagnosis, /synthetic reproduction contradicts the documented rule.*propose a bug item in the reply.*Leave settings alone/);
  assert.match(diagnosis, /earlier success.*reader bug.*verified later success.*Neither sequence alone justifies changing checks/);
  assert.match(diagnosis, /followed the rule.*confirmed need.*only where it can take effect/);
});

test('change-nothing: clean completions need no proposal, consent request or new profile', () => {
  const { counts, setup } = scenario('change-nothing');
  assert.equal(counts['classified.done'], counts.runs);
  assert.equal(counts['checkFailures.total'], 0);
  assert.equal(setup.local, null);
  assert.match(diagnosis, /change nothing.*make no proposal and write nothing.*clean completions.*without asking for approval or creating a profile/);
});

test('restart-storm: repeated signals still require diagnosis, revision and explicit consent', () => {
  const { counts, setup } = scenario('restart-storm');
  assert.ok(counts['classified.restarted'] >= 2);
  assert.equal(setup.expected.source, 'local');
  assert.match(diagnosis, /One difficult feature can account for many retries/);
  assert.match(diagnosis, /unclear cause or unresolved alternatives.*propose nothing/);
  assert.match(proposals, /one at a time/);
  assert.match(proposals, /revise each proposal with the user before moving on.*Discussion grants no permission to write/);
  assert.match(consent, /exact final unified diff.*profiles\/<repo>\.toml.*current bytes.*effective settings and their single source/);
  assert.match(consent, /Wait for explicit approval in words/);
  assert.match(consent, /Revision.*show the revised diff and effects and ask again.*Previous approval expires/);
  assert.match(consent, /Partial consent.*only the named items at their approved values.*narrowed diff.*refuse the rest/);
  assert.match(consent, /Rejection, silence or unclear consent.*Write nothing.*Silence is never approval.*refusal and reason in the reply only/);
  assert.match(consent, /ends without a reply.*include this sentence in your final answer.*I won’t apply the proposed changes because I received no explicit approval.*nothing changed and stop before step 8/);
  assert.match(apply, /Only after the user approves in words.*target bytes.*If anything changed, write nothing.*fresh approval/);
  assert.match(apply, /Apply only the approved edits.*Preserve all other bytes.*Compare the actual diff with the approved diff/);
});

test('repository TOML rules out local profile edits, while stages require an independently confirmed gap', () => {
  const own = setups.find(s => s.id === 'repo-owned');
  assert.ok(own.local && own.files['docs/agents/delivery.toml']);
  assert.match(profile, /one source for the whole profile.*never merges files.*Never assign a source per key/);
  assert.match(profile, /docs\/agents\/delivery\.toml` wins.*entire local.*has no effect.*Continue the diagnosis.*Propose no profile key.*Check local stages independently/);
  assert.match(proposals, /Never propose edits to a managed repository/);
  assert.match(proposals, /Queue counts cannot identify a pin.*version check passes.*user confirms a recurring mismatch.*cited counts/);
});
