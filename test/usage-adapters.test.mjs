import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createUsageRegistry, meter, retryDelay } from '../src/usage-providers.mjs';
import { usageSummary, usageHeaderHtml, usageDrawerBodyHtml } from '../public/usage-drawer.js';
import { parseClaudeProbe, parseUsageText, runUsage, readStatusFiles, usageView } from '../src/usage.mjs';
import { createLocalUsageCache } from '../src/codex-usage.mjs';
import { usageText } from '../src/usage-text.mjs';

const now = Date.now();
const fmt = { esc: s => String(s ?? '').replaceAll('<', '&lt;'), clock: String };
const reading = (pct, at = now) => ({ pct, at, source: 'fixture', resetsAt: now + 60_000 });
function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('adding a provider changes neither existing consumers nor admission', async () => {
  let calls = 0;
  const adapter = { id: 'fixture', label: '<Test>', refresh: () => calls++,
    snapshot: () => ({ meters: [meter('daily', 'Daily', [reading(100)], now, '24h')], sources: [] }) };
  assert.throws(() => createUsageRegistry([adapter, adapter]));
  const registry = createUsageRegistry([{ ...adapter, id: 'failed', refresh() { throw Error('private'); },
    snapshot() { throw Error('private'); } }, adapter]);
  await registry.refresh();
  assert.equal(calls, 1);
  const u = usageView(now, null, {});
  Object.assign(u.providers, registry.view({ indexed: {} }));
  assert.deepEqual(u.full, []);
  assert.match(usageText(u), /Daily 100%/);
  assert.match(usageHeaderHtml(u, fmt), /&lt;Test>.*24h.*0%/s);
  const body = usageDrawerBodyHtml(u, '', null, false, fmt, 'fixture');
  assert.match(body, /Daily/);
  assert.doesNotMatch(body, /Claude|Codex|private|<Test>/);
});

test('lowest current remaining wins, ties are stable and absent values are never zero', () => {
  const weekly = meter('week', 'Week', [reading(17)], now, '7d');
  const session = pct => meter('session', 'Session', [reading(pct)], now, '5h');
  const summary = (...meters) => usageSummary({ meters, state: 'ready' });
  assert.equal(summary({ none: true }, weekly).window, '7d');
  assert.equal(summary(session(17), weekly).window, '5h');
  assert.equal(summary(weekly, session(100)).value, '0%');
  assert.equal(summary({ ...weekly, stale: true }).value, 'Expired');
  assert.equal(summary({ ...weekly, aged: true }).value, 'Last 83%');
  assert.equal(summary({ ...session(100), aged: true }, weekly).value, '83%');
  assert.equal(summary({ none: true }).value, 'Not reported');
  assert.equal(usageSummary({ state: 'signed-out' }).value, 'Sign in');
  assert.equal(usageSummary({ meters: [weekly] }, true).value, 'Last 83%');
});

test('Claude rejects unsafe counters, private errors and unrecognised or impossible windows', () => {
  const res = { result: 'Current session: 0% used', num_turns: 0, total_cost_usd: 0, usage: { input_tokens: 0 } };
  assert.equal(parseClaudeProbe(res).session.pct, 0);
  for (const bad of [{ num_turns: 1 }, { total_cost_usd: 1 }, { usage: { cache_read_input_tokens: 5 } }])
    assert.throws(() => parseClaudeProbe({ ...res, ...bad }), /Unexpected/);
  assert.throws(() => parseClaudeProbe({ result: 'private' }), /Unsupported/);
  assert.throws(() => parseClaudeProbe({ is_error: true, result: 'Not logged in: private' }), /^Error: Sign in to Claude Code\.$/);
  for (const pct of [-1, 101]) assert.equal(parseUsageText('Current session: ' + pct + '% used'), null);
});

