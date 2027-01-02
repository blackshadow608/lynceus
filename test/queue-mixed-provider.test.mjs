import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The mixed queue: one run routes a ticket to its own `**Provider:**` (Claude or Codex), keeps the note's model
// and effort, and handles a failed start, a Stop and a restart the same way for either provider. Nothing real is
// started: `claude` and `codex` are the repo's stubs (`test/stub-claude.mjs`, `test/stub-codex.mjs`). Contract:
// `docs/data-and-queue-runs.md` ("Mixed queue"), `docs/codex.md`.
const here = path.dirname(fileURLToPath(import.meta.url));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

function scratch(t, name) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `lynceus-queue-mixed-${name}-`)));
  // A final agents poll can rename state.json while the runner exits.
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const vault = path.join(root, 'vault');
  const projects = path.join(root, 'projects');
  const app = path.join(projects, 'app');
  for (const dir of [app, path.join(root, 'profiles'), path.join(root, 'sessions'), path.join(root, 'codex/sessions'), path.join(vault, `Plans/app/${name}/issues`)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  git(app, 'init', '-q', '-b', 'main');
  git(app, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(app, 'checkout', '-qb', 'work');
  fs.writeFileSync(path.join(vault, `Plans/app/${name}.md`), `# ${name}\n\n**Kind:** feature\n**Stage:** Build\n**Approach:** test it\n\n## Decisions\n\n## Tasks\n`);
  const env = {
    ...process.env, HOME: root, CODEX_HOME: path.join(root, 'codex'),
    LYNCEUS_CONFIG_LOCAL: path.join(root, 'no-settings.json'),
    LYNCEUS_VAULT: vault, LYNCEUS_PROJECTS: projects, LYNCEUS_DATA: path.join(root, 'data'),
    LYNCEUS_PLUGINS: path.join(root, 'no-plugins'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
    LYNCEUS_CODEX_SESSIONS: path.join(root, 'codex/sessions'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(root, 'codex/archived_sessions'),
    LYNCEUS_USAGE_DIR: path.join(root, 'usage'), LYNCEUS_POLL: '150',
    LYNCEUS_CLAUDE: path.join(here, 'stub-claude.mjs'), STUB_STATE: path.join(root, 'state.json'),
    LYNCEUS_CODEX: path.join(here, 'stub-codex.mjs'),
    LYNCEUS_PROFILE_CMD: path.join(here, 'stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  };
  fs.writeFileSync(path.join(root, 'state.json'), '[]');
  return { root, vault, app, env };
}

// One op of the queue module, run in its own fresh process (a server restart, for Codex: its thread tracking is
// only ever in memory, `src/codex-runtime.mjs`). `wait`, when given, polls `runSummary(scope)` in that same
// process until it stops `running`, waits for a writer or runs out of tries. Observe completion from
// inside the process that is actually watching it, exactly as the real server would.
function action(env, scope, op, { branch = '', wait = false, tries = 200, extraEnv = {} } = {}) {
  const runner = `
    import { queueOp, runSummary } from ${JSON.stringify(path.resolve(here, '..', 'src/queue.mjs'))};
    const scope = ${JSON.stringify(scope)};
    await queueOp({ scope, op: ${JSON.stringify(op)}, branch: ${JSON.stringify(branch)}, count: 1 });
    ${wait ? `for (let i = 0; i < ${tries} && runSummary(scope).status === 'running' && !runSummary(scope).waiting; i++) await new Promise((r) => setTimeout(r, 100));` : ''}
    process.stdout.write(JSON.stringify(runSummary(scope)));
    process.exit(0); // A still-open Codex turn (its stub app-server child) would otherwise hold this process open.
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', runner], { cwd: path.join(here, '..'), env: { ...env, ...extraEnv }, timeout: 30_000 });
  return JSON.parse(out.toString().trim().split('\n').pop());
}

const ticket = (num, title, body) => `# ${num} — ${title}\n\n${body}\n\n## What to build\n\nFixture.\n`;

test('a ready Codex ticket starts through the queue, keeps its note model and effort, and the queue finishes it', (t) => {
  const { root, vault, app, env } = scratch(t, 'codex-happy');
  const file = path.join(vault, 'Plans/app/codex-happy/issues/01.md');
  fs.writeFileSync(file, ticket(1, 'First', '**Status:** ready\n**Provider:** codex\n**Model:** gpt-6.2-sol\n**Effort:** high'));

  const done = action(env, 'app/codex-happy', 'start', { wait: true });
  assert.equal(done.status, 'idle', done.reason);
  assert.match(done.reason, /Queue finished/);

  // Routed to Codex with the note's own model and effort, not a Claude session and not the queue's own default pick.
  const queueFile = JSON.parse(fs.readFileSync(path.join(root, 'data/queue.json'), 'utf8'));
  const log = queueFile.runs.find((r) => r.scope === 'app/codex-happy').log;
  const started = log.find((l) => /^Started: /.test(l.text));
  assert.match(started.text, /^Started: 01 First · gpt-6\.2-sol, effort high \(set in the note\)/);
  assert.match(started.sessionId, /^codex:/);

  // The stub's own Codex work: one commit in the project folder, and the ticket set to done.
  assert.equal(git(app, 'log', '--oneline', 'work').split('\n').length, 2);
  assert.match(fs.readFileSync(file, 'utf8'), /^\*\*Status:\*\* done$/m);
});

test('a writer arriving during Codex thread setup prevents turn dispatch', (t) => {
  const { root, vault, app, env } = scratch(t, 'thread-writer');
  const file = path.join(vault, 'Plans/app/thread-writer/issues/01.md');
  fs.writeFileSync(file, ticket(1, 'First', '**Status:** ready\n**Provider:** codex'));
  const wrapper = path.join(root, 'codex-wrapper.mjs');
  fs.writeFileSync(wrapper, `#!${process.execPath}
    import { execFileSync } from 'node:child_process';
    if (process.argv[2] === 'app-server' && process.cwd() === ${JSON.stringify(app)}) {
      execFileSync(process.env.LYNCEUS_CLAUDE, ['stub-session', '--name', 'late writer']);
    }
    await import(${JSON.stringify(new URL('./stub-codex.mjs', import.meta.url).href)});
  `, { mode: 0o700 });
  const refs = git(app, 'show-ref');
  const run = action(env, 'app/thread-writer', 'start', { wait: true, extraEnv: { LYNCEUS_CODEX: wrapper } });
  assert.equal(run.status, 'running', run.reason);
  assert.match(run.waiting, /another session.*late writer/);
  assert.equal(run.current, null);
  assert.equal(git(app, 'show-ref'), refs);
  assert.deepEqual(fs.readdirSync(env.LYNCEUS_CODEX_SESSIONS), []);
});

test('a writer arriving during the final Codex trust read keeps the queue waiting without a turn', (t) => {
  const { root, vault, app, env } = scratch(t, 'trust-writer');
  const file = path.join(vault, 'Plans/app/trust-writer/issues/01.md');
  const ready = ticket(1, 'First', '**Status:** ready\n**Provider:** codex');
  fs.writeFileSync(file, ready);
  const trace = path.join(root, 'requests');
  const python = path.join(root, 'trust-reader');
  // Use the protocol trace to introduce the writer inside the post-thread read, without a timer.
  fs.writeFileSync(path.join(env.CODEX_HOME, 'config.toml'), `[projects."${app}"]\ntrust_level = "trusted"\n`);
  fs.writeFileSync(env.LYNCEUS_CONFIG_LOCAL, JSON.stringify({ profile: { python } }));
  fs.writeFileSync(python, `#!/bin/sh
if [ -f "$STUB_CODEX_TRACE" ] && grep -qx thread/start "$STUB_CODEX_TRACE"; then
  "$LYNCEUS_CLAUDE" stub-session --name "trust writer" --cwd "$5" >/dev/null
fi
echo trusted
`, { mode: 0o700 });
  const run = action(env, 'app/trust-writer', 'start', { wait: true,
    extraEnv: { STUB_CODEX_TRACE: trace, STUB_CODEX_MODE: 'fail-start' } });
  const methods = fs.readFileSync(trace, 'utf8').split('\n');
  assert.ok(methods.includes('thread/start'));
  assert.ok(!methods.includes('turn/start'));
  assert.equal(run.status, 'running', run.reason);
  assert.match(run.waiting, /another session.*trust writer/);
  assert.equal(run.left, 1);
  assert.equal(run.current, null);
  assert.equal(fs.readFileSync(file, 'utf8'), ready);
  assert.deepEqual(fs.readdirSync(env.LYNCEUS_CODEX_SESSIONS), []);
});

test('a provider start failure pauses the queue instead of continuing or starting a second session', (t) => {
  const { root, vault, env } = scratch(t, 'codex-fail');
  const file = path.join(vault, 'Plans/app/codex-fail/issues/01.md');
  fs.writeFileSync(file, ticket(1, 'First', '**Status:** ready\n**Provider:** codex'));
  // `STUB_CODEX_MODE=fail-start` makes the stub reject `turn/start`: a provider that fails to start must pause
  // the queue, not retry silently and not leave a run `queue.json` cannot account for.
  const paused = action(env, 'app/codex-fail', 'start', { wait: true, extraEnv: { STUB_CODEX_MODE: 'fail-start' } });
  assert.equal(paused.status, 'paused');
  assert.match(paused.reason, /Could not start a session for "01 First"/);
  assert.match(fs.readFileSync(file, 'utf8'), /^\*\*Status:\*\* ready$/m, 'the ticket is untouched: nothing ran');
});

test('rejects a ticket whose provider is not registered: the queue starts nothing for it', (t) => {
  const { root, vault, env } = scratch(t, 'ghost-provider');
  fs.writeFileSync(path.join(vault, 'Plans/app/ghost-provider/issues/01.md'), ticket(1, 'First', '**Status:** ready\n**Provider:** ghost'));
  assert.throws(() => action(env, 'app/ghost-provider', 'start'), /No item is ready to start/);
});

test('Stop leaves a running Codex session alone, and a restart does not start a second one for the same item', (t) => {
  const { root, vault, env } = scratch(t, 'codex-stop');
  const file = path.join(vault, 'Plans/app/codex-stop/issues/01.md');
  // `STUB_CODEX_MODE=slow`: the turn opens and never completes by itself, so it is still open when Stop (and
  // later the restart below) looks at it.
  fs.writeFileSync(file, ticket(1, 'First', '**Status:** ready\n**Provider:** codex'));
  const slow = { STUB_CODEX_MODE: 'slow' };

  // One process starts the item and leaves while the turn is still open (a crash or a restart of the real server).
  const runner = `
    import { queueOp, runSummary } from ${JSON.stringify(path.resolve(here, '..', 'src/queue.mjs'))};
    const scope = 'app/codex-stop';
    await queueOp({ scope, op: 'start', count: 1 });
    for (let i = 0; i < 100 && !runSummary(scope).current; i++) await new Promise((r) => setTimeout(r, 100));
    process.stdout.write(JSON.stringify(runSummary(scope)));
    process.exit(0); // The turn is still open (its stub app-server child) and would otherwise hold this process open.
  `;
  const started = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', runner], { cwd: path.join(here, '..'), env: { ...env, ...slow }, timeout: 30_000 }).toString().trim());
  assert.equal(started.status, 'running');
  assert.ok(started.current?.sessionId.startsWith('codex:'));

  // Stop: the run goes idle. The session itself (the stub's "turn") is never told to end.
  const stopped = action(env, 'app/codex-stop', 'stop', { extraEnv: slow });
  assert.equal(stopped.status, 'idle');
  assert.match(stopped.reason, /Queue stopped by you/);

  // A later process (the server restarted: Codex's own thread tracking is only ever in memory) cannot see that
  // session at all. One-session-per-item still refuses a second start for the open item, so the work is never
  // duplicated: it pauses instead of starting another Codex turn.
  const restarted = action(env, 'app/codex-stop', 'start', { wait: true, tries: 150, extraEnv: slow });
  assert.equal(restarted.status, 'paused');
  assert.match(restarted.reason, /unknown outcome\. Inspect its session before retrying/);
  assert.equal(restarted.current, null, 'no item claimed for a second, duplicate start');
  // No second rollout folder from a second Codex start: the one from the first session is still the only one.
  const sessions = fs.readdirSync(path.join(root, 'codex/sessions'), { recursive: true }).filter((f) => f.endsWith('.jsonl'));
  assert.equal(sessions.length, 1);
});

test('a human hold posted during thread startup stops the dependent ticket before its turn', t => {
  const { root, vault, app, env } = scratch(t, 'hold-race');
  const issues = path.join(vault, 'Plans/app/hold-race/issues');
  const parent = path.join(issues, '01.md'), child = path.join(issues, '02.md');
  const parentNote = '# Check\n**Status:** done\n\n## Done when\n- [x] All\n';
  fs.writeFileSync(parent, parentNote);
  fs.writeFileSync(child, ticket(2, 'Dependent', '**Status:** ready-for-agent\n**Blocked by:** 01\n**Provider:** codex'));
  const trace = path.join(root, 'requests'), python = path.join(root, 'trust-reader');
  fs.writeFileSync(path.join(env.CODEX_HOME, 'config.toml'), `[projects."${app}"]\ntrust_level = "trusted"\n`);
  fs.writeFileSync(env.LYNCEUS_CONFIG_LOCAL, JSON.stringify({ profile: { python } }));
  fs.writeFileSync(python, `#!/bin/sh
if [ -f "$STUB_CODEX_TRACE" ] && grep -qx thread/start "$STUB_CODEX_TRACE"; then
  printf '%s' '${parentNote.replace('done', 'needs-human (confirm)')}' > "$HOLD_NOTE"
fi
echo trusted
`, { mode: 0o700 });
  const run = action(env, 'app/hold-race', 'start', { wait: true,
    extraEnv: { STUB_CODEX_TRACE: trace, HOLD_NOTE: parent, STUB_CODEX_MODE: 'fail-start' } });
  const methods = fs.readFileSync(trace, 'utf8').split('\n');
  assert.ok(methods.includes('thread/start'));
  assert.ok(!methods.includes('turn/start'));
  assert.equal(run.status, 'paused', run.reason);
  assert.match(run.reason, /ticket changed/i);
  assert.match(fs.readFileSync(parent, 'utf8'), /needs-human \(confirm\)/);
  assert.deepEqual(fs.readdirSync(env.LYNCEUS_CODEX_SESSIONS), []);
});
