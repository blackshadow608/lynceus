import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The watchers of src/events.mjs need recursive watching: a log or a note in a sub-folder that did not exist when the
// server started must still raise a change. macOS has it natively; Linux has it in Node 20 and newer. In process, with
// scratch folders for the Claude logs, the Codex logs (dated folders) and the vault.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-events-')));
const sessions = path.join(root, 'sessions');
const codex = path.join(root, 'codex', 'sessions');
const vault = path.join(root, 'vault');
for (const d of [sessions, codex, vault]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, {
  HOME: root, LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: sessions,
  LYNCEUS_CODEX_SESSIONS: codex, LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex', 'archived_sessions'), LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'),
});
const { listen, onNotesChanged } = await import('../src/events.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

// Resolves when the in-process listener is called (one burst is 600 ms), or fails after the limit.
function changeAfter(work, ms = 5000) {
  return new Promise((resolve, reject) => {
    const stop = listen(() => { clearTimeout(timer); stop(); resolve(); });
    const timer = setTimeout(() => { stop(); reject(new Error('no change event')); }, ms);
    work();
  });
}

test('a Claude log in a new sub-folder raises a change', async () => {
  await changeAfter(() => {
    fs.mkdirSync(path.join(sessions, '-proj-one', 'deep'), { recursive: true });
    setTimeout(() => fs.writeFileSync(path.join(sessions, '-proj-one', 'deep', 'a.jsonl'), '{}\n'), 200);
  });
  await changeAfter(() => fs.appendFileSync(path.join(sessions, '-proj-one', 'deep', 'a.jsonl'), '{}\n'));
});

test('a Codex log in a new dated folder raises a change', async () => {
  await changeAfter(() => {
    fs.mkdirSync(path.join(codex, '2026', '12', '09'), { recursive: true });
    setTimeout(() => fs.writeFileSync(path.join(codex, '2026', '12', '09', 'rollout-x.jsonl'), '{}\n'), 200);
  });
});

test('a note in a new vault sub-folder runs the follower of the notes', async () => {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the follower did not run')), 8000);
    onNotesChanged(() => { clearTimeout(timer); resolve(); });
    fs.mkdirSync(path.join(vault, 'Plans', 'app', 'feat'), { recursive: true });
    setTimeout(() => fs.writeFileSync(path.join(vault, 'Plans', 'app', 'feat', 'note.md'), '# n\n'), 200);
  });
});