test('missing CLI, stalled probes and partial status files work without a real login', async t => {
  const dir = scratch(t);
  const bin = path.join(dir, 'stub');
  await assert.rejects(runUsage(bin), /Cannot start/);
  fs.writeFileSync(bin, '#!' + process.execPath + '\nsetInterval(()=>{},1000)', { mode: 0o700 });
  await assert.rejects(runUsage(bin, 100), /timed out/);
  assert.equal(readStatusFiles(dir), null);
  for (const [i, key] of ['seven_day', 'five_hour'].entries()) {
    fs.writeFileSync(path.join(dir, i + '.json'), JSON.stringify({ captured_at: now / 1000 + i,
      rate_limits: { [key]: { used_percentage: i, resets_at: now / 1000 + 500 } } }));
  }
  const [a, b] = usageView(now, readStatusFiles(dir), {}).meters;
  assert.equal(a.at - b.at, 1000);
  assert.equal(b.remainingPct, 100);
});

test('identified account changes replace old windows and preclude unscoped log fallback', async () => {
  let at = now, raw, calls = 0, scans = 0;
  const cache = createLocalUsageCache({ now: () => at, readAccount() { calls++; return raw; },
    readSessions: () => [{ provider: 'codex', file: 'private' }], readLimits() { scans++; } });
  const update = async (id, minutes) => {
    raw = id && { accountId: id, rateLimits: { limitId: 'codex', primary: { windowDurationMins: minutes, usedPercent: 0 } } };
    at += 300_000;
    await cache.refresh();
    return usageView(at, null, cache.view()).providers.codex;
  };
  assert.equal((await update('private-A', 300)).meters[0].remainingPct, 100);
  const other = await update('private-B', 10080);
  assert.equal(other.meters[0].none, true);
  assert.doesNotMatch(JSON.stringify(other), /private/);
  assert.equal((await update()).state, 'unavailable');
  await update();
  await update();
  assert.equal(calls, 4);
  assert.equal(scans, 0);
  assert.equal(retryDelay(300_000, 99), 1800_000);
  assert.equal((await update('private-B', 300)).state, 'ready');
});

test('clean installs with neither, either or both CLIs are independent and never use ambient providers', async t => {
  const { execFileSync } = await import('node:child_process');
  const root = scratch(t);
  const local = name => path.join(root, name);
  const fixture = (name, code) => fs.writeFileSync(local(name), '#!' + process.execPath + '\n' + code, { mode: 0o700 });
  fixture('claude', `console.log(JSON.stringify({ result: 'Current session: 100% used\\nCurrent week (claude-opus-long-name-20260101): 87% used', num_turns: 0, total_cost_usd: 0 }))`);
  fixture('codex', `import { createInterface } from 'node:readline';
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id) console.log(JSON.stringify({ id, result: method === 'initialize' ? {} :
        { rateLimits: { limitId: 'codex', primary: { windowDurationMins: 10080, usedPercent: 0 } } } }));
    }`);
  const script = `import {usageOp} from '${new URL('../src/usage.mjs', import.meta.url).href}';
    const u = await usageOp({refresh:true});
    console.log(JSON.stringify([u.providers.claude.state, u.providers.codex.state, u.full, u.meters[2].short]));`;
  for (const claude of [false, true]) for (const codex of [false, true]) {
    const env = { ...process.env, HOME: root, CODEX_HOME: local('home'), LYNCEUS_CLAUDE: local(claude ? 'claude' : 'absent'),
      LYNCEUS_CODEX: local(codex ? 'codex' : 'absent'), LYNCEUS_CONFIG_LOCAL: local('none.json'), LYNCEUS_DATA: local('data'),
      LYNCEUS_PROJECTS: local('projects'), LYNCEUS_VAULT: local('vault'), LYNCEUS_USAGE_DIR: local('usage'),
      LYNCEUS_SESSIONS: local('sessions'), LYNCEUS_CODEX_SESSIONS: local('codex-sessions'),
      LYNCEUS_CODEX_ARCHIVED_SESSIONS: local('archive'), LYNCEUS_PLUGINS: local('plugins'),
      LYNCEUS_PLUGIN_MANAGED: local('managed'), LYNCEUS_PLUGIN_STAGING: local('staging') };
    const result = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, timeout: 15_000 });
    assert.deepEqual(JSON.parse(result), [claude ? 'ready' : 'missing', codex ? 'ready' : 'missing', claude ? ['Session'] : [], claude ? '7d' : null]);
  }
});

