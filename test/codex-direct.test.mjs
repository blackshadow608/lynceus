import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalUsageCache, parseCodexAccountLimits } from '../src/codex-usage.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-codex-direct-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const file = (name) => path.join(root, name);
const bin = file('codex.mjs');
Object.assign(process.env, {
  HOME: root, CODEX_HOME: file('codex'), LYNCEUS_CODEX: bin, LYNCEUS_CLAUDE: file('claude'),
  LYNCEUS_CONFIG_LOCAL: file('none.json'), LYNCEUS_DATA: file('data'), LYNCEUS_USAGE_DIR: file('usage'),
  LYNCEUS_VAULT: file('vault'), LYNCEUS_PROJECTS: file('projects'), LYNCEUS_PLUGINS: file('plugins'),
  LYNCEUS_SESSIONS: file('sessions'), LYNCEUS_CODEX_SESSIONS: file('codex/sessions'),
  LYNCEUS_CODEX_ARCHIVED_SESSIONS: file('codex/archived_sessions'),
});
const { codexRateLimits, codexLives } = await import('../src/codex-runtime.mjs');
const { usageView, usageOp } = await import('../src/usage.mjs');
fs.writeFileSync(file('claude'), '#!/bin/sh\necho \'{"result":"Current session: 36% used"}\'\n', { mode: 0o700 });

const start = Date.parse('2026-12-25T12:00:00Z');
const minute = 60_000;
const reset = start + 60 * minute;
const window = (usedPercent, windowDurationMins) => ({ usedPercent, windowDurationMins, resetsAt: reset / 1000 });
const bucket = (primary, secondary = null) => ({ limitId: 'codex', primary, secondary });
const weekly = { rateLimitsByLimitId: { codex: bucket(window(25, 10080)) } };

test('only account windows count, by duration even when primary is weekly', () => {
  const full = bucket(window(0, 300), window(100, 10080));
  assert.deepEqual(parseCodexAccountLimits({ rateLimits: full }, start), {
    session: { pct: 0, resetsAt: reset, at: start, source: 'Codex account' },
    week: { pct: 100, resetsAt: reset, at: start, source: 'Codex account' },
  });
  assert.deepEqual(parseCodexAccountLimits({ ...weekly, rateLimits: full }, start), {
    week: { pct: 25, resetsAt: reset, at: start, source: 'Codex account' },
  });
  const other = { ...full, limitId: 'model' };
  for (const raw of [null, {}, { rateLimits: other }, { rateLimitsByLimitId: { model: other } },
    { rateLimitsByLimitId: { codex: other } }, { rateLimits: bucket(window(12), window(15, 60)) },
    { rateLimits: bucket(window(-1, 300), window(101, 10080)) },
    { rateLimits: bucket(window('50', 300), window(null, 10080)) }]) {
    assert.deepEqual(parseCodexAccountLimits(raw), {});
  }
  assert.deepEqual(parseCodexAccountLimits({ rateLimitsByLimitId: { codex: {
    secondary: { ...window(1.5, 300), resetsAt: null },
  } } }, start), { session: { pct: 1.5, resetsAt: null, at: start, source: 'Codex account' } });
});

test('legacy single-window responses can omit the account ID without mixing named buckets', () => {
  const rateLimits = { limitId: null, primary: window(16, 10080) };
  assert.equal(parseCodexAccountLimits({ rateLimits, rateLimitsByLimitId: null }, start).week.pct, 16);
  assert.deepEqual(parseCodexAccountLimits({ rateLimits, rateLimitsByLimitId: { other: rateLimits } }, start), {});
});

test('direct polls coalesce, run every five minutes and throttle explicit refresh separately from indexing', async () => {
  let now = start, calls = 0, scans = 0;
  const cache = createLocalUsageCache({
    now: () => now,
    readAccount: () => { calls++; return weekly; },
    readSessions: () => [{ provider: 'codex', file: 'a' }],
    readLimits: () => { scans++; },
  });
  const first = cache.refresh();
  assert.equal(cache.refresh({ force: true }), first);
  await first;
  now += 4 * minute;
  await cache.refresh();
  assert.equal(calls, 1);
  assert.equal(cache.view().account.at, start);
  now += minute;
  await cache.refresh();
  assert.equal(calls, 2);
  now += 29_999;
  await cache.refresh({ force: true });
  assert.equal(calls, 2);
  now++;
  await cache.refresh({ force: true });
  assert.equal(calls, 3);
  assert.equal(scans, 0);
  assert.equal(cache.view().stats.codex.sessions, 1);
});

