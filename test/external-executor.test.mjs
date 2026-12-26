import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A third executor, registered in the settings and launched from the same path as Claude and Codex: the setting's
// own validation, the launch, the task claim, duplicate and stale protection, provider identity, the capability
// refusals, a failed launch and a finished one. Nothing real is started: the "agent" is the example executor of
// `examples/executors/example-executor`, which writes a session file and answers for its status, and the Claude and
// Codex binaries are the repo's stubs. No port is opened. Contract: docs/executors.md.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-external-')));
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const cwd = path.join(projects, 'app');
const home = path.join(root, 'example-home');
const localConfig = path.join(root, 'config.local.json');
const file = 'Tasks/Work.md';
const note = path.join(vault, file);
const line = '- [ ] #ai Original work';
const changed = '- [ ] #ai Revised work';
const EXAMPLE = path.resolve('examples/executors/example-executor/example-executor.mjs');

for (const dir of [cwd, path.dirname(note), path.join(root, 'sessions'), path.join(root, 'codex')]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(localConfig, JSON.stringify({
  executors: [
    {
      id: 'example', label: 'Example agent', command: EXAMPLE,
      args: ['start', '--folder', '{cwd}', '--name', '{name}', '--prompt', '{prompt}'],
      statusArgs: ['status', '--session', '{sessionId}'],
      modelArgs: ['--model', '{model}'], models: ['small', 'large'],
    },
    // A second one with no status command and no model list: its session can never be observed, so it holds its
    // item, and a start that names a model is refused.
    { id: 'plainexec', command: EXAMPLE, args: ['start', '--folder', '{cwd}', '--prompt', '{prompt}'] },
    // Not registered: the reasons are checked below, and the server prints one line per problem at start.
    { id: 'example', command: EXAMPLE, args: ['{prompt}'] },
    { id: 'Codex-2', command: EXAMPLE, args: ['{prompt}'] },
  ],
}));
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_PROJECTS: projects, LYNCEUS_DATA: path.join(root, 'data'),
  LYNCEUS_CONFIG_LOCAL: localConfig, LYNCEUS_PLUGINS: path.join(root, 'no-plugins'),
  LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
  LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: path.join(root, 'claude.json'),
  LYNCEUS_SESSIONS: path.join(root, 'sessions'), LYNCEUS_USAGE_DIR: path.join(root, 'usage'),
  LYNCEUS_CODEX: path.resolve('test/stub-codex.mjs'), LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex'),
  LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'archive'),
  EXAMPLE_EXECUTOR_HOME: home,
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { readExecutors, executorProblem, readLaunchOutput, buildArgs, externalExecutors } = await import('../src/external.mjs');
const { providerChoices, executorFor, queueRestriction, screenFor, replyFor, stopFor } = await import('../src/executors.mjs');
const { startSession, session: sessionPage } = await import('../src/model.mjs');
const { allRuns, getRun } = await import('../src/store.mjs');
const { agentByPrefix, agentOf, liveOf } = await import('../src/live.mjs');
const { Conflict } = await import('../src/write.mjs');
const { sessionIdentity } = await import('../src/session-id.mjs');

const write = (text) => fs.writeFileSync(note, text + '\n');
const read = () => fs.readFileSync(note, 'utf8');
const sessions = () => fs.existsSync(home) ? fs.readdirSync(home) : [];
const saved = (id) => JSON.parse(fs.readFileSync(path.join(home, `${sessionIdentity(id).nativeId}.json`), 'utf8'));
const opts = (over = {}) => ({ provider: 'example', key: 'ext', cwd, prompt: 'Do the work', ...over });

// ---- the setting ---------------------------------------------------------------

test('the settings list registers good entries only, and says why each other one is left out', () => {
  const { list, problems } = externalExecutors();
  assert.deepEqual(list.map((x) => x.id), ['example', 'plainexec']);
  assert.deepEqual(problems, [
    'executor "example": the id "example" is already used by another executor',
    'executor #4: "Codex-2" is not an id: 2 to 24 lower-case letters, digits and "-", starting with a letter',
  ]);
  assert.equal(list[0].label, 'Example agent');
  assert.equal(list[1].label, 'plainexec', 'no label falls back to the id');
  assert.equal(list[0].timeoutMs, 60_000);
});