test('a sign-out suppresses cached Codex logs even when the session index fails', async () => {
  let at = now, signedOut = false;
  const cache = createLocalUsageCache({ now: () => at, readAccount() {
    if (signedOut) throw Object.assign(new Error('private'), { state: 'signed-out' });
    return null;
  }, readSessions() {
    if (signedOut) throw new Error('index unavailable');
    return [{ provider: 'codex', file: 'log' }];
  }, readLimits: () => ({ session: reading(20) }) });
  await cache.refresh();
  assert.equal(cache.view().limits.session.pct, 20);
  at += 30_000;
  signedOut = true;
  await cache.refresh({ force: true });
  const result = usageView(at, null, cache.view()).providers.codex;
  assert.equal(usageSummary(result).value, 'Sign in');
  assert.ok(result.meters.every(m => m.none));
});

test('a future status file cannot hide a valid observation, and transport errors dim details', t => {
  const dir = scratch(t);
  for (const [file, at] of [['valid', now], ['future', now + 120_000]]) {
    fs.writeFileSync(path.join(dir, file + '.json'), JSON.stringify({ captured_at: at / 1000,
      five_hour: { used_percentage: 20, resets_at: (now + 3600_000) / 1000 } }));
  }
  const u = usageView(now, readStatusFiles(dir, now), {});
  assert.equal(u.meters[0].remainingPct, 80);
  assert.match(usageDrawerBodyHtml(u, 'offline', null, false, fmt, 'claude'), /Last 80% remaining/);
});

test('valid unsupported account windows replace prior data without starting backoff or reading logs', async () => {
  let at = now, calls = 0, logs = 0;
  const cache = createLocalUsageCache({ now: () => at, readAccount() {
    calls++;
    return { rateLimits: { limitId: 'codex', primary: { windowDurationMins: calls === 1 ? 300 : 1440, usedPercent: 23 } } };
  }, readSessions: () => [{ provider: 'codex', file: 'old' }], readLimits: () => { logs++; } });
  for (let n = 1; n <= 4; n++) {
    await cache.refresh();
    const u = usageView(at, null, cache.view()).providers.codex;
    assert.equal(u.state, 'ready');
    assert.equal(usageSummary(u).value, n === 1 ? '77%' : 'Not reported');
    assert.equal(u.sources[0].error, null);
    at += 300_000;
  }
  assert.equal(calls, 4);
  assert.equal(logs, 0);
});

test('failed snapshots have visible fallbacks and warnings are scoped to the open provider', () => {
  const registry = createUsageRegistry([{ id: 'broken', label: 'Broken', refresh() {}, snapshot() { throw Error('private'); } }]);
  const u = usageView(now, { at: now, week: reading(100) }, {});
  Object.assign(u.providers, registry.view({ indexed: {} }));
  assert.match(usageText(u), /Broken: no data \(unavailable\)/);
  assert.match(usageDrawerBodyHtml(u, '', null, false, fmt, 'broken'), /Unavailable/);
  assert.match(usageDrawerBodyHtml(u, '', null, false, fmt, 'claude'), /Claude limit used up/);
  assert.doesNotMatch(usageDrawerBodyHtml(u, '', null, false, fmt, 'codex'), /limit used up/);
});

