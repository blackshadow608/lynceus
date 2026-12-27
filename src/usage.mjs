import { createUsageRegistry, meter, retryDelay } from './usage-providers.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { config } from './config.mjs';
import { createLocalUsageCache } from './codex-usage.mjs';

// Claude usage limits, from two sources, no login token:
//  1. the status line files (one JSON per session, written after every reply): fast, session and week.
//  2. `claude -p "/usage"`: a local command, no cost, about 5 s: session, week and the per-model week.
// Usage credits (money spent) are in neither: only the interactive /usage screen shows them.

const DIR = process.env.LYNCEUS_USAGE_DIR || path.join(os.homedir(), '.local/share/agent-deck/context-usage');
const EVERY_MS = 10 * 60_000, MIN_FORCED_MS = 30_000;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// Two shapes: the collector's `used_percent` + ISO time, and Claude's raw `used_percentage` + epoch seconds.
const windowOf = (w) => {
  if (!w || typeof w !== 'object') return null;
  const used = w.used_percent ?? w.used_percentage;
  if (typeof used !== 'number' && (typeof used !== 'string' || !used.trim())) return null;
  const pct = Number(used);
  const r = w.resets_at;
  const resetsAt = typeof r === 'number' ? r * 1000 : Date.parse(r);
  return Number.isFinite(pct) && pct >= 0 && pct <= 100 && Number.isFinite(resetsAt) ? { pct, resetsAt } : null;
};

export function readStatusFiles(dir = DIR, now = Date.now()) {
  const best = {};
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return null; }
  for (const n of names) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { continue; }
    if (!j || typeof j !== 'object') continue;
    const rl = j.rate_limits || j;
    const at = typeof j.captured_at === 'number' ? j.captured_at * 1000 : Date.parse(j.captured_at);
    const session = windowOf(rl.five_hour), week = windowOf(rl.seven_day);
    if (!Number.isFinite(at) || at > now + 60_000 || (!session && !week)) continue;
    for (const [key, value] of Object.entries({ session, week })) {
      if (value && (!best[key] || at > best[key].at)) best[key] = { ...value, at };
    }
  }
  return best.session || best.week ? { ...best, at: Math.max(best.session?.at || 0, best.week?.at || 0) } : null;
}

// The epoch ms of a wall-clock time in a time zone.
function zoned(y, mo, d, h, mi, tz) {
  const utc = Date.UTC(y, mo, d, h, mi);
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  const off = (t) => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - t;
  };
  return utc - off(utc - off(utc));
}

// "36% used · resets Dec 1 at 8:19pm (Europe/Madrid)"
function parseWindow(rest, now) {
  const m = /^\s*(\d+(?:\.\d+)?)% used(?:\s*·\s*resets (\w{3})\w* (\d+)(?: at (\d+)(?::(\d+))?\s*([ap]m))?(?: \(([^)]+)\))?)?/i.exec(rest);
  if (!m || Number(m[1]) > 100) return null;
  const out = { pct: Number(m[1]), resetsAt: null };
  const mo = MONTHS.indexOf((m[2] || '').toLowerCase());
  if (mo >= 0 && m[4]) {
    const tz = m[7] || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const h = Number(m[4]) % 12 + (m[6].toLowerCase() === 'pm' ? 12 : 0);
    const year = new Date(now).getFullYear();
    try {
      let t = zoned(year, mo, Number(m[3]), h, Number(m[5] || 0), tz);
      if (t < now - 180 * 86400_000) t = zoned(year + 1, mo, Number(m[3]), h, Number(m[5] || 0), tz);
      out.resetsAt = t;
    } catch { /* unknown zone: no time */ }
  }
  return out;
}