test('only initial failures use logs, a recovered weekly account survives further failures without an ID', async () => {
  let now = start, response = null;
  const old = start - 45 * minute;
  const cache = createLocalUsageCache({
    now: () => now,
    readAccount() {
      if (!response) throw new Error('private account text');
      return response;
    },
    readSessions: () => [{ provider: 'codex', file: 'a' }],
    readLimits: () => ({ session: { pct: 12, at: old, resetsAt: reset, source: 'Codex rollout log' } }),
  });
  const view = () => usageView(now, null, cache.view()).providers.codex;
  for (response of [null, {}]) {
    now += 5 * minute;
    await cache.refresh();
    const { meters, sources } = view();
    assert.equal(meters[0].source, 'Codex rollout log');
    assert.equal(meters[0].ageMs, now - old);
    assert.equal(meters[0].aged, true);
    assert.equal(meters[1].none, true);
    assert.equal(sources[0].at, null);
    assert.ok(sources[0].error);
    assert.doesNotMatch(JSON.stringify(view()), /private/);
  }
  response = weekly;
  now += 30_000;
  await cache.refresh({ force: true });
  assert.equal(view().meters[0].none, true);
  assert.equal(view().meters[1].source, 'Codex account');
  assert.equal(view().meters[1].remainingPct, 75);
  assert.equal(view().sources[0].error, null);
  response = null;
  now += 30_000;
  await cache.refresh({ force: true });
  assert.equal(view().meters[0].none, true);
  assert.equal(view().meters[1].source, 'Codex account');
  assert.equal(view().state, 'unavailable');
  now = reset;
  assert.equal(view().meters[1].remainingPct, null);
});

test('scratch usage without an explicit Codex executable never runs codex from PATH', () => {
  const dir = file('bin');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'codex'), '#!/bin/sh\necho called > "$HOME/unexpected"\n', { mode: 0o700 });
  const env = { ...process.env, PATH: dir };
  delete env.LYNCEUS_CODEX;
  delete env.NODE_TEST_CONTEXT;
  env.STUB_STATE = file('stub.json');
  const script = `import { usageOp } from '${new URL('../src/usage.mjs', import.meta.url).href}';
    const view = await usageOp({ refresh: true });
    console.log(JSON.stringify(view.providers.codex));`;
  const codex = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, timeout: 10_000 }));
  assert.ok(codex.sources[0].error);
  assert.ok(codex.meters.every((meter) => meter.none));
  assert.equal(fs.existsSync(file('unexpected')), false);
});

test('an absent CLI rejects without leaking the path or creating a session', async () => {
  await assert.rejects(codexRateLimits(), /^Error: Could not read Codex account limits\. Check the CLI and sign-in\.$/);
  assert.deepEqual(codexLives(), []);
});

test('a fresh initialized client reads only limits and closes on success and RPC rejection', async () => {
  const trace = file('calls');
  const raw = { ...weekly, credits: 'private metadata' };
  fs.writeFileSync(bin, `#!${process.execPath}
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const log = (line) => fs.appendFileSync(${JSON.stringify(trace)}, line + '\\n');
log(process.argv.slice(2).join(' '));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  log(method);
  if (method === 'initialized') continue;
  if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
  else if (method === 'account/rateLimits/read' && !fs.existsSync(${JSON.stringify(file('fail'))}))
    console.log(JSON.stringify({ id, result: ${JSON.stringify(raw)} }));
  else console.log(JSON.stringify({ id, error: { code: -1, message: 'private failure' } }));
}
log('closed');
`, { mode: 0o700 });
  const calls = ['app-server --listen stdio://', 'initialize', 'initialized', 'account/rateLimits/read', 'closed'];
  async function checkClosed(count) {
    const lines = () => fs.readFileSync(trace, 'utf8').trim().split('\n');
    for (let i = 0; i < 100 && lines().length < count * calls.length; i++) await delay(10);
    assert.deepEqual(lines(), Array(count).fill(calls).flat());
  }
  assert.deepEqual(await codexRateLimits(), raw);
  await checkClosed(1);
  fs.writeFileSync(file('fail'), '');
  await assert.rejects(codexRateLimits(), (error) => !error.message.includes('private'));
  await checkClosed(2);
  fs.unlinkSync(file('fail'));
  const [view] = await Promise.all([usageOp({ refresh: true }), usageOp({ refresh: true })]);
  assert.equal(view.providers.codex.meters[1].source, 'Codex account');
  assert.equal(view.providers.claude.meters[0].pct, 36);
  assert.doesNotMatch(JSON.stringify(view), /private/);
  assert.deepEqual(codexLives(), []);
  await checkClosed(3);

  // Custom data and log directories are valid with a configured executable.
  const env = { ...process.env, LYNCEUS_CONFIG_LOCAL: file('settings.json') };
  for (const key of ['NODE_TEST_CONTEXT', 'STUB_STATE', 'LYNCEUS_CODEX']) delete env[key];
  fs.writeFileSync(env.LYNCEUS_CONFIG_LOCAL, JSON.stringify({ codexBin: bin }));
  const script = `import { usageOp } from '${new URL('../src/usage.mjs', import.meta.url).href}';
    const view = await usageOp({ refresh: true });
    console.log(JSON.stringify(view.providers.codex));`;
  const codex = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { env, timeout: 10_000 }));
  assert.equal(codex.meters[1].source, 'Codex account');
  assert.equal(codex.meters[0].none, true);
  await checkClosed(4);
});

test('both Codex authentication rejections reach the public snapshot as signed out', async () => {
  for (const name of ['ChatGPT', 'Codex']) {
    fs.writeFileSync(bin, `#!${process.execPath}
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id) console.log(JSON.stringify(method === 'initialize' ? { id, result: {} } :
    { id, error: { code: -1, message: '${name} account authentication required to read rate limits' } }));
}`, { mode: 0o700 });
    const cache = createLocalUsageCache({ readAccount: codexRateLimits, readSessions: () => [] });
    await cache.refresh();
    const u = usageView(Date.now(), null, cache.view()).providers.codex;
    assert.equal(u.state, 'signed-out');
    assert.ok(u.meters.every(m => m.none));
  }
});
