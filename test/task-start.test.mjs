import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Start data of agent rows on the Tasks page: built like the queue items, no model pick until the form opens.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-start-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
const state = path.join(root, 'state.json');
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-03', LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: state,
});
fs.mkdirSync(path.join(root, 'projects', 'app'), { recursive: true });
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
fs.mkdirSync(vault, { recursive: true });
const { tasksPage, taskStart } = await import('../src/model.mjs');

const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
put('Tasks/Inbox.md', `# Inbox

- [ ] #ai inbox ready task
  - repo: app
  - done when: it works
- [ ] #ai inbox typo task
  - repo: app
  - done when: typo gone
  - research: first
- [ ] #ai inbox no repo
  - done when: it works
- [/] #ai inbox in progress
  - repo: app
  - done when: it works
- [ ] #me inbox mine
`);
put('Plans/app/live/notes.md', '- [ ] #ai other note task\n  - repo: app\n  - done when: ok\n');
put('Plans/app/live.md', '# Live\n\n**Stage:** Build\n**Repo:** app\n\n## Tasks\n\n- [ ] #ai feature task\n  - done when: ok\n- [ ] #ai feature without done\n');

const pickLog = () => (fs.existsSync(`${state}.p.log`) ? fs.readFileSync(`${state}.p.log`, 'utf8') : '');
const rows = () => {
  const page = tasksPage();
  return Object.fromEntries([...page.state.todo, ...page.state.doing, ...page.noOwner].filter((r) => r.kind === 'task').map((r) => [r.label.replace(/^\[\w+\]\s*/, ''), r]));
};

test('the page gets start data for each todo agent row and asks for no model pick', () => {
  const r = rows();
  assert.equal(r['inbox ready task'].start.ready, true);
  assert.match(r['inbox ready task'].start.prompt, /Tasks\/Inbox\.md/);
  assert.equal(r['inbox ready task'].start.dir, path.join(root, 'projects', 'app'));
  assert.equal(r['inbox ready task'].scope, 'repo:app');
  assert.equal(r['feature task'].start.ready, true);
  assert.equal(r['feature task'].scope, 'app/live');
  assert.equal(r['feature without done'].start.ready, false);
  assert.match(r['feature without done'].start.why, /done when/);
  assert.equal(r['inbox no repo'].start, null, 'the queue does not list it; the row says "agent cannot start"');
  assert.deepEqual(r['inbox no repo'].cannot, ['repo']);
  assert.equal(r['inbox no repo'].scope, null);
  assert.equal(pickLog(), '', 'no claude -p call');
});

test('opening the form runs the pick once and returns the item with its run', async () => {
  const r = rows()['inbox ready task'];
  const out = await taskStart(r.file, r.line);
  assert.equal(out.item.ready, true);
  assert.equal(out.key, 'queue');
  assert.deepEqual(out.startDirs, [path.join(root, 'projects', 'app')]);
  assert.equal(out.item.run.source, 'picked');
  assert.equal(out.item.run.model, 'sonnet');
  assert.equal(pickLog().trim().split('\n').length, 1, 'one claude -p call');
  await taskStart(r.file, r.line);
  assert.equal(pickLog().trim().split('\n').length, 1, 'the pick is kept: no second call');
});

test('a task marked research first gets the research prompt, and a pick for a session that only reads', async () => {
  const r = rows()['inbox typo task'];
  assert.equal(r.start.phase, 'research');
  const out = await taskStart(r.file, r.line);
  assert.match(out.item.prompt, /Research only/);
  assert.equal(out.item.phase, 'research');
  assert.equal(out.item.run.model, 'haiku');
});

test('a task that cannot start, or a line that changed, is refused', async () => {
  const t = rows()['feature without done'];
  await assert.rejects(() => taskStart(t.file, t.line), /done when/);
  const r = rows()['inbox ready task'];
  await assert.rejects(() => taskStart(r.file, r.line + ' changed'), /changed in the note/);
  const mine = tasksPage().state.todo.find((x) => x.label === 'inbox mine');
  assert.equal(mine.start, null);
  await assert.rejects(() => taskStart(mine.file, mine.line), /changed in the note/);
});

test('a task in another note of a feature says why it has no Start', async () => {
  const r = tasksPage().state.todo.find((x) => x.label === 'other note task');
  assert.equal(r.start.ready, false);
  assert.match(r.start.why, /home note/);
  await assert.rejects(() => taskStart(r.file, r.line), /home note/);
});

test('a line that is twice in the note is refused, as the writes refuse it', async () => {
  const line = '- [ ] #ai twin task';
  put('Tasks/Twins.md', `# Twins\n\n${line}\n  - repo: app\n  - done when: ok\n${line}\n  - repo: app\n  - done when: ok\n`);
  const { Conflict } = await import('../src/write.mjs');
  await assert.rejects(() => taskStart('Tasks/Twins.md', line), (e) => e instanceof Conflict && /2 times in the note/.test(e.message));
});
