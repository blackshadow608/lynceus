import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A fake home and vault: the test never reads the real ~/.claude or the real vault.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-'));
const vault = path.join(tmp, 'vault');
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true }); fs.writeFileSync(path.join(tmp, rel), text); };
write('vault/Workflow/README.md', '# Workflow\n');
write('vault/Workflow/01 Places.md', '| ID | Thing |\n| --- | --- |\n| P1 | a |\n| ~~P9~~ | gone |\n');
write('vault/Workflow/04 Flows.md', '## W1 Daily\n');
write('vault/Workflow/07 Gaps.md', '- [x] G1 closed\n- [ ] G2 open\n- note, not a gap\n');
write('extra/pointing.md', 'see [[Workflow/README]]');
write('extra/bare.md', 'never writes `Workflow/`');
fs.writeFileSync(path.join(tmp, 'local.json'), JSON.stringify({ rulesEntries: [
  { name: 'Team notes', file: path.join(tmp, 'extra/pointing.md') },
  { name: 'Bare notes', file: path.join(tmp, 'extra/bare.md') },
  { name: 'Gone notes', file: path.join(tmp, 'extra/none.md') },
  { name: '', file: 'x' },
] }));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(tmp, 'local.json');
write('.claude/CLAUDE.md', 'rules: `~/notes/Workflow/README.md`');
write('.codex/AGENTS.md', 'rules: `~/notes/Workflow/README.md`');
process.env.HOME = tmp;
process.env.LYNCEUS_VAULT = vault;

const { rulesView, pointsTo, sayNoActTools, NO_ACT_EXEMPT } = await import('../src/rules.mjs');
const { workflow } = await import('../src/config.mjs');

test('pointsTo: a line with Workflow and README, a rules file or a rule ID', () => {
  assert.equal(pointsTo('read `Workflow/README.md` first'), true);
  assert.equal(pointsTo('Rules: `Workflow/` — task format `02 Task format.md` (F2, F8)'), true);
  assert.equal(pointsTo('the `## Worktrees` line (Workflow P19, W8)'), true);
  assert.equal(pointsTo('[[Workflow/04 Flows|flows]]'), true);
  // Lynceus CLAUDE.md names the folder only in its refused-notes list: no pointer.
  assert.equal(pointsTo('no write to `Tasks/generated/`, `Workflow/`, `Tasks/Dashboard.md`'), false);
  // README and the ID on another line than Workflow do not count.
  assert.equal(pointsTo('see `Workflow/`\nREADME and P19 elsewhere'), false);
});
const entry = (name) => rulesView().entries.find((e) => e.name.startsWith(name));

test('rulesView lists files in index order and counts live IDs, gaps included', () => {
  const v = rulesView();
  assert.deepEqual(v.files.map((f) => f.name), ['README', '01 Places', '04 Flows', '07 Gaps']);
  assert.equal(v.ids, 4); // P1, W1, G1, G2; not ~~P9~~
  assert.equal(v.readOnly, true);
});

test('a pointer names a rules file or a rule ID', () => {
  assert.deepEqual([entry('Global').found, entry('Global').points], [true, true]);
  assert.equal(entry('Global instructions (S2)').name, 'Global instructions (S2)');
});

test('optional entries from the settings: one points, one has a bare Workflow/, one is not found; an item with no name is dropped', () => {
  assert.deepEqual([entry('Team notes').found, entry('Team notes').points], [true, true]);
  assert.deepEqual([entry('Bare notes').found, entry('Bare notes').points], [true, false]);
  assert.deepEqual([entry('Gone notes').found, entry('Gone notes').points], [false, false]);
  assert.equal(rulesView().entries.length, 3 + 3 + 2); // global, Lynceus, codex, three optional, two prompt checks
});

test('no skill or Dashboard entry of the author is in the code', () => {
  const names = rulesView().entries.map((e) => e.name).join('|');
  assert.doesNotMatch(names, /Skill|Dashboard|S6|S7/);
  assert.doesNotMatch(fs.readFileSync(new URL('../src/rules.mjs', import.meta.url), 'utf8'), /next-ai-task|work-done|Dashboard\.md/);
});

test('the prompts point only when every prompt does', () => {
  const p = entry('Lynceus session prompts');
  assert.match(p.name, /\(\d+ of \d+ point\)/);
  const [, n, all] = p.name.match(/\((\d+) of (\d+)/).map(Number);
  assert.equal(p.points, n === all && all > 0);
});

test('the Codex global rules are an entry point only when the file exists', () => {
  assert.deepEqual([entry('Codex global rules').found, entry('Codex global rules').points], [true, true]);
  write('.codex/AGENTS.md', 'no pointer here');
  assert.deepEqual([entry('Codex global rules').found, entry('Codex global rules').points], [true, false]);
  fs.rmSync(path.join(tmp, '.codex/AGENTS.md'));
  assert.equal(entry('Codex global rules'), undefined);
  assert.equal(rulesView().entries.length, 2 + 3 + 2);
});

test('sayNoActTools: one line that names the MCP tools that act and says they are not for this session', () => {
  assert.equal(sayNoActTools('- The Lynceus MCP tools that act (`do`) are not for this session.'), true);
  assert.equal(sayNoActTools('The Lynceus MCP tools that act are not for this session.'), true);
  assert.equal(sayNoActTools('The MCP tools that act\nare not for this session.'), false);
  assert.equal(sayNoActTools('use the MCP tools that act now'), false);
  assert.equal(sayNoActTools('this session is not for it'), false);
});

test('the Rules page counts the prompts that say it, and every prompt but plan and the parts does', () => {
  const p = entry('Lynceus session prompts: MCP tools that act');
  const prompts = Object.keys(workflow().prompts).filter((k) => !NO_ACT_EXEMPT.includes(k));
  assert.match(p.name, new RegExp(`\\(${prompts.length} of ${prompts.length} say it\\)`));
  assert.equal(p.points, true);
  assert.ok(NO_ACT_EXEMPT.includes('plan') && prompts.includes('openPr') && prompts.includes('deliver') && prompts.includes('monitor') && prompts.includes('cleanup') && prompts.includes('ticketReview'));
});
