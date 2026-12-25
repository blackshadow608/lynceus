// One on-demand run. Only fixed diagnostic text and counts cross the process boundary.
import { execFile, fork } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const row = (name, status, message, fix = '') => ({ name, status, message, fix });
const pass = (name, message) => row(name, 'pass', message);
const fail = (name, message, fix) => row(name, 'fail', message, fix);
const warn = (name, message, fix) => row(name, 'warn', message, fix);
const skip = (name, reason, fix) => row(name, 'skip', reason, fix);
const result = (checks) => ({ checks, ok: !checks.some(c => c.status === 'fail') });

// The server stays responsive during filesystem reads. Each run has its own Codex
// clients and no shared catalog cache. Only our private process group can time out.
export function runHealth({ timeoutMs = 20_000 } = {}) {
  return new Promise(resolve => {
    const child = fork(new URL(import.meta.url), [], {
      detached: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const groups = [];
    let complete = false;
    const timer = setTimeout(() => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already stopped */ }
      }
      resolve(result([...groups.flat(), fail('Diagnostics', 'Some checks timed out.', 'Check the local CLIs and retry.')]));
    }, timeoutMs);
    child.on('message', ({ index, checks, done }) => {
      if (done) complete = true;
      else groups[index] = checks;
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (!complete || code !== 0) groups.push(fail('Diagnostics', 'Could not run checks.', 'Check Node and the local installation.'));
      resolve(result(groups.flat()));
    });
    child.once('error', () => {
      clearTimeout(timer);
      resolve(result([fail('Diagnostics', 'Cannot start checks.', 'Check the Node installation.')]));
    });
  });
}

// Never return command output, exception messages, paths, account names or model IDs.
function command(file, args, timeout = 4000) {
  return new Promise(resolve => {
    const bin = file.includes('/') ? path.resolve(file) : file;
    const child = execFile(bin, args, { cwd: os.tmpdir(), timeout, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 },
      (error, out, err) => resolve({ ok: !error, out, err, timedOut: !!error?.killed }));
    child.stdin.end();
  });
}

function json(text) {
  try { return JSON.parse(text); } catch { return null; }
}

async function pythonChecks(config) {
  const { PYTHON_CANDIDATES, MIN_PYTHON, isOld } = await import('./profile.mjs');
  const candidates = config.profile.python ? [config.profile.python] : PYTHON_CANDIDATES;
  for (const file of candidates) {
    const version = await command(file, ['-B', '-c', 'import sys; print(sys.version_info[0], sys.version_info[1])'], 1500);
    if (!version.ok || !/^\d+ \d+$/.test(version.out.trim()) || isOld(version.out.trim().split(' ').map(Number))) continue;
    return pass('Python', 'Meets the profile loader requirement.');
  }
  return warn('Python', 'No supported interpreter found.', `Install Python ${MIN_PYTHON.join('.')} or newer for profiles.`);
}

// Match scripts/release.mjs, independently of profile.python. Do not import plugins.
async function pytestCheck() {
  const pytest = await command(process.env.PYTHON || 'python3', ['-B', '-P', '-c',
    'import importlib.util; print(importlib.util.find_spec("pytest") is not None)']);
  const fix = 'Set PYTHON to an interpreter with pytest for the release tests.';
  if (!pytest.ok) return skip('pytest', 'Test interpreter unavailable or unsupported.', fix);
  return pytest.out.trim() === 'True' ? pass('pytest', 'Module found for the test interpreter.')
    : warn('pytest', 'Module unavailable for the test interpreter.', fix);
}

function vaultCheck(vault) {
  try {
    for (const rel of ['Workflow/README.md', 'Tasks/Inbox.md']) {
      const file = path.join(vault, rel);
      if (!fs.statSync(file).isFile()) throw new Error();
      fs.accessSync(file, fs.constants.R_OK);
    }
    return pass('Vault', 'Workflow and Inbox are readable.');
  } catch {
    return fail('Vault', 'Cannot read Workflow or Inbox.', 'Check the vault path and permissions or run npm run setup.');
  }
}

