import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import vm from 'node:vm';
import { parseCodexRateLimits, readCodexRateLimits, observedSessionStats, createLocalUsageCache } from '../src/codex-usage.mjs';
import { limitSpent, parseUsageText, readStatusFiles, usageView } from '../src/usage.mjs';

const now = Date.parse('2026-12-25T12:00:00Z');
const hour = 3600_000;
const epoch = (ms) => ms / 1000;
const window = (pct, minutes, reset = now + hour) => ({ used_percent: pct, window_minutes: minutes, resets_at: epoch(reset) });
const event = (at, primary, secondary, id = 'codex') => ({
  timestamp: new Date(at).toISOString(), type: 'event_msg',
  payload: { type: 'token_count', info: null, rate_limits: { limit_id: id, primary, secondary } },
});

async function scratch(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-usage-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Codex log snapshots use account windows, timestamps and actual durations', () => {
  const both = parseCodexRateLimits(event(now, window(22.5, 300), window(65, 10080, now + 24 * hour)));
  assert.deepEqual(both, {
    session: { pct: 22.5, resetsAt: now + hour, at: now, source: 'Codex rollout log' },
    week: { pct: 65, resetsAt: now + 24 * hour, at: now, source: 'Codex rollout log' },
  });
  assert.deepEqual(parseCodexRateLimits(event(now, window(65, 10080), null)), {
    week: { pct: 65, resetsAt: now + hour, at: now, source: 'Codex rollout log' },
  });
  assert.equal(parseCodexRateLimits(event(now, window(50, 300), null, 'other-model')), null);
  assert.equal(parseCodexRateLimits(event(now, window(50, 60), null)), null);
  assert.equal(parseCodexRateLimits(event(now, window(null, 300), window(101, 10080))), null);
  assert.equal(parseCodexRateLimits(event(now, null, null)), null);
  assert.equal(parseCodexRateLimits(event(now, { used_percent: 8, resets_at: null }, null)).session.resetsAt, null);
  assert.equal(parseCodexRateLimits({ ...event(now, window(10, 300)), timestamp: 'invalid' }), null);
});

test('local log reads keep the latest valid snapshot of each window, including gzip logs', async (t) => {
  const dir = await scratch(t);
  const log = path.join(dir, 'rollout.jsonl');
  const content = [
    event(now - hour, window(12, 300), window(20, 10080)),
    event(now, window(29, 300), null),
    event(now - 1000, window(10, 300), window(25, 10080)),
    event(now + 1000, window(99, 300), window(99, 10080), 'other-model'),
    event(now + 2000, null, null),
  ].map(JSON.stringify).join('\n') + '\n{"timestamp":';
  await fs.writeFile(log, content);
  await fs.writeFile(`${log}.gz`, gzipSync(content));
  const result = await readCodexRateLimits(log);
  assert.equal(result.session.pct, 29);
  assert.equal(result.session.at, now);
  assert.equal(result.week.pct, 25);
  assert.deepEqual(await readCodexRateLimits(`${log}.gz`), result);
  await assert.rejects(readCodexRateLimits(path.join(dir, 'missing.jsonl')));
});

test('provider view reports remaining percentages and expired windows without changing Claude controls', async (t) => {
  const dir = await scratch(t);
  await fs.writeFile(path.join(dir, 'claude.json'), JSON.stringify({ captured_at: epoch(now), rate_limits: {
    five_hour: { used_percentage: 100, resets_at: epoch(now + hour) },
    seven_day: { used_percentage: 40, resets_at: epoch(now + 24 * hour) },
  } }));
  const files = readStatusFiles(dir);
  const limits = parseCodexRateLimits(event(now - hour, window(100, 300, now - 1), window(12.5, 10080, now + hour)));
  const view = usageView(now, files, { limits, at: now });
  const { claude, codex } = view.providers;
  assert.deepEqual(view.meters, claude.meters);
  assert.deepEqual(view.full, ['Session']);
  assert.match(limitSpent(view), /^Session at 100%, resets /);
  assert.equal(claude.meters[0].remainingPct, 0);
  assert.equal(claude.meters[1].remainingPct, 60);
  assert.equal(codex.meters[0].stale, true);
  assert.equal(codex.meters[0].remainingPct, null);
  assert.equal(codex.meters[1].remainingPct, 87.5);
  assert.equal(codex.meters[1].aged, true);
  assert.equal(codex.meters[1].ageMs, hour);
  assert.equal(codex.meters[1].estimatedTokensRemaining, null);
  const liveCodex = parseCodexRateLimits(event(now, window(100, 300), window(100, 10080)));
  assert.equal(limitSpent(usageView(now, null, { limits: liveCodex })), null);
  assert.equal(limitSpent(usageView(now + hour, files, {})), null);
  assert.ok(usageView(now, null, {}).providers.codex.meters.every((m) => m.none && m.remainingPct === null));
});