test('one entry is refused for each rule of the contract, and nothing but the entry is read', () => {
  const ok = { id: 'good', command: '/bin/agent', args: ['--prompt', '{prompt}'] };
  const why = (over, taken = []) => executorProblem({ ...ok, ...over }, taken).why;
  assert.equal(executorProblem(ok).executor.command, '/bin/agent');
  assert.equal(why({ id: undefined }), 'an executor needs an "id"');
  assert.equal(why({ id: 'claude' }), 'the id "claude" is the name of a built-in agent');
  assert.equal(why({ id: 'codex' }), 'the id "codex" is the name of a built-in agent');
  assert.equal(why({}, ['good']), 'the id "good" is already used by another executor');
  assert.match(why({ id: 'a' }), /^"a" is not an id/);
  assert.match(why({ nickname: 'x' }), /^unknown field: nickname/);
  assert.match(why({ command: undefined }), /needs a "command"/);
  assert.match(why({ command: '/bin/agent; rm -rf /' }), /^the "command" is one program/);
  assert.match(why({ command: '/bin/$(whoami)' }), /^the "command" is one program/);
  assert.equal(why({ args: [] }), '"args" must be a list of strings');
  assert.equal(why({ args: ['--prompt', 7] }), '"args" must be a list of strings');
  assert.match(why({ args: ['--go'] }), /must pass the prompt/);
  assert.match(why({ args: ['--prompt', '{prompt}', '--model', '{model}'] }), /^args uses \{model\}, which belongs in modelArgs/);
  assert.match(why({ args: ['--prompt', '{prompt}', '--x', '{promt}'] }), /^args uses \{promt\}, which belongs to no argument list/);
  assert.match(why({ statusArgs: ['status'] }), /must name the session/);
  assert.match(why({ statusArgs: ['status', '{item}'] }), /^statusArgs uses \{item\}/);
  assert.match(why({ models: ['a'] }), /^"models" needs "modelArgs"/);
  assert.match(why({ efforts: ['a'] }), /^"efforts" needs "effortArgs"/);
  assert.match(why({ timeoutMs: 10 }), /^"timeoutMs" must be a number/);
  assert.deepEqual(readExecutors('two').problems, ['the "executors" setting must be a list']);
  assert.deepEqual(readExecutors(undefined), { list: [], problems: [] });
  // A path with a space is a path, not a command line: the arguments are a list and no shell ever sees them.
  assert.equal(executorProblem({ ...ok, command: '/Applications/My Agent/agent' }).executor.command, '/Applications/My Agent/agent');
});

test('reading the list of agents starts no command', () => {
  const choices = providerChoices();
  assert.deepEqual(choices.map((c) => c.id), ['claude', 'codex', 'example', 'plainexec']);
  assert.deepEqual(choices.map((c) => c.label), ['Claude Code', 'Codex', 'Example agent', 'plainexec']);
  assert.deepEqual(choices[2].models, ['small', 'large']);
  assert.deepEqual(choices[0].models, [], 'Claude keeps its own run settings, not an executor list');
  assert.equal(choices[2].command, EXAMPLE);
  assert.equal(choices[0].command, null);
  assert.equal(sessions().length, 0, 'the example executor has not run');
  assert.equal(fs.existsSync(home), false, 'it did not even make its home folder');
});

test('the argument lists are filled, and an absent model or effort drops its own arguments', () => {
  const x = { args: ['start', '--folder', '{cwd}', '--prompt', '{prompt}', '--tag', '{key}/{item}'], modelArgs: ['--model', '{model}'], effortArgs: ['-c', 'effort={effort}'] };
  assert.deepEqual(buildArgs(x, { cwd: '/w', prompt: 'hi', key: 'k', item: 'i' }),
    ['start', '--folder', '/w', '--prompt', 'hi', '--tag', 'k/i']);
  assert.deepEqual(buildArgs(x, { cwd: '/w', prompt: 'hi', model: 'small', effort: 'low' }).slice(-4),
    ['--model', 'small', '-c', 'effort=low']);
});

test('the launch answer is read from the last JSON line, and a bad one is named', () => {
  assert.deepEqual(readLaunchOutput('noise\n{"sessionId":"a-1"}\n'), { sessionId: 'a-1', state: 'running' });
  assert.deepEqual(readLaunchOutput('{"sessionId":"a-1","state":"finished"}'), { sessionId: 'a-1', state: 'finished' });
  assert.deepEqual(readLaunchOutput('{"sessionId":"a-1","state":"who knows"}'), { sessionId: 'a-1', state: 'running' });
  assert.match(readLaunchOutput('started fine').why, /printed no JSON line/);
  assert.match(readLaunchOutput('{"ok":true}').why, /has no "sessionId"/);
  assert.match(readLaunchOutput('{"sessionId":"a:1"}').why, /must be letters, digits/);
  assert.match(readLaunchOutput('').why, /printed no JSON line/);
});

// ---- the launch ------------------------------------------------------------------

