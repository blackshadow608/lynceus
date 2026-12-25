import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-claim-')));
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const cwd = path.join(projects, 'app');
const codexLogs = path.join(root, 'codex');
const state = path.join(root, 'claude.json');
const file = 'Tasks/Work.md';
const note = path.join(vault, file);
const line = '- [ ] #ai Original work';
const changed = '- [ ] #ai Revised work';
for (const dir of [cwd, path.dirname(note), codexLogs, path.join(root, 'sessions')]) fs.mkdirSync(dir, { recursive: true });
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_PROJECTS: projects, LYNCEUS_DATA: path.join(root, 'data'),
  LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'), LYNCEUS_PLUGINS: path.join(root, 'no-plugins'),
  LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
  LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: state, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_CODEX: path.resolve('test/stub-codex.mjs'), LYNCEUS_CODEX_SESSIONS: codexLogs,
  LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'archive'),
});
const { startSession, READING_REF } = await import('../src/model.mjs');
const { allRuns } = await import('../src/store.mjs');
const { Conflict, validateTaskClaim } = await import('../src/write.mjs');
const { codexStop } = await import('../src/codex-runtime.mjs');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const write = (text) => fs.writeFileSync(note, text + '\n');
const read = () => fs.readFileSync(note, 'utf8');
const opts = (provider, claim = { file, line }) => ({ provider, claim, key: 'queue', item: 'Original work', cwd, prompt: '[stub:slow]' });
const noWork = () => {
  assert.deepEqual(allRuns(), {});
  if (fs.existsSync(state)) assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), []);
  assert.deepEqual(fs.readdirSync(codexLogs), []);
};

test('both providers refuse stale, duplicate, fenced, missing and invalid claim lines without an edit or launch', async () => {
  const cases = [
    [changed, { file, line }],
    [`${line}\n${line}`, { file, line }],
    [`\`\`\`md\n${line}\n\`\`\``, { file, line }],
    ['A heading', { file, line: 'A heading' }],
    [line, { file, line: '' }],
    [line, { file: 'Tasks/Missing.md', line }],
    [line, { file: 'Workflow/Rules.md', line }],
    [line.replace('[ ]', '[x]'), { file, line: line.replace('[ ]', '[x]') }],
  ];
  for (const provider of ['claude', 'codex']) {
    for (const [text, claim] of cases) {
      write(text);
      const before = read();
      await assert.rejects(startSession(opts(provider, claim)), Conflict);
      assert.equal(read(), before);
      noWork();
    }
  }
});

test('validation and dry-run preview are read-only, including task sub-lines', async () => {
  write(`${line}\n  - done when: verified`);
  const stamp = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(note, stamp, stamp);
  const before = read();
  validateTaskClaim({ file, line });
  for (const provider of ['claude', 'codex']) {
    assert.equal((await startSession({ ...opts(provider), dryRun: true })).dryRun, true);
  }
  assert.equal(read(), before);
  assert.equal(fs.statSync(note).mtimeMs, stamp.getTime());
  noWork();
});

test('an edit during Claude profile setup or Codex model lookup prevents dispatch', async () => {
  for (const options of [
    { ...opts('claude'), prompt: READING_REF },
    { ...opts('codex'), model: 'gpt-6.2-sol' },
  ]) {
    write(line);
    const pending = startSession(options);
    write(changed);
    await assert.rejects(pending, Conflict);
    assert.equal(read(), changed + '\n');
    noWork();
  }
});

test('an edit during Codex thread setup prevents its turn and removes the provisional run', async () => {
  write(line);
  await assert.rejects(startSession(opts('codex'), { onThread: () => write(changed) }), Conflict);
  assert.equal(read(), changed + '\n');
  noWork();
});

test('successful starts still claim tasks and preserve an agent edit made after dispatch', async () => {
  write(line);
  const claimed = await startSession(opts('claude'));
  assert.ok(allRuns()[claimed.sessionId]);
  assert.equal(read(), line.replace('[ ]', '[/]') + '\n');

  write(line);
  const done = line.replace('[ ]', '[x]');
  const started = await startSession({ ...opts('codex'), item: 'Codex work' }, { onTurn: () => write(done) });
  try {
    assert.equal(allRuns()[started.sessionId].turn_id, started.turnId);
    assert.equal(read(), done + '\n');
  } finally { await codexStop({ id: started.sessionId, turnId: started.turnId }); }
});