export function parseUsageText(text, now = Date.now()) {
  const r = { session: null, week: null, models: [] };
  for (const line of String(text).split('\n')) {
    let m;
    if ((m = /^\s*Current session:\s*(.*)$/.exec(line))) r.session = parseWindow(m[1], now);
    else if ((m = /^\s*Current week \(all models\):\s*(.*)$/.exec(line))) r.week = parseWindow(m[1], now);
    else if ((m = /^\s*Current week \(([^)]+)\):\s*(.*)$/.exec(line))) {
      const w = parseWindow(m[2], now);
      if (w) r.models.push({ name: m[1], ...w });
    }
  }
  return r.session || r.week || r.models.length ? r : null;
}

let last = null;      // { at, ...parsed } of the last good /usage run
let lastError = null, failures = 0, signedOut = false;
let running = null;
let lastAttempt = -Infinity;

const local = createLocalUsageCache({
  async readAccount() {
    // Only test markers imply isolation. Production may redirect both directories.
    const scratch = process.env.NODE_TEST_CONTEXT || process.env.STUB_STATE;
    if (scratch && !process.env.LYNCEUS_CODEX) return null;
    const { codexRateLimits } = await import('./codex-runtime.mjs');
    return codexRateLimits();
  },
  async readSessions() {
    const { allSessions, sessionSource } = await import('./store.mjs');
    return allSessions().map((session) => session.provider === 'codex'
      ? { ...session, file: sessionSource(session.id) } : session);
  },
});

export function parseClaudeProbe(res) {
  if (res?.num_turns || res?.total_cost_usd || Object.entries(res?.usage || {}).some(([k, v]) => k.endsWith('_tokens') && v > 0))
    throw new Error('Unexpected usage from the CLI. Check Claude Code compatibility.');
  const parsed = !res?.is_error && typeof res?.result === 'string' && parseUsageText(res.result);
  if (parsed) return parsed;
  if (/not logged in|sign in|login required|please run .?login/i.test(res?.result)) throw new Error('Sign in to Claude Code.');
  throw new Error('Unsupported Claude /usage response. Check the CLI version.');
}

export const CLAUDE_USAGE_ARGS = Object.freeze(['-p', '/usage', '--output-format', 'json',
  '--safe-mode', '--tools', '', '--no-session-persistence']);

export function runUsage(bin = config.claudeBin, timeout = 12_000) {
  return new Promise((resolve, reject) => {
    execFile(bin, CLAUDE_USAGE_ARGS, { cwd: os.tmpdir(), timeout, killSignal: 'SIGKILL', maxBuffer: 512 * 1024 },
      (error, stdout) => {
        if (error?.code === 'ENOENT') return reject(new Error('Cannot start Claude Code. Check the CLI path.'));
        if (error?.killed) return reject(new Error('Claude usage check timed out.'));
        let res;
        try { res = JSON.parse(stdout); } catch { return reject(new Error('Claude returned invalid JSON.')); }
        try {
          const parsed = parseClaudeProbe(res);
          if (error) throw new Error('Claude usage check failed.');
          resolve(parsed);
        } catch (e) { reject(e); }
      });
  });
}

// One call at a time. Not more often than every 10 minutes, unless forced (the panel opens): then every 30 s.
export function refreshUsage({ force = false } = {}) {
  // A scratch server may have a real CLI on PATH even with an empty HOME.
  if ((process.env.NODE_TEST_CONTEXT || process.env.STUB_STATE) && !process.env.LYNCEUS_CLAUDE) return Promise.resolve();
  if (running) return running;
  const age = Date.now() - Math.max(lastAttempt, last?.at ?? -Infinity);
  if (age < (force ? MIN_FORCED_MS : retryDelay(EVERY_MS, failures))) return Promise.resolve();
  lastAttempt = Date.now();
  running = runUsage()
    .then((p) => { last = { at: Date.now(), ...p }; lastError = null; failures = 0; signedOut = false; })
    .catch((e) => {
      lastError = e.message;
      failures++;
      if (lastError.startsWith('Sign in')) signedOut = true;
      if (signedOut || lastError.startsWith('Cannot start')) last = null;
    })
    .finally(() => { running = null; });
  return running;
}

