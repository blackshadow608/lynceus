import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The Tasks page: the "Needs you" strip, the agent marks from the run map, the R1 counter,
// and "agent cannot start".
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-needs-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
process.env.LYNCEUS_VAULT = vault;
process.env.LYNCEUS_DATA = path.join(root, 'data');
process.env.LYNCEUS_PROJECTS = path.join(root, 'projects');
process.env.LYNCEUS_TODAY = '2026-12-03';
const { taskBoard, needsOf } = await import('../src/taskboard.mjs');
const { runMap, noteOf, noteItemDone } = await import('../src/runmap.mjs');

const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
const label = (rows) => rows.map((r) => r.label);

put('Tasks/Inbox.md', `# Inbox

- [ ] #ai agent blocked
  - repo: webshop
  - done when: x
  - blocked: needs a key
- [ ] #me my blocked one
  - blocked: waits
- [ ] #me my open task
- [ ] #me my late task 📅 2026-12-01
- [x] #me done late task 📅 2026-12-01 ✅ 2026-12-02
- [ ] #ai agent asking
  - repo: webshop
  - done when: x
  - research: done
  - question: which one?
- [ ] #ai agent ready
  - repo: webshop
  - done when: tests pass
- [ ] #ai agent no repo
  - done when: x
- [ ] #ai agent repo none
  - repo: none
- [x] #ai agent done no lines ✅ 2026-12-02
- [/] #me doing one
- [/] #me doing two
- [/] #me doing three
- [/] #ai agent doing
  - repo: webshop
  - done when: x
- [ ] #me #now waiting blocked me
  - blocked: on purpose
`);
put('Plans/app/tix/plan.md', '# Tix\n\n**Stage:** Build\n\n## Tasks\n\n- [ ] #ai feature task without repo\n  - done when: x\n- [/] #me doing four in a feature\n');
put('Plans/app/tix/issues/01-human.md', '# 01 — human\n\n**Status:** needs-human\n');
put('Plans/app/tix/issues/02-plain.md', '# 02 — plain\n\n**Status:** ready-for-agent\n');
put('Plans/app/tix/reviews/round-1.md', '- [ ] comment blocked\n  - blocked: cannot\n- [ ] comment open\n');
put('Plans/app/old/plan.md', '# Old\n\n**Stage:** Build\n**Closed:** 2026-11-20\n\n## Tasks\n\n- [ ] #me old late 📅 2026-11-01\n');
put('Plans/app/old/reviews/round-1.md', '- [ ] old comment blocked\n  - blocked: x\n');

const V = vault;
const session = (id, agent, item, prompt, started, extra = {}) => ({ id, agent, startTs: started, run: { item, prompt, started_at: started }, ...extra });
const sessions = [
  session('s-work', 'working', 'agent ready', `Do this task from the note ${V}/Tasks/Inbox.md:\n\nagent ready`, '2026-12-03T10:00:00Z', { doing: { text: 'Edit src/x.mjs', ts: '2026-12-03T10:01:00Z' } }),
  session('s-old', 'stopped', 'agent ready', `Do this task from the note ${V}/Tasks/Inbox.md:\n\nagent ready`, '2026-12-03T09:00:00Z'),
  session('s-tix', 'waiting', '02 plain', `/implement tix\n\nTicket file: ${V}/Plans/app/tix/issues/02-plain.md\n`, '2026-12-03T10:00:00Z'),
  session('s-round', 'working', 'Review round 1: 2 comments', `Fix ... Round file: ${V}/Plans/app/tix/reviews/round-1.md\n`, '2026-12-03T10:00:00Z'),
  session('s-blocked', 'waiting', 'agent blocked', `Do this task from the note ${V}/Tasks/Inbox.md:\n\nagent blocked`, '2026-12-03T10:00:00Z'),
  session('s-closed', null, 'agent asking', `Do this task from the note ${V}/Tasks/Inbox.md:\n\nagent asking`, '2026-12-03T10:00:00Z'),
];
const marks = runMap(sessions, V);
const board = taskBoard({ marks, waiting: [{ id: 's-wait', title: 'a session that asks', since: '2026-12-03T10:00:00Z' }, { id: 's-blocked', title: 'agent blocked', since: '2026-12-03T10:00:00Z' }] });
const rows = () => [...Object.values(board.state).flat(), ...board.noOwner, ...board.comments.flatMap((c) => c.rows)];
const row = (l) => rows().find((r) => r.label === l);