test('named Codex buckets suppress fallback and use the normal refresh interval', async () => {
  let at = now, reads = 0, logs = 0;
  const model = { limitId: 'other', primary: { windowDurationMins: 300, usedPercent: 45 } };
  const cache = createLocalUsageCache({ now: () => at, readAccount() {
    return ++reads % 2 ? { rateLimitsByLimitId: { other: model } } : { rateLimits: model };
  }, readSessions: () => [{ provider: 'codex', file: 'old' }], readLimits: () => { logs++; } });
  for (let n = 0; n < 4; n++, at += 300_000) {
    await cache.refresh();
    assert.equal(usageSummary(usageView(at, null, cache.view()).providers.codex).value, 'Not reported');
  }
  assert.equal(reads, 4);
  assert.equal(logs, 0);
});

test('legacy Codex sign-out followed by timeout cannot revive unscoped logs', async () => {
  let at = now, step = 0, logs = 0;
  const cache = createLocalUsageCache({ now: () => at, readAccount() {
    if (++step === 2) throw Object.assign(new Error(), { state: 'signed-out' });
    if (step === 3) throw new Error('timeout');
    return { rateLimits: { primary: { windowDurationMins: 10080, usedPercent: 45 } } };
  }, readSessions: () => [{ provider: 'codex', file: 'old' }], readLimits: () => { logs++; } });
  for (const expected of ['55%', 'Sign in', 'Sign in', '55%']) {
    await cache.refresh({ force: true });
    assert.equal(usageSummary(usageView(at, null, cache.view()).providers.codex).value, expected);
    at += 30_000;
  }
  assert.equal(logs, 0);
});

test('MCP separates old and expired readings and isolates invalid adapter timestamps', () => {
  const valid = { id: 'daily', label: 'Valid', refresh() {}, snapshot: () => ({
    meters: [meter('daily', 'Daily', [reading(40)], now)], sources: [] }) };
  const adapters = createUsageRegistry([valid, { ...valid, id: 'wrong', label: 'Bad',
    snapshot: () => ({ meters: [{ key: 'bad', label: 'Invalid', resetsAt: 1e20 }], sources: [] }) }]);
  const u = usageView(now, { at: now, week: { ...reading(100), resetsAt: now - 1 },
    session: { ...reading(98, now - 3600_000), resetsAt: null } }, {});
  Object.assign(u.providers, adapters.view({ indexed: {} }));
  const text = usageText(u);
  assert.match(text, /Week: expired/);
  assert.doesNotMatch(text, /100%/);
  assert.match(text, /Session 98% \(old\)/);
  assert.match(text, /Daily 40%/);
  assert.match(text, /Bad: no data \(unavailable\)/);
});

test('Claude sign-out survives a failed retry and extra model windows do not change launch policy', t => {
  const dir = scratch(t);
  const bin = path.join(dir, 'claude');
  const { execFileSync } = process.getBuiltinModule('node:child_process');
  fs.writeFileSync(bin, '#!' + process.execPath + '\nconsole.log(JSON.stringify({ result: process.env.REPLY }))', { mode: 0o700 });
  const script = `import {usageView, refreshUsage, limitSpent} from '${new URL('../src/usage.mjs', import.meta.url).href}';
    let at = Date.now();
    Date.now = () => at;
    const rows = [];
    for (const reply of ['Not logged in', 'Unknown command', 'Current session: 5% used\\nCurrent week (all models): 30% used\\nCurrent week (First): 10% used\\nCurrent week (Second): 100% used']) {
      at += 31000;
      process.env.REPLY = reply;
      await refreshUsage({ force: true });
      const u = usageView(at, { at: at - 1000, week: { pct: 100, resetsAt: at + 3600000 } }, {});
      rows.push([u.providers.claude.state, u.providers.claude.full, limitSpent(u)]);
    }
    console.log(JSON.stringify(rows));`;
  const env = { ...process.env, HOME: dir, LYNCEUS_CLAUDE: bin, LYNCEUS_CONFIG_LOCAL: path.join(dir, 'none.json') };
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, timeout: 15_000 });
  assert.deepEqual(JSON.parse(result), [['signed-out', [], null], ['signed-out', [], null], ['ready', ['Second week'], null]]);
});