// Sample only the newest indexed file of each kind. Never load a full transcript.
function logCheck(name, root, log) {
  const fix = 'Check the session folder, file format and permissions.';
  try {
    if (!log) {
      fs.accessSync(root, fs.constants.R_OK | fs.constants.X_OK);
      if (!fs.statSync(root).isDirectory()) return fail(name, 'Invalid session folder.', fix);
      return skip(name, 'No matching session log. Format unknown.', 'Check again after a session is available.');
    }
    const buf = Buffer.alloc(128 * 1024);
    const fd = fs.openSync(log.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let bytes;
    try { bytes = fs.readSync(fd, buf); } finally { fs.closeSync(fd); }
    const lines = buf.toString('utf8', 0, bytes).split('\n');
    if (bytes < log.size) lines.pop();
    let recognized = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = json(line);
      if (!event || typeof event.type !== 'string') return fail(name, 'Malformed JSONL sample.', fix);
      if (log.provider === 'claude') {
        recognized ||= ['user', 'assistant'].includes(event.type) && event.message?.content != null;
      } else {
        recognized ||= (event.type === 'session_meta' && typeof event.payload?.id === 'string') ||
          (['response_item', 'event_msg'].includes(event.type) && typeof event.payload?.type === 'string');
      }
    }
    return recognized ? pass(name, 'Readable sample with recognized session events.')
      : warn(name, 'No recognized session events in the sample. Format unknown.', fix);
  } catch (e) {
    if (!log && e.code === 'ENOENT') return warn(name, 'Session folder missing. Format unknown.', fix);
    return fail(name, 'Cannot read the session sample.', fix);
  }
}

// API data routes can trigger ingestion. Only fetch the static page and use
// stateless MCP initialization. No redirects, proxies, tools/call or page scripts.
function localCheck(port, mcp) {
  const name = mcp ? 'MCP' : 'Board';
  const bad = fail(name, 'No valid local Lynceus response.', 'Check the configured port and start Lynceus.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) return bad;
  return new Promise(resolve => {
    const req = http.request({
      hostname: '127.0.0.1', port, agent: false, path: mcp ? '/mcp' : '/', method: mcp ? 'POST' : 'GET',
      headers: mcp ? { 'content-type': 'application/json' } : {},
    }, async res => {
      try {
        let body = '';
        res.setEncoding('utf8');
        for await (const chunk of res) {
          body += chunk;
          if (body.length > 64 * 1024) return resolve(bad);
        }
        const reply = mcp && json(body);
        const valid = mcp ? reply?.jsonrpc === '2.0' && reply.id === 1 && !reply.error && reply.result?.serverInfo?.name === 'lynceus'
          : body.includes('<title>Lynceus</title>');
        resolve(res.statusCode === 200 && valid ? pass(name, mcp ? 'Lynceus answered initialize.' : 'Board page reachable.') : bad);
      } catch { resolve(bad); }
    });
    const timer = setTimeout(() => req.destroy(new Error()), 3000);
    req.once('close', () => clearTimeout(timer));
    req.once('error', () => resolve(bad));
    req.end(mcp ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'lynceus-health', version: '1' },
    } }) : undefined);
  });
}

// A failed prerequisite skips only the checks which need it. Keep independent
// promises for usage and the catalog so a stuck catalog never hides direct limits.
function providerChecks(provider, file, usageName, readUsage, readCatalog) {
  const claude = provider === 'Claude';
  const cli = provider + ' CLI';
  const auth = provider + ' auth';
  const install = claude ? 'Install Claude Code and check LYNCEUS_CLAUDE.' : 'Install Codex and check LYNCEUS_CODEX.';
  const version = command(file, ['--version']).then(r => r.ok && /\d+\.\d+/.test(r.out)
    ? pass(cli, 'Version available.') : fail(cli, r.timedOut ? 'Version check timed out.' : 'Version unavailable.', install));
  const login = version.then(async check => {
    if (check.status !== 'pass') return skip(auth, 'CLI unavailable.', install);
    const r = await command(file, claude ? ['auth', 'status', '--json'] : ['login', 'status']);
    const signedIn = claude ? json(r.out)?.loggedIn === true : /^logged in\b/im.test(r.out + '\n' + r.err);
    return r.ok && signedIn ? pass(auth, 'Signed in.') : fail(auth, 'Could not verify sign-in.',
      claude ? 'Check claude auth status and sign in with claude auth login.' : 'Check codex login status and sign in with codex login.');
  });
  const afterLogin = (names, probe) => login.then(check => check.status === 'pass' ? probe()
    : names.map(name => skip(name, 'Sign-in unverified.', check.fix)));
  return [version, login, afterLogin([usageName], readUsage), afterLogin([provider + ' models', provider + ' effort'], readCatalog)];
}

