import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// `reply()` of src/reply.mjs against the stub `claude` (`agents`, `logs`, a fake `attach` in a pty): the question check by
// `screen` and by `fingerprint`; a refused check sends no key. The key press itself goes through src/pty-keys.py.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-reply-'));
const stub = path.resolve('test/stub-claude.mjs');
Object.assign(process.env, {
  LYNCEUS_VAULT: path.join(root, 'vault'), LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_CLAUDE: stub, STUB_STATE: path.join(root, 'state.json'), STUB_FAIL: '1',
});
for (const d of ['vault', 'projects', 'sessions']) fs.mkdirSync(path.join(root, d), { recursive: true });
// The sessions exist before reply.mjs is imported: its list polling rewrites the stub state file, and a start that races it is lost.
const start = (name) => execFileSync(process.execPath, [stub, '--bg', '--name', name, '--', 'x'], { cwd: root, env: process.env, encoding: 'utf8' }).trim().split(' · ')[1];
const ask = start('reply ask');
const work = start('reply other');
const { reply, fingerprint, screenOf } = await import('../src/reply.mjs');
const { liveLookup } = await import('../src/live.mjs');

// The stub lists a session as idle after 2.5 s: then the first one is "blocked" (it waits), the second is done.
before(() => new Promise((r) => setTimeout(r, 3000)));

const QUESTION = '  Which file?\n  ❯ 1. a.mjs\n    2. b.mjs\n    3. Type something.\n';

test('fingerprint is exported: the question and the choices count, a ticking footer does not', () => {
  const a = fingerprint(`${QUESTION}\n  cost $0.10`);
  assert.equal(a, fingerprint(`${QUESTION}\n  cost $0.35 · 12% context`));
  assert.notEqual(a, fingerprint(QUESTION.replace('b.mjs', 'c.mjs')));
  assert.notEqual(a, fingerprint(QUESTION.replace('Which file?', 'Which folder?')));
  assert.deepEqual(JSON.parse(a), ['Which file?', [{ key: '1', label: 'a.mjs' }, { key: '2', label: 'b.mjs' }, { key: '3', label: 'Type something.' }]]);
});

test('reply refuses a fingerprint that is not the one of the screen it reads, and sends no key', async () => {
  const { screen } = await screenOf({ id: ask });
  await assert.rejects(reply({ id: ask, keys: ['1'], fingerprint: fingerprint(QUESTION) }), { message: 'The question changed. Look at the new screen first.' });
  await assert.rejects(reply({ id: ask, keys: ['1'], fingerprint: '' }), { message: 'The question changed. Look at the new screen first.' });
  // The screen argument is checked as before.
  await assert.rejects(reply({ id: ask, keys: ['1'], screen: QUESTION }), { message: 'The question changed. Look at the new screen first.' });
  assert.ok(fingerprint(screen) !== fingerprint(QUESTION));
});

test('reply still refuses a session that does not wait, with or without a fingerprint', async () => {
  const gone = { message: 'The agent does not wait for you any more.' };
  await assert.rejects(reply({ id: work, keys: ['1'], fingerprint: 'x' }), gone);
  await assert.rejects(reply({ id: work, keys: ['1'] }), gone);
});

test('reply sends the keys through the pty helper and ends the attach while the session draws a spinner', async () => {
  const keys = `${process.env.STUB_STATE}.keys`;
  fs.rmSync(keys, { force: true });
  const { screen } = await screenOf({ id: ask });
  const t0 = Date.now();
  const out = await reply({ id: ask, keys: ['2'], fingerprint: fingerprint(screen) });
  // The attach draws after the key and blocks once nobody reads: before the fix the helper hung until its 45 s limit.
  assert.ok(Date.now() - t0 < 15_000, `took ${Date.now() - t0} ms`);
  assert.equal(out.sent, true);
  assert.equal(fs.readFileSync(keys, 'utf8'), '2');
  const left = execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(`attach ${ask}`));
  assert.deepEqual(left, []);
});

test('screenOf with one read of the list (liveLookup) gives the same screen; the lookup keeps its own copy of the list', async () => {
  const lookup = await liveLookup();
  assert.equal(lookup(ask).agent, 'waiting');
  assert.equal(lookup('no-such-session'), null);
  const [a, b] = await Promise.all([screenOf({ id: ask }, { lookup }), screenOf({ id: ask })]);
  assert.equal(a.screen, b.screen);
  assert.match(fingerprint(a.screen), /Which file should the stub change\?/);
  await assert.rejects(screenOf({ id: 'no-such-session' }, { lookup }), { message: 'No agent holds this session now.' });
});
