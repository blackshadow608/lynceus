import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// "Check with AI": the lists the server sends, the checks of the answer, and the call through the stub Claude.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-wording-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
const state = path.join(root, 'state.json');
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: path.join(root, 'projects'),
  LYNCEUS_TODAY: '2026-12-03', LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: state,
});
for (const r of ['app', 'tool']) fs.mkdirSync(path.join(root, 'projects', r), { recursive: true });
const { itemList, noteList, aimOf, checkAnswer, checkWithAi, promptOf, cleanTries } = await import('../src/wording.mjs');
const { pendingCalls } = await import('../src/claude.mjs');
const { scanVault, scanTaskLines } = await import('../src/vault.mjs');

const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
put('Tasks/Inbox.md', `# Inbox

- [ ] #me #now rotate the service key ⏫
- [ ] untagged inbox line
- [x] #me done ten days ago ✅ 2026-11-23
- [x] #me done forty days ago ✅ 2026-10-24
- [-] #me cancelled one
`);
put('Plans/app/project.md', `# App — project

**Goal:** One app that does the thing.

## Tasks

- [ ] #ai [DEV] build the export page
  - repo: app
  - done when: the page loads
`);
put('Plans/app/board/spec.md', `# Board

## Problem

Nobody sees the board.

**Stage:** Build
`);
put('Plans/app/board/issues/01-first.md', '# 01 — First ticket\n\n**Status:** ready-for-agent\n');
put('Plans/app/board/issues/02-done.md', '# 02 — Done ticket\n\n**Status:** done\n');
// A generated note is a list a script owns: its lines are no items.
put('Tasks/generated/mirror.md', '- [ ] #me a mirrored line\n');

const lists = () => {
  const lines = scanTaskLines(), v = scanVault();
  return { lines, vault: v, items: itemList({ lines, vault: v, today: '2026-12-03' }) };
};

test('the item list: open tasks, open tickets, tasks done in the last 30 days; numbered from 1', () => {
  const { items } = lists();
  const texts = items.map((i) => `${i.n}. ${i.text} — ${i.where}`);
  assert.deepEqual(texts, [
    '1. build the export page — Plans/app/project.md (open task)',
    '2. rotate the service key — Tasks/Inbox.md (open task)',
    '3. untagged inbox line — Tasks/Inbox.md (open task)',
    '4. 01 First ticket — Plans/app/board/issues/01-first.md (ticket)',
    '5. done ten days ago — Tasks/Inbox.md (done 2026-11-23)',
  ]);
});

test('the note list has the title and the Problem / Goal line of each note', () => {
  const lines = scanTaskLines(), v = scanVault();
  const notes = noteList({ lines, vault: v });
  const by = Object.fromEntries(notes.map((n) => [n.file, n]));
  assert.equal(notes[0].file, 'Tasks/Inbox.md');
  assert.equal(by['Plans/app/project.md'].aim, 'Goal: One app that does the thing.');
  assert.equal(by['Plans/app/board/spec.md'].aim, 'Problem: Nobody sees the board.');
  assert.equal(by['Plans/app/board/spec.md'].title, 'Board');
  assert.equal(aimOf('# x\n\nno aim here'), '');
});

const sent = { owner: 'ai', mode: 'task', notes: [{ file: 'Tasks/Inbox.md', label: 'Inbox' }, { file: 'Plans/app/project.md', label: 'App (project)' }], repos: ['app', 'tool'], items: [{ n: 1, text: 'one', where: 'x' }, { n: 2, text: 'two', where: 'y' }] };

test('checkAnswer uses a note, repo and numbers from the lists', () => {
  const out = checkAnswer({ line: '[DEV] Build the export page', doneWhen: 'the page loads', note: 'Plans/app/project.md', repo: 'app', why: 'it is app work', similar: [{ n: 2, why: 'same page' }, { n: 2, why: 'twice' }] }, sent);
  assert.equal(out.line, 'Build the export page');
  assert.equal(out.doneWhen, 'the page loads');
  assert.deepEqual(out.note, { file: 'Plans/app/project.md', label: 'App (project)' });
  assert.equal(out.repo, 'app');
  assert.deepEqual(out.similar.map((s) => [s.n, s.text, s.why]), [[2, 'two', 'same page']]);
  assert.deepEqual(out.errors, {});
});

