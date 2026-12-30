import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The note picker of the new-task form: which notes it offers, and the type-to-filter.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-pick-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
process.env.LYNCEUS_VAULT = vault;
process.env.LYNCEUS_DATA = path.join(root, 'data');
process.env.LYNCEUS_PROJECTS = path.join(root, 'projects');
process.env.LYNCEUS_TODAY = '2026-12-03';
const { taskBoard } = await import('../src/taskboard.mjs');
const { matchNotes } = await import('../public/notepick.js');

const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
put('Tasks/Inbox.md', '# Inbox\n\n- [ ] #me inbox task\n');
put('Plans/app/project.md', '# App project\n\n## Tasks\n\n- [ ] #me project task\n');
put('Plans/app/tix/plan.md', '# Tix feature\n\n**Stage:** Build\n\n## Tasks\n\n- [ ] #me tix task\n');
put('Plans/app/quiet.md', '# Quiet feature\n\n**Stage:** Build\n\n## Tasks\n');
put('Plans/app/old/plan.md', '# Old feature\n\n**Stage:** Build\n**Closed:** 2026-11-20\n\n## Tasks\n\n- [ ] #me old task\n');
put('Plans/app/old/deploy.md', '# Deploy\n\n- [ ] #ai deploy step\n');
put('Plans/app/closed/plan.md', '# Closed feature\n\n**Stage:** Build\n**Closed:** 2026-11-20\n\n## Tasks\n');
put('Plans/app/shipped/plan.md', '# Shipped feature\n\n**Stage:** Done\n');
put('Work/app/me-fix-gzip.md', '# Work on me-fix-gzip\n\nNo tasks yet.\n');
put('Cloud bill for Sam.md', '# Cloud bill\n\n- [ ] #me check the bill\n');
put('Ideas/No owner here.md', '# Ideas\n\n- [ ] a line with no owner\n');
put('Tasks/Backlog.md', '- [ ] #me generated line\n');
put('Workflow/Rules.md', '- [ ] #me rules line\n');

const board = taskBoard();
const files = board.notes.map((n) => n.file);

test('the picker offers the Inbox first, open feature and project home notes, work notes, and notes with an owner task', () => {
  assert.equal(board.notes[0].file, 'Tasks/Inbox.md');
  for (const f of ['Plans/app/project.md', 'Plans/app/tix/plan.md', 'Plans/app/quiet.md', 'Work/app/me-fix-gzip.md', 'Cloud bill for Sam.md']) assert.ok(files.includes(f), f);
});

test('the picker leaves out every note of a closed or finished feature (also one with tasks), notes with no owner task, and notes the tool does not write', () => {
  for (const f of ['Plans/app/old/plan.md', 'Plans/app/old/deploy.md', 'Plans/app/closed/plan.md', 'Plans/app/shipped/plan.md', 'Ideas/No owner here.md', 'Tasks/Backlog.md', 'Workflow/Rules.md']) assert.ok(!files.includes(f), f);
  assert.equal(new Set(files).size, files.length);
});

test('each choice says what it is', () => {
  const kind = Object.fromEntries(board.notes.map((n) => [n.file, n.kind]));
  assert.equal(kind['Tasks/Inbox.md'], 'inbox');
  assert.equal(kind['Plans/app/project.md'], 'project');
  assert.equal(kind['Plans/app/quiet.md'], 'feature');
  assert.equal(kind['Work/app/me-fix-gzip.md'], 'work');
  assert.equal(kind['Cloud bill for Sam.md'], 'note');
});

test('typing part of a topic note name finds it', () => {
  assert.deepEqual(matchNotes(board.notes, 'cloud').map((n) => n.file), ['Cloud bill for Sam.md']);
  assert.deepEqual(matchNotes(board.notes, 'BILL sam').map((n) => n.file), ['Cloud bill for Sam.md']);
  assert.deepEqual(matchNotes(board.notes, 'gzip').map((n) => n.file), ['Work/app/me-fix-gzip.md']);
  assert.deepEqual(matchNotes(board.notes, 'nothing like this'), []);
  assert.equal(matchNotes(board.notes, '  ').length, board.notes.length);
});

test('a group carries the note its "+ Add" writes to', () => {
  const g = Object.fromEntries(board.groups.map((x) => [x.key, x]));
  assert.equal(g['app/tix'].home, 'Plans/app/tix/plan.md');
  assert.equal(g.app.home, 'Plans/app/project.md');
  assert.equal(board.groups.find((x) => x.kind === 'personal').home, null);
});
