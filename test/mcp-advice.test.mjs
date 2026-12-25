import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The words the supervise tools say about a paused queue run (`pauseAdvice`, and the `Next:` hint of `changes`). Pure: the
// runs are hand-made, as `runSummary` returns them. A scratch vault, so nothing reads the real one.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-mcp-advice-'));
for (const d of ['vault', 'projects', 'sessions', 'usage']) fs.mkdirSync(path.join(root, d), { recursive: true });
Object.assign(process.env, {
  LYNCEUS_VAULT: path.join(root, 'vault'), LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: path.join(root, 'projects'),
  LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_USAGE_DIR: path.join(root, 'usage'), LYNCEUS_TODAY: '2026-12-09',
});
// mcp-tools and mcp-supervise import each other: the entry is mcp-tools, as in the server.
await import('../src/mcp-tools.mjs');
const { pauseAdvice, changes } = await import('../src/mcp-supervise.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const KEY = 'app/feat';
const run = (over = {}) => ({ scope: KEY, status: 'running', left: 2, reason: null, waiting: null, current: null, ...over });
const paused = (over = {}) => run({ status: 'paused', reason: 'The check of app fails.', ...over });
const snap = (r) => ({ key: KEY, stage: 'build', closed: false, runs: r ? { [KEY]: r } : {}, queued: [], agents: {}, items: {}, at: Date.now() });

test('a pause with a current item: resume skips it, and the advice names the way to keep it', () => {
  const a = pauseAdvice(KEY, paused({ current: { label: 'Ticket 02', mergeable: [] } }));
  assert.match(a, /^queue_op \{"key":"app\/feat","op":"resume","scope":"app\/feat"\} skips "Ticket 02" \("Skip it and continue" on the page\)\./);
  assert.match(a, /finish and commit the item and tick it done/);
  assert.match(a, /or ask the user$/);
  assert.doesNotMatch(a, /fix the cause, then/);
});

test('a pause on an item that is done in the notes: commit what it left, then resume; a done item loses nothing', () => {
  const a = pauseAdvice(KEY, paused({ current: { label: 'Ticket 02', done: true, mergeable: [] } }));
  assert.match(a, /^"Ticket 02" is done in the notes, so a skip loses nothing: commit what it left, then queue_op \{"key":"app\/feat","op":"resume","scope":"app\/feat"\}/);
  assert.doesNotMatch(a, /tick it done/);
});

test('a pause with no current item: fix the cause, then resume', () => {
  assert.equal(pauseAdvice(KEY, paused()), 'fix the cause, then queue_op {"key":"app/feat","op":"resume","scope":"app/feat"} ("Continue")');
});

test('the Next hint of a change says the same for a run that paused', () => {
  const withItem = changes(snap(run()), snap(paused({ current: { label: 'Ticket 02', mergeable: [] } })));
  assert.match(withItem.lines[0], /^The queue app\/feat paused on "Ticket 02": The check of app fails\./);
  assert.match(withItem.hint, /skips "Ticket 02".*or ask the user\. "next \{"key":"app\/feat"\}" shows the pause\.$/);
  const none = changes(snap(run()), snap(paused()));
  assert.match(none.hint, /^fix the cause, then queue_op \{"key":"app\/feat","op":"resume","scope":"app\/feat"\} \("Continue"\)\. "next/);
});

test('a usage pause whose limit has reset: resume is offered again', () => {
  assert.equal(pauseAdvice(KEY, paused({ usagePause: true })), 'the usage limit that paused the run has reset: queue_op {"key":"app/feat","op":"resume","scope":"app/feat"} ("Continue")');
});

test('the Next hint of a pause that names a branch says to ask the user before the merge', () => {
  const now = snap(paused({ current: { label: 'Ticket 02', mergeable: [{ branch: 'stub-1', into: 'me-feat' }] } }));
  const { hint } = changes(snap(run()), now);
  assert.match(hint, /^ask the user first .*, then queue_op \{"key":"app\/feat","op":"merge","scope":"app\/feat","branch":"stub-1"\} merges the branch the pause names; else /);
  assert.ok(hint.indexOf('ask the user first') < hint.indexOf('op":"merge"'));
});

test('a failed check calls for a retry even when the ticket is done', () => {
  const advice = pauseAdvice(KEY, paused({ pauseKind: 'check_failed', current: { label: 'Ticket', done: true } }));
  assert.match(advice, /Retry checks and continue/);
  assert.doesNotMatch(advice, /skip/i);
});