test('Claude usage text still parses session, week and model meters', () => {
  const parsed = parseUsageText('Current session: 36% used · resets Dec 25 at 2pm (Europe/Madrid)\nCurrent week (all models): 62% used\nCurrent week (Fable): 40% used', now);
  assert.equal(parsed.session.pct, 36);
  assert.equal(parsed.session.resetsAt, now + hour);
  assert.equal(parsed.week.pct, 62);
  assert.deepEqual(parsed.models, [{ name: 'Fable', pct: 40, resetsAt: null }]);
});

test('local stats preserve provider boundaries, unknown metrics and recent activity', () => {
  const sessions = [
    { id: 'a', startTs: new Date(now - 8 * hour).toISOString(), endTs: new Date(now - hour).toISOString(), tokens: { input: 10, output: 4, cacheRead: 20, cacheCreate: 0 } },
    { id: 'b', provider: 'claude', startTs: new Date(now - 8 * 24 * hour).toISOString(), endTs: new Date(now - 8 * 24 * hour).toISOString(), tokens: { input: 5, output: 0, cacheRead: 0, cacheCreate: 2 } },
    { id: 'codex:a', provider: 'codex', startTs: new Date(now - 6 * hour).toISOString(), endTs: new Date(now - 6 * hour).toISOString(), tokens: { input: 50, output: 12, cacheRead: 20, cacheCreate: null } },
    { id: 'codex:b', provider: 'codex', startTs: new Date(now - hour).toISOString(), endTs: new Date(now).toISOString(), tokens: { input: null, output: null, cacheRead: null, cacheCreate: null } },
  ];
  const { claude, codex } = observedSessionStats(sessions, now);
  assert.deepEqual([claude.sessions, claude.recentSession, claude.recentWeek], [2, 1, 1]);
  assert.deepEqual([codex.sessions, codex.recentSession, codex.recentWeek], [2, 1, 2]);
  assert.deepEqual(claude.tokens.input, { total: 15, sessions: 2 });
  assert.deepEqual(claude.tokens.cacheCreate, { total: 2, sessions: 2 });
  assert.deepEqual(codex.tokens.input, { total: 50, sessions: 1 });
  assert.deepEqual(codex.tokens.cacheCreate, { total: null, sessions: 0 });
  assert.deepEqual(claude.recentTokens.session.input, { total: 10, sessions: 1 });
  assert.deepEqual(codex.recentTokens.session.input, { total: null, sessions: 0 });
  assert.deepEqual(codex.recentTokens.week.input, { total: 50, sessions: 1 });
  assert.equal(observedSessionStats([], now).claude.tokens.output.total, null);
});

