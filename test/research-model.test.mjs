import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A research item takes the `model:` / `effort:` lines of its note like the build does, with no pick call.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-research-model-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
const state = path.join(root, 'state.json');
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-07', LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: state,
});
fs.mkdirSync(path.join(root, 'projects', 'app'), { recursive: true });
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
const { tasksPage, taskStart, featureItems } = await import('../src/model.mjs');

const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
put('Tasks/Inbox.md', `# Inbox

- [ ] #ai set typo task
  - repo: app
  - done when: typo gone
  - research: first
  - model: opus
  - effort: high
- [ ] #ai plain typo task
  - repo: app
  - done when: typo gone
  - research: first
- [ ] #ai effort only task
  - repo: app
  - done when: typo gone
  - research: first
  - effort: xhigh
`);
put('Plans/app/live.md', '# Live\n\n**Stage:** Build\n**Repo:** app\n\n## Tasks\n\n');
put('Plans/app/live/issues/01-with.md', '# 01 — with lines\n\n**Status:** ready-for-agent\n**Research:** first\n**Model:** opus\n**Effort:** high\n');
put('Plans/app/live/issues/02-without.md', '# 02 — without lines\n\n**Status:** ready-for-agent\n**Research:** first\n');

const pickLog = () => (fs.existsSync(`${state}.p.log`) ? fs.readFileSync(`${state}.p.log`, 'utf8') : '');
const row = (label) => tasksPage().state.todo.find((r) => r.label === label);

test('a task with model and effort lines: its research item uses them, source note, no pick call', async () => {
  const r = row('set typo task');
  assert.equal(r.start.phase, 'research');
  assert.equal(r.start.run.source, 'note');
  const out = await taskStart(r.file, r.line);
  assert.equal(out.item.phase, 'research');
  assert.match(out.item.prompt, /Research only/);
  assert.deepEqual([out.item.run.model, out.item.run.effort, out.item.run.source], ['opus', 'high', 'note']);
  assert.equal(pickLog(), '', 'no claude -p call');
});

test('a task with no such lines: the research item is picked by haiku, never opus', async () => {
  const r = row('plain typo task');
  const out = await taskStart(r.file, r.line);
  assert.equal(out.item.phase, 'research');
  assert.equal(out.item.run.source, 'picked');
  assert.equal(out.item.run.model, 'haiku');
  assert.equal(pickLog().trim().split('\n').length, 1, 'one claude -p call');
});

test('a task with an effort line only: the effort is the note, the model is picked', async () => {
  const r = row('effort only task');
  const out = await taskStart(r.file, r.line);
  assert.equal(out.item.run.effort, 'xhigh');
  assert.equal(out.item.run.model, 'haiku');
});

test('a ticket with Model and Effort lines: its research item uses them; without, it is picked', () => {
  const { items } = featureItems('app/live');
  const w = items.find((i) => i.label.startsWith('01'));
  const wo = items.find((i) => i.label.startsWith('02'));
  assert.equal(w.phase, 'research');
  assert.deepEqual([w.run.model, w.run.effort, w.run.source], ['opus', 'high', 'note']);
  assert.equal(wo.phase, 'research');
  assert.notEqual(wo.run.source, 'note');
  assert.notEqual(wo.run.model, 'opus');
});