test('a dry run previews the real command line and starts nothing', async () => {
  write(line);
  const preview = await startSession(opts({ dryRun: true, name: 'a name' }));
  assert.equal(preview.dryRun, true);
  assert.equal(preview.command, EXAMPLE);
  assert.deepEqual(preview.args, ['start', '--folder', cwd, '--name', 'a name', '--prompt', 'Do the work']);
  assert.equal(preview.cwd, cwd);
  assert.equal(sessions().length, 0);
  assert.deepEqual(allRuns(), {});
  assert.equal(read(), line + '\n');
});

test('a start saves a run under the provider\'s own id, claims the task and sends the prompt through no shell', async () => {
  write(line);
  // Characters a shell would act on: the executor must write them back exactly as they were sent.
  const prompt = 'Fix $(touch /tmp/lynceus-should-not-exist) and `id`; "quoted" \'single\'\nsecond line';
  const started = await startSession(opts({ item: 'Original work', claim: { file, line }, prompt, model: 'small', name: 'Work: Original work' }));
  assert.equal(sessionIdentity(started.sessionId).provider, 'example');
  assert.match(started.sessionId, /^example:ex-[0-9a-f-]+$/);
  assert.equal(started.provider, 'example');
  assert.equal(started.state, 'running');

  const run = getRun(started.sessionId);
  assert.equal(run.provider, 'example');
  assert.equal(run.item, 'Original work');
  assert.equal(run.feature_key, 'ext');
  assert.equal(run.cwd, cwd);
  assert.equal(run.status, 'running');
  assert.equal(run.model, 'small');

  const page = await sessionPage(started.sessionId);
  assert.equal(page.external, true);
  assert.equal(page.pendingLog, false);
  assert.equal(page.provider, 'example');
  assert.equal(page.run.prompt, prompt);
  assert.equal(page.canStop, false);
  assert.equal(page.canReply, false);
  const session = saved(started.sessionId);
  assert.equal(session.prompt, prompt, 'the prompt arrives character for character');
  assert.equal(session.folder, cwd);
  assert.equal(session.name, 'Work: Original work');
  assert.equal(session.model, 'small');
  assert.equal(fs.existsSync('/tmp/lynceus-should-not-exist'), false, 'nothing was interpolated by a shell');
  assert.equal(read(), line.replace('[ ]', '[/]') + '\n', 'the task line is claimed after the launch');
});

test('a started session is this provider\'s own: it is never looked up in Claude\'s list', async () => {
  const id = Object.keys(allRuns())[0];
  assert.equal(agentByPrefix(id), 'unknown', 'unobserved, not "no agent holds it"');
  assert.equal(agentOf(id), 'unknown');
  assert.deepEqual(liveOf(id), { agent: 'unknown', kind: 'external', canStop: false, canReply: false });
  // The Claude stub was never asked to start anything, and a session id it does not know stays unknown here.
  assert.equal(agentByPrefix('example:ex-not-a-session'), null);
  assert.equal(agentByPrefix('ghost:anything'), null);
});

test('a second start for the same item is refused while the session is unobserved', async () => {
  write(line.replace('[ ]', '[/]'));
  const before = sessions().length;
  await assert.rejects(startSession(opts({ item: 'Original work' })), /has an unknown outcome/);
  assert.equal(sessions().length, before, 'the command did not run again');
});

test('the status command frees the item once the executor says the work is over', async () => {
  const id = Object.keys(allRuns()).find((k) => allRuns()[k].item === 'Original work');
  const { execFileSync } = await import('node:child_process');
  execFileSync(EXAMPLE, ['finish', '--session', sessionIdentity(id).nativeId], { env: process.env });
  const second = await startSession(opts({ item: 'Original work' }));
  assert.notEqual(second.sessionId, id);
  assert.equal(getRun(id).status, 'finished', 'the first run is remembered as over');
  assert.equal(agentOf(id), 'stopped');
});

test('an executor that reports a finished session at the start holds nothing', async () => {
  const { externalExecutors: list } = await import('../src/external.mjs');
  const x = list().list.find((e) => e.id === 'example');
  const { startExternal } = await import('../src/external.mjs');
  const start = startExternal({ ...x, args: [...x.args, '--finish'] });
  const done = await start({ key: 'ext', item: 'Finished at once', dir: cwd, text: 'quick', name: 'n', validateTask: () => {} });
  assert.equal(done.state, 'finished');
  assert.equal(getRun(done.sessionId).status, 'finished');
  assert.equal(agentOf(done.sessionId), 'stopped');
  // Nothing holds the item, so the next start goes through.
  const again = await startSession(opts({ item: 'Finished at once' }));
  assert.notEqual(again.sessionId, done.sessionId);
});

