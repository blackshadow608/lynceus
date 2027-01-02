import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Every test runs on a fresh temp copy of `test/fixtures/vault`.
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'vault');
const vault = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-notes-')), 'vault');
process.env.LYNCEUS_VAULT = vault;
process.env.LYNCEUS_PROJECTS = path.join(vault, '..', 'projects');
// The stub plugin (note `Tasks/plugins/stub.md`) and its data folder: the lock of a run is a file there.
const scratch = path.join(vault, '..');
process.env.LYNCEUS_DATA = path.join(scratch, 'data');
process.env.LYNCEUS_PLUGINS = path.join(scratch, 'plugins');
process.env.LYNCEUS_CONFIG_LOCAL = path.join(scratch, 'none.json');
process.env.LYNCEUS_SESSIONS = path.join(scratch, 'sessions');
process.env.CODEX_HOME = path.join(scratch, 'codex');
process.env.LYNCEUS_CODEX_SESSIONS = path.join(scratch, 'codex', 'sessions');
process.env.LYNCEUS_CODEX_ARCHIVED_SESSIONS = path.join(scratch, 'codex', 'archived_sessions');
process.env.LYNCEUS_PROFILE_CMD = path.resolve('test/stub-profile.mjs');
process.env.LYNCEUS_PROFILES = path.join(scratch, 'profiles');
process.env.LYNCEUS_GH = path.resolve('test/stub-gh.mjs');
process.env.STUB_GH_STATE = path.join(scratch, 'gh.json');
fs.cpSync(path.join(path.dirname(FIXTURES), 'plugins'), process.env.LYNCEUS_PLUGINS, { recursive: true });
const { act, Conflict, actNames, caseless } = await import('../src/write.mjs');
const { tasksOf, scanQueue, rankOf, taskRepo } = await import('../src/vault.mjs');
const { leadingKey } = await import('../src/markers.mjs');
const { today, config } = await import('../src/config.mjs');
const { writeMovedStages } = await import('../src/model.mjs');

beforeEach(() => {
  fs.rmSync(process.env.LYNCEUS_CONFIG_LOCAL, { force: true });
  fs.rmSync(vault, { recursive: true, force: true });
  fs.cpSync(FIXTURES, vault, { recursive: true });
  fs.mkdirSync(path.join(vault, '..', 'projects', 'app'), { recursive: true });
});

const BOARD = 'Plans/app/board.md';
const INBOX = 'Tasks/Inbox.md';
const read = (rel) => fs.readFileSync(path.join(vault, rel), 'utf8');
const write = (rel, text) => fs.writeFileSync(path.join(vault, rel), text);
const tasks = (rel) => tasksOf(read(rel), rel);
const task = (rel, words) => {
  const t = tasks(rel).find((x) => x.label.includes(words));
  assert.ok(t, `no task "${words}" in ${rel}`);
  return t;
};
// The write is refused and the note is as it was.
const refused = (rel, body, kind = Error) => {
  const before = read(rel);
  assert.throws(() => act({ file: rel, ...body }), kind);
  assert.equal(read(rel), before);
};

// ---- the parser ----------------------------------------------------------------

test('lines in a code fence are not tasks, and the queue does not list them', () => {
  assert.equal(tasks(BOARD).filter((t) => /Example inside/.test(t.label)).length, 0);
  assert.equal(scanQueue().filter((t) => /Example inside/.test(t.label)).length, 0);
  assert.ok(scanQueue().some((t) => t.label === 'Parent task with children'));
});

test('sub-lines stop at the first nested task line', () => {
  const parent = task(BOARD, 'Parent task');
  assert.deepEqual(parent.sub.map((s) => s.key), ['repo', 'done when', 'blocked']);
  assert.equal(parent.blockedWhy, 'waits for the API');
  const child = task(BOARD, 'Child task one');
  assert.equal(child.state, 'blocked');
  assert.equal(child.blockedWhy, 'child reason');
  assert.deepEqual(task(BOARD, 'Child task two').sub, []);
});

test('markers: 🔺 reads as high, 📅 is read, other # tokens stay in the words', () => {
  const t = task(BOARD, 'Fix the label');
  assert.equal(t.priority, 'high');
  assert.equal(t.due, '2026-12-20');
  assert.equal(t.owner, 'ai');
  assert.equal(t.label, 'Fix the label of #5658 see https://docs.google.com/document/d/x/edit#heading=h.abc');
  assert.equal(rankOf(t.text), 2);
  assert.equal(task(BOARD, 'Medium one').priority, 'low');
});

test('the Inbox: tags anywhere, a key, ctx, a trailing space, a URL with #heading=', () => {
  const all = tasks(INBOX);
  assert.equal(all.length, 11);
  const late = task(INBOX, 'Check data from the partner');
  assert.deepEqual([late.owner, late.week, late.priority, late.state, late.doneDate], ['me', 'now', 'high', 'done', '2026-11-03']);
  const ctx = task(INBOX, 'Make hourly loads');
  assert.deepEqual([ctx.key, ctx.label, ctx.ctx, ctx.state], ['ABC-8047', 'Make hourly loads of config snapshots', 'export hourly since 2026-10-26, impl ticket ABC-8051', 'doing']);
  const url = task(INBOX, 'review the plan');
  assert.ok(url.label.includes('#heading=h.9bw9nw88oj3j') && url.label.includes('#heading=h.w9dqih5bf9u2'));
  assert.equal(task(INBOX, 'ROTATE').owner, null);
  assert.equal(task(INBOX, 'BQ MCP').line, '- [ ] #me #now BQ MCP for zephyr ');
  assert.equal(task(INBOX, 'send the report').due, '2026-12-10');
  assert.deepEqual(task(INBOX, 'AI career ladder').sub.map((s) => s.key), ['repo', 'done when', 'result']);
});

// ---- finding the line ------------------------------------------------------------

