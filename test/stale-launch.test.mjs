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
  CODEX_HOME: root,
  LYNCEUS_VAULT: vault, LYNCEUS_PROJECTS: projects, LYNCEUS_DATA: path.join(root, 'data'),
  LYNCEUS_CONFIG_LOCAL: path.join(root, 'none.json'), LYNCEUS_PLUGINS: path.join(root, 'no-plugins'),
  LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
  LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: state, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_USAGE_DIR: path.join(root, 'usage'),
  LYNCEUS_CODEX: path.resolve('test/stub-codex.mjs'), LYNCEUS_CODEX_SESSIONS: codexLogs,
  LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'archive'),
});
const { startSession, taskStart, READING_REF } = await import('../src/model.mjs');
const { featureWithSteps } = await import('../src/steps.mjs');
await import('../src/mcp-tools.mjs');
const { doStep } = await import('../src/mcp-act.mjs');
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

test('a trust refusal during the final queue writer refresh prevents the Codex turn', async (t) => {
  write(line);
  const config = path.join(root, 'config.toml');
  t.after(() => fs.unlinkSync(config));
  const trust = value => fs.writeFileSync(config, `[projects."${cwd}"]\ntrust_level = "${value}"\n`);
  trust('trusted');
  await assert.rejects(startSession(opts('codex'), {
    fromQueue: true,
    checkWriters: async (id) => {
      assert.match(id, /^codex:/);
      trust('untrusted');
    },
  }), /Codex folder trust .*not set to trusted/);
  noWork();
});

test('a changing config cannot keep the queue retrying or bypass the final task check', async () => {
  const config = path.join(root, 'config.toml');
  for (const editTask of [false, true]) {
    write(line);
    let checks = 0;
    await assert.rejects(startSession(opts('codex'), {
      fromQueue: true,
      checkWriters: async () => {
        if (++checks === 1) fs.writeFileSync(config, '# changed during writer refresh\n');
        else if (editTask) write(changed);
        else fs.unlinkSync(config);
      },
    }), editTask ? Conflict : /trust keeps changing/);
    assert.equal(checks, 2);
    noWork();
  }
  fs.unlinkSync(config);
});

const requirements = `${line}\n  - repo: app\n  - done when: verified\n  - model: sonnet\n  - effort: medium`;
const boardForm = async () => {
  const form = await taskStart(file, line);
  return {
    ...opts('claude', form.item.phase === 'research' ? null : { file, line }),
    kind: 'task',
    item: `${form.item.phase === 'research' ? 'Research: ' : ''}${form.item.label}`,
    taskContext: JSON.parse(JSON.stringify(form.taskContext)),
  };
};

test('Tasks page form snapshots reject stale sub-lines and research context for both providers', async () => {
  for (const original of [requirements, `${requirements}\n  - research: first`]) {
    write(original);
    const form = await boardForm();
    assert.equal(form.taskContext.line, line);
    assert.equal(form.claim === null, original.includes('research: first'));
    for (const updated of [
      `${original}\n  - blocked: waiting for review`, original.replace('repo: app', 'repo: other'),
      original.replace('done when: verified', 'done when: changed'), original.replace(line, changed),
      original.includes('research: first') ? original.replace('research: first', 'research: done') : `${original}\n  - research: first`,
    ]) {
      for (const provider of ['claude', 'codex']) {
        write(updated);
        const before = read();
        await assert.rejects(startSession({ ...form, provider }), Conflict);
        assert.equal(read(), before);
        noWork();
      }
    }
  }
});

test('a task form from an older tab must be reopened before starting', async () => {
  write(`${requirements}\n  - research: first`);
  await assert.rejects(startSession({ ...opts('claude', null), kind: 'task' }), Conflict);
  noWork();
});

test('feature panel and MCP use the same task snapshot and refuse changes before dispatch', async () => {
  const key = 'app/launch';
  const home = 'Plans/app/launch.md';
  const featureNote = path.join(vault, home);
  fs.mkdirSync(path.dirname(featureNote), { recursive: true });
  const put = (task) => fs.writeFileSync(featureNote, `# Launch\n\n**Stage:** Build\n\n## Tasks\n\n${task}\n`);
  for (const original of [requirements, `${requirements}\n  - research: first`]) {
    put(original);
    const form = featureWithSteps(key, { visit: false }).steps.find((s) => s.kind === 'task');
    assert.ok(form.offered);
    assert.equal(form.taskContext.file, home);
    assert.equal(form.claim === null, original.includes('research: first'));
    for (const update of [
      `${original}\n  - blocked: waits`, original.replace('repo: app', 'repo: other'),
      original.replace('done when: verified', 'done when: changed'), original.replace(line, changed),
    ]) {
      put(update);
      await assert.rejects(startSession({ ...form, key, cwd, taskContext: JSON.parse(JSON.stringify(form.taskContext)) }), Conflict);
      noWork();

      put(original);
      // The step has been read when the MCP call awaits its model pick. Edit during that wait.
      const pending = doStep({ key, step: 'start_item', item: form.id });
      put(update);
      await assert.rejects(pending, /changed|no longer open/);
      assert.ok(fs.readFileSync(featureNote, 'utf8').endsWith(`${update}\n`));
      noWork();
    }
  }
});

test('research task context is rechecked at Codex thread setup even without a claim', async () => {
  write(`${requirements}\n  - research: first`);
  const form = await boardForm();
  const update = `${requirements}\n  - research: first\n  - blocked: wait`;
  await assert.rejects(startSession({ ...form, provider: 'codex' }, { onThread: () => write(update) }), Conflict);
  assert.equal(read(), `${update}\n`);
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

test('fresh research starts for both providers and leaves the task available for its build', async () => {
  const original = `${requirements}\n  - research: first`;
  write(original);
  const form = await boardForm();
  for (const provider of ['claude', 'codex']) {
    const started = await startSession({ ...form, provider, item: `Research: ${provider} work` });
    try {
      assert.ok(allRuns()[started.sessionId]);
      assert.equal(read(), `${original}\n`);
    } finally { if (provider === 'codex') await codexStop({ id: started.sessionId, turnId: started.turnId }); }
  }
});

test('a fresh build form claims the task without discarding its completion criteria', async () => {
  write(requirements);
  const form = await boardForm();
  const started = await startSession({ ...form, provider: 'claude', item: 'Fresh build' });
  assert.ok(allRuns()[started.sessionId]);
  assert.equal(read(), `${requirements.replace('[ ]', '[/]')}\n`);
});

test('launch selects only registered providers and checks queue permission even for previews', async () => {
  const preview = provider => ({ provider, cwd, prompt: 'preview', dryRun: true });
  for (const provider of ['constructor', 'other', '__proto__'])
    await assert.rejects(startSession(preview(provider)), /No agent "[^"]+" is registered\. Choose one of: claude, codex\./);
  const claude = await startSession(preview(undefined), { fromQueue: true });
  assert.equal(claude.command, 'claude');
  assert.deepEqual(claude.args.slice(-2), ['--', 'preview']);
  // Codex keeps the queue too: it has the same full lifecycle (screen, reply, stop) as Claude.
  const codexFromQueue = await startSession(preview('codex'), { fromQueue: true });
  assert.deepEqual(codexFromQueue.args, ['--', 'preview']);
  assert.equal(codexFromQueue.command, 'codex');
  const codex = await startSession(preview('codex'));
  assert.deepEqual(codex.args, ['--', 'preview']);
  assert.equal(codex.command, 'codex');
});
