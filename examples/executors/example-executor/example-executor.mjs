#!/usr/bin/env node
// An example external executor for Lynceus: a stand-in for a third agent command, with no agent behind it.
// The contract it follows is in docs/executors.md; the config entry that registers it is in the README beside
// this file. It is also what test/external-executor.test.mjs starts, so the documented contract and the tested
// one cannot drift apart.
//
//   start  --folder <dir> --name <name> --prompt <text> [--model <m>] [--effort <e>] [--finish]
//          Writes a session file and prints {"sessionId":"<id>"} — or, with --finish, a session that is already
//          over: {"sessionId":"<id>","state":"finished"}.
//   status --session <id>
//          Prints {"state":"running"} or {"state":"finished"} for a session this command started.
//   finish --session <id>
//          Marks a session finished. A real executor would not need this: its own agent ends the work. Here it
//          stands for "the work is over", so the tool can see a session go from running to finished.
//
// Everything it writes goes under its own home folder: $EXAMPLE_EXECUTOR_HOME, or <tmp>/lynceus-example-executor.
// Two environment variables make it fail on purpose, for the failure cases of the contract:
//   EXAMPLE_EXECUTOR_FAIL=1     exit 1 with a reason on stderr (the launch failed, nothing was started)
//   EXAMPLE_EXECUTOR_NO_ID=1    exit 0 but print no session id (the launch answered nothing usable)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const home = process.env.EXAMPLE_EXECUTOR_HOME || path.join(os.tmpdir(), 'lynceus-example-executor');
const [command, ...rest] = process.argv.slice(2);

// A named option always takes the next argument, whatever it looks like: a prompt may itself begin with "--".
const VALUES = ['folder', 'name', 'prompt', 'model', 'effort', 'session'];
function options(argv) {
  const out = { flags: [] };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (name && VALUES.includes(name)) out[name] = argv[++i];
    else out.flags.push(name ?? argv[i]);
  }
  return out;
}

const file = (id) => path.join(home, `${id}.json`);
const read = (id) => JSON.parse(fs.readFileSync(file(id), 'utf8'));
const die = (why) => { process.stderr.write(`${why}\n`); process.exit(1); };

const o = options(rest);
fs.mkdirSync(home, { recursive: true });

if (command === 'start') {
  if (process.env.EXAMPLE_EXECUTOR_FAIL === '1') die('the example executor was told to fail');
  if (!o.prompt) die('start needs --prompt');
  if (!o.folder || !fs.existsSync(o.folder)) die('start needs an existing --folder');
  const id = `ex-${randomUUID()}`;
  // The prompt is written exactly as it arrived. A test reads it back to prove that no shell saw it: a prompt
  // holding $(…), backticks or a newline must come out the way the page sent it.
  const state = o.flags.includes('finish') ? 'finished' : 'running';
  fs.writeFileSync(file(id), JSON.stringify({ id, state, folder: o.folder, name: o.name || '', model: o.model || '', effort: o.effort || '', prompt: o.prompt }, null, 2));
  if (process.env.EXAMPLE_EXECUTOR_NO_ID === '1') { process.stdout.write('started, but this build prints no id\n'); process.exit(0); }
  // A real executor would have started its agent in the background by now. The last JSON line is what Lynceus reads.
  process.stdout.write(`${JSON.stringify(state === 'finished' ? { sessionId: id, state } : { sessionId: id })}\n`);
  process.exit(0);
}

if (command === 'status') {
  if (!o.session) die('status needs --session');
  let session;
  try { session = read(o.session); } catch { die(`no session ${o.session}`); }
  process.stdout.write(`${JSON.stringify({ state: session.state })}\n`);
  process.exit(0);
}

if (command === 'finish') {
  if (!o.session) die('finish needs --session');
  const session = read(o.session);
  fs.writeFileSync(file(o.session), JSON.stringify({ ...session, state: 'finished' }, null, 2));
  process.stdout.write(`${JSON.stringify({ state: 'finished' })}\n`);
  process.exit(0);
}

die(`unknown command "${command || ''}": start, status or finish`);