test('a stale state is refused: an agent ticked the line after the page loaded', () => {
  const t = task(BOARD, 'Medium one');
  write(BOARD, read(BOARD).replace(t.line, t.line.replace('- [ ]', '- [x]') + ' ✅ 2026-12-01'));
  refused(BOARD, { action: 'task', line: t.line, to: 'todo' }, Conflict);
  assert.throws(() => act({ action: 'task', file: BOARD, line: t.line, to: 'todo' }), /changed since the page loaded: "- \[ \] #ai Medium one/);
});

test('a line that is twice in the note is refused, and the message names it', () => {
  const t = task(BOARD, 'Same words twice');
  assert.throws(() => act({ action: 'task', file: BOARD, line: t.line, to: 'done' }), (e) => e instanceof Conflict && /2 times in the note: "- \[ \] #me Same words twice"/.test(e.message));
  refused(BOARD, { action: 'deleteTask', line: t.line }, Conflict);
  refused(BOARD, { action: 'priority', line: t.line, to: 'high' }, Conflict);
});

test('a write without the raw line is refused; the words alone are not enough', () => {
  refused(BOARD, { action: 'task', text: 'Medium one', to: 'done' });
  refused(BOARD, { action: 'task', line: '#ai Medium one 🔽', to: 'done' }, Conflict);
});

test('a line inside a code fence is never found', () => {
  refused(BOARD, { action: 'task', line: '- [ ] #ai [DEV] Example inside a fence', to: 'done' }, Conflict);
});

// ---- nested tasks ----------------------------------------------------------------

test('delete of a parent leaves its nested child tasks as they were', () => {
  const before = read(BOARD);
  act({ action: 'deleteTask', file: BOARD, line: task(BOARD, 'Parent task').line });
  const after = read(BOARD);
  assert.ok(!after.includes('Parent task with children'));
  assert.ok(!after.includes('waits for the API'));
  const kids = before.slice(before.indexOf('  - [ ] #ai [DEV] Child task one'), before.indexOf('- [ ] #me Same words twice'));
  assert.ok(after.includes(kids), 'the child lines and their sub-lines stay');
});

test('unblock of a parent removes its blocked: line only, not the child one', () => {
  act({ action: 'task', file: BOARD, line: task(BOARD, 'Parent task').line, to: 'todo' });
  assert.equal(task(BOARD, 'Parent task').blockedWhy, null);
  assert.equal(task(BOARD, 'Child task one').blockedWhy, 'child reason');
  assert.ok(read(BOARD).includes('    - blocked: child reason'));
});

// ---- markers survive every write -----------------------------------------------------

test('#5658 and a #heading= URL survive every write', () => {
  const keep = ['#5658', 'https://docs.google.com/document/d/x/edit#heading=h.abc', '📅 2026-12-20'];
  const steps = [
    { action: 'task', to: 'done' }, { action: 'task', to: 'doing' }, { action: 'task', to: 'cancelled' }, { action: 'task', to: 'todo' },
    { action: 'priority', to: 'medium' }, { action: 'priority', to: 'none' }, { action: 'priority', to: 'high' },
    { action: 'research', to: 'first' }, { action: 'research', to: 'none' },
  ];
  for (const s of steps) {
    act({ ...s, file: BOARD, line: task(BOARD, 'Fix the label').line });
    const line = task(BOARD, 'Fix the label').line;
    for (const k of keep) assert.ok(line.includes(k), `${s.action} ${s.to} lost ${k}: ${line}`);
  }
  for (const to of ['done', 'todo']) act({ action: 'task', file: INBOX, line: task(INBOX, 'review the plan').line, to });
  const url = task(INBOX, 'review the plan').line;
  assert.ok(url.includes('edit?tab=t.0#heading=h.9bw9nw88oj3j and https://'));
  act({ action: 'priority', file: INBOX, line: task(INBOX, 'alert storm').line, to: 'none' });
  assert.equal(task(INBOX, 'alert storm').line, '- [ ] #me fix the alert storm from PR #5658');
});

test('done adds the ✅ date, undone removes it; the other markers stay in place', () => {
  act({ action: 'task', file: INBOX, line: task(INBOX, 'Make hourly loads').line, to: 'done' });
  const line = task(INBOX, 'Make hourly loads').line;
  assert.match(line, /^- \[x\] #me #now \[ABC-8047\] Make hourly loads .* — \[ticket\]\(https:\/\/example\.atlassian\.net\/browse\/ABC-8047\) ✅ \d{4}-\d{2}-\d{2}$/);
  act({ action: 'task', file: INBOX, line, to: 'todo' });
  assert.equal(task(INBOX, 'Make hourly loads').line, '- [ ] #me #now [ABC-8047] Make hourly loads of config snapshots — ctx: export hourly since 2026-10-26, impl ticket ABC-8051 — [ticket](https://example.atlassian.net/browse/ABC-8047)');
});

test('🔺 reads as high and a priority edit replaces it; 🔼 can be set', () => {
  const words = '- [ ] #ai [FIX] Fix the label of #5658 see https://docs.google.com/document/d/x/edit#heading=h.abc';
  act({ action: 'priority', file: BOARD, line: task(BOARD, 'Fix the label').line, to: 'medium' });
  assert.equal(task(BOARD, 'Fix the label').line, `${words} 📅 2026-12-20 🔼`);
  assert.equal(task(BOARD, 'Fix the label').priority, 'medium');
  act({ action: 'priority', file: BOARD, line: task(BOARD, 'Fix the label').line, to: 'high' });
  assert.equal(task(BOARD, 'Fix the label').line, `${words} 📅 2026-12-20 ⏫`);
  act({ action: 'priority', file: BOARD, line: task(BOARD, 'Medium one').line, to: 'medium' });
  assert.equal(task(BOARD, 'Medium one').line, '- [ ] #ai Medium one 🔼');
  act({ action: 'priority', file: BOARD, line: task(BOARD, 'Medium one').line, to: 'none' });
  assert.equal(task(BOARD, 'Medium one').line, '- [ ] #ai Medium one');
  act({ action: 'priority', file: INBOX, line: task(INBOX, 'Check data from the partner').line, to: 'none' });
  assert.equal(task(INBOX, 'Check data from the partner').line, '- [x] Check data from the partner #me #now ✅ 2026-11-03');
});

// ---- checks ---------------------------------------------------------------------

test('writes to generated lists, Workflow and the Obsidian views are refused', () => {
  const rels = ['Tasks/generated/mirror.md', 'Workflow/02 Task format.md', 'Tasks/Dashboard.md', 'Tasks/Backlog.md', 'Tasks/Done.md', 'Tasks/Activity log.md'];
  for (const rel of rels) {
    const t = tasks(rel)[0];
    refused(rel, { action: 'task', line: t.line, to: 'done' });
    refused(rel, { action: 'addTask', text: 'x', owner: 'me' });
  }
  // The check ignores case on every disk; on a disk that tells case apart the note in other letters is not even there.
  assert.throws(() => act({ file: 'workflow/02 Task format.md', action: 'decision', text: 'x' }), /does not write to workflow\/02 Task format\.md/);
  assert.throws(() => act({ action: 'task', file: 'Tasks/generated/mirror.md', line: '- [ ] #me [ABC-1] mirror line', to: 'done' }), /does not write to Tasks\/generated\/mirror\.md/);
});

// ---- the task panel writes ------------------------------------------------------------

// The lines that differ between two notes: a write must change one line, or add or remove one sub-line.
const changed = (before, after) => {
  const a = before.split('\n'), b = after.split('\n');
  return { added: b.filter((l) => !a.includes(l)), removed: a.filter((l) => !b.includes(l)) };
};

test('block: any owner, box back to [ ], one blocked: sub-line; a new state removes it', () => {
  for (const [rel, words] of [[BOARD, 'Medium one'], [INBOX, 'Make hourly loads']]) {
    const t = task(rel, words);
    const before = read(rel);
    const out = act({ action: 'block', file: rel, line: t.line, reason: '  waits   for the vendor ' });
    const after = tasks(rel).find((x) => x.label.includes(words));
    assert.equal(out.line, after.line);
    assert.equal(after.state, 'blocked');
    assert.equal(after.blockedWhy, 'waits for the vendor');
    assert.match(after.line, /^- \[ \] /);
    const d = changed(before, read(rel));
    assert.ok(d.added.length <= 2 && d.removed.length <= 1, JSON.stringify(d));
    assert.ok(d.added.some((l) => /^\s+- blocked: waits for the vendor$/.test(l)));
    // Any new state removes the blocked: line again.
    act({ action: 'task', file: rel, line: after.line, to: 'doing' });
    const back = tasks(rel).find((x) => x.label.includes(words));
    assert.equal(back.blockedWhy, null);
    assert.equal(back.state, 'doing');
    assert.ok(!read(rel).includes('waits for the vendor'));
  }
});

test('block: a second block changes the reason, a [/] task goes back to [ ], a done task is refused', () => {
  const t = task(INBOX, 'Make hourly loads');
  assert.match(t.line, /^- \[\/\] /);
  const first = act({ action: 'block', file: INBOX, line: t.line, reason: 'one' }).line;
  assert.match(first, /^- \[ \] #me #now/);
  const again = act({ action: 'block', file: INBOX, line: first, reason: 'two' });
  assert.equal(again.line, first);
  assert.equal(read(INBOX).split('\n').filter((l) => /blocked: /.test(l)).length, 1);
  assert.equal(task(INBOX, 'Make hourly loads').blockedWhy, 'two');
  const done = task(INBOX, 'AI career ladder');
  refused(INBOX, { action: 'block', line: done.line, reason: 'x' });
  refused(INBOX, { action: 'block', line: first, reason: '   ' });
  refused(INBOX, { action: 'block', line: 'x', reason: 'x' });
});

test('block: $ in the reason is written as it is', () => {
  const t = task(BOARD, 'Medium one');
  act({ action: 'block', file: BOARD, line: t.line, reason: 'costs $& and $1 more' });
  act({ action: 'block', file: BOARD, line: tasks(BOARD).find((x) => x.label.includes('Medium one')).line, reason: 'now $$ and $& again' });
  assert.equal(task(BOARD, 'Medium one').blockedWhy, 'now $$ and $& again');
});

test('block: a task with sub-lines gets the new line right under it; the sub-lines stay', () => {
  const t = task(BOARD, 'Fix the label');
  act({ action: 'block', file: BOARD, line: t.line, reason: 'needs design' });
  const lines = read(BOARD).split('\n');
  const i = lines.indexOf(t.line);
  assert.deepEqual(lines.slice(i + 1, i + 4), ['  - blocked: needs design', '  - repo: app', '  - done when: the label shows']);
});

test('a cancelled task can be blocked: the ❌ date goes with the old state', () => {
  write(BOARD, read(BOARD).replace('- [ ] #ai Medium one 🔽', '- [-] #ai Medium one 🔽 ❌ 2026-12-01'));
  const t = task(BOARD, 'Medium one');
  act({ action: 'block', file: BOARD, line: t.line, reason: 'back again' });
  assert.equal(task(BOARD, 'Medium one').line, '- [ ] #ai Medium one 🔽');
});

test('week: now, next, none; the tag sits after the owner tag; other tokens stay', () => {
  const t = task(BOARD, 'Medium one');
  let line = act({ action: 'week', file: BOARD, line: t.line, to: 'now' }).line;
  assert.equal(line, '- [ ] #ai #now Medium one 🔽');
  line = act({ action: 'week', file: BOARD, line, to: 'next' }).line;
  assert.equal(line, '- [ ] #ai #next Medium one 🔽');
  assert.equal(task(BOARD, 'Medium one').week, 'next');
  line = act({ action: 'week', file: BOARD, line, to: 'none' }).line;
  assert.equal(line, '- [ ] #ai Medium one 🔽');
  assert.equal(task(BOARD, 'Medium one').week, null);
  // A line whose tags come after the words, and one with no owner tag.
  const late = task(INBOX, 'Check data from the partner');
  assert.equal(act({ action: 'week', file: INBOX, line: late.line, to: 'next' }).line, '- [x] ⏫ Check data from the partner #me #next ✅ 2026-11-03');
  const plain = task(INBOX, 'ROTATE_SERVICE_ACCOUNT');
  assert.equal(act({ action: 'week', file: INBOX, line: plain.line, to: 'now' }).line, '- [ ] ROTATE_SERVICE_ACCOUNT key #now');
  // #5658 and a #heading= URL are not week tags and stay.
  const fix = task(BOARD, 'Fix the label');
  const out = act({ action: 'week', file: BOARD, line: fix.line, to: 'now' }).line;
  assert.equal(out, fix.line.replace('#ai', '#ai #now'));
  assert.match(out, /#5658 see https:\/\/docs\.google\.com\/document\/d\/x\/edit#heading=h\.abc/);
});

test('due: set, change and clear the 📅 date; a wrong date is refused', () => {
  const t = task(BOARD, 'Medium one');
  let line = act({ action: 'due', file: BOARD, line: t.line, to: '2026-12-24' }).line;
  assert.equal(line, '- [ ] #ai Medium one 🔽 📅 2026-12-24');
  assert.equal(task(BOARD, 'Medium one').due, '2026-12-24');
  line = act({ action: 'due', file: BOARD, line, to: '2027-01-02' }).line;
  assert.equal(line, '- [ ] #ai Medium one 🔽 📅 2027-01-02');
  line = act({ action: 'due', file: BOARD, line, to: '' }).line;
  assert.equal(line, '- [ ] #ai Medium one 🔽');
  const fix = task(BOARD, 'Fix the label');
  assert.equal(act({ action: 'due', file: BOARD, line: fix.line, to: '' }).line, fix.line.replace(' 📅 2026-12-20', ''));
  for (const to of ['2026-02-31', '12/24/2026', 'tomorrow', '2026-13-01', null, undefined]) refused(BOARD, { action: 'due', line: task(BOARD, 'Medium one').line, to });
});

test('due and week on a line with a ctx part: the parser still reads the ctx and the source', () => {
  const before = task(INBOX, 'Make hourly loads');
  let line = act({ action: 'due', file: INBOX, line: before.line, to: '2026-12-24' }).line;
  line = act({ action: 'week', file: INBOX, line, to: 'next' }).line;
  const after = task(INBOX, 'Make hourly loads');
  assert.deepEqual([after.due, after.week, after.label, after.ctx, after.key], ['2026-12-24', 'next', before.label, before.ctx, before.key]);
});

test('week, due and block refuse a stale line and write nothing', () => {
  const t = task(BOARD, 'Medium one');
  write(BOARD, read(BOARD).replace(t.line, `${t.line} 📅 2026-12-30`));
  refused(BOARD, { action: 'week', line: t.line, to: 'now' }, Conflict);
  refused(BOARD, { action: 'due', line: t.line, to: '2026-12-25' }, Conflict);
  refused(BOARD, { action: 'block', line: t.line, reason: 'x' }, Conflict);
  const twice = task(BOARD, 'Same words twice');
  refused(BOARD, { action: 'week', line: twice.line, to: 'now' }, Conflict);
  refused(BOARD, { action: 'block', line: twice.line, reason: 'x' }, Conflict);
  refused(BOARD, { action: 'week', line: t.line, to: 'later' });
});

test('week, due and block are refused in the notes the tool never writes', () => {
  for (const rel of ['Tasks/generated/mirror.md', 'Tasks/Backlog.md']) {
    const line = tasks(rel)[0].line;
    refused(rel, { action: 'week', line, to: 'now' });
    refused(rel, { action: 'due', line, to: '2026-12-25' });
    refused(rel, { action: 'block', line, reason: 'x' });
  }
});

test('task and priority tell the page the new line', () => {
  const t = task(BOARD, 'Medium one');
  const out = act({ action: 'priority', file: BOARD, line: t.line, to: 'high' });
  assert.equal(out.line, '- [ ] #ai Medium one ⏫');
  assert.match(act({ action: 'task', file: BOARD, line: out.line, to: 'done' }).line, /^- \[x\] #ai Medium one ⏫ ✅ \d{4}-\d{2}-\d{2}$/);
});

test('each value is checked', () => {
  const line = task(BOARD, 'Medium one').line;
  refused(BOARD, { action: 'task', line, to: 'started' });
  refused(BOARD, { action: 'priority', line, to: 'low' });
  refused(BOARD, { action: 'research', line, to: 'later' });
  refused(BOARD, { action: 'key', key: 'Problem', value: 'x' });
  refused(BOARD, { action: 'addTask', text: 'x', owner: 'ai', doneWhen: 'y', repo: '../etc' });
  refused(BOARD, { action: 'close', tasks: 'cancel', items: 'all' });
  const ticket = 'Plans/app/board/issues/01-first.md';
  refused(ticket, { action: 'status', status: 'shipped', expect: 'ready-for-agent' });
  refused(ticket, { action: 'status', status: 'done' });
  refused(ticket, { action: 'status', status: 'done', expect: 'needs-human' }, Conflict);
  act({ action: 'status', file: ticket, status: 'done', expect: 'ready-for-agent' });
  assert.match(read(ticket), /^\*\*Status:\*\* done$/m);
});

test('close checks every line first: one stale line writes nothing', () => {
  const items = tasks(BOARD).filter((t) => ['Child task two', 'Medium one'].includes(t.label)).map((t) => ({ file: t.file, line: t.line }));
  items.push({ file: BOARD, line: '- [ ] #me gone' });
  refused(BOARD, { action: 'close', tasks: 'cancel', items }, Conflict);
  act({ action: 'close', file: BOARD, tasks: 'cancel', items: items.slice(0, 2) });
  assert.deepEqual(tasks(BOARD).filter((t) => t.state === 'cancelled').map((t) => t.label), ['Child task two', 'Medium one']);
  assert.match(read(BOARD), /^\*\*Closed:\*\* \d{4}-\d{2}-\d{2}$/m);
});

test('an answer finds its question by the full line; a question that is twice is refused', () => {
  refused(BOARD, { action: 'answer', line: '- Which week starts the board?', answer: 'Monday' }, Conflict);
  act({ action: 'answer', file: BOARD, line: '- Who owns the Inbox?', answer: 'Me' });
  assert.match(read(BOARD), /^- ~~Who owns the Inbox\?~~ Answered \d{4}-\d{2}-\d{2}: Me$/m);
});

test('🔁 keeps the ctx part after it; a key in the ctx part is not the task key', () => {
  const md = '- [ ] #me Pay the bill 🔁 every month — ctx: see [ABC-77](https://x/ABC-77)\n- [ ] #me [ABC-5] Fix it — ctx: like [ABC-6]';
  const [a, b] = tasksOf(md, 'x.md');
  assert.deepEqual([a.label, a.ctx, a.key], ['Pay the bill', 'see [ABC-77](https://x/ABC-77)', null]);
  assert.equal(b.key, 'ABC-5');
});

test('a research question that is twice in a ticket is refused', () => {
  refused('Plans/app/board/issues/01-first.md', { action: 'researchAnswer', question: 'Which API?', answer: 'REST' }, Conflict);
});

test('the queue skips the notes the tool never writes; Closed holds a date', () => {
  write('Tasks/Backlog.md', `${read('Tasks/Backlog.md')}\n- [ ] #ai Skipped agent line\n  - repo: app\n  - done when: x\n`);
  assert.equal(scanQueue().filter((t) => t.label === 'Skipped agent line').length, 0);
  refused(BOARD, { action: 'key', key: 'Closed', value: 'soon' });
});

// ---- the task panel: text, key, owner, sub-lines -------------------------------------------

const openLines = (rel) => tasks(rel).filter((t, _, all) => (t.state === 'todo' || t.state === 'blocked') && all.filter((x) => x.line === t.line).length === 1);

test('text: a change of the words keeps every marker and every other token of the real Inbox and Board lines', () => {
  for (const rel of [INBOX, BOARD]) {
    for (const before of openLines(rel)) {
      const out = act({ action: 'text', file: rel, line: before.line, text: `${before.label} (edited)` });
      const after = tasks(rel).find((x) => x.line === out.line);
      assert.ok(after, `${before.line} is lost`);
      assert.equal(after.label, `${before.label} (edited)`);
      assert.deepEqual([after.owner, after.week, after.priority, after.due, after.key, after.ctx, after.state], [before.owner, before.week, before.priority, before.due, before.key, before.ctx, before.state]);
      // The raw line differs only in its words: the markers, #5658, the URL and the ctx part are as they were.
      assert.equal(after.line, before.line.replace(before.label, `${before.label} (edited)`));
    }
  }
});

test('text: #5658, a #heading= URL and the ctx part stay when the words change', () => {
  const t = task(BOARD, 'Fix the label');
  const line = act({ action: 'text', file: BOARD, line: t.line, text: 'Fix the title of #5658 see https://docs.google.com/document/d/x/edit#heading=h.abc' }).line;
  assert.equal(line, '- [ ] #ai [FIX] Fix the title of #5658 see https://docs.google.com/document/d/x/edit#heading=h.abc 🔺 📅 2026-12-20');
  const k = task(INBOX, 'Make hourly loads').line;
  const done = act({ action: 'block', file: INBOX, line: k, reason: 'x' }).line;
  const out = act({ action: 'text', file: INBOX, line: done, text: 'Make loads hourly' }).line;
  assert.equal(out, '- [ ] #me #now [ABC-8047] Make loads hourly — ctx: export hourly since 2026-10-26, impl ticket ABC-8051 — [ticket](https://example.atlassian.net/browse/ABC-8047)');
});

test('text: #5658 and URLs are words, shown in the panel text box: new words replace them; kept words keep them once', () => {
  write(INBOX, `${read(INBOX)}\n- [ ] #ai [DEV] fix bug #5658 see https://x.com/a#heading=b 📅 2026-12-10\n`);
  const t = task(INBOX, 'fix bug');
  assert.equal(t.label, 'fix bug #5658 see https://x.com/a#heading=b');
  const kept = act({ action: 'text', file: INBOX, line: t.line, text: 'fix the bug #5658 see https://x.com/a#heading=b' }).line;
  assert.equal(kept, '- [ ] #ai [DEV] fix the bug #5658 see https://x.com/a#heading=b 📅 2026-12-10');
  assert.equal(act({ action: 'text', file: INBOX, line: kept, text: 'repair it' }).line, '- [ ] #ai [DEV] repair it 📅 2026-12-10');
});

test('text: a marker inside the words moves behind them; markers in the new words, an empty text, a done or running task are refused', () => {
  write(INBOX, `${read(INBOX)}\n- [ ] ⏫ #me Review data #now from the partner 📅 2026-12-30\n`);
  const t = task(INBOX, 'Review data');
  assert.equal(act({ action: 'text', file: INBOX, line: t.line, text: 'Review the data' }).line, '- [ ] ⏫ #me Review the data #now 📅 2026-12-30');
  const line = task(INBOX, 'Review the data').line;
  for (const text of ['  ', 'ask #me', 'x #now', 'do it 📅 2026-12-01', '[DEV] hidden key', 'a — ctx: b']) refused(INBOX, { action: 'text', line, text });
  refused(INBOX, { action: 'text', line: task(INBOX, 'AI career ladder').line, text: 'new words' });
  const running = task(INBOX, 'Make hourly loads');
  assert.match(running.line, /^- \[\/\] /);
  refused(INBOX, { action: 'text', line: running.line, text: 'new words' });
});

test('one leading-key rule (F4, key first) for the parser, the taskKey write and the panel; a key further on is words', () => {
  assert.equal(leadingKey('⏫ #me #now [ABC-7] do it 📅 2026-12-10'), 'ABC-7');
  assert.equal(leadingKey('#ai [DEV] do it — ctx: see [ABC-9]'), 'DEV');
  assert.equal(leadingKey('#me fix [ABC-12] thing'), null);
  write(INBOX, `${read(INBOX)}\n- [ ] #me fix [ABC-12] thing\n- [ ] #ai #now [DEV] build it\n  - repo: app\n  - done when: x\n`);
  const mid = task(INBOX, 'fix [ABC-12] thing');
  assert.deepEqual([mid.lead, mid.key, mid.label], [null, null, 'fix [ABC-12] thing']);
  const dev = task(INBOX, 'build it');
  assert.deepEqual([dev.lead, dev.key], ['DEV', null]);
  // The panel shows no key for the first line (`detail.lead`), so a new key goes in front and [ABC-12] stays in the words.
  assert.equal(act({ action: 'taskKey', file: INBOX, line: mid.line, to: 'ABC-99' }).line, '- [ ] #me [ABC-99] fix [ABC-12] thing');
  const set = task(INBOX, 'fix [ABC-12] thing');
  assert.deepEqual([set.lead, set.key], ['ABC-99', 'ABC-99']);
  assert.equal(act({ action: 'taskKey', file: INBOX, line: set.line, to: 'none' }).line, '- [ ] #me fix [ABC-12] thing');
});

test('a key glued to the words is words for the label, the key and the text write alike: a save keeps it', () => {
  write(INBOX, `${read(INBOX)}\n- [ ] #me [DEV]foo bar\n`);
  const t = task(INBOX, 'foo bar');
  assert.deepEqual([t.label, t.lead], ['[DEV]foo bar', null]);
  // The panel's text box shows the label; saving it as it is writes the same line.
  assert.equal(act({ action: 'text', file: INBOX, line: t.line, text: t.label }).line, '- [ ] #me [DEV]foo bar');
  assert.equal(act({ action: 'text', file: INBOX, line: '- [ ] #me [DEV]foo bar', text: '[DEV]foo baz' }).line, '- [ ] #me [DEV]foo baz');
});

test('a key glued to a marker is a key for the label, the key and the text write alike: a save keeps it', () => {
  write(INBOX, `${read(INBOX)}\n- [ ] #me [DEV]📅 2026-12-10 foo bar\n- [ ] #ai [ABC-12]⏫ glued priority\n- [ ] #me [DEV]#now not a tag\n`);
  const t = task(INBOX, 'foo bar');
  assert.deepEqual([t.label, t.lead, t.due], ['foo bar', 'DEV', '2026-12-10']);
  assert.equal(leadingKey('#me [DEV]📅 2026-12-10 foo bar'), 'DEV');
  // The panel's text box shows the label; saving it as it is writes the same line, and new words keep the key.
  assert.equal(act({ action: 'text', file: INBOX, line: t.line, text: t.label }).line, '- [ ] #me [DEV]📅 2026-12-10 foo bar');
  assert.equal(act({ action: 'text', file: INBOX, line: t.line, text: 'foo baz' }).line, '- [ ] #me [DEV]📅 2026-12-10 foo baz');
  const p = task(INBOX, 'glued priority');
  assert.deepEqual([p.label, p.key, p.priority], ['glued priority', 'ABC-12', 'high']);
  // `#now` right after the key is no tag (a tag follows a space), so `[DEV]#now` is a word in both.
  const w = task(INBOX, 'not a tag');
  assert.deepEqual([w.label, w.lead, w.week], ['[DEV]#now not a tag', null, null]);
  assert.equal(act({ action: 'text', file: INBOX, line: w.line, text: w.label }).line, w.line);
});

test('only [DEV], [FIX] and a ticket key are keys: [WIP] and [TODO] are words for the parser, the writes and the panel', () => {
  assert.equal(leadingKey('#me [WIP] fix the thing'), null);
  assert.equal(leadingKey('[TODO] look #me'), null);
  write(INBOX, `${read(INBOX)}\n- [ ] #me [WIP] fix the thing\n`);
  const t = task(INBOX, 'fix the thing');
  assert.deepEqual([t.label, t.lead, t.key], ['[WIP] fix the thing', null, null]);
  // The panel shows no key on, so "None" leaves [WIP] in the words, and a key goes in front of it.
  assert.equal(act({ action: 'taskKey', file: INBOX, line: t.line, to: 'none' }).line, t.line);
  assert.equal(act({ action: 'text', file: INBOX, line: t.line, text: t.label }).line, t.line);
  assert.equal(act({ action: 'taskKey', file: INBOX, line: t.line, to: 'DEV' }).line, '- [ ] #me [DEV] [WIP] fix the thing');
  refused(INBOX, { action: 'taskKey', line: '- [ ] #me [DEV] [WIP] fix the thing', to: 'WIP' });
  // The feature-page form sends [WIP] as words with its default key.
  act({ action: 'addTask', file: BOARD, owner: 'me', text: '[WIP] typed on the feature page', key: 'DEV' });
  assert.equal(task(BOARD, 'typed on the feature page').line, '- [ ] #me [DEV] [WIP] typed on the feature page');
});

test('taskKey: set, change and remove the leading key; the owner and week tags stay in front', () => {
  const t = task(INBOX, 'Ask about the context manager');
  let line = act({ action: 'taskKey', file: INBOX, line: t.line, to: 'DEV' }).line;
  assert.equal(line, '- [ ] #me [DEV] Ask about the context manager (?)');
  line = act({ action: 'taskKey', file: INBOX, line, to: 'ABC-1234' }).line;
  assert.equal(line, '- [ ] #me [ABC-1234] Ask about the context manager (?)');
  assert.equal(task(INBOX, 'Ask about the context manager').key, 'ABC-1234');
  line = act({ action: 'taskKey', file: INBOX, line, to: 'none' }).line;
  assert.equal(line, '- [ ] #me Ask about the context manager (?)');
  const hourly = task(INBOX, 'Make hourly loads');
  assert.equal(act({ action: 'taskKey', file: INBOX, line: hourly.line, to: 'FIX' }).line, hourly.line.replace('[ABC-8047]', '[FIX]'));
  // A key in the ctx part is not the task key.
  const ctx = '- [ ] #me Pay the bill — ctx: see [ABC-77]';
  write(INBOX, `${read(INBOX)}\n${ctx}\n`);
  assert.equal(act({ action: 'taskKey', file: INBOX, line: ctx, to: 'DEV' }).line, '- [ ] #me [DEV] Pay the bill — ctx: see [ABC-77]');
  for (const to of ['dev', '[DEV]', 'AS', 'AS-', '', 'x y']) refused(INBOX, { action: 'taskKey', line, to });
  refused(INBOX, { action: 'taskKey', line: task(INBOX, 'AI career ladder').line, to: 'FIX' });
});

test('owner: an untagged Inbox line gets #me; a line with a tag changes it in place', () => {
  const t = task(INBOX, 'ROTATE_SERVICE_ACCOUNT');
  assert.equal(t.owner, null);
  const line = act({ action: 'owner', file: INBOX, line: t.line, to: 'me' }).line;
  assert.equal(line, '- [ ] #me ROTATE_SERVICE_ACCOUNT key');
  assert.equal(task(INBOX, 'ROTATE_SERVICE_ACCOUNT').owner, 'me');
  const hourly = task(INBOX, 'context manager');
  assert.equal(act({ action: 'owner', file: INBOX, line: hourly.line, to: 'me' }).line, hourly.line);
});

test('owner: to ai needs repo and done when, from the panel or already in the note; one write', () => {
  const t = task(INBOX, 'ROTATE_SERVICE_ACCOUNT');
  const before = read(INBOX);
  for (const body of [{}, { repo: 'app' }, { doneWhen: 'the key is new' }, { repo: 'app', doneWhen: '  ' }, { repo: 'nowhere', doneWhen: 'x' }, { repo: 'app, other', doneWhen: 'x' }, { repo: '../app', doneWhen: 'x' }]) {
    refused(INBOX, { action: 'owner', line: t.line, to: 'ai', ...body });
  }
  assert.equal(read(INBOX), before);
  const line = act({ action: 'owner', file: INBOX, line: t.line, to: 'ai', repo: 'app', doneWhen: 'the key   is new' }).line;
  assert.equal(line, '- [ ] #ai ROTATE_SERVICE_ACCOUNT key');
  const after = task(INBOX, 'ROTATE_SERVICE_ACCOUNT');
  assert.deepEqual(after.sub, [{ key: 'repo', value: 'app' }, { key: 'done when', value: 'the key is new' }]);
  // Me to ai on a task that already has both sub-lines: nothing more is asked, and they stay.
  const own = task(BOARD, 'Child task two');
  assert.equal(own.owner, 'me');
  refused(BOARD, { action: 'owner', line: own.line, to: 'ai' });
  const had = '- [ ] #me Has both\n  - repo: app\n  - done when: it works';
  write(BOARD, `${read(BOARD)}\n${had}\n`);
  act({ action: 'owner', file: BOARD, line: had.split('\n')[0], to: 'ai' });
  assert.deepEqual(task(BOARD, 'Has both').sub.map((s) => s.value), ['app', 'it works']);
  assert.equal(task(BOARD, 'Has both').owner, 'ai');
  // Ai to me leaves the sub-lines.
  act({ action: 'owner', file: BOARD, line: task(BOARD, 'Has both').line, to: 'me' });
  assert.equal(task(BOARD, 'Has both').sub.length, 2);
});

test('sub: done when, repo and context are set, changed and removed; the other lines stay', () => {
  const t = task(BOARD, 'Fix the label');
  act({ action: 'sub', file: BOARD, line: t.line, key: 'done when', value: 'the label is red' });
  act({ action: 'sub', file: BOARD, line: t.line, key: 'context', value: 'asked on Monday' });
  let lines = read(BOARD).split('\n');
  let i = lines.indexOf(t.line);
  assert.deepEqual(lines.slice(i + 1, i + 4), ['  - repo: app', '  - done when: the label is red', '  - context: asked on Monday']);
  act({ action: 'sub', file: BOARD, line: t.line, key: 'context', value: '' });
  act({ action: 'sub', file: BOARD, line: t.line, key: 'repo', value: 'none' });
  lines = read(BOARD).split('\n');
  i = lines.indexOf(t.line);
  assert.deepEqual(lines.slice(i + 1, i + 3), ['  - repo: none', '  - done when: the label is red']);
  assert.ok(!read(BOARD).includes('asked on Monday'));
  // A task with no sub-line gets it right under it; a nested child task is not touched.
  const parent = task(BOARD, 'Parent task');
  act({ action: 'sub', file: BOARD, line: parent.line, key: 'context', value: 'x' });
  assert.equal(task(BOARD, 'Parent task').sub.at(-1).key, 'context');
  assert.equal(task(BOARD, 'Child task one').sub.length, 2);
});

test('sub: a repo that is not a folder under the projects folder, an old value in the note, other keys and a missing line are refused', () => {
  const t = task(BOARD, 'Fix the label');
  for (const value of ['nowhere', 'app, other', '../app', 'APP']) refused(BOARD, { action: 'sub', line: t.line, key: 'repo', value });
  refused(BOARD, { action: 'sub', line: t.line, key: 'blocked', value: 'x' });
  refused(BOARD, { action: 'sub', line: t.line, key: 'context', value: '' }, Conflict);
  refused(BOARD, { action: 'sub', line: task(INBOX, 'AI career ladder').line, key: 'repo', value: 'app' });
  // An old value like `data-lineage, lib` is shown as it is and can be replaced.
  write(BOARD, read(BOARD).replace('  - repo: app\n  - done when: the label shows', '  - repo: data-lineage, lib\n  - done when: the label shows'));
  assert.equal(task(BOARD, 'Fix the label').sub[0].value, 'data-lineage, lib');
  act({ action: 'sub', file: BOARD, line: task(BOARD, 'Fix the label').line, key: 'repo', value: 'app' });
  assert.equal(task(BOARD, 'Fix the label').sub[0].value, 'app');
  // A worktree folder (its .git is a file) is not a repo.
  const tree = path.join(vault, '..', 'projects', 'app-feature');
  fs.mkdirSync(tree, { recursive: true });
  fs.writeFileSync(path.join(tree, '.git'), 'gitdir: ../app/.git/worktrees/x');
  refused(BOARD, { action: 'sub', line: task(BOARD, 'Fix the label').line, key: 'repo', value: 'app-feature' });
});

// ---- addTask: the new-task form ------------------------------------------------------

const newLines = (rel, before) => changed(before, read(rel)).added;

test('addTask: the key comes from the form; owner me with no key has no [DEV]; the feature-page form sends DEV', () => {
  act({ action: 'addTask', file: BOARD, text: 'plain one', owner: 'me' });
  act({ action: 'addTask', file: BOARD, text: 'old form agent', owner: 'ai', key: 'DEV', doneWhen: 'it works', repo: 'app' });
  act({ action: 'addTask', file: BOARD, text: 'ticketed', owner: 'me', key: 'ABC-1234' });
  act({ action: 'addTask', file: BOARD, text: 'agent no key', owner: 'ai', doneWhen: 'it works', repo: 'none' });
  assert.equal(task(BOARD, 'plain one').line, '- [ ] #me plain one');
  assert.equal(task(BOARD, 'old form agent').line, '- [ ] #ai [DEV] old form agent');
  assert.equal(task(BOARD, 'ticketed').line, '- [ ] #me [ABC-1234] ticketed');
  assert.equal(task(BOARD, 'agent no key').line, '- [ ] #ai agent no key');
  assert.deepEqual(task(BOARD, 'old form agent').sub.map((s) => [s.key, s.value]), [['repo', 'app'], ['done when', 'it works']]);
});

test('addTask: week, priority and due date go into the line', () => {
  act({ action: 'addTask', file: INBOX, text: 'planned', owner: 'me', week: 'now', priority: 'high', due: '2026-12-24' });
  const t = task(INBOX, 'planned');
  assert.equal(t.line, '- [ ] #me #now planned ⏫ 📅 2026-12-24');
  assert.deepEqual([t.owner, t.week, t.priority, t.due], ['me', 'now', 'high', '2026-12-24']);
  act({ action: 'addTask', file: INBOX, text: 'medium next', owner: 'me', key: 'FIX', week: 'next', priority: 'medium' });
  assert.equal(task(INBOX, 'medium next').line, '- [ ] #me #next [FIX] medium next 🔼');
});

test('addTask: a note with no ## Tasks heading gets the task after its last top-level task line and its sub-lines', () => {
  const before = read(INBOX);
  assert.ok(!/^##+ +tasks/im.test(before));
  write(INBOX, `${before.trimEnd()}\n  - context: a sub-line\n    - [ ] #me nested child\n\n## Later\n\nSome words.\n\n\`\`\`\n- [ ] #me inside a fence\n\`\`\`\n`);
  const raw = read(INBOX);
  act({ action: 'addTask', file: INBOX, text: 'after the last one', owner: 'me' });
  const lines = read(INBOX).split('\n');
  const at = lines.indexOf('- [ ] #me after the last one');
  assert.equal(lines[at - 1], '    - [ ] #me nested child');
  assert.equal(lines[at + 1], '');
  assert.equal(lines[at + 2], '## Later');
  assert.equal(read(INBOX).replace('- [ ] #me after the last one\n', ''), raw);
});

test('addTask: a copy of the Inbox ending in a task line gets the task right after it', () => {
  const before = read(INBOX);
  act({ action: 'addTask', file: INBOX, text: 'last', owner: 'me' });
  assert.equal(read(INBOX), `${before.trimEnd()}\n- [ ] #me last\n`);
});

test('addTask: a note with no task line gets ## Tasks at the end; a heading in a code block is not a heading', () => {
  write('Tasks/Topic.md', '# Topic\n\nSome words.\n\n```\n## Tasks\n- [ ] #me fenced\n```\n');
  act({ action: 'addTask', file: 'Tasks/Topic.md', text: 'first', owner: 'me' });
  assert.equal(read('Tasks/Topic.md'), '# Topic\n\nSome words.\n\n```\n## Tasks\n- [ ] #me fenced\n```\n\n## Tasks\n\n- [ ] #me first\n');
  assert.deepEqual(tasks('Tasks/Topic.md').map((t) => t.label), ['first']);
});

test('addTask: with a ## Tasks heading the task goes to the end of that section', () => {
  const before = read(BOARD);
  act({ action: 'addTask', file: BOARD, text: 'at the end', owner: 'me' });
  assert.deepEqual(newLines(BOARD, before), ['- [ ] #me at the end']);
  const lines = read(BOARD).split('\n');
  const h = lines.findIndex((l) => /^## Tasks/.test(l));
  const next = lines.findIndex((l, n) => n > h && /^## /.test(l));
  assert.ok(lines.indexOf('- [ ] #me at the end') < (next < 0 ? Infinity : next));
});

test('addTask: every value is checked before the note is read', () => {
  const ok = { text: 'x', owner: 'me' };
  for (const bad of [{ key: 'dev' }, { key: '[DEV]' }, { key: 'AS' }, { week: 'later' }, { priority: 'low' }, { due: '2026-02-30' }, { due: 'tomorrow' },
    { text: '#ai sneaky' }, { text: '[DEV] key in words' }, { text: 'ok ✅ 2026-01-01' }, { owner: 'bot' }, { text: '   ' }]) refused(INBOX, { action: 'addTask', ...ok, ...bad });
  refused(INBOX, { action: 'addTask', text: 'x', owner: 'ai', doneWhen: 'y', repo: 'nowhere' });
  refused(INBOX, { action: 'addTask', text: 'x', owner: 'ai', repo: 'app' });
  for (const file of ['Tasks/Nothing.md', '../outside.md']) assert.throws(() => act({ action: 'addTask', file, ...ok }), /Not a note in the vault/);
});

test('addTask: a line the note has already (at any indent, outside code blocks) is refused and named; one in a code block is not', () => {
  act({ action: 'addTask', file: INBOX, text: 'call Bob', owner: 'me' });
  const before = read(INBOX);
  assert.throws(() => act({ action: 'addTask', file: INBOX, text: 'call Bob', owner: 'me' }), /The note has this exact line already: "- \[ \] #me call Bob"/);
  assert.equal(read(INBOX), before);
  // Other markers make another line: it is written.
  act({ action: 'addTask', file: INBOX, text: 'call Bob', owner: 'me', week: 'now' });
  assert.equal(tasks(INBOX).filter((t) => t.label === 'call Bob').length, 2);
  // An indented copy is the same task; a copy in a code block is an example.
  write('Tasks/Topic.md', '# Topic\n\n```\n- [ ] #me fenced copy\n```\n\n- Group\n  - [ ] #me indented copy\n');
  refused('Tasks/Topic.md', { action: 'addTask', text: 'indented copy', owner: 'me' });
  act({ action: 'addTask', file: 'Tasks/Topic.md', text: 'fenced copy', owner: 'me' });
  assert.deepEqual(tasks('Tasks/Topic.md').map((t) => t.label), ['indented copy', 'fenced copy']);
  // Every write on the new line still finds one line.
  act({ action: 'task', file: INBOX, line: '- [ ] #me call Bob', to: 'doing' });
});

test('addTask: the home note of a feature takes its own repo also when the repo has no folder under the projects folder', () => {
  fs.rmSync(path.join(vault, '..', 'projects', 'app'), { recursive: true, force: true });
  act({ action: 'addTask', file: BOARD, text: 'vault only repo', owner: 'ai', key: 'DEV', doneWhen: 'it works', repo: 'app' });
  assert.deepEqual(task(BOARD, 'vault only repo').sub.map((s) => [s.key, s.value]), [['repo', 'app'], ['done when', 'it works']]);
  // Another note, or another repo, still needs a folder.
  refused(INBOX, { action: 'addTask', text: 'x', owner: 'ai', doneWhen: 'y', repo: 'app' });
  refused(BOARD, { action: 'addTask', text: 'x', owner: 'ai', doneWhen: 'y', repo: 'other' });
});

test('owner and sub: the home note of a feature takes its own repo also when the repo has no folder under the projects folder', () => {
  fs.rmSync(path.join(vault, '..', 'projects', 'app'), { recursive: true, force: true });
  write(BOARD, `${read(BOARD)}- [ ] #me mine first\n- [ ] #ai agent task\n  - done when: ok\n`);
  const mine = task(BOARD, 'mine first');
  const out = act({ action: 'owner', file: BOARD, line: mine.line, to: 'ai', repo: 'app', doneWhen: 'it works' });
  assert.equal(out.line, '- [ ] #ai mine first');
  assert.deepEqual(task(BOARD, 'mine first').sub.map((s) => [s.key, s.value]), [['repo', 'app'], ['done when', 'it works']]);
  const agent = task(BOARD, 'agent task');
  act({ action: 'sub', file: BOARD, line: agent.line, key: 'repo', value: 'app' });
  assert.equal(task(BOARD, 'agent task').sub.find((s) => s.key === 'repo').value, 'app');
  // Another note, or another repo, still needs a folder.
  refused(BOARD, { action: 'owner', line: agent.line, to: 'ai', repo: 'other', doneWhen: 'y' });
  refused(BOARD, { action: 'sub', line: agent.line, key: 'repo', value: 'other' });
  write(INBOX, `${read(INBOX)}- [ ] #me inbox mine\n- [ ] #ai inbox agent\n  - done when: ok\n`);
  refused(INBOX, { action: 'owner', line: task(INBOX, 'inbox mine').line, to: 'ai', repo: 'app', doneWhen: 'y' });
  refused(INBOX, { action: 'sub', line: task(INBOX, 'inbox agent').line, key: 'repo', value: 'app' });
});

test('the note picker gives a home note its own repo, for the repo pickers of the page', async () => {
  const { noteChoices } = await import('../src/taskboard.mjs');
  const { scanVault, scanTaskLines } = await import('../src/vault.mjs');
  const notes = noteChoices({ lines: scanTaskLines(), vault: scanVault() });
  assert.equal(notes.find((n) => n.file === BOARD).repo, 'app');
  assert.equal(notes.find((n) => n.file === INBOX).repo, undefined);
});

test('addTask: a note whose task lines are all indented gets the task at that indent', () => {
  write('Tasks/Topic.md', '# Topic\n\n- Group\n  - [ ] #me one\n    - context: x\n\nEnd.\n');
  act({ action: 'addTask', file: 'Tasks/Topic.md', text: 'two', owner: 'me' });
  assert.equal(read('Tasks/Topic.md'), '# Topic\n\n- Group\n  - [ ] #me one\n    - context: x\n  - [ ] #me two\n\nEnd.\n');
});

test('addTask: the feature-page form sends [DEV], or the key typed in front of the words', () => {
  // The same mapping as `doAct` in public/app.js.
  const send = (typed) => { const k = typed.trim().match(/^\[(DEV|FIX|[A-Z]+-\d+)\](?=\s|$)\s*([^]*)$/); return { text: k ? k[2] : typed, key: k ? k[1] : 'DEV' }; };
  act({ action: 'addTask', file: BOARD, owner: 'me', ...send('from the feature page') });
  act({ action: 'addTask', file: BOARD, owner: 'me', ...send('[ABC-77] with my key') });
  assert.equal(task(BOARD, 'from the feature page').line, '- [ ] #me [DEV] from the feature page');
  assert.equal(task(BOARD, 'with my key').line, '- [ ] #me [ABC-77] with my key');
  // A key glued to the words is a word, as on the server (`KEY` in src/markers.mjs): the form's own [DEV] goes in front.
  assert.deepEqual(send('[DEV]foo bar'), { text: '[DEV]foo bar', key: 'DEV' });
  act({ action: 'addTask', file: BOARD, owner: 'me', ...send('[FIX]glued words') });
  const t = task(BOARD, 'glued words');
  assert.deepEqual([t.line, t.label, t.lead], ['- [ ] #me [DEV] [FIX]glued words', '[FIX]glued words', 'DEV']);
});

// ---- moveTask: one write over two notes ------------------------------------------------

test('moveTask: the line and its sub-lines go to the end of ## Tasks of the other note; the old note loses them', () => {
  const t = task(BOARD, 'Fix the label');
  assert.ok(t.sub.length >= 2);
  write(INBOX, read(INBOX).replace('- [ ] #me fix the alert storm', '- [ ] #ai [DEV] Inbox agent job 🔼 📅 2026-12-24\n  - repo: app\n  - done when: it is done\n- [ ] #me fix the alert storm'));
  const moved = task(INBOX, 'Inbox agent job');
  const out = act({ action: 'moveTask', file: INBOX, line: moved.line, to: BOARD });
  assert.deepEqual(out, { file: BOARD, line: moved.line });
  assert.ok(!read(INBOX).includes('Inbox agent job'));
  assert.ok(!read(INBOX).includes('  - done when: it is done'));
  const now = task(BOARD, 'Inbox agent job');
  assert.equal(now.line, moved.line);
  assert.deepEqual(now.sub.map((s) => [s.key, s.value]), [['repo', 'app'], ['done when', 'it is done']]);
  // Same place as a new task: the last lines of ## Tasks.
  const lines = read(BOARD).split('\n');
  assert.equal(lines.findIndex((l) => l.includes('Inbox agent job')), lines.findLastIndex((l) => l.startsWith('  - done when: it is done')) - 2);
});

test('moveTask: an indented task takes its sub-lines out of the old indent; a note with no ## Tasks takes it after its last task', () => {
  const before = read(INBOX);
  const parent = task(BOARD, 'Child task one');
  assert.match(parent.line, /^ {2}- \[/);
  act({ action: 'moveTask', file: BOARD, line: parent.line, to: INBOX });
  assert.ok(!read(BOARD).includes('Child task one'));
  const t = task(INBOX, 'Child task one');
  assert.match(t.line, /^- \[ \] /);
  assert.ok(t.sub.length >= 1);
  assert.ok(changed(before, read(INBOX)).added.length >= 2);
});

test('moveTask: both notes or none: a stale line, a missing target and a refused target write nothing', () => {
  const t = task(INBOX, 'send the report');
  const beforeBoard = read(BOARD);
  refused(INBOX, { action: 'moveTask', line: '- [ ] #me gone', to: BOARD }, Conflict);
  refused(INBOX, { action: 'moveTask', line: t.line, to: 'Plans/app/nope.md' });
  refused(INBOX, { action: 'moveTask', line: t.line, to: 'Workflow/README.md' });
  refused(INBOX, { action: 'moveTask', line: t.line, to: 'Tasks/Dashboard.md' });
  refused(INBOX, { action: 'moveTask', line: t.line, to: INBOX });
  refused(INBOX, { action: 'moveTask', line: t.line, to: '' });
  refused(INBOX, { action: 'moveTask', line: t.line, to: '../outside.md' });
  assert.equal(read(BOARD), beforeBoard);
});

test('moveTask: the copy check sees task lines outside code blocks at any indent; another case of a path is the same note', () => {
  const t = task(INBOX, 'send the report');
  // An equal line in a code block of the other note is an example, not a task: the move goes on.
  write('Tasks/Topic.md', `# Topic\n\n\`\`\`\n${t.line}\n\`\`\`\n\n- Group\n  - [ ] #me other\n`);
  const out = act({ action: 'moveTask', file: INBOX, line: t.line, to: 'Tasks/Topic.md' });
  assert.equal(out.line, `  ${t.line}`);
  assert.equal(read('Tasks/Topic.md').split('\n').filter((l) => l.trim() === t.line).length, 2, 'the example and the moved task');
  // An indented copy is the same task: refused, nothing written.
  const u = task(INBOX, 'review the plan');
  write('Tasks/Other.md', `# Other\n\n- Group\n  ${u.line}\n`);
  const other = read('Tasks/Other.md');
  refused(INBOX, { action: 'moveTask', line: u.line, to: 'Tasks/Other.md' });
  assert.equal(read('Tasks/Other.md'), other);
  // A disk that ignores case: the same note in other letters is refused as the same note.
  if (caseless()) assert.throws(() => act({ action: 'moveTask', file: INBOX, line: u.line, to: 'tasks/inbox.md' }), /in this note already/);
});

test('a disk that tells case apart (Linux): Tasks/Inbox.md and tasks/inbox.md are two notes, a move between them works', (t) => {
  if (caseless()) return t.skip('this disk ignores case');
  const u = task(INBOX, 'review the plan');
  fs.mkdirSync(path.join(vault, 'tasks'));
  write('tasks/inbox.md', '# Other inbox\n\n- Group\n  - [ ] #me other\n');
  const out = act({ action: 'moveTask', file: INBOX, line: u.line, to: 'tasks/inbox.md' });
  assert.equal(out.line, `  ${u.line}`);
  assert.ok(read('tasks/inbox.md').includes(u.line));
  assert.ok(!read(INBOX).includes(u.line));
});

test('moveTask: a line that is twice in the old note is refused and nothing moves', () => {
  const dup = task(BOARD, 'Same words twice').line;
  const beforeInbox = read(INBOX);
  refused(BOARD, { action: 'moveTask', line: dup, to: INBOX }, Conflict);
  assert.equal(read(INBOX), beforeInbox);
});

test('moveTask: a done task and a task with child tasks are refused; the children can move first', () => {
  const done = task(INBOX, 'AI career ladder');
  refused(INBOX, { action: 'moveTask', line: done.line, to: BOARD });
  const parent = task(BOARD, 'Parent task');
  const beforeInbox = read(INBOX);
  refused(BOARD, { action: 'moveTask', line: parent.line, to: INBOX });
  assert.equal(read(INBOX), beforeInbox);
  act({ action: 'moveTask', file: BOARD, line: task(BOARD, 'Child task one').line, to: INBOX });
  act({ action: 'moveTask', file: BOARD, line: task(BOARD, 'Child task two').line, to: INBOX });
  act({ action: 'moveTask', file: BOARD, line: parent.line, to: INBOX });
  assert.ok(task(INBOX, 'Parent task'));
});

test('moveTask: a #5658 and a #heading= URL survive, and a cancelled task and a blocked task move with their lines', () => {
  const urlTask = task(INBOX, 'review the plan');
  const storm = task(INBOX, 'alert storm');
  act({ action: 'moveTask', file: INBOX, line: urlTask.line, to: BOARD });
  act({ action: 'moveTask', file: INBOX, line: storm.line, to: BOARD });
  assert.ok(read(BOARD).includes(urlTask.line));
  assert.ok(read(BOARD).includes(storm.line));
  const blocked = act({ action: 'block', file: BOARD, line: task(BOARD, 'Medium one').line, reason: 'waits' }).line;
  act({ action: 'moveTask', file: BOARD, line: blocked, to: INBOX });
  assert.equal(task(INBOX, 'Medium one').state, 'blocked');
});

test('moveTask: a moved task lands in the note the board groups by', async () => {
  const { scanTaskLines } = await import('../src/vault.mjs');
  const t = task(INBOX, 'send the report');
  act({ action: 'moveTask', file: INBOX, line: t.line, to: BOARD });
  const lines = scanTaskLines();
  assert.ok(lines.some((l) => l.file === BOARD && l.label.includes('send the report')));
  assert.ok(!lines.some((l) => l.file === INBOX && l.label.includes('send the report')));
});

test('moveTask: a child task indented with a tab is still a child task', () => {
  write(BOARD, read(BOARD).replace('  - [ ] #me Child task two', '\t- [ ] #me Child task two'));
  refused(BOARD, { action: 'moveTask', line: task(BOARD, 'Child task one').line, to: INBOX });
});

test('moveTask: an untagged task stays in the Inbox, a note the board never reads is refused, an equal line in the target is refused', () => {
  const untagged = task(INBOX, 'ROTATE_SERVICE_ACCOUNT');
  refused(INBOX, { action: 'moveTask', line: untagged.line, to: BOARD });
  // `#me-later` is no owner tag for the parser, so the move uses the same rule (`ownerOf`) and refuses it too.
  write(INBOX, `${read(INBOX).trimEnd()}\n- [ ] fix #me-later thing\n`);
  const later = task(INBOX, 'fix #me-later thing');
  assert.equal(later.owner, null);
  const boardBefore = read(BOARD);
  refused(INBOX, { action: 'moveTask', line: later.line, to: BOARD });
  assert.equal(read(BOARD), boardBefore);
  const beforeBoard = read(BOARD);
  const t = task(INBOX, 'send the report');
  for (const to of ['Tasks/README.md', 'Plans/app/archive/old.md', 'Plans/app/board/reviews/round-1.md']) {
    fs.mkdirSync(path.dirname(path.join(vault, to)), { recursive: true });
    if (!fs.existsSync(path.join(vault, to))) write(to, '# x\n');
    refused(INBOX, { action: 'moveTask', line: t.line, to });
  }
  write(BOARD, read(BOARD).replace('## Tasks\n', `## Tasks\n\n${t.line}\n`));
  refused(INBOX, { action: 'moveTask', line: t.line, to: BOARD });
  assert.ok(read(BOARD).length > beforeBoard.length);
});

// ---- no proposed-ticket writes -------------------------------------------------------

test('the removed proposed-ticket writes are refused as unknown actions and write nothing', () => {
  const rel = 'Tasks/Proposed tickets.md';
  write(rel, '# Proposed tickets\n\n- [ ] A line\n');
  assert.ok(!actNames().includes('proposedTick') && !actNames().includes('proposedDrop'));
  refused(rel, { action: 'proposedTick', line: '- [ ] A line', to: 'ticked' });
  refused(rel, { action: 'proposedDrop', line: '- [ ] A line' });
  assert.throws(() => act({ file: rel, action: 'proposedTick', line: '- [ ] A line', to: 'ticked' }), /^Error: Unknown action\.$/);
  assert.throws(() => act({ file: rel, action: 'proposedDrop', line: '- [ ] A line' }), /^Error: Unknown action\.$/);
});

test('a note named Tasks/Proposed tickets.md is written like any other note, and the queue reads it', () => {
  const rel = 'Tasks/Proposed tickets.md';
  write(rel, '# Proposed tickets\n\n- [ ] #ai Plain agent line\n  - repo: app\n  - done when: x\n');
  const before = read(rel);
  const t = task(rel, 'Plain agent line');
  const out = act({ action: 'task', file: rel, line: t.line, to: 'done' });
  assert.deepEqual(changed(before, read(rel)), { added: [out.line], removed: [t.line] });
  act({ action: 'addTask', file: rel, text: 'Another line', owner: 'me' });
  assert.ok(task(rel, 'Another line'));
  write(rel, before);
  assert.equal(scanQueue().filter((x) => x.label === 'Plain agent line').length, 1);
});

// ---- bulk edits -----------------------------------------------------------------

const lineOf = (rel, words) => task(rel, words).line;

test('bulk: one week write over tasks of two notes changes every line', () => {
  const items = [
    { file: INBOX, line: lineOf(INBOX, 'Ask about the context manager') },
    { file: INBOX, line: lineOf(INBOX, 'review the plan') },
    { file: BOARD, line: lineOf(BOARD, 'Medium one') },
    { file: BOARD, line: lineOf(BOARD, 'Fix the label') },
    { file: BOARD, line: lineOf(BOARD, 'Parent task') },
  ];
  const out = act({ action: 'bulk', op: 'week', to: 'next', items });
  assert.equal(out.count, 5);
  for (const [rel, words] of [[INBOX, 'Ask about'], [INBOX, 'review the plan'], [BOARD, 'Medium one'], [BOARD, 'Fix the label'], [BOARD, 'Parent task']]) {
    assert.equal(task(rel, words).week, 'next', words);
  }
  // The #5658 and the #heading= URL stay as written.
  assert.match(read(BOARD), /Fix the label of #5658 see https:\/\/docs\.google\.com\/document\/d\/x\/edit#heading=h\.abc/);
  assert.match(read(INBOX), /#heading=h\.9bw9nw88oj3j and/);
});

test('bulk: one stale line in the second note refuses the whole edit and no file changes', () => {
  const beforeInbox = read(INBOX), beforeBoard = read(BOARD);
  const items = [
    { file: INBOX, line: lineOf(INBOX, 'Ask about the context manager') },
    { file: BOARD, line: '- [ ] #me this line is not in the note' },
  ];
  assert.throws(() => act({ action: 'bulk', op: 'week', to: 'now', items }), (e) => e instanceof Conflict && /this line is not in the note/.test(e.message));
  assert.equal(read(INBOX), beforeInbox);
  assert.equal(read(BOARD), beforeBoard);
});

test('bulk: a line that is twice in a note refuses the whole edit', () => {
  const beforeInbox = read(INBOX), beforeBoard = read(BOARD);
  const items = [{ file: INBOX, line: lineOf(INBOX, 'Ask about the context manager') }, { file: BOARD, line: lineOf(BOARD, 'Same words twice') }];
  assert.throws(() => act({ action: 'bulk', op: 'priority', to: 'high', items }), (e) => e instanceof Conflict && /2 times/.test(e.message));
  assert.equal(read(INBOX), beforeInbox);
  assert.equal(read(BOARD), beforeBoard);
});

test('bulk: the same line twice in the list is refused and nothing is written', () => {
  const before = read(INBOX);
  const line = lineOf(INBOX, 'Ask about the context manager');
  assert.throws(() => act({ action: 'bulk', op: 'week', to: 'now', items: [{ file: INBOX, line }, { file: INBOX, line }] }), Error);
  assert.equal(read(INBOX), before);
});

test('bulk: one note in two spellings is one note: both lines change, and one item in two spellings is twice', (t) => {
  if (!caseless()) return t.skip('this disk tells case apart');
  const before = read(INBOX);
  const a = lineOf(INBOX, 'Ask about the context manager'), b = lineOf(INBOX, 'review the plan');
  assert.throws(() => act({ action: 'bulk', op: 'week', to: 'next', items: [{ file: INBOX, line: a }, { file: 'tasks/inbox.md', line: a }] }), (e) => e instanceof Conflict && /twice in the selection/.test(e.message));
  assert.equal(read(INBOX), before);
  const out = act({ action: 'bulk', op: 'week', to: 'next', items: [{ file: INBOX, line: a }, { file: 'tasks/inbox.md', line: b }] });
  assert.equal(out.count, 2);
  assert.equal(task(INBOX, 'Ask about the context manager').week, 'next');
  assert.equal(task(INBOX, 'review the plan').week, 'next');
});

test('bulk on a disk that tells case apart (Linux): two notes that differ in case each get their own change', (t) => {
  if (caseless()) return t.skip('this disk ignores case');
  const a = lineOf(INBOX, 'Ask about the context manager');
  fs.mkdirSync(path.join(vault, 'tasks'));
  write('tasks/inbox.md', read(INBOX));
  const out = act({ action: 'bulk', op: 'week', to: 'next', items: [{ file: INBOX, line: a }, { file: 'tasks/inbox.md', line: a }] });
  assert.equal(out.count, 2);
  assert.equal(task(INBOX, 'Ask about the context manager').week, 'next');
  assert.equal(task('tasks/inbox.md', 'Ask about the context manager').week, 'next');
});

test('bulk: state to done, doing, cancelled and todo; blocked sub-lines go as in the single write', () => {
  const parent = { file: BOARD, line: lineOf(BOARD, 'Parent task') };
  const child = { file: BOARD, line: lineOf(BOARD, 'Child task one') };
  act({ action: 'bulk', op: 'task', to: 'doing', items: [parent, child] });
  assert.equal(task(BOARD, 'Parent task').state, 'doing');
  assert.equal(task(BOARD, 'Child task one').state, 'doing');
  assert.doesNotMatch(read(BOARD), /blocked: waits for the API|blocked: child reason/);
  const lines = ['Parent task', 'Child task one'].map((w) => ({ file: BOARD, line: lineOf(BOARD, w) }));
  act({ action: 'bulk', op: 'task', to: 'done', items: lines });
  assert.match(read(BOARD), new RegExp(`Parent task with children ✅ ${new Date().toISOString().slice(0, 4)}`));
  assert.equal(task(BOARD, 'Parent task').state, 'done');
});

test('task: every new state removes the blocked: line, except cancelled, which keeps it as the reason the task was dropped', () => {
  write(INBOX, `${read(INBOX)}\n- [ ] #me drop me\n  - blocked: the API is gone\n- [ ] #me start me\n  - blocked: waits\n`);
  const dropped = act({ action: 'task', file: INBOX, line: lineOf(INBOX, 'drop me'), to: 'cancelled' }).line;
  assert.equal(dropped, '- [-] #me drop me');
  assert.deepEqual(task(INBOX, 'drop me').sub, [{ key: 'blocked', value: 'the API is gone' }]);
  act({ action: 'task', file: INBOX, line: lineOf(INBOX, 'start me'), to: 'doing' });
  assert.deepEqual(task(INBOX, 'start me').sub, []);
});

test('bulk: an unknown op, a wrong value, an empty list and too many lines are refused before any file is read', () => {
  const before = read(INBOX);
  const items = [{ file: INBOX, line: lineOf(INBOX, 'Ask about the context manager') }];
  for (const body of [
    { op: 'deleteTask', items }, { op: 'text', items }, { op: 'moveTask', items }, { op: 'bulk', items }, { op: 'block', to: 'x', items },
    { op: 'week', to: 'later', items }, { op: 'priority', to: 'urgent', items }, { op: 'task', to: 'nope', items }, { op: 'owner', to: 'robot', items },
    { op: 'week', to: 'now', items: [] }, { op: 'week', to: 'now' }, { op: 'week', to: 'now', items: Array.from({ length: 201 }, (_, i) => ({ file: INBOX, line: `- [ ] #me ${i}` })) },
    { op: 'week', to: 'now', items: [{ file: INBOX }] },
  ]) assert.throws(() => act({ action: 'bulk', ...body }), Error, JSON.stringify(body).slice(0, 80));
  assert.equal(read(INBOX), before);
});

test('bulk: refused notes stay refused, also in the middle of a list', () => {
  const before = read(INBOX);
  const items = [{ file: INBOX, line: lineOf(INBOX, 'Ask about the context manager') }, { file: 'Tasks/Done.md', line: '- [ ] #me x' }];
  assert.throws(() => act({ action: 'bulk', op: 'week', to: 'now', items }), Error);
  assert.equal(read(INBOX), before);
});

test('bulk: owner to ai is allowed with no repo and no done when; the row then says the agent cannot start', async () => {
  const items = [{ file: INBOX, line: lineOf(INBOX, 'Ask about the context manager') }, { file: INBOX, line: lineOf(INBOX, 'ROTATE_SERVICE_ACCOUNT') }];
  act({ action: 'bulk', op: 'owner', to: 'ai', items });
  const t = task(INBOX, 'Ask about the context manager');
  assert.equal(t.owner, 'ai');
  assert.equal(t.sub.length, 0);
  assert.equal(task(INBOX, 'ROTATE_SERVICE_ACCOUNT').owner, 'ai');
  // A task that has a repo and a done when keeps them.
  act({ action: 'bulk', op: 'owner', to: 'me', items: [{ file: BOARD, line: lineOf(BOARD, 'Medium one') }] });
  assert.equal(task(BOARD, 'Medium one').owner, 'me');
});

test('bulk: owner to me over an agent task keeps its sub-lines; a done task in the list refuses the whole edit', () => {
  const parent = { file: BOARD, line: lineOf(BOARD, 'Fix the label') };
  act({ action: 'bulk', op: 'owner', to: 'me', items: [parent] });
  assert.match(read(BOARD), /- \[ \] #me \[FIX\] Fix the label[^\n]*\n  - repo: app\n  - done when: the label shows/);
  const before = read(INBOX);
  const items = [{ file: INBOX, line: lineOf(INBOX, 'Ask about the context manager') }, { file: INBOX, line: lineOf(INBOX, 'AI career ladder') }];
  assert.throws(() => act({ action: 'bulk', op: 'owner', to: 'me', items }), Error);
  assert.equal(read(INBOX), before);
});

test('bulk: the single owner write still needs a repo and a done when for an agent', () => {
  refused(INBOX, { action: 'owner', to: 'ai', line: lineOf(INBOX, 'Ask about the context manager') });
});

// ---- the ctx part is not read and not rewritten ------------------------------------------

test('owner and week tags are read and written in the head only, never in the `— ctx: …` part', () => {
  const tail = ' — ctx: Bob said #ai bot does it #next week — [source](x)';
  write(INBOX, `# Inbox\n\n- [ ] call Bob${tail}\n- [ ] #me #now call Ann${tail}\n`);
  const bob = task(INBOX, 'call Bob');
  assert.deepEqual([bob.owner, bob.week], [null, null]);
  assert.equal(act({ action: 'owner', file: INBOX, line: bob.line, to: 'me' }).line, `- [ ] #me call Bob${tail}`);
  const ann = task(INBOX, 'call Ann');
  assert.deepEqual([ann.owner, ann.week], ['me', 'now']);
  assert.equal(act({ action: 'week', file: INBOX, line: ann.line, to: 'next' }).line, `- [ ] #me #next call Ann${tail}`);
  const line = `- [ ] #me #next call Ann${tail}`;
  assert.equal(act({ action: 'week', file: INBOX, line, to: 'none' }).line, `- [ ] #me call Ann${tail}`);
  // No tag in the head: the tag goes into the head, the ctx part stays as it was.
  write(INBOX, `# Inbox\n\n- [ ] call Bob${tail}\n`);
  assert.equal(act({ action: 'week', file: INBOX, line: `- [ ] call Bob${tail}`, to: 'now' }).line, `- [ ] call Bob #now${tail}`);
});

test('sub: with two repo: lines the write changes the last one, the one the readers use', () => {
  write(INBOX, '# Inbox\n\n- [ ] #ai two repos\n  - repo: app\n  - repo: other\n  - done when: it works\n');
  let t = task(INBOX, 'two repos');
  assert.equal(taskRepo(t), 'other');
  act({ action: 'sub', file: INBOX, line: t.line, key: 'repo', value: 'app' });
  assert.equal(read(INBOX), '# Inbox\n\n- [ ] #ai two repos\n  - repo: app\n  - repo: app\n  - done when: it works\n');
  t = task(INBOX, 'two repos');
  assert.equal(taskRepo(t), 'app');
});

// ---- the Kind line of a new feature ----------------------------------------------

test('newFeature writes a Kind line and no Stage line', async () => {
  const { actInternal } = await import('../src/write.mjs');
  const out = actInternal({ action: 'newFeature', repo: 'app', title: 'Kind Test' });
  const md = read(out.file);
  assert.match(md, /^\*\*Kind:\*\* feature$/m);
  assert.doesNotMatch(md, /\*\*Stage:\*\*/);
});

test('removing the Stage line of a loose plan note keeps it a feature: the line becomes the Kind line', () => {
  const rel = 'Plans/app/loose.md';
  write(rel, '# Loose\n\n**Stage:** Build\n\n**Now:** x\n');
  act({ action: 'key', file: rel, key: 'Stage', value: '' });
  assert.equal(read(rel), '# Loose\n\n**Kind:** feature\n\n**Now:** x\n');
  write(rel, '# Loose\n\n**Kind:** feature\n**Stage:** Build\n\n**Now:** x\n');
  act({ action: 'key', file: rel, key: 'Stage', value: '' });
  assert.doesNotMatch(read(rel), /Stage/);
  assert.match(read(rel), /\*\*Kind:\*\* feature/);
  write('Plans/app/project.md', '# P\n\n**Stage:** Build\n\n**Now:** x\n');
  act({ action: 'key', file: 'Plans/app/project.md', key: 'Stage', value: '' });
  assert.doesNotMatch(read('Plans/app/project.md'), /Kind|Stage/);
  refused(rel, { action: 'key', key: 'Nope', value: '' });
});

// ---- repository stage pins -------------------------------------------------------

const stages = [
  { id: 'scope', label: 'Outline', done: 'hasTickets', next: ['ship'] },
  { id: 'audit', label: 'Code check', aliases: ['Inspect'], done: 'reviewed' },
  { id: 'ship', label: 'Publish', done: 'delivered' },
  { id: 'soak', label: 'Observe', done: 'monitored', auto: true },
  { id: 'archive', label: 'Complete', done: 'closed', final: true },
];
const workflows = (entries) => fs.writeFileSync(process.env.LYNCEUS_CONFIG_LOCAL, JSON.stringify({ workflows: entries }));
const stage = (value) => ({ action: 'key', key: 'Stage', value });
const pin = (file, value) => act({ file, ...stage(value) });
const unpin = (file) => {
  pin(file, '');
  assert.doesNotMatch(read(file), /^\*\*Stage:\*\*/m);
};

test('Stage: check the computed stage, then the current pin, accepting an alias, a label and a next id', () => {
  workflows({ app: stages });
  const file = 'Plans/app/new.md';
  write(file, '# New\n\n**Kind:** feature\n');
  refused(file, stage('Observe'), /"scope" may not move to "soak"/);
  refused(file, { ...stage('Observe'), key: ['Stage'] }, /cannot be edited/);
  refused(file, stage('ship'), /Code check/);
  write(file, read(file) + '\n## Tasks\n- [x] Ready\n');
  fs.mkdirSync(path.join(vault, 'Plans/app/new/reviews'), { recursive: true });
  write('Plans/app/new/reviews/round-1.md', '# Review\n- [x] Checked\n');
  for (const value of ['iNsPeCt', 'Outline', 'ship']) {
    pin(file, value);
    assert.ok(read(file).includes(`**Stage:** ${value}\n`));
  }
  unpin(file);
});

test('Stage: a fenced example cannot hide the real pin from a move or its removal', () => {
  const example = '# Board\n\n~~~\n## Example\n**Stage:** Done\n~~~\n\n';
  write(BOARD, example + '**Stage:** Build\n');
  pin(BOARD, 'Deliver');
  assert.equal(read(BOARD), example + '**Stage:** Deliver\n');
  pin(BOARD, '');
  assert.equal(read(BOARD), example + '**Kind:** feature\n');
});

test('Stage: a jump, unknown word, stale pin or invalid override leaves the note intact and can always be cleared', () => {
  for (const [current, value, why, entry = stages] of [
    ['Outline', 'Complete', /"scope" may not move to "archive"/],
    ['Outline', 'Inspect later', /Outline, Code check, Publish, Observe, Complete/],
    ['Removed', 'Inspect', /Remove the unknown stage "Removed" first/],
    ['Outline', 'Inspect', /the workflow has no stages/, []],
  ]) {
    workflows({ app: entry, default: stages });
    write(BOARD, `# Board\n\n**Stage:** ${current}\n`);
    refused(BOARD, stage(value), why);
    refused(BOARD, { ...stage(value), auto: true }, why);
    unpin(BOARD);
    assert.match(read(BOARD), /\*\*Kind:\*\* feature/);
  }
});

test('Stage: a cold profile and the reserved name alone allow built-in moves, even on the first write', () => {
  for (const repo of ['cold', 'default']) {
    const file = `Plans/${repo}/work.md`;
    fs.mkdirSync(path.join(vault, 'Plans', repo, 'work', 'issues'), { recursive: true });
    assert.throws(() => pin(file, 'Done'), /"plan" may not move to "done"/);
    assert.equal(fs.existsSync(path.join(vault, file)), false);
    pin(file, 'Tickets');
    assert.match(read(file), /\*\*Stage:\*\* Tickets/);
    unpin(file);
  }
});

test('Stage: other notes and other keys keep working under an invalid override', () => {
  workflows({ app: [] });
  const project = 'Plans/app/project.md';
  write(project, '# Project\n');
  for (const file of [project, INBOX]) {
    pin(file, 'Other');
    assert.match(read(file), /\*\*Stage:\*\* Other/);
  }
  act({ action: 'key', file: BOARD, key: 'Now', value: 'Paused' });
  assert.match(read(BOARD), /\*\*Now:\*\* Paused/);
});

test('Closed checks project backlog evidence under a default workflow', async () => {
  const project = 'Plans/app/project.md', backlog = 'Plans/app/backlog.md';
  write(project, '# Project\n- [x] #me Done\n');
  write(backlog, '- [/] #ai Outstanding\n');
  workflows({ default: [stages[2], stages[4]] });
  const { profileNow } = await import('../src/profile.mjs');
  await profileNow(path.join(config.projectsDir, 'app'));
  const close = { action: 'key', key: 'Closed', value: '2026-12-26' };
  refused(project, close, /Finish the tickets and tasks/);
  write(backlog, '- [-] #ai Outstanding\n');
  refused(project, { ...close, action: ['key'] }, /Unknown action/);
  refused(project, { action: ['close'], tasks: 'keep' }, /Unknown action/);
  act({ file: project, ...close });
  assert.match(read(project), /Closed:\*\* 2026-12-26/);
});

test('Stage: only writeMovedStages records an automatic move to the already current stage', () => {
  const file = 'Plans/app/auto.md';
  fs.mkdirSync(path.join(vault, 'Plans/app/auto/reviews'), { recursive: true });
  write('Plans/app/auto/reviews/round-1.md', '# Review\n- [x] Checked\n');
  const before = '# Board\n\n**Stage:** Observe\n**Monitored:** 2026-12-26 ok\n\n## Tasks\n- [x] Ready\n';
  write(file, before);
  workflows({ app: [], default: stages });
  writeMovedStages();
  assert.equal(read(file), before, 'an invalid override must never advance a pin through the fallback');
  workflows({ app: stages });
  refused(file, stage('Complete'), /"archive" may not move to "archive"/);
  writeMovedStages();
  assert.equal(read(file), before.replace('Observe', 'Complete'));
  unpin(file);
});

// ---- writes added for the MCP tools --------------------------------------------------------------------------------

test('finish: [x], the ✅ date and the result: sub-line in one write; the blocked: line goes; the rest of the note is as it was', () => {
  const t = task(BOARD, 'Medium one');
  act({ action: 'block', file: BOARD, line: t.line, reason: 'waits' });
  const blocked = task(BOARD, 'Medium one');
  const before = read(BOARD);
  const out = act({ action: 'finish', file: BOARD, line: blocked.line, result: '  shipped   in  abc123 ' });
  const after = task(BOARD, 'Medium one');
  assert.equal(out.line, after.line);
  assert.equal(after.state, 'done');
  assert.match(after.line, /^- \[x\] #ai Medium one .*✅ \d{4}-\d{2}-\d{2}$/);
  assert.equal(out.sub, '  - result: shipped in abc123');
  const d = changed(before, read(BOARD));
  assert.deepEqual(d.added.filter((l) => !l.startsWith('- [x]')), ['  - result: shipped in abc123']);
  assert.equal(d.removed.length, 2);
  assert.ok(!read(BOARD).split('\n').includes('  - blocked: waits'));
  assert.equal(after.sub.find((s) => s.key === 'result').value, 'shipped in abc123');
});

test('finish: a task with sub-lines gets the result after its last sub-line; a second result is never written, a done task is refused', () => {
  const t = task(BOARD, 'Fix the label');
  act({ action: 'finish', file: BOARD, line: t.line, result: 'label fixed' });
  const lines = read(BOARD).split('\n');
  const at = lines.findIndex((l) => l.startsWith('- [x] #ai [FIX] Fix the label'));
  assert.deepEqual(lines.slice(at + 1, at + 4), ['  - repo: app', '  - done when: the label shows', '  - result: label fixed']);
  refused(BOARD, { action: 'finish', line: task(BOARD, 'Fix the label').line, result: 'again' });
  refused(BOARD, { action: 'sub', line: task(BOARD, 'Fix the label').line, key: 'result', value: 'x' });
});

test('finish: an empty or long result, a changed line and a refused note write nothing', () => {
  const t = task(BOARD, 'Medium one');
  refused(BOARD, { action: 'finish', line: t.line, result: '  ' });
  refused(BOARD, { action: 'finish', line: t.line, result: 'x'.repeat(501) });
  refused(BOARD, { action: 'finish', line: t.line.replace('Medium', 'Mediumm'), result: 'x' }, Conflict);
  refused(BOARD, { action: 'finish', line: '- [ ] #me Same words twice', result: 'x' }, Conflict);
  refused('Workflow/02 Task format.md', { action: 'finish', line: '- [ ] a', result: 'x' });
});

const ROUND = 'Plans/app/board/reviews/round-1.md';
const putRound = () => { fs.mkdirSync(path.dirname(path.join(vault, ROUND)), { recursive: true }); write(ROUND, roundText); };
const roundText = '# Review round 1 — board\n\n**Round:** 1\n\n## Comments\n\n- [ ] Rename the helper\n- [x] Fixed one\n- [ ] Third comment\n';

test('dropComment: [-] and the blocked: reason in one write; "Open again" (task todo) removes the reason and keeps the rest', () => {
  putRound();
  const t = task(ROUND, 'Rename the helper');
  const out = act({ action: 'dropComment', file: ROUND, line: t.line, reason: ' not   needed here ' });
  assert.equal(out.line, '- [-] Rename the helper');
  assert.equal(read(ROUND), roundText.replace('- [ ] Rename the helper\n', '- [-] Rename the helper\n  - blocked: not needed here\n'));
  const dropped = task(ROUND, 'Rename the helper');
  assert.equal(dropped.state, 'cancelled');
  assert.equal(dropped.blockedWhy, 'not needed here');
  act({ action: 'task', file: ROUND, line: dropped.line, to: 'todo' });
  assert.equal(read(ROUND), roundText);
});

test('dropComment: a fixed or dropped comment, no reason, a note that is no review round, a changed line: nothing is written', () => {
  putRound();
  refused(ROUND, { action: 'dropComment', line: '- [x] Fixed one', reason: 'why' });
  refused(ROUND, { action: 'dropComment', line: '- [ ] Rename the helper', reason: ' ' });
  refused(ROUND, { action: 'dropComment', line: '- [ ] Rename the helper', reason: 'x'.repeat(301) });
  refused(ROUND, { action: 'dropComment', line: '- [ ] Rename the helperr', reason: 'why' }, Conflict);
  refused(BOARD, { action: 'dropComment', line: task(BOARD, 'Medium one').line, reason: 'why' });
  act({ action: 'dropComment', file: ROUND, line: '- [ ] Third comment', reason: 'why' });
  refused(ROUND, { action: 'dropComment', line: '- [-] Third comment', reason: 'again' });
});

test('addTask, status, decision, researchAnswer and sub answer the new raw line', () => {
  const added = act({ action: 'addTask', file: BOARD, text: 'Write the docs', owner: 'me', week: 'now' });
  assert.equal(added.file, BOARD);
  assert.equal(added.line, '- [ ] #me #now Write the docs');
  assert.ok(read(BOARD).split('\n').includes(added.line));
  const nested = act({ action: 'addTask', file: BOARD, text: 'Agent job', owner: 'ai', key: 'DEV', doneWhen: 'it runs', repo: 'app' });
  assert.equal(nested.line, '- [ ] #ai [DEV] Agent job');
  const first = 'Plans/app/board/issues/01-first.md';
  assert.deepEqual(act({ action: 'status', file: first, status: 'needs-human', expect: 'ready-for-agent' }), { line: '**Status:** needs-human' });
  assert.match(read(first), /\n\*\*Status:\*\* needs-human\n/);
  const decided = act({ action: 'decision', file: BOARD, text: 'Use SQLite', why: 'built in' });
  assert.match(decided.line, /^- \d{4}-\d{2}-\d{2} Use SQLite — why: built in$/);
  assert.equal(decided.block, decided.line);
  assert.ok(read(BOARD).split('\n').includes(decided.line));
  write('Plans/app/nodec.md', '# No decisions\n');
  assert.equal(act({ action: 'decision', file: 'Plans/app/nodec.md', text: 'First' }).block, `## Decisions\n\n${read('Plans/app/nodec.md').split('\n').find((l) => l.startsWith('- '))}`);
  write(first, read(first).replace('- question: Which API?\n- question: Which API?', '- question: Which API?'));
  const answered = act({ action: 'researchAnswer', file: first, question: 'Which API?', answer: 'REST' });
  assert.equal(answered.line, '  - answer: REST');
  const t = task(BOARD, 'Medium one');
  assert.deepEqual(act({ action: 'sub', file: BOARD, line: t.line, key: 'context', value: 'see x' }), { line: t.line, sub: '  - context: see x' });
  assert.deepEqual(act({ action: 'sub', file: BOARD, line: t.line, key: 'context', value: '' }), { line: t.line, sub: null });
});

// ---- plugin notes ----------------------------------------------------------------

const PLUGIN_NOTE = 'Tasks/plugins/stub.md';
const PLUGIN_TASK = '- [ ] First task #me ^stub-1';
const putPluginNote = () => {
  fs.mkdirSync(path.join(vault, 'Tasks/plugins'), { recursive: true });
  write(PLUGIN_NOTE, ['# Stub plugin', '', PLUGIN_TASK, '- [x] Second task ✅ 2026-12-01 ^stub-2', ''].join('\n'));
};
const lockFile = path.join(scratch, 'data', 'plugins', 'stub.lock');
const lockRun = (pid) => { fs.mkdirSync(path.dirname(lockFile), { recursive: true }); fs.writeFileSync(lockFile, JSON.stringify({ pid, startedAt: Date.now(), limitMs: 60_000 })); };

test('done on a line that ends in a block id puts ✅ before the id; not done removes it', () => {
  putPluginNote();
  const done = act({ action: 'task', file: PLUGIN_NOTE, line: PLUGIN_TASK, to: 'done' });
  assert.equal(done.line, `- [x] First task #me ✅ ${today()} ^stub-1`);
  assert.ok(read(PLUGIN_NOTE).split('\n').includes(done.line));
  assert.equal(act({ action: 'task', file: PLUGIN_NOTE, line: done.line, to: 'todo' }).line, PLUGIN_TASK);
  // A done line has its ✅ before the id already: it is moved, not doubled.
  const again = act({ action: 'task', file: PLUGIN_NOTE, line: PLUGIN_TASK, to: 'done' }).line;
  assert.equal(act({ action: 'task', file: PLUGIN_NOTE, line: again, to: 'doing' }).line, '- [/] First task #me ^stub-1');
});

test('a plugin note takes only the task write: every other action is refused and writes nothing', () => {
  putPluginNote();
  const line = PLUGIN_TASK;
  // One body per action of `actNames()`; a new action needs a case here (or is refused for a plugin note by `edit`).
  const bodies = {
    finish: { line, result: 'x' }, block: { line, reason: 'x' }, week: { line, to: 'now' }, due: { line, to: '2026-12-20' },
    text: { line, text: 'other words' }, taskKey: { line, to: 'DEV' }, owner: { line, to: 'ai', repo: 'none', doneWhen: 'x' },
    sub: { line, key: 'context', value: 'x' }, deleteTask: { line }, moveTask: { line, to: 'Tasks/Inbox.md' },
    bulk: { op: 'week', to: 'now', items: [{ file: PLUGIN_NOTE, line }] }, close: { tasks: 'keep', items: [], tickets: [] },
    priority: { line, to: 'high' }, research: { line, to: 'first' },
    researchAnswer: { line, question: 'q', answer: 'a' }, answer: { line: '- [x] Second task ✅ 2026-12-01 ^stub-2', answer: 'a' },
    addTask: { text: 'new task', owner: 'me' }, decision: { text: 'x' }, key: { key: 'Now', value: 'x' }, status: { status: 'done', expect: '' },
  };
  const skip = new Set(['task', 'round', 'dropComment']);
  for (const name of actNames()) if (!skip.has(name)) assert.ok(bodies[name], `no case for the action ${name}`);
  const before = read(PLUGIN_NOTE);
  for (const [action, body] of Object.entries(bodies)) {
    assert.throws(() => act({ action, file: PLUGIN_NOTE, ...body }), /only changes the state box of a task/, action);
    assert.equal(read(PLUGIN_NOTE), before, action);
  }
  // A task moved from another note into a plugin note is refused too (the queue skip list says it first), and the other note keeps its line.
  const inbox = read(INBOX), mine = tasks(INBOX).find((t) => !t.done);
  assert.throws(() => act({ action: 'moveTask', file: INBOX, line: mine.line, to: PLUGIN_NOTE }), /Tasks\/plugins\/stub\.md/);
  assert.equal(read(INBOX), inbox);
  assert.equal(read(PLUGIN_NOTE), before);
  // The review-comment drop has its own check first, and still writes nothing.
  assert.throws(() => act({ action: 'dropComment', file: PLUGIN_NOTE, line, reason: 'x' }));
  assert.equal(read(PLUGIN_NOTE), before);
  // The state box works, also in bulk.
  act({ action: 'task', file: PLUGIN_NOTE, line, to: 'doing' });
  assert.match(read(PLUGIN_NOTE), /^- \[\/\] First task #me \^stub-1$/m);
  act({ action: 'bulk', op: 'task', to: 'todo', items: [{ file: PLUGIN_NOTE, line: '- [/] First task #me ^stub-1' }] });
  assert.equal(read(PLUGIN_NOTE), before);
});

test('a write to a plugin note while its run goes is refused and writes nothing; a lock of a dead pid does not count', () => {
  putPluginNote();
  const before = read(PLUGIN_NOTE);
  lockRun(process.pid);
  assert.throws(() => act({ action: 'task', file: PLUGIN_NOTE, line: PLUGIN_TASK, to: 'done' }), /The Stub plugin run is writing this note\. Try again when it ends\./);
  assert.throws(() => act({ action: 'week', file: PLUGIN_NOTE, line: PLUGIN_TASK, to: 'now' }), /The Stub plugin run is writing this note/);
  assert.throws(() => act({ action: 'bulk', op: 'task', to: 'done', items: [{ file: PLUGIN_NOTE, line: PLUGIN_TASK }] }), /run is writing this note/);
  assert.equal(read(PLUGIN_NOTE), before);
  // Other notes stay writable during the run.
  act({ action: 'task', file: INBOX, line: tasks(INBOX).find((t) => !t.done).line, to: 'doing' });
  fs.rmSync(lockFile);
  const dead = spawnSync(process.execPath, ['-e', '0']);
  lockRun(dead.pid);
  act({ action: 'task', file: PLUGIN_NOTE, line: PLUGIN_TASK, to: 'doing' });
  assert.match(read(PLUGIN_NOTE), /^- \[\/\] First task/m);
});

test('ticketKey: a task line with a key of the set pattern is read as a key; the key write takes it and refuses the rest', () => {
  const was = config.ticketKey;
  config.ticketKey = '[a-z]+_\\d{3}';
  try {
    assert.equal(leadingKey('#me [proj_123] do it'), 'proj_123');
    assert.equal(leadingKey('#me [ABC-123] do it'), null, 'the default shape is not a key now');
    write(INBOX, `${read(INBOX)}\n- [ ] #me [proj_123] custom keyed\n- [ ] #me [ABC-123] default shaped\n- [ ] #me plain custom\n`);
    const keyed = task(INBOX, 'custom keyed');
    assert.deepEqual([keyed.lead, keyed.key, keyed.label], ['proj_123', 'proj_123', 'custom keyed']);
    const shaped = task(INBOX, 'default shaped');
    assert.deepEqual([shaped.lead, shaped.key, shaped.label], [null, null, '[ABC-123] default shaped']);
    const plain = task(INBOX, 'plain custom');
    const line = act({ action: 'taskKey', file: INBOX, line: plain.line, to: 'abc_999' }).line;
    assert.equal(line, '- [ ] #me [abc_999] plain custom');
    assert.equal(act({ action: 'taskKey', file: INBOX, line, to: 'DEV' }).line, '- [ ] #me [DEV] plain custom');
    // A key that does not match is refused, the message gives the example of the settings, and nothing is written.
    const before = read(INBOX);
    assert.throws(() => act({ action: 'taskKey', file: INBOX, line: '- [ ] #me [DEV] plain custom', to: 'ABC-123' }), /ticket like ABC-123\./);
    assert.equal(read(INBOX), before);
    // The words may not hold a key of the set pattern.
    assert.throws(() => act({ action: 'words', file: INBOX, line: '- [ ] #me [DEV] plain custom', text: '[proj_123] other' }));
    // addTask takes a key of the pattern too.
    act({ action: 'addTask', file: BOARD, text: 'added keyed', owner: 'me', key: 'proj_456' });
    assert.equal(task(BOARD, 'added keyed').line, '- [ ] #me [proj_456] added keyed');
    assert.throws(() => act({ action: 'addTask', file: BOARD, text: 'bad key', owner: 'me', key: 'ABC-1234' }), /ticket like ABC-123\./);
  } finally { config.ticketKey = was; }
});

test('recording a feature recheck needs evidence and cannot roll back a newer result', () => {
  const body = { action: 'key', file: BOARD, key: 'Rechecked' };
  const value = '2026-01-01T11:00:00.000Z pass npm test';
  act({ ...body, value });
  assert.ok(read(BOARD).includes('**Rechecked:** ' + value));
  for (const bad of ['', 'pass', '2025-01-01T10:00:00.000Z pass older']) refused(BOARD, { ...body, value: bad });
});

test('newFeature distinguishes a same-named external worktree from the requested repository', async () => {
  const { actInternal } = await import('../src/write.mjs');
  const external = path.join(scratch, 'worktrees', 'other', 'app');
  const local = path.join(config.projectsDir, 'app-other');
  write(BOARD, read(BOARD) + `\n## Worktrees\n- app: ${external} — branch other\n- svc: ${local} — branch svc\n`);
  const create = repo => actInternal({ action: 'newFeature', repo, title: 'Folder identity' });
  assert.throws(() => create('app-other'), /worktree folder/);
  assert.equal(create('app').file, 'Plans/app/folder-identity.md');
});

test('a selected spec prevents a stale Stage or Closed edit from creating a sibling home', () => {
  workflows({ app: [] });
  const file = 'Plans/app/old.md';
  fs.mkdirSync(path.join(vault, 'Plans/app/old'));
  write('Plans/app/old/spec.md', '# Old\n');
  for (const body of [stage('Plan'), stage(''), { action: 'close', tasks: 'keep' },
    { action: 'key', key: 'Closed', value: '' }]) {
    assert.throws(() => act({ file, ...body }), Conflict);
    assert.equal(fs.existsSync(path.join(vault, file)), false);
  }
  refused('Plans/app/old/spec.md', stage('Plan'), /no stages/);
});

test('Stage history survives clearing, setting and auto-advancing Stage', () => {
  const file = 'Plans/app/history.md';
  const head = '# History\n\n**Kind:** feature\n**Stage history:** Plan\n';
  write(file, head + '**Stage**: Lost\n');
  unpin(file);
  assert.equal(read(file), head);
  pin(file, 'Tickets');
  assert.ok(read(file).startsWith(head));
  write(file, head + '**Stage:** Monitor\n**Monitored:** 2026-12-26 ok\n');
  writeMovedStages();
  assert.equal(read(file), head + '**Stage:** Done\n**Monitored:** 2026-12-26 ok\n');
});

test('CRLF header edits replace and clear exact fields alongside Stage history', () => {
  const file = 'Plans/app/windows.md';
  const head = '# Windows\r\n\r\n**Kind:** feature\r\n**Stage history:** Earlier\r\n';
  const tail = '**Now:** Draft\r\n\r\n## Tasks\r\n';
  write(file, head + '**Stage:** Plan\r\n' + tail);
  pin(file, 'Tickets');
  assert.equal(read(file), head + '**Stage:** Tickets\r\n' + tail);
  unpin(file);
  assert.equal(read(file), head + tail);
  act({ action: 'key', file, key: 'Now', value: 'Ready' });
  assert.equal(read(file), head + tail.replace('Draft', 'Ready'));
  pin(file, 'Tickets');
  assert.equal(read(file), head + '**Now:** Ready\r\n\r\n**Stage:** Tickets\r\n\r\n## Tasks\r\n');
  write(file, head + '**Stage:** Monitor\r\n**Monitored:** 2026-12-26 ok\r\n');
  writeMovedStages();
  assert.equal(read(file), head + '**Stage:** Done\r\n**Monitored:** 2026-12-26 ok\r\n');
  write(file, '# Old\r\n**Stage:** Plan\r\n');
  unpin(file);
  assert.equal(read(file), '# Old\r\n**Kind:** feature\r\n');
});

test('loose feature: first round saves beside the untouched note, stale saves fail', async () => {
  const folder = 'Plans/app/solo';
  const original = '# Solo\n**Kind:** feature\n\n- [x] #ai Check\n';
  write(folder + '.md', original);
  const request = { action: 'round', folder, expect: 1, comments: ['Fix output'] };
  act(request);
  assert.throws(() => act(request), Conflict);
  assert.equal(read(folder + '.md'), original);
  assert.match(read(folder + '/reviews/round-1.md'), /Fix output/);
  const { scanVault } = await import('../src/vault.mjs');
  assert.equal(scanVault().features.filter(f => f.key === 'app/solo').length, 1);
  assert.throws(() => act({ ...request, expect: 2, clean: true, comments: [] }), /open comments/);
});

test('manual clean review is explicit, repeatable and cannot mask a reopened comment', async () => {
  const { scanVault, prStepOf } = await import('../src/vault.mjs');
  const folder = 'Plans/app/checked';
  write(folder + '.md', '# Checked\n**Kind:** feature\n\n- [x] #ai Work\n');
  fs.mkdirSync(path.join(vault, folder));
  const get = () => scanVault().features.find(f => f.key === 'app/checked');
  const empty = { action: 'round', folder, expect: 1, comments: [] };
  assert.throws(() => act(empty), /at least one/);
  assert.throws(() => act({ ...empty, clean: 'true' }));
  assert.throws(() => act({ ...empty, clean: true, comments: ['do something'] }));
  act({ ...empty, clean: true });
  assert.equal(get().rounds[0].status, 'clean');
  assert.ok(prStepOf(get()).clean);
  act({ ...empty, clean: true, expect: 2 });
  assert.throws(() => act({ ...empty, clean: true }), Conflict);
  write(folder + '/reviews/round-1.md', '# Review\n- [ ] Reopened\n');
  assert.equal(prStepOf(get()).clean, false);
});

test('round cannot follow a link, create an arbitrary folder or turn a plain doc into a feature', () => {
  const folder = 'Plans/app/linked';
  write(folder + '.md', '# Plain\n');
  const save = target => act({ action: 'round', folder: target, comments: ['One'], expect: 1 });
  for (const target of [folder, 'Plans/app/missing', '../outside', 'Workflow']) assert.throws(() => save(target));
  write(folder + '.md', '# Feature\n**Kind:** feature\n');
  fs.mkdirSync(path.join(vault, folder));
  const out = fs.mkdtempSync(path.join(scratch, 'outside-'));
  fs.symlinkSync(out, path.join(vault, folder, 'reviews'));
  assert.throws(() => save(folder));
  assert.deepEqual(fs.readdirSync(out), []);
});

test('a placeholder, a fenced example and unfinished tasks never approve a review', async () => {
  const { scanVault, prStepOf } = await import('../src/vault.mjs');
  const folder = 'Plans/app/unfinished';
  write(folder + '.md', '# Example\n**Kind:** feature\n\n- [ ] #ai Work\n');
  assert.throws(() => act({ action: 'round', folder, expect: 1, clean: true }), /Finish/);
  assert.equal(fs.existsSync(path.join(vault, folder)), false);
  fs.mkdirSync(path.join(vault, folder, 'reviews'), { recursive: true });
  for (const body of ['# Review\n', '', '~~~\n**Review:** No findings\n~~~\n']) {
    write(folder + '/reviews/round-1.md', body);
    const f = scanVault().features.find(f => f.key === 'app/unfinished');
    assert.equal(f.rounds[0].status, 'open');
    assert.equal(prStepOf(f).clean, false);
  }
});