test('the strip: blocked agent work, answers, waiting sessions, needs-human tickets, overdue tasks, then side work in a mixed feature', () => {
  assert.deepEqual(board.needs.map((n) => [n.needs.why, n.label]), [
    ['blocked', 'agent blocked'],
    ['blocked', 'comment blocked'],
    ['answers', 'agent asking'],
    ['waiting', 'a session that asks'],
    ['needs-human', '01 human'],
    ['overdue', 'my late task'],
    ['owner-task', 'doing four in a feature'],
  ]);
  assert.equal(board.needs[0].needs.text, 'blocked: needs a key');
});

test('a session that waits on an item of the strip is not listed twice; a closed feature adds nothing', () => {
  assert.equal(board.needs.filter((n) => n.label === 'agent blocked').length, 1);
  assert.equal(row('agent blocked').agent.id, 's-blocked');
  assert.ok(!board.needs.some((n) => n.label === 'old comment blocked'));
  assert.ok(board.comments.some((c) => c.rows.some((r) => r.label === 'old comment blocked')), 'the comment still shows in its group');
});

test('standalone #me tasks and my blocked tasks are not "needs you"; done or closed-feature tasks neither', () => {
  for (const l of ['my open task', 'my blocked one', 'doing one', 'waiting blocked me']) assert.equal(row(l).needs, null, l);
  assert.ok(!board.needs.some((n) => /done late|old late/.test(n.label)));
});

test('needsOf: one rule for the pages', () => {
  assert.equal(needsOf({ state: 'todo', owner: 'me' }, 'task', '2026-12-03'), null);
  assert.equal(needsOf({ state: 'blocked', owner: 'ai', blockedWhy: 'x' }, 'task', '2026-12-03').why, 'blocked');
  assert.equal(needsOf({ state: 'needs-me', status: 'needs-human' }, 'ticket', '2026-12-03').why, 'needs-human');
  assert.equal(needsOf({ state: 'review', research: { phase: 'answers', open: 1 } }, 'ticket', '2026-12-03'), null);
  assert.equal(needsOf({ state: 'todo', owner: 'me', due: '2026-12-02' }, 'task', '2026-12-03').why, 'overdue');
  assert.equal(needsOf({ state: 'todo', owner: null, file: 'Tasks/Inbox.md', due: '2026-12-02' }, 'task', '2026-12-03').why, 'overdue');
  assert.equal(needsOf({ state: 'todo', owner: null, file: 'Plans/app/live.md', due: '2026-12-02' }, 'task', '2026-12-03'), null, 'the Tasks page does not read it');
  assert.equal(needsOf({ state: 'todo', due: '2026-12-03' }, 'task', '2026-12-03'), null);
});

test('R1: my tasks in progress, in features too; agent tasks do not count', () => {
  assert.equal(board.inProgress, 4);
});

test('agent marks: by note and words, the newest run wins, with its step', () => {
  const m = row('agent ready').agent;
  assert.equal(m.id, 's-work');
  assert.equal(m.agent, 'working');
  assert.equal(m.doing.text, 'Edit src/x.mjs');
  assert.equal(row('02 plain').agent.agent, 'waiting');
  assert.equal(row('agent asking').agent, null, 'a closed session gives no mark');
  assert.equal(row('my open task').agent, null);
});

test('a round run marks every comment of its round', () => {
  assert.equal(row('comment open').agent.id, 's-round');
  assert.equal(row('comment blocked').agent.id, 's-round');
});

test('agent cannot start: no repo (outside a feature), no done when', () => {
  assert.deepEqual(row('agent no repo').cannot, ['repo']);
  assert.deepEqual(row('agent repo none').cannot, ['repo', 'done when']);
  assert.equal(row('agent ready').cannot, null);
  assert.equal(row('feature task without repo').cannot, null, 'a feature task runs in the feature repo');
  assert.equal(row('my open task').cannot, null);
  assert.equal(row('agent blocked').cannot, null, 'a blocked task is skipped for another reason');
});

test('noteOf: the note a prompt names, also with spaces in the vault path', () => {
  assert.equal(noteOf('Do this task from the note /a/My Vault/Tasks/Inbox.md:\n\nx', '/a/My Vault'), 'Tasks/Inbox.md');
  assert.equal(noteOf('Ticket file: /v/Plans/x/issues/01-a.md\n', '/v'), 'Plans/x/issues/01-a.md');
  assert.equal(noteOf('no note here', '/v'), null);
});

test('noteItemDone: a waiting run of an Inbox task is done when its line is ticked', () => {
  const run = (item) => ({ item, prompt: `Do this task from the note ${V}/Tasks/Inbox.md:\n\n${item}` });
  assert.equal(noteItemDone(run('agent done no lines'), V), true);
  assert.equal(noteItemDone(run('agent ready'), V), false);
  assert.equal(noteItemDone(run('not in the note'), V), false);
  // A research run is done when the item left the research phase.
  assert.equal(noteItemDone(run('Research: agent asking'), V), true);
});
