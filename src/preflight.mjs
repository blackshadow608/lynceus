// Fast, per-folder readiness before a session starts: no claude -p, no /usage, no catalog, no network, no fork.
// The deep, on-demand check (claude -p /usage, the model and effort catalog) stays in provider-health.mjs.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config, resolveExecutable } from './config.mjs';
import { PYTHON_CANDIDATES } from './profile.mjs';

const row = (name, status, message, fix = '') => ({ name, status, message, fix });
const pass = (name, message) => row(name, 'pass', message);
const fail = (name, message, fix) => row(name, 'fail', message, fix);
const warn = (name, message, fix) => row(name, 'warn', message, fix);
const skip = (name, message, fix) => row(name, 'skip', message, fix);

const expand = (p) => (typeof p === 'string' && p ? (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p) : null);
const json = (text) => { try { return JSON.parse(text); } catch { return null; } };

function command(file, args, timeout = 4000) {
  return new Promise((resolve) => {
    const child = execFile(file, args, { cwd: os.tmpdir(), timeout, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 },
      (error, out, err) => resolve({ code: error ? error.code : 0, out, err, timedOut: !!error?.killed }));
    child.stdin.end();
  });
}

async function cliRow(label, file) {
  const name = label + ' CLI';
  const fix = label === 'Claude' ? 'Install Claude Code and check LYNCEUS_CLAUDE.' : 'Install Codex and check LYNCEUS_CODEX.';
  if (!file) return fail(name, 'Version unavailable.', fix);
  const r = await command(file, ['--version']);
  if (r.timedOut) return warn(name, 'Version check timed out.', fix);
  if (r.code === 'ENOENT' || r.code === 'EACCES' || (Number.isInteger(r.code) && r.code !== 0)) return fail(name, 'Version unavailable.', fix);
  return r.code === 0 && /\d+\.\d+/.test(r.out) ? pass(name, 'Version available.') : warn(name, 'Could not verify the version.', fix);
}

async function signInRow(label, file, cliOk, timeout) {
  const name = label + ' auth';
  const claude = label === 'Claude';
  const fix = claude ? 'Run `claude auth login`.' : 'Run `codex login`.';
  if (!cliOk) return skip(name, 'CLI unavailable.', label === 'Claude' ? 'Install Claude Code and check LYNCEUS_CLAUDE.' : 'Install Codex and check LYNCEUS_CODEX.');
  if (timeout <= 0) return warn(name, 'Sign-in check timed out.', fix);
  const r = await command(file, claude ? ['auth', 'status', '--json'] : ['login', 'status'], timeout);
  if (r.timedOut) return warn(name, 'Sign-in check timed out.', fix);
  if (claude) {
    const loggedIn = json(r.out)?.loggedIn;
    if (loggedIn === true) return pass(name, 'Signed in.');
    if (loggedIn === false) return fail(name, 'Not signed in.', fix);
  } else {
    const text = r.out + '\n' + r.err;
    if (/^logged in\b/im.test(text)) return pass(name, 'Signed in.');
    if (/^not logged in\b/im.test(text)) return fail(name, 'Not signed in.', fix);
  }
  return warn(name, 'Could not read the sign-in answer.', fix);
}

// The home Codex itself reads for its config, resolved the same way `src/config.mjs:54` resolves it for
// everything else (`config` exposes no `codexHome` of its own): `CODEX_HOME`, else `~/.codex`.
const codexHome = () => expand(process.env.CODEX_HOME || '~/.codex');
const codexConfig = () => path.resolve(codexHome(), 'config.toml');

