// Fast, per-folder readiness before a session starts: no claude -p, no /usage, no catalog, no network, no fork.
// The deep, on-demand check (claude -p /usage, the model and effort catalog) stays in provider-health.mjs.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config, providerExecutable } from './config.mjs';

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

// Ignore multiline examples without treating a delimiter in a comment or a
// single-line string as an opening quote. Keep the surrounding table active.
function* tomlLines(text) {
  let multiline = '';
  for (const raw of text.split('\n')) {
    const inside = !!multiline;
    let quote = '';
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (c === '\\' && (quote || multiline) === '"') { i++; continue; }
      if (multiline) {
        if (raw.startsWith(multiline.repeat(3), i)) {
          // A run of four or five quotes ends with the closing delimiter.
          while (raw[i + 1] === multiline) i++;
          multiline = '';
        }
      } else if (quote) {
        if (c === quote) quote = '';
      } else if (c === '#') break;
      else if (c === '"' || c === "'") {
        if (raw.startsWith(c.repeat(3), i)) { multiline = c; i += 2; }
        else quote = c;
      }
    }
    if (!inside && !multiline) yield raw.trim();
  }
}

// No TOML parser (zero dependencies): a narrow line scan for the section header and the `trust_level`
// line inside it, nothing else. Never written, and no flag that grants trust is ever passed to Codex.
function codexTrustRow(dirs) {
  const name = 'Codex folder trust';
  const fix = 'Run `codex` in this folder once and trust it.';
  let text;
  try { text = fs.readFileSync(path.join(codexHome(), 'config.toml'), 'utf8'); }
  catch { return warn(name, 'No trust record for this folder.', fix); }
  let matches = false, trusted = false;
  for (const line of tomlLines(text)) {
    if (line.startsWith('[')) {
      const header = /^\[\s*(?:projects|"projects"|'projects')\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/.exec(line);
      const key = header?.[1];
      matches = !!key && dirs.includes(key.startsWith("'") ? key.slice(1, -1) : json(key));
    } else if (matches) {
      const m = /^(?:trust_level|"trust_level"|'trust_level')\s*=\s*(?:"([^"\\]*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
      if (!m) continue;
      if ((m[1] ?? m[2]) !== 'trusted') return fail(name, 'Folder trust is not set to trusted.', fix);
      trusted = true;
    }
  }
  if (trusted) return pass(name, 'Folder is trusted.');
  return warn(name, 'No trust record for this folder.', fix);
}

const LABEL = { claude: 'Claude', codex: 'Codex' };
const BIN = { claude: () => config.claudeBin, codex: () => config.codexBin };
const TRUST = { claude: claudeTrustRow, codex: codexTrustRow };

const CACHE_MS = 60_000;
const cache = new Map();

async function providerRows(label, file) {
  const deadline = performance.now() + 5000;
  const cli = await cliRow(label, file);
  const remaining = Math.min(4000, Math.floor(deadline - performance.now()));
  return [cli, await signInRow(label, file, cli.status === 'pass', remaining)];
}

// Three rows per provider, in order: CLI, sign-in, folder trust. Claude and Codex only; any other provider
// (an external executor, which this tool cannot observe at all) gets no check. The CLI and sign-in rows are
// cached per provider and executable for 60 s. Read folder trust fresh every call.
export async function preflightFor({ provider, dir, target = real(dir) }) {
  if (!Object.hasOwn(LABEL, provider)) return { ok: true, blocked: false, checks: [] };
  const now = Date.now();
  const configured = BIN[provider]();
  const file = providerExecutable(configured, dir);
  // A relative command can be code from the checkout itself. Respect a known
  // refusal before running it, and still reread trust after a slow probe.
  if (file !== configured) {
    const trust = TRUST[provider](trustPaths(dir, target));
    if (trust.status === 'fail') {
      const skipped = kind => skip(LABEL[provider] + ' ' + kind, 'Folder trust was declined.');
      return { ok: false, blocked: true, checks: [skipped('CLI'), skipped('auth'), trust] };
    }
  }
  const key = provider + ':' + file;
  for (const [k, value] of cache) if (now - value.at >= CACHE_MS) cache.delete(k);
  let entry = cache.get(key);
  if (!entry) {
    entry = { at: now, rows: providerRows(LABEL[provider], file) };
    cache.set(key, entry);
  }
  const checks = [...await entry.rows, TRUST[provider](trustPaths(dir, target))];
  const blocked = checks.some((c) => c.status === 'fail');
  return { ok: !blocked, blocked, checks };
}