test('local cache coalesces requests, throttles refreshes and reuses unchanged log snapshots', async () => {
  let clock = now, reads = 0, scans = 0, version = 1, fail = false;
  const cache = createLocalUsageCache({
    now: () => clock, intervalMs: 60, forcedMs: 30,
    readSessions: async () => {
      reads++;
      if (fail) throw new Error('test failure');
      return [{ id: 'codex:a', provider: 'codex', file: 'a', mtime: version, size: version }];
    },
    readLimits: async () => {
      scans++;
      return parseCodexRateLimits(event(now, window(version, 300), null));
    },
  });
  const first = cache.refresh();
  assert.equal(cache.view().refreshing, true);
  assert.equal(cache.refresh({ force: true }), first);
  await first;
  assert.equal(cache.view().limits.session.pct, 1);
  await cache.refresh({ force: true });
  assert.deepEqual([reads, scans], [1, 1]);
  clock += 35;
  await cache.refresh();
  assert.equal(reads, 1);
  await cache.refresh({ force: true });
  assert.deepEqual([reads, scans], [2, 1]);
  clock += 60;
  version++;
  await cache.refresh();
  assert.deepEqual([reads, scans], [3, 2]);
  assert.equal(cache.view().limits.session.pct, 2);
  fail = true;
  clock += 60;
  await cache.refresh();
  assert.equal(cache.view().limits.session.pct, 2);
  assert.match(cache.view().error, /index could not be read/i);
  assert.equal(cache.view().refreshing, false);
});

test('usage header and details render both providers, missing data and indexed tokens', async () => {
  const app = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const section = app.slice(app.indexOf('let usage = null;'), app.indexOf('// ---- live updates'));
  const at = Date.now();
  const limits = parseCodexRateLimits(event(at, window(22, 300, at + hour), null));
  const files = { at, session: { pct: 36, resetsAt: at + hour }, week: { pct: 60, resetsAt: at + 24 * hour } };
  const stats = observedSessionStats([{ id: 'codex:a', provider: 'codex', tokens: { input: 1234 } }], at);
  const view = usageView(at, files, { limits, stats });
  const elements = {
    usage: { innerHTML: '', removeAttribute() {}, querySelectorAll: () => [] },
    'drawer-title': { textContent: 'Provider usage limits' },
    'drawer-body': { innerHTML: '' },
    'usage-refresh': {},
  };
  const context = vm.createContext({ view, document: { getElementById: (id) => elements[id] }, drawer: { hidden: false }, esc: String, clock: () => '12:00' });
  vm.runInContext(`let drawerOpener;\n${section}\nusage = view; showUsage(); renderUsageDrawer();`, context);
  const header = elements.usage.innerHTML, body = elements['drawer-body'].innerHTML;
  assert.match(header, /Claude.*remaining/s);
  assert.match(header, /64%/);
  assert.match(header, /40%/);
  assert.match(header, /Codex.*78%.*No data/s);
  assert.match(header, /rollout log · just now/);
  assert.match(body, /<h2>Claude<\/h2>/);
  assert.match(body, /<h2>Codex<\/h2>/);
  assert.match(body, /1,234/);
  assert.match(body, /Estimated remaining tokens: Unavailable/);
  assert.equal(elements['usage-refresh'].disabled, false);
});

test('diagnostics only run on demand, coalesce clicks and escape provider output', async () => {
  const app = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const section = app.slice(app.indexOf('let healthReport ='), app.indexOf('function renderUsageDrawer()'));
  let calls = 0;
  const ctx = vm.createContext({
    document: { getElementById: () => ({}) }, renderUsageDrawer() {}, esc: s => String(s).replaceAll('<','&lt;'),
    post: async url => {
      assert.equal(url, '/api/health');
      if (++calls === 1) throw Error('private');
      return {at:Date.now(), checks:[{name:'Codex', status:'warn', message:'<bad>', fix:'Retry'}]};
    },
  });
  vm.runInContext(section,ctx);
  assert.equal(ctx.healthHtml(),'');
  await Promise.all([ctx.checkDependencies(),ctx.checkDependencies()]);
  assert.equal(calls,1);
  assert.match(ctx.healthHtml(),/Diagnostics failed/);
  assert.doesNotMatch(ctx.healthHtml(),/private/);
  await ctx.checkDependencies();
  assert.match(ctx.healthHtml(),/Warning.*Codex.*&lt;bad>.*Retry/s);
  assert.doesNotMatch(ctx.healthHtml(),/<bad>/);
});
