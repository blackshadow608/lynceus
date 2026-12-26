import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The Tasks page, "by week" view, on a vault written here: what shows where, in which order.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-board-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
process.env.LYNCEUS_VAULT = vault;
process.env.LYNCEUS_DATA = path.join(root, 'data');
process.env.LYNCEUS_PROJECTS = path.join(root, 'projects');
process.env.LYNCEUS_TODAY = '2026-12-03';
const { taskBoard } = await import('../src/taskboard.mjs');

const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
const label = (rows) => rows.map((r) => r.label);

put('Tasks/Inbox.md', `# Inbox

- [ ] #me #now inbox now plain
- [ ] untagged inbox line
- [x] untagged inbox done today ✅ 2026-12-03
- [x] #me done yesterday ✅ 2026-12-02
- [x] #me done today ✅ 2026-12-03 📅 2026-11-30
- [-] #me cancelled one
- [ ] #me #next next with date 📅 2026-12-10
- [ ] #ai #now now past due 📅 2026-12-01
- [ ] #me #now now high ⏫
- [ ] #me #now now medium 🔼
- [ ] #me #now now none later date 📅 2026-12-09
- [ ] #me #now now none early date 📅 2026-12-05
- [/] #me #now now in progress
- [ ] #me #now now blocked
  - blocked: waits
- [ ] #me backlog one
- [ ] #me backlog two
`);
put('Tasks/Backlog.md', '- [ ] #me skipped note\n');
put('Tasks/generated/mirror.md', '- [ ] #me generated\n');
put('Work/app/some-branch.md', '- [ ] #me #next branch note task\n- [ ] untagged in a work note\n');
put('Plans/app/live.md', '# Live\n\n**Stage:** Build\n\n## Tasks\n\n- [ ] #ai #now live feature task\n- [ ] untagged live task\n');
put('Plans/app/closed.md', '# Closed\n\n**Stage:** Build\n**Closed:** 2026-11-20\n\n## Tasks\n\n- [ ] #me #now left open task\n- [x] #me closed done today ✅ 2026-12-03\n');
put('Plans/app/shipped.md', '# Shipped\n\n**Stage:** Done\n\n## Tasks\n\n- [ ] #me #now shipped hidden task\n');
put('Plans/app/closed-done.md', '# Closed done\n\n**Stage:** Done\n**Closed:** 2026-11-21\n\n- [ ] #me closed and done stage task\n');
put('Plans/app/fence.md', '# Fence\n\n**Stage:** Build\n\n```\n- [ ] #me in a fence\n```\n');
put('Plans/app/live/reviews/round-1.md', '- [ ] #ai review comment\n');

const board = taskBoard();
const allRows = () => [...Object.values(board.week), ...Object.values(board.state), board.noOwner, board.doneToday, board.leftOpen].flat();
const { now, next, backlog } = board.week;
const { noOwner, doneToday, leftOpen } = board;

test('Now: in progress, blocked, todo; then high, medium, none; then the date; then note order', () => {
  assert.deepEqual(label(now), [
    'now in progress', 'now blocked',
    'now high', 'now medium', 'now past due', 'now none early date', 'now none later date',
    'live feature task', 'inbox now plain',
  ]);
});

test('a task shows state, owner, week, priority, date and the note name', () => {
  const past = now.find((r) => r.label === 'now past due');
  assert.equal(past.state, 'todo');
  assert.equal(past.owner, 'ai');
  assert.equal(past.week, 'now');
  assert.equal(past.due, '2026-12-01');
  assert.equal(past.overdue, true);
  assert.equal(past.note, 'Inbox');
  assert.equal(now.find((r) => r.label === 'now high').priority, 'high');
  assert.equal(now.find((r) => r.label === 'now blocked').state, 'blocked');
  assert.equal(now.find((r) => r.label === 'live feature task').feature.key, 'app/live');
});

test('a date today or later is not overdue', () => {
  assert.equal(next.find((r) => r.label === 'next with date').overdue, false);
});

test('Next and Backlog; a work note task counts, a note of the skip list does not', () => {
  assert.deepEqual(label(next), ['next with date', 'branch note task']);
  assert.deepEqual(label(backlog), ['backlog one', 'backlog two']);
  const all = allRows();
  assert.ok(!all.some((r) => /skipped note|generated|in a fence/.test(r.label)));
});

test('No owner: only untagged lines of the Inbox, open ones', () => {
  assert.deepEqual(label(noOwner), ['untagged inbox line']);
});

test('Done today: ✅ today only; not yesterday, not cancelled', () => {
  assert.deepEqual(label(doneToday).sort(), ['closed done today', 'done today', 'untagged inbox done today']);
});

test('a closed feature shows only under Left open; a feature in stage Done does not show', () => {
  assert.deepEqual(label(leftOpen), ['closed and done stage task', 'left open task']);
  const all = allRows();
  assert.ok(!all.some((r) => r.label === 'shipped hidden task'));
  assert.ok(![...now, ...next, ...backlog].some((r) => r.label === 'left open task'));
});

test('a done task is never overdue', () => {
  assert.equal(doneToday.find((r) => r.label === 'done today').overdue, false);
});

test('the note picker leaves out the notes of closed features and features in stage Done, also when they hold owner tasks', () => {
  const files = board.notes.map((n) => n.file);
  for (const f of ['Plans/app/closed.md', 'Plans/app/shipped.md', 'Plans/app/closed-done.md']) assert.ok(!files.includes(f), f);
  for (const f of ['Tasks/Inbox.md', 'Plans/app/live.md', 'Work/app/some-branch.md']) assert.ok(files.includes(f), f);
});
