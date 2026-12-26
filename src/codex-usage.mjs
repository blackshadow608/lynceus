import { retryDelay } from './usage-providers.mjs';
import fs from 'node:fs';
import readline from 'node:readline';
import zlib from 'node:zlib';

const MINUTE = 60_000;
const SESSION_MINUTES = 5 * 60;
const WEEK_MINUTES = 7 * 24 * 60;

// The keyed account bucket wins over the single-bucket response of older clients.
// Primary can be weekly. A missing duration says nothing about the window.
function accountBucket(raw) {
  const buckets = raw?.rateLimitsByLimitId;
  const legacy = raw?.rateLimits;
  // Older single-bucket clients can omit limitId. Never infer the account
  // from an unnamed summary when other metered buckets are present.
  const limits = buckets?.codex ?? (legacy?.limitId === 'codex' ||
    (legacy?.limitId == null && !Object.keys(buckets ?? {}).length) ? legacy : null);
  return limits && (limits.limitId == null || limits.limitId === 'codex') ? limits : null;
}

function validWindow(w) {
  return Number.isFinite(w?.windowDurationMins) && w.windowDurationMins > 0 &&
    Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100;
}

// A valid model-specific response says nothing about account-wide capacity.
function modelOnly(raw) {
  const buckets = raw?.rateLimitsByLimitId;
  const entries = buckets && typeof buckets === 'object' && !Array.isArray(buckets) ? Object.entries(buckets) : [];
  if (!entries.length && raw?.rateLimits?.limitId) entries.push([raw.rateLimits.limitId, raw.rateLimits]);
  return !accountBucket(raw) && entries.length > 0 && entries.every(([name, bucket]) =>
    name && name !== 'codex' && bucket && (bucket.limitId == null || bucket.limitId === name) &&
    [bucket.primary, bucket.secondary].some(validWindow));
}

export function parseCodexAccountLimits(raw, at = Date.now()) {
  const limits = accountBucket(raw);
  const result = {};
  if (!limits) return result;
  for (const window of [limits.primary, limits.secondary]) {
    if (!validWindow(window)) continue;
    const { usedPercent: pct, windowDurationMins: minutes, resetsAt } = window;
    const key = minutes === SESSION_MINUTES ? 'session' : minutes === WEEK_MINUTES ? 'week' : null;
    if (!key) continue;
    const reset = Number.isFinite(resetsAt) && resetsAt > 0 ? resetsAt * 1000 : null;
    result[key] = { pct, resetsAt: reset, at, source: 'Codex account' };
  }
  return result;
}

// A rollout's token_count event may include an account-wide rate-limit snapshot.
// Ignore model-specific buckets and use the actual window duration when supplied.
export function parseCodexRateLimits(event) {
  const payload = event?.payload;
  const limits = payload?.rate_limits;
  const at = Date.parse(event?.timestamp);
  if (event?.type !== 'event_msg' || payload?.type !== 'token_count' || !limits ||
      (limits.limit_id != null && limits.limit_id !== 'codex') || !Number.isFinite(at)) return null;
  const result = {};
  for (const [fallback, window] of [['session', limits.primary], ['week', limits.secondary]]) {
    if (!window || !Number.isFinite(window.used_percent) || window.used_percent < 0 || window.used_percent > 100) continue;
    const duration = window.window_minutes;
    const key = duration == null ? fallback : duration === SESSION_MINUTES ? 'session' : duration === WEEK_MINUTES ? 'week' : null;
    if (!key) continue;
    const resetsAt = Number.isFinite(window.resets_at) && window.resets_at > 0 ? window.resets_at * 1000 : null;
    result[key] = { pct: window.used_percent, resetsAt, at, source: 'Codex rollout log' };
  }
  return result.session || result.week ? result : null;
}

function newestCodexWindows(...snapshots) {
  const result = {};
  for (const snapshot of snapshots) {
    for (const key of ['session', 'week']) {
      const meter = snapshot?.[key];
      if (meter && (!result[key] || meter.at >= result[key].at)) result[key] = meter;
    }
  }
  return result;
}