async function claudeUsage(file) {
  // The local slash command used by usage.mjs. No user text, tools, hooks or saved session.
  const usage = await command(file, ['-p', '/usage', '--output-format', 'json', '--safe-mode', '--tools', '', '--no-session-persistence'], 12_000);
  const reply = json(usage.out);
  const { parseUsageText } = await import('./usage.mjs');
  const data = usage.ok && reply && !reply.is_error && !reply.num_turns && !reply.total_cost_usd &&
    typeof reply.result === 'string' && parseUsageText(reply.result);
  return [data?.session, data?.week].some(w => w && w.pct >= 0 && w.pct <= 100)
    ? pass('Claude /usage', 'Received an account usage window.')
    : fail('Claude /usage', usage.timedOut ? 'Usage timed out.' : 'No valid usage window.', 'Check /usage in Claude Code and retry.');
}

async function claudeCatalog(file, workflow) {
  const fix = 'Check workflow.json and update Claude Code.';
  try {
    const { readClaudeCatalog, checkClaudeCatalog } = await import('./claude-catalog.mjs');
    const { claudeStages } = await import('./claude-stages.mjs');
    const run = workflow().run || {};
    const models = run.models ?? ['haiku', 'sonnet', 'opus'];
    if (!Array.isArray(models)) throw new Error();
    const choices = [{ model: run.default?.model || 'sonnet', effort: run.default?.effort || 'medium' }];
    for (const [model, effort] of Object.values(claudeStages)) {
      if (models.includes(model)) choices.push({ model, effort });
    }
    const aliases = [...new Set([...models, run.picker, choices[0].model].filter(Boolean))];
    const bin = file.includes('/') ? path.resolve(file) : file;
    const availability = checkClaudeCatalog(await readClaudeCatalog(bin), aliases, choices);
    return [
      availability.models === 'pass' ? pass('Claude models', 'Configured aliases listed by Claude Code.')
        : availability.models === 'fail' ? fail('Claude models', 'A configured alias is missing.', fix)
          : warn('Claude models', 'Model catalog unknown.', fix),
      availability.effort === 'pass' ? pass('Claude effort', 'Default and stage efforts supported.')
        : availability.effort === 'fail' ? fail('Claude effort', 'A configured effort is unsupported.', fix)
          : warn('Claude effort', 'Per-model effort support unknown.', fix),
    ];
  } catch {
    return [fail('Claude models', 'Cannot check the configured catalog.', fix), skip('Claude effort', 'Catalog unavailable.', fix)];
  }
}

async function codexCatalog() {
  const fix = 'Check codex login status and update the Codex CLI.';
  try {
    const { codexModels } = await import('./codex-runtime.mjs');
    const models = await codexModels();
    if (!models.length || !models.every(m => typeof m.model === 'string' && m.model.trim())) throw new Error();
    const efforts = models.every(m => m.efforts.length && m.efforts.every(e => typeof e === 'string' && e.trim()) &&
      (!m.defaultEffort || m.efforts.includes(m.defaultEffort)));
    return [pass('Codex models', `${models.length} selectable models.`),
      !efforts ? fail('Codex effort', 'Invalid reasoning effort list or default.', fix)
        : models.some(m => m.model === 'gpt-6.2-sol' && m.efforts.includes('low'))
          ? pass('Codex effort', 'Reasoning options include the batch estimator setting.')
          : warn('Codex effort', 'The batch estimator model with low effort is unavailable.', fix)];
  } catch {
    return [fail('Codex models', 'No usable model catalog.', fix), skip('Codex effort', 'Catalog unavailable.', fix)];
  }
}

