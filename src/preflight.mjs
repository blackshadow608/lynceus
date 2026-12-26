// Fast, per-folder readiness before a session starts: no claude -p, no /usage, no catalog, no network, no fork.
// The deep, on-demand check (claude -p /usage, the model and effort catalog) stays in provider-health.mjs.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.mjs';

const row = (name, status, message, fix = '') => ({ name, status, message, fix });
const pass = (name, message) => row(name, 'pass', message);
const fail = (name, message, fix) => row(name, 'fail', message, fix);
const warn = (name, message, fix) => row(name, 'warn', message, fix);
const skip = (name, message, fix) => row(name, 'skip', message, fix);

const expand = (p) => (typeof p === 'string' && p ? (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p) : null);
const json = (text) => { try { return JSON.parse(text); } catch { return null; } };

function command(file, args, timeout = 4000) {
  return new Promise((resolve) => {
    const bin = file.includes('/') ? path.resolve(file) : file;
    const child = execFile(bin, args, { cwd: os.tmpdir(), timeout, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 },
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

function claudeTrustRow(dir) {
  const name = 'Claude folder trust';
  const fix = 'Open Claude Code in this folder once and accept trust.';
  const resolved = path.resolve(dir);
  let data;
  try { data = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')); }
  catch { return warn(name, 'No trust record for this folder.', fix); }
  const accepted = data?.projects?.[resolved]?.hasTrustDialogAccepted;
  if (accepted === true) return pass(name, 'Folder is trusted.');
  if (accepted === false) return fail(name, 'Folder trust was declined.', fix);
  return warn(name, 'No trust record for this folder.', fix);
}

// No TOML parser (zero dependencies): a narrow line scan for the section header and the `trust_level`
// line inside it, nothing else. Never written, and no flag that grants trust is ever passed to Codex.
function codexTrustRow(dir) {
  const name = 'Codex folder trust';
  const fix = 'Run `codex` in this folder once and trust it.';
  const resolved = path.resolve(dir);
  let text;
  try { text = fs.readFileSync(path.join(codexHome(), 'config.toml'), 'utf8'); }
  catch { return warn(name, 'No trust record for this folder.', fix); }
  const header = `[projects."${resolved}"]`;
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === header);
  if (start === -1) return warn(name, 'No trust record for this folder.', fix);
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('[')) break;
    const m = /^trust_level\s*=\s*"([^"]*)"/.exec(line);
    if (m) return m[1] === 'trusted' ? pass(name, 'Folder is trusted.') : fail(name, 'Folder trust is not set to trusted.', fix);
  }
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
// cached per provider for 60 s; the trust row is a cheap file read, so it is read fresh every call.
export async function preflightFor({ provider, dir }) {
  if (!Object.hasOwn(LABEL, provider)) return { ok: true, blocked: false, checks: [] };
  const now = Date.now();
  let entry = cache.get(provider);
  if (!entry || now - entry.at >= CACHE_MS) {
    entry = { at: now, rows: providerRows(LABEL[provider], BIN[provider]()) };
    cache.set(provider, entry);
  }
  const checks = [...await entry.rows, TRUST[provider](dir)];
  const blocked = checks.some((c) => c.status === 'fail');
  return { ok: !blocked, blocked, checks };
}