test('checkAnswer: an unknown note, repo or number is an error and is not used', () => {
  const out = checkAnswer({ line: 'Do it', doneWhen: '', note: 'Plans/nowhere.md', repo: 'nope', why: 'w', similar: [{ n: 1, why: 'ok' }, { n: 9, why: 'bad' }] }, sent);
  assert.equal(out.note, null);
  assert.equal(out.repo, null);
  assert.deepEqual(out.similar.map((s) => s.n), [1]);
  assert.match(out.errors.note, /Plans\/nowhere\.md/);
  assert.match(out.errors.repo, /nope/);
  assert.match(out.errors.similar, /number 9,/);
});

test('checkAnswer: a line with a marker is an error; doneWhen only for an agent task; words mode uses only the line', () => {
  assert.match(checkAnswer({ line: 'Do it #now', similar: [] }, sent).errors.line, /marker/);
  assert.equal(checkAnswer({ line: 'Do it', doneWhen: 'x', similar: [] }, { ...sent, owner: 'me' }).doneWhen, null);
  const w = checkAnswer({ line: 'Do it', doneWhen: '', note: 'Plans/nowhere.md', repo: 'nope', similar: [{ n: 9 }] }, { owner: 'me', mode: 'words' });
  assert.deepEqual([w.line, w.note, w.repo, w.similar, w.errors], ['Do it', null, null, [], {}]);
});

test('promptOf sends every earlier answer with my note; words mode sends no lists', () => {
  const tries = cleanTries([{ answer: { line: 'First words', note: 'Tasks/Inbox.md', repo: 'app', similar: ['one — x'] }, note: 'shorter' }]);
  const p = promptOf({ words: 'w', owner: 'me', mode: 'task', notes: sent.notes, repos: sent.repos, items: sent.items, tries });
  assert.match(p, /^Answer 1: line: First words$/m);
  assert.match(p, /^ {2}My note: shorter$/m);
  assert.match(p, /^1\. one — x$/m);
  const w = promptOf({ words: 'w', owner: 'me', mode: 'words', notes: sent.notes, items: sent.items });
  assert.doesNotMatch(w, /Notes|Items/);
});

test('checkWithAi through the stub: an answer, a second try with my note, unknown values, and a failure', async () => {
  const first = await checkWithAi({ text: '#me rotate the service key now', owner: 'ai', mode: 'task' });
  assert.equal(first.line, 'Do this: rotate the service key now');
  assert.match(first.doneWhen, /stub/);
  assert.equal(first.repo, 'app');
  assert.ok(first.note);
  assert.ok(first.similar.some((s) => s.text === 'rotate the service key'));
  assert.deepEqual(first.errors, {});
  assert.doesNotMatch(fs.readFileSync(`${state}.check.txt`, 'utf8'), /#me/);
  assert.match(fs.readFileSync(`${state}.check.txt`, 'utf8'), /^\d+\. 01 First ticket — Plans\/app\/board\/issues\/01-first\.md \(ticket\)$/m);

  const tries = [{ answer: { ...first, note: first.note.file, similar: first.similar.map((s) => `${s.text} — ${s.where}`) }, note: 'name the key' }];
  const second = await checkWithAi({ text: 'rotate the service key now', owner: 'ai', mode: 'task', tries });
  const prompt = fs.readFileSync(`${state}.check.txt`, 'utf8');
  assert.match(prompt, /^Answer 1: line: Do this: rotate the service key now$/m);
  assert.match(prompt, /^ {2}My note: name the key$/m);
  assert.equal(second.line, 'Do this: rotate the service key now (name the key)');

  const bad = await checkWithAi({ text: 'bogus task', owner: 'me', mode: 'task' });
  assert.equal(bad.note, null);
  assert.equal(bad.repo, null);
  assert.deepEqual(bad.similar, []);
  assert.ok(bad.errors.note && bad.errors.repo && bad.errors.similar);

  const words = await checkWithAi({ text: 'fix the board', owner: 'me', mode: 'words' });
  assert.equal(words.line, 'Do this: fix the board');
  assert.doesNotMatch(fs.readFileSync(`${state}.check.txt`, 'utf8'), /Items that already exist/);

  await assert.rejects(checkWithAi({ text: '  ', owner: 'me' }), /Write the task first/);
  process.env.STUB_WORDING_FAIL = '1';
  const p = checkWithAi({ text: 'x y', owner: 'me' });
  assert.equal(pendingCalls(), 1);
  await assert.rejects(p, /stub: the check failed/);
  assert.equal(pendingCalls(), 0);
  delete process.env.STUB_WORDING_FAIL;
});
