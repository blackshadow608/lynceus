import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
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
  if (used == null || used === '') return null;
  const pct = Number(used);
  const r = w.resets_at;
  const resetsAt = typeof r === 'number' ? r * 1000 : Date.parse(r);
  return Number.isFinite(pct) && pct >= 0 && Number.isFinite(resetsAt) ? { pct, resetsAt } : null;
};

export function readStatusFiles(dir = DIR) {
  let best = null;
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return null; }
  for (const n of names) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { continue; }
    if (!j || typeof j !== 'object') continue;
    const rl = j.rate_limits || j;
    const at = typeof j.captured_at === 'number' ? j.captured_at * 1000 : Date.parse(j.captured_at);
    const session = windowOf(rl.five_hour), week = windowOf(rl.seven_day);
    if (!Number.isFinite(at) || (!session && !week)) continue;
    if (!best || at > best.at) best = { at, session, week, file: n };
  }
  return best;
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
  const m = /(\d+(?:\.\d+)?)% used(?:\s*·\s*resets (\w{3})\w* (\d+)(?: at (\d+)(?::(\d+))?\s*([ap]m))?(?: \(([^)]+)\))?)?/i.exec(rest);
  if (!m) return null;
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
let lastError = null;
let running = null;
let lastAttempt = -Infinity;

const local = createLocalUsageCache({
  async readAccount() {
    // Scratch servers often redirect session logs without supplying a Codex stub.
    // Never resolve the real CLI on PATH for those background reads.
    const scratch = process.env.NODE_TEST_CONTEXT || process.env.STUB_STATE ||
      (process.env.LYNCEUS_DATA && process.env.LYNCEUS_CODEX_SESSIONS);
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

function runUsage() {
  return new Promise((resolve, reject) => {
    const child = spawn(config.claudeBin, ['-p', '/usage', '--output-format', 'json'], { cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('"claude -p /usage" gave no answer in 60 s.')); }, 60_000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? `The command "${config.claudeBin}" was not found.` : e.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let res;
      try { res = JSON.parse(out); } catch { return reject(new Error((err || out || `claude stopped with code ${code}`).trim().slice(0, 200))); }
      const parsed = res.is_error ? null : parseUsageText(res.result);
      parsed ? resolve(parsed) : reject(new Error(String(res.result || 'No usage lines in the answer.').slice(0, 200)));
    });
  });
}

// One call at a time. Not more often than every 10 minutes, unless forced (the panel opens): then every 30 s.
export function refreshUsage({ force = false } = {}) {
  if (running) return running;
  const age = Date.now() - Math.max(lastAttempt, last?.at ?? -Infinity);
  if (age < (force ? MIN_FORCED_MS : EVERY_MS)) return Promise.resolve();
  lastAttempt = Date.now();
  running = runUsage()
    .then((p) => { last = { at: Date.now(), ...p }; lastError = null; })
    .catch((e) => { lastError = e.message; })
    .finally(() => { running = null; });
  return running;
}

const FILE_NOTE = 'The status line files that Claude Code sessions write after each reply (~/.local/share/agent-deck/context-usage).';
const CMD_NOTE = 'The command claude -p "/usage" (runs locally, costs nothing).';
const ACCOUNT_NOTE = 'Read directly from Codex every five minutes and when you refresh.';
const LOG_NOTE = 'If the account read fails, limits come from indexed local Codex rollout logs.';
const ESTIMATE_NOTE = 'Token quota estimates are unavailable: indexed token totals do not establish how the provider calculates its account limits.';
const OLD_MS = 30 * 60_000;

// A meter: the newest of the sources for this window. A window whose reset time has passed is stale.
function meter(key, label, cands, now) {
  const c = cands.filter(Boolean).sort((a, b) => b.at - a.at)[0];
  if (!c) return { key, label, none: true, remainingPct: null, estimatedTokensRemaining: null };
  const stale = c.resetsAt != null && c.resetsAt <= now;
  const ageMs = Math.max(0, now - c.at);
  const remainingPct = stale ? null : Math.max(0, Math.round((100 - c.pct) * 10) / 10);
  return { key, label, pct: c.pct, remainingPct, estimatedTokensRemaining: null,
    resetsAt: c.resetsAt, at: c.at, source: c.source, stale, ageMs, aged: ageMs > OLD_MS };
}

function claudeView(now, files) {
  const f = (w) => w && files && { ...w, at: files.at, source: 'status line file' };
  const c = (w) => w && last && { ...w, at: last.at, source: 'claude -p "/usage"' };
  const model = last?.models[0];
  const meters = [
    meter('session', 'Session', [f(files?.session), c(last?.session)], now),
    meter('week', 'Week', [f(files?.week), c(last?.week)], now),
    model ? meter('model', `${model.name} week`, [c(model)], now) : { key: 'model', label: 'Model week', none: true },
  ];
  return {
    meters,
    full: meters.filter((m) => !m.none && !m.stale && m.pct >= 100).map((m) => m.label),
    sources: [{ name: 'Status line files', note: FILE_NOTE, at: files?.at ?? null }, { name: 'Usage command', note: CMD_NOTE, at: last?.at ?? null, error: lastError }],
    refreshing: !!running,
  };
}

export function usageView(now = Date.now(), files = readStatusFiles(), indexed = local.view()) {
  const claude = claudeView(now, files);
  const { account } = indexed;
  // Select a whole snapshot. A weekly-only account has no five-hour meter.
  const limits = account?.limits ?? indexed.limits;
  const codexMeters = [
    meter('session', 'Session', [limits?.session], now),
    meter('week', 'Week', [limits?.week], now),
  ];
  return {
    ...claude,
    providers: {
      claude: { ...claude, stats: indexed.stats?.claude ?? null, estimateNote: ESTIMATE_NOTE },
      codex: {
        meters: codexMeters, stats: indexed.stats?.codex ?? null, estimateNote: ESTIMATE_NOTE,
        sources: [
          { name: 'Codex account', note: ACCOUNT_NOTE, at: account?.at ?? null, error: account?.error ?? null },
          { name: 'Codex rollout logs', note: LOG_NOTE, at: Math.max(indexed.limits?.session?.at || 0, indexed.limits?.week?.at || 0) || null, error: indexed.error },
        ],
        refreshing: !!indexed.refreshing,
      },
    },
    index: { at: indexed.at ?? null, refreshing: !!indexed.refreshing, error: indexed.error ?? null },
  };
}

// The spent limits in words, for the MCP-only usage rule (docs/mcp.md): "Week at 100%, resets 2026-12-10 08:00Z".
// Null when no meter is full (`full` of `usageView`).
export function limitSpent(view = usageView()) {
  if (!view.full.length) return null;
  const at = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')}Z`;
  return view.meters.filter((m) => view.full.includes(m.label)).map((m) => `${m.label} at ${m.pct}%, resets ${m.resetsAt ? at(m.resetsAt) : 'at a time not known'}`).join('; ');
}

export function startUsagePolling() {
  refreshUsage();
  local.refresh();
  setInterval(() => refreshUsage(), EVERY_MS).unref();
  setInterval(() => local.refresh(), 60_000).unref();
}

export async function usageOp(body) {
  if (body?.refresh) await Promise.all([refreshUsage({ force: true }), local.refresh({ force: true })]);
  return usageView();
}