// A queued turn can spend time refreshing writers after reading this file.
export function codexTrustRevision() {
  try {
    const stat = fs.statSync(codexConfig(), { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
  } catch { return null; }
}

const real = (dir) => {
  try { return fs.realpathSync.native(dir); } catch { return null; }
};
const below = (dir, root) => root && dir.startsWith(root + path.sep);

// The roots themselves can have aliases (e.g. /var and /private/var on macOS).
function trustPaths(dir, target) {
  const names = new Set([path.resolve(dir)]);
  if (target) {
    names.add(target);
    for (const root of [os.homedir(), config.projectsDir]) {
      const resolved = real(root);
      if (below(target, resolved)) names.add(path.join(root, path.relative(resolved, target)));
    }
  }
  return [...names];
}

// Check both names. A link inside an allowed folder must not lead outside it.
export function launchFolder(folder, trees = []) {
  if (typeof folder !== 'string' || !folder.trim()) throw new Error('Choose a folder for the session.');
  const dir = path.resolve(folder);
  const roots = [os.homedir(), config.projectsDir];
  const target = roots.some(root => below(dir, root)) && real(dir);
  if (!target || !roots.some(root => below(target, real(root))) || !fs.statSync(target).isDirectory()) {
    throw new Error('This folder does not exist.');
  }
  if (trees.length && !trees.some(({ dir: tree }) => {
    const root = real(tree);
    return (dir === tree || below(dir, tree)) && (target === root || below(target, root));
  })) throw new Error(`This feature works in its worktree (${trees.map((w) => w.dir).join(', ')}). Start the session there.`);
  return { dir, target };
}

function claudeTrustRow(dirs) {
  const name = 'Claude folder trust';
  const fix = 'Open Claude Code in this folder once and accept trust.';
  let data;
  try { data = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')); }
  catch { return warn(name, 'No trust record for this folder.', fix); }
  const answers = dirs.map(dir => data?.projects?.[dir]?.hasTrustDialogAccepted);
  if (answers.includes(false)) return fail(name, 'Folder trust was declined.', fix);
  if (answers.includes(true)) return pass(name, 'Folder is trusted.');
  return warn(name, 'No trust record for this folder.', fix);
}

const unreadableTrust = () => warn('Codex folder trust', 'Could not read Codex folder trust.', 'Check config.toml and Python 3.11 or newer.');

// The interpreter itself must be independent of the folder whose trust we are
// checking. Ignore relative PATH entries and Python's user site and import path.
async function codexTrustRow(dirs, target) {
  const name = 'Codex folder trust';
  const fix = 'Run `codex` in this folder once and trust it.';
  const file = codexConfig();
  if (!fs.existsSync(file)) return warn(name, 'No trust record for this folder.', fix);
  const candidates = config.profile.python ? [config.profile.python] : PYTHON_CANDIDATES;
  const eligible = candidate => resolveExecutable(candidate, target, { allowLocal: false });
  const deadline = performance.now() + 1000;
  const args = ['-I', '-S', path.join(import.meta.dirname, 'codex-trust.py'), file, ...dirs];
  for (const [i, candidate] of candidates.entries()) {
    const python = eligible(candidate);
    if (!python) continue;
    // Reserve time only for a usable path. Resolve it again before invoking it
    // since an earlier shim may have run in the meantime.
    const hasFallback = candidates.slice(i + 1).some(eligible);
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) break;
    const timeout = hasFallback ? Math.ceil(remaining / 2) : remaining;
    const r = await command(python.file, args, timeout);
    if (r.code !== 0) continue;
    switch (r.out.trim()) {
      case 'declined': return fail(name, 'Folder trust is not set to trusted.', fix);
      case 'trusted': return pass(name, 'Folder is trusted.');
      case 'unknown': return warn(name, 'No trust record for this folder.', fix);
      case 'invalid': return null;
    }
  }
  return null;
}

const LABEL = { claude: 'Claude', codex: 'Codex' };
export function launchExecutable(provider, target) {
  if (provider === 'codex') return resolveExecutable(config.codexBin, target);
  if (provider === 'claude') return resolveExecutable(config.claudeBin, target);
  return null;
}
const TRUST = { claude: claudeTrustRow, codex: codexTrustRow };

export function folderTrust(provider, dir, target) {
  if (!Object.hasOwn(TRUST, provider)) return null;
  return TRUST[provider](trustPaths(dir, target), target);
}

const CACHE_MS = 60_000;
const cache = new Map();

async function providerRows(provider, executable) {
  const label = LABEL[provider], file = executable?.file;
  const deadline = performance.now() + 5000;
  const current = () => !file || resolveExecutable(file)?.identity === executable.identity;
  const changed = () => [fail(label + ' CLI', 'The executable changed.', 'Check the CLI path and try again.'),
    skip(label + ' auth', 'CLI unavailable.')];
  if (!current()) return changed();
  const cli = await cliRow(label, file);
  if (!current()) return changed();
  const remaining = Math.min(4000, Math.floor(deadline - performance.now()));
  return [cli, await signInRow(label, file, cli.status === 'pass', remaining)];
}

// Three rows per provider, in order: CLI, sign-in, folder trust. Claude and Codex only; any other provider
// (an external executor, which this tool cannot observe at all) gets no check. The CLI and sign-in rows are
// cached per provider and executable for 60 s. Read folder trust fresh every call.
export async function preflightFor({ provider, dir, target = real(dir), executable = launchExecutable(provider, target) }) {
  if (!Object.hasOwn(LABEL, provider)) return { ok: true, blocked: false, checks: [] };
  const now = Date.now();
  const readTrust = () => folderTrust(provider, dir, target);
  // A checkout can supply the command even through PATH or an absolute link.
  // Read trust before running it and again after a slow probe.
  if (executable?.local) {
    const trust = await readTrust();
    const blocked = trust?.status === 'fail';
    if (blocked || !trust) {
      const skipped = kind => skip(LABEL[provider] + ' ' + kind, 'Local command skipped.');
      return { ok: !blocked, blocked, checks: [skipped('CLI'), skipped('auth'), trust ?? unreadableTrust()] };
    }
  }
  const key = provider + ':' + executable?.identity;
  for (const [k, value] of cache) if (now - value.at >= CACHE_MS) cache.delete(k);
  let entry = cache.get(key);
  if (!entry) {
    entry = { at: now, rows: providerRows(provider, executable) };
    cache.set(key, entry);
  }
  const checks = [...await entry.rows, await readTrust() ?? unreadableTrust()];
  const blocked = checks.some((c) => c.status === 'fail');
  return { ok: !blocked, blocked, checks };
}