const FILE_NOTE = 'Optional snapshots from a local status line collector.';
const CMD_NOTE = 'The command claude -p "/usage" (runs locally, costs nothing).';
const ACCOUNT_NOTE = 'Read directly from Codex every five minutes and when you refresh.';
const LOG_NOTE = 'Local fallback only before the first account reading. Check the observation time.';
const ESTIMATE_NOTE = 'Token quota estimates are unavailable: indexed token totals do not establish how the provider calculates its account limits.';
function claudeView({ now, files }) {
  const state = signedOut ? 'signed-out' : lastError?.startsWith('Cannot start') ? 'missing' : undefined;
  if (state === 'signed-out') files = null;
  const f = (w) => w && files && { ...w, at: w.at ?? files.at, source: 'status line file' };
  const c = (w) => w && last && { ...w, at: last.at, source: 'claude -p "/usage"' };
  const models = last?.models || [];
  const meters = [
    meter('session', 'Session', [f(files?.session), c(last?.session)], now, '5h'),
    meter('week', 'Week', [f(files?.week), c(last?.week)], now, '7d'),
    ...models.map((model, i) => meter(i ? 'model-' + i : 'model', model.name + ' week', [c(model)], now, '7d')),
  ];
  if (!models.length) meters.push({ key: 'model', label: 'Model week', none: true });
  return {
    meters, state,
    sources: [{ name: 'Status line files', note: FILE_NOTE, at: files?.at ?? null }, { name: 'Usage command', note: CMD_NOTE, at: last?.at ?? null, error: lastError }],
    refreshing: !!running,
  };
}

function codexView({ now, indexed }) {
  const { account } = indexed;
  // A weekly-only account must never inherit an old five-hour log observation.
  const blocked = ['signed-out', 'missing'].includes(account?.state);
  const limits = blocked ? null : account?.limits ?? indexed.limits;
  return {
    meters: [meter('session', 'Session', [limits?.session], now, '5h'),
      meter('week', 'Week', [limits?.week], now, '7d')],
    sources: [
      { name: 'Codex account', note: ACCOUNT_NOTE, at: account?.at ?? null, error: account?.error ?? null },
      { name: 'Codex rollout logs', note: LOG_NOTE, at: Math.max(indexed.limits?.session?.at || 0, indexed.limits?.week?.at || 0) || null, error: indexed.error },
    ],
    refreshing: !!indexed.refreshing,
    state: account?.state ?? (account?.limits ? 'ready' : undefined),
  };
}

const registry = createUsageRegistry([
  { id: 'claude', label: 'Claude', snapshot: claudeView, refresh: refreshUsage },
  { id: 'codex', label: 'Codex', snapshot: codexView, refresh: local.refresh },
]);

export function usageView(now = Date.now(), files = readStatusFiles(DIR, now), indexed = local.view()) {
  const providers = registry.view({ now, files, indexed, estimateNote: ESTIMATE_NOTE });
  // Keep the legacy Claude credit guard independent of informational provider quotas.
  const { sources, refreshing } = providers.claude;
  const meters = providers.claude.meters.slice(0, 3);
  const full = meters.filter(m => !m.none && !m.stale && m.pct === 100).map(m => m.label);
  return { meters, full, sources, refreshing, providers,
    index: { at: indexed.at ?? null, refreshing: !!indexed.refreshing, error: indexed.error ?? null } };
}

// The spent limits in words, for the MCP-only usage rule (docs/mcp.md): "Week at 100%, resets 2026-12-10 08:00Z".
// Null when no meter is full (`full` of `usageView`).
export function limitSpent(view = usageView()) {
  if (!view.full.length) return null;
  const at = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')}Z`;
  return view.meters.filter((m) => view.full.includes(m.label)).map((m) => `${m.label} at ${m.pct}%, resets ${m.resetsAt ? at(m.resetsAt) : 'at a time not known'}`).join('; ');
}

export function startUsagePolling() {
  registry.refresh();
  setInterval(() => registry.refresh(), 60_000).unref();
}

export async function usageOp(body) {
  if (body?.refresh) await registry.refresh({ force: true });
  return usageView();
}