test('an executor with no status command holds its item, and takes no model or effort', async () => {
  const first = await startSession(opts({ provider: 'plainexec', item: 'Plain work' }));
  assert.match(first.sessionId, /^plainexec:/);
  await assert.rejects(startSession(opts({ provider: 'plainexec', item: 'Plain work' })), /has an unknown outcome/);
  await assert.rejects(startSession(opts({ provider: 'plainexec', item: 'Other', model: 'small' })), /plainexec takes no model setting/);
  await assert.rejects(startSession(opts({ provider: 'plainexec', item: 'Other', effort: 'low' })), /plainexec takes no effort setting/);
  await assert.rejects(startSession(opts({ item: 'Other', model: 'huge' })), /Choose a model of Example agent: small, large\./);
  await assert.rejects(startSession(opts({ item: 'Other', effort: 'low' })), /Example agent takes no effort setting/);
});

// ---- failure ---------------------------------------------------------------------

test('a failed launch saves no run and leaves the task line alone', async () => {
  write(line);
  const before = { runs: Object.keys(allRuns()).length, note: read() };
  process.env.EXAMPLE_EXECUTOR_FAIL = '1';
  try {
    await assert.rejects(startSession(opts({ item: 'Failing work', claim: { file, line } })),
      /Example agent did not start the session: the example executor was told to fail/);
  } finally { delete process.env.EXAMPLE_EXECUTOR_FAIL; }
  assert.equal(Object.keys(allRuns()).length, before.runs);
  assert.equal(read(), before.note, 'the task line was not claimed');
});

test('a launch that answers without a session id saves no run and says a session may be running', async () => {
  write(line);
  process.env.EXAMPLE_EXECUTOR_NO_ID = '1';
  try {
    await assert.rejects(startSession(opts({ item: 'Silent work', claim: { file, line } })),
      /Example agent started, but it printed no JSON line with a "sessionId"\. A session may be running/);
  } finally { delete process.env.EXAMPLE_EXECUTOR_NO_ID; }
  assert.equal(Object.values(allRuns()).some((r) => r.item === 'Silent work'), false);
  assert.equal(read(), line + '\n');
});

test('a missing command is named as not installed, with nothing started', async () => {
  const { startExternal } = await import('../src/external.mjs');
  const start = startExternal({ id: 'gone', label: 'Gone', command: path.join(root, 'no-such-agent'), args: ['{prompt}'], timeoutMs: 5000 });
  await assert.rejects(start({ key: 'ext', item: 'x', dir: cwd, text: 'hi', validateTask: () => {} }),
    /Gone is not installed: the command ".*no-such-agent" was not found\./);
});

// ---- stale protection, identity and capabilities ----------------------------------

test('a task line that changed since the form was drawn stops the launch before the command runs', async () => {
  for (const text of [changed, `${line}\n${line}`, `\`\`\`md\n${line}\n\`\`\``]) {
    write(text);
    const before = sessions().length;
    await assert.rejects(startSession(opts({ item: 'Stale work', claim: { file, line } })), Conflict);
    assert.equal(read(), text + '\n');
    assert.equal(sessions().length, before, 'the command never ran');
  }
});

test('an external session has no screen, no answer and no stop, and no call falls through to Claude', async () => {
  const id = 'example:ex-1';
  await assert.rejects(screenFor({ id }), { message: 'This session\'s provider ("example") does not support a screen.' });
  await assert.rejects(replyFor({ id, keys: ['1'] }), { message: 'This session\'s provider ("example") does not support a reply.' });
  await assert.rejects(stopFor({ id }), { message: 'This session\'s provider ("example") does not support stop.' });
});

test('the queue never takes an external ticket, Claude and Codex keep it, and an unregistered agent is refused by name', () => {
  assert.deepEqual(queueRestriction('example'), { manualStart: true, why: 'Start this Example agent ticket from its ticket panel' });
  assert.equal(queueRestriction('claude'), null, 'Claude keeps the queue');
  assert.equal(queueRestriction('codex'), null, 'Codex keeps the queue: it has a full lifecycle (screen, reply, stop)');
  for (const bad of ['ghost', 'constructor', '__proto__'])
    assert.throws(() => executorFor(bad), { message: `No agent "${bad}" is registered. Choose one of: claude, codex, example, plainexec.` });
  assert.throws(() => executorFor('example', true), { message: 'Start this Example agent ticket from its ticket panel.' });
});

test('Claude and Codex still launch their own way with an executor registered', async () => {
  write(line);
  const claude = await startSession({ key: 'ext', cwd, prompt: 'preview', dryRun: true });
  assert.equal(claude.command, 'claude');
  assert.deepEqual(claude.args.slice(-2), ['--', 'preview']);
  const codex = await startSession({ key: 'ext', cwd, prompt: 'preview', provider: 'codex', dryRun: true });
  assert.equal(codex.command, 'codex');
  assert.deepEqual(codex.args, ['--', 'preview']);
});