async function codexLimits() {
  const name = 'Codex direct limits';
  const fix = 'Check Codex sign-in, account limits and CLI version.';
  try {
    const { codexRateLimits } = await import('./codex-runtime.mjs');
    const { parseCodexAccountLimits } = await import('./codex-usage.mjs');
    if (!codexRateLimits || !parseCodexAccountLimits) return fail(name, 'Direct reader unavailable.', 'Update Lynceus.');
    const limits = parseCodexAccountLimits(await codexRateLimits());
    if (!limits?.week && !limits?.session) return warn(name, 'No recognized account windows. Limits unknown.', fix);
    return pass(name, limits.week && limits.session ? 'Session and weekly windows available.'
      : limits.week ? 'Weekly window only. Session limit unknown.' : 'Session window only. Weekly limit unknown.');
  } catch { return fail(name, 'Account limit request failed.', fix); }
}

export function nodeCheck(engine, current = process.versions.node) {
  const match = /^>=\s*(\d+)(?:\.(\d+)(?:\.(\d+))?)?$/.exec(engine);
  const parts = current.split('.').map(Number);
  if (!match || parts.length !== 3 || !parts.every(Number.isSafeInteger))
    return skip('Node', 'Cannot interpret this version range.', 'Compare node --version with package.json engines.node.');
  for (let i = 0; i < parts.length; i++) {
    const min = Number(match[i + 1] ?? 0);
    if (parts[i] > min) break;
    if (parts[i] < min) return fail('Node', 'Runtime does not meet the package requirement.', 'Install the Node version required by package.json.');
  }
  return pass('Node', 'Meets the package requirement.');
}

async function collect() {
  const { config, ROOT, workflow } = await import('./config.mjs');
  const { sessionFiles } = await import('./session-files.mjs');
  const latest = {};
  for (const log of sessionFiles()) {
    if (!latest[log.provider] || latest[log.provider].mtime < log.mtime) latest[log.provider] = log;
  }
  const engine = json(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))?.engines?.node;
  const groups = [
    nodeCheck(engine),
    command('git', ['--version']).then(r => r.ok && /^git version \d/.test(r.out)
      ? pass('Git', 'Version available.') : fail('Git', 'Version unavailable.', 'Install Git and check PATH.')),
    pythonChecks(config), pytestCheck(), vaultCheck(config.vault), localCheck(config.port, false), localCheck(config.port, true),
    ...providerChecks('Claude', config.claudeBin, 'Claude /usage',
      () => claudeUsage(config.claudeBin), () => claudeCatalog(config.claudeBin, workflow)),
    logCheck('Claude logs', config.claudeProjects, latest.claude),
    ...providerChecks('Codex', config.codexBin, 'Codex direct limits', codexLimits, codexCatalog),
    logCheck('Codex logs', config.codexSessions, latest.codex),
  ];
  // Stream completed groups so a stalled CLI cannot hide the other results.
  await Promise.all(groups.map(async (group, index) => process.send({ index, checks: await group })));
}

if (process.send && process.argv[1] === import.meta.filename) {
  // The runtime imports events.mjs for turn notifications. Loading that module
  // installs live file watchers. A diagnostic child owns no turns or subscribers.
  const { registerHooks } = await import('node:module');
  const events = new URL('./events.mjs', import.meta.url).href;
  registerHooks({
    load(url, context, next) {
      if (url === events) return { format: 'module', source: 'export function notify() {}', shortCircuit: true };
      return next(url, context);
    },
  });
  try { await collect(); } catch {
    process.send({ index: 0, checks: [fail('Diagnostics', 'Cannot read local settings or dependencies.',
      'Check config.local.json and the Lynceus installation.')] });
  }
  process.send({ done: true });
}