// Stream the local log asynchronously. Only parse lines that might contain a rate-limit snapshot.
// A partially written last line and records from older clients without limits are harmless.
export async function readCodexRateLimits(file) {
  const input = fs.createReadStream(file);
  const stream = file.endsWith('.gz') ? input.pipe(zlib.createGunzip()) : input;
  if (stream !== input) input.on('error', (err) => stream.destroy(err));
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let latest = {};
  try {
    for await (const line of lines) {
      if (!line.includes('"rate_limits"') || !line.includes('"token_count"')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const snapshot = parseCodexRateLimits(event);
      if (snapshot) latest = newestCodexWindows(latest, snapshot);
    }
  } finally {
    lines.close();
    stream.destroy();
    input.destroy();
  }
  return latest;
}

// Store summaries contain whole-session totals. For trailing periods, sum whole totals of
// sessions observed in the period; the index cannot allocate tokens to individual windows.
const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheCreate'];
const emptyTokens = () => Object.fromEntries(TOKEN_FIELDS.map((key) => [key, { total: null, sessions: 0 }]));

function addTokens(totals, { tokens, reportedTokens }) {
  for (const key of TOKEN_FIELDS) {
    if (reportedTokens && !reportedTokens.includes(key)) continue;
    const value = tokens?.[key];
    if (!Number.isFinite(value) || value < 0) continue;
    const token = totals[key];
    token.total = (token.total ?? 0) + value;
    token.sessions++;
  }
}

export function observedSessionStats(sessions, now = Date.now()) {
  const stats = Object.fromEntries(['claude', 'codex'].map((provider) => [provider, {
    sessions: 0, recentSession: 0, recentWeek: 0, at: now,
    tokens: emptyTokens(), recentTokens: { session: emptyTokens(), week: emptyTokens() },
  }]));
  for (const session of sessions) {
    const provider = session.provider || (session.id?.startsWith('codex:') ? 'codex' : 'claude');
    const stat = stats[provider];
    if (!stat) continue;
    stat.sessions++;
    const end = Date.parse(session.endTs || session.startTs);
    const start = Date.parse(session.startTs || session.endTs);
    if (start <= now && end >= now - SESSION_MINUTES * MINUTE) {
      stat.recentSession++;
      addTokens(stat.recentTokens.session, session);
    }
    if (start <= now && end >= now - WEEK_MINUTES * MINUTE) {
      stat.recentWeek++;
      addTokens(stat.recentTokens.week, session);
    }
    addTokens(stat.tokens, session);
  }
  return stats;
}

// Keep the successful local data and deduplicate refreshes. Unchanged indexed files retain
// their parsed snapshots so polling does not repeatedly read historical transcripts.
export function createLocalUsageCache({ readSessions, readAccount, readLimits = readCodexRateLimits,
  now = Date.now, intervalMs = MINUTE, forcedMs = 30_000 }) {
  let last = null, lastAttempt = -Infinity, error = null, running = null;
  let allowLogFallback = true;
  let account = null, accountAttempt = -Infinity, failures = 0, accountId;
  const files = new Map();

  async function refreshAccount() {
    let state = 'unavailable';
    try {
      const raw = await readAccount();
      const at = now();
      if (raw?.accountId && raw.accountId !== accountId) {
        accountId = raw.accountId;
        files.clear();
        account = null;
        if (last) last.limits = {};
      }
      const limits = parseCodexAccountLimits(raw, at);
      const bucket = accountBucket(raw);
      const validAccount = bucket && ([bucket.primary, bucket.secondary].some(validWindow) ||
        (bucket.primary === null && bucket.secondary === null));
      if (validAccount || modelOnly(raw)) {
        allowLogFallback = false;
        failures = 0;
        account = { limits, at, error: null };
        return;
      }
    } catch (error) {
      if (['missing', 'signed-out'].includes(error?.state)) state = error.state;
    }
    failures++;
    if (state === 'signed-out') allowLogFallback = false;
    if (!allowLogFallback && account?.state === 'signed-out' && state === 'unavailable') state = 'signed-out';
    if (state !== 'unavailable') {
      files.clear();
      if (last) last.limits = {};
    }
    const keep = state === 'unavailable' && account?.limits;
    account = { limits: keep ? account?.limits : null, at: account?.at ?? null, state,
      error: state === 'missing' ? 'Check the Codex CLI path.' : state === 'signed-out' ? 'Sign in to Codex.' : 'Could not read Codex account limits.' };
  }

  function refresh({ force = false } = {}) {
    if (running) return running;
    const start = now();
    const accountDue = readAccount && start - accountAttempt >= (force ? forcedMs : retryDelay(5 * MINUTE, failures));
    if (!accountDue && start - lastAttempt < (force ? forcedMs : intervalMs)) return Promise.resolve();
    lastAttempt = start;
    running = Promise.resolve().then(async () => {
      if (accountDue) {
        accountAttempt = start;
        await refreshAccount();
      }
      const sessions = await readSessions();
      const at = now();
      const stats = observedSessionStats(sessions, at);
      last = { ...last, at, stats };
      // Rollouts carry no reliable owner identity. Never mix them into an identified account.
      if (!allowLogFallback || accountId || ['signed-out', 'missing'].includes(account?.state)) {
        last.limits = {};
        error = null;
        return;
      }
      let limits = {};
      const seen = new Set();
      const codexSessions = sessions.filter((session) => session.provider === 'codex');
      const logs = codexSessions.filter((session) => session.file).sort((a, b) => b.mtime - a.mtime);
      let unreadable = codexSessions.length - logs.length;
      for (const session of logs) {
        const { file, mtime, size } = session;
        seen.add(file);
        let cached = files.get(file);
        if (!cached || cached.mtime !== mtime || cached.size !== size) {
          try {
            cached = { mtime, size, snapshot: await readLimits(file) };
            files.set(file, cached);
          } catch { unreadable++; }
        }
        limits = newestCodexWindows(limits, cached?.snapshot);
        // Make newly found snapshots available during the background pass over historical files.
        last.limits = newestCodexWindows(last.limits, cached?.snapshot);
      }
      for (const file of files.keys()) if (!seen.has(file)) files.delete(file);
      last = { at, stats, limits };
      error = unreadable ? `${unreadable} indexed Codex log${unreadable === 1 ? '' : 's'} could not be read.` : null;
    }).catch(() => { error = 'Local session index could not be read.'; })
      .finally(() => { running = null; });
    return running;
  }

  return { refresh, view: () => ({ ...last, account, error, refreshing: !!running }) };
}
