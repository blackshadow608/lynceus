import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { config } from './config.mjs';
import { addRun, getRun, setRunStatus } from './store.mjs';
import { sessionIdentity, sessionKey } from './session-id.mjs';
import { ARG_TOKEN, buildArgs } from '../public/provider.js';

export { buildArgs };

// External executors: a third agent command, registered by the user in `config.local.json` and launched from the
// same start form and the same MCP button as Claude and Codex. Contract and developer instructions: docs/executors.md.
//
// Three rules hold this module together:
//   * The list comes from the settings alone. Reading it never runs a command: a provider appears in the start form
//     because the user wrote it down, not because this module probed the machine (`externalExecutors` is pure over
//     `config.executors`).
//   * Nothing is interpolated into a shell. The command and its arguments are a list, run with `execFile` (no
//     `shell`), so `$(…)`, backticks, `;` and a newline in a prompt reach the command as the characters they are.
//   * A session this tool cannot observe is never reported as free. Its run keeps the status `running` until the
//     executor's own status command says `finished`, and `running` reads as the agent state `unknown`, which blocks
//     a second start for the same item (`launch` in src/model.mjs).

const ID = /^[a-z][a-z0-9-]{1,23}$/;
// Names a provider must not take: `claude` and `codex` are the built-in adapters, and a key with no colon is a
// Claude session id, so a provider name is also the prefix of every one of its session keys.
const RESERVED = ['claude', 'codex'];
// A native session id becomes `<provider>:<id>`: no colon, no space, nothing that needs quoting anywhere.
const NATIVE = /^[A-Za-z0-9][\w.-]{0,199}$/;
// A command is a program, never a command line. Nothing here is ever given to a shell, so this only catches an
// entry that was written as one: a path with a space or a bracket in it is a real path and is allowed.
const SHELLY = /[\n\r\0;&|<>$`"'\\*?]/;

const FIELDS = ['id', 'label', 'command', 'args', 'modelArgs', 'effortArgs', 'statusArgs', 'models', 'efforts', 'timeoutMs'];
const VARS = { args: ['prompt', 'cwd', 'name', 'item', 'key'], modelArgs: ['model'], effortArgs: ['effort'], statusArgs: ['sessionId', 'cwd'] };
const TOKEN = ARG_TOKEN;

const expand = (p) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');

// The placeholders one argument list may use. `args` also takes the model and effort of the start form, but only
// through `modelArgs` / `effortArgs`, which are left out when the start has no model or no effort: an argument list
// cannot drop one of its own entries, so `--model ""` would otherwise go to the command.
function tokenProblem(list, field) {
  const allowed = VARS[field];
  for (const arg of list) {
    for (const [, name] of arg.matchAll(TOKEN)) {
      if (!allowed.includes(name)) {
        const where = Object.entries(VARS).find(([, names]) => names.includes(name));
        return `${field} uses {${name}}, which belongs ${where ? `in ${where[0]}` : 'to no argument list'} (${field} takes ${allowed.map((n) => `{${n}}`).join(', ')})`;
      }
    }
  }
  return null;
}

// One entry of the `executors` setting: the executor, or the reason it is not registered. Pure: it reads the entry
// and nothing else, so listing the executors of a machine never touches the disk or starts a process.
export function executorProblem(raw, taken = []) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { why: 'an executor must be an object' };
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return { why: 'an executor needs an "id"' };
  if (!ID.test(id)) return { why: `"${id}" is not an id: 2 to 24 lower-case letters, digits and "-", starting with a letter` };
  if (RESERVED.includes(id)) return { why: `the id "${id}" is the name of a built-in agent` };
  if (taken.includes(id)) return { id, why: `the id "${id}" is already used by another executor` };
  const unknown = Object.keys(raw).filter((k) => !FIELDS.includes(k));
  if (unknown.length) return { id, why: `unknown field${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')} (fields: ${FIELDS.join(', ')})` };
  const command = typeof raw.command === 'string' ? expand(raw.command.trim()) : '';
  if (!command) return { id, why: 'an executor needs a "command": the program that starts its session' };
  if (SHELLY.test(command)) return { id, why: 'the "command" is one program, not a command line: no quotes, pipes, redirections or other shell characters (its arguments go in "args")' };
  if (!strings(raw.args) || !raw.args.length) return { id, why: '"args" must be a list of strings' };
  if (!raw.args.some((a) => a.includes('{prompt}'))) return { id, why: '"args" must pass the prompt: one argument has to hold {prompt}' };
  const out = { id, label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id, command, args: raw.args };
  for (const field of ['modelArgs', 'effortArgs', 'statusArgs']) {
    if (raw[field] === undefined) continue;
    if (!strings(raw[field]) || !raw[field].length) return { id, why: `"${field}" must be a list of strings` };
    out[field] = raw[field];
  }
  for (const field of ['args', 'modelArgs', 'effortArgs', 'statusArgs']) {
    const why = out[field] && tokenProblem(out[field], field);
    if (why) return { id, why };
  }
  if (out.statusArgs && !out.statusArgs.some((a) => a.includes('{sessionId}'))) return { id, why: '"statusArgs" must name the session: one argument has to hold {sessionId}' };
  for (const field of ['models', 'efforts']) {
    if (raw[field] === undefined) continue;
    if (!strings(raw[field])) return { id, why: `"${field}" must be a list of strings` };
    out[field] = raw[field].filter(Boolean);
  }
  if (out.models?.length && !out.modelArgs) return { id, why: '"models" needs "modelArgs": the arguments that pass {model}' };
  if (out.efforts?.length && !out.effortArgs) return { id, why: '"efforts" needs "effortArgs": the arguments that pass {effort}' };
  if (raw.timeoutMs !== undefined && (typeof raw.timeoutMs !== 'number' || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs < 1000 || raw.timeoutMs > 600_000))
    return { id, why: '"timeoutMs" must be a number of milliseconds between 1000 and 600000' };
  out.timeoutMs = raw.timeoutMs || 60_000;
  return { id, executor: out };
}

// The `executors` setting as a list of executors, and one problem line per entry that is not registered. A bad entry
// never becomes a silent half-executor: it is left out and said out loud (the server prints the lines at start).
export function readExecutors(raw) {
  if (raw === undefined || raw === null) return { list: [], problems: [] };
  if (!Array.isArray(raw)) return { list: [], problems: ['the "executors" setting must be a list'] };
  const list = [], problems = [];
  raw.forEach((entry, i) => {
    const { id, executor, why } = executorProblem(entry, list.map((x) => x.id));
    if (executor) list.push(executor);
    else problems.push(`executor ${id ? `"${id}"` : `#${i + 1}`}: ${why}`);
  });
  return { list, problems };
}

let cached = null;
// The registered external executors of this install. Read once: the settings are read at start, like every other key.
export function externalExecutors() {
  cached ||= readExecutors(config.executors);
  return cached;
}

// What the command must print: one JSON object on its own line, the last one of stdout. `state` is the only other
// field read, and only `finished` is believed: anything else leaves the session unobserved ("running").
export function readLaunchOutput(stdout) {
  const lines = String(stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    let json;
    try { json = JSON.parse(lines[i]); } catch { continue; }
    if (!json || typeof json !== 'object' || Array.isArray(json)) continue;
    const id = typeof json.sessionId === 'string' ? json.sessionId.trim() : '';
    if (!id) return { why: 'its answer has no "sessionId"' };
    if (!NATIVE.test(id)) return { why: 'its "sessionId" must be letters, digits, ".", "_" or "-" (at most 200)' };
    return { sessionId: id, state: json.state === 'finished' ? 'finished' : 'running' };
  }
  return { why: 'it printed no JSON line with a "sessionId"' };
}

const run = (command, args, opts) => new Promise((resolve, reject) => execFile(command, args, opts, (err, stdout, stderr) => {
  if (err) return reject(Object.assign(new Error((stderr || err.message || '').trim().slice(0, 500) || `exit ${err.code}`), { code: err.code }));
  resolve(String(stdout || ''));
}));

// The launch adapter of one external executor, registered in src/executors.mjs under its id. It keeps the contract
// of every adapter: validate the options, answer a dry run without dispatch, recheck the task line immediately
// before dispatch, and save the run at the first reliable session id.
export function startExternal(x) {
  return async function startExternalSession({ key, item, dir, text, name, model, effort, dryRun, validateTask }) {
    if (model && !(x.models || []).includes(model)) throw new Error(x.models?.length ? `Choose a model of ${x.label}: ${x.models.join(', ')}.` : `${x.label} takes no model setting: leave it as "your setting".`);
    if (effort && !(x.efforts || []).includes(effort)) throw new Error(x.efforts?.length ? `Choose an effort of ${x.label}: ${x.efforts.join(', ')}.` : `${x.label} takes no effort setting: leave it as "your setting".`);
    const args = buildArgs(x, { prompt: text, cwd: dir, name: String(name || 'lynceus').slice(0, 80), item: item || '', key: key || '', model, effort });
    if (dryRun) return { dryRun: true, cwd: dir, command: x.command, args };
    validateTask();
    let stdout;
    try {
      stdout = await run(x.command, args, { cwd: dir, timeout: x.timeoutMs, maxBuffer: 4e6 });
    } catch (e) {
      // A command that was never found started nothing: the item stays free.
      throw new Error(e.code === 'ENOENT' ? `${x.label} is not installed: the command "${x.command}" was not found.` : `${x.label} did not start the session: ${e.message}`);
    }
    const out = readLaunchOutput(stdout);
    // The command exited 0, so it may well have started a session, but this tool has no id to follow or stop it by.
    // Nothing is saved (there is nothing to open) and the message says a session may be running.
    if (out.why) throw new Error(`${x.label} started, but ${out.why}. A session may be running: look at it in ${x.label} before you start another.`);
    const sessionId = sessionKey(x.id, out.sessionId);
    addRun({ sessionId, featureKey: key, item, prompt: text, cwd: dir, output: stdout.trim().slice(0, 2000), model, effort, status: out.state });
    return { sessionId, provider: x.id, state: out.state, cwd: dir, model, effort, output: stdout.trim() };
  };
}

// ---- what this tool knows about a started external session ---------------------
//
// An external session has no log file of its own here, so its state comes from its run row: `finished` is the only
// state the executor can report, and it is the only one that frees the item again.

export const externalAgent = (id) => {
  const run_ = getRun(String(id || ''));
  if (!run_) return null;
  return run_.status === 'finished' ? 'stopped' : 'unknown';
};

export const externalLive = (id) => ({ agent: externalAgent(id), kind: 'external', canStop: false, canReply: false });

// Ask the executor whether one of its sessions has finished, and remember the answer. Only a launch asks (the
// duplicate check of `launch` in src/model.mjs, before it refuses a second start): nothing polls, and a page load
// never runs a command. An executor with no `statusArgs` cannot be asked, so its session stays unobserved.
export async function refreshExternal(id) {
  const key = String(id || '');
  const row = getRun(key);
  if (!row || row.status === 'finished') return externalAgent(key);
  const { provider, nativeId } = sessionIdentity(key);
  const x = externalExecutors().list.find((e) => e.id === provider);
  if (!x?.statusArgs) return externalAgent(key);
  const args = x.statusArgs.map((arg) => arg.replace(TOKEN, (_, name) => String({ sessionId: nativeId, cwd: row.cwd }[name] ?? '')));
  try {
    const stdout = await run(x.command, args, { cwd: row.cwd, timeout: 10_000, maxBuffer: 1e6 });
    const line = String(stdout).split('\n').map((l) => l.trim()).filter(Boolean).at(-1);
    if (JSON.parse(line || '{}')?.state === 'finished') setRunStatus(key, 'finished');
  } catch { /* An executor that cannot answer leaves its session unobserved: the item stays held. */ }
  return externalAgent(key);
}
