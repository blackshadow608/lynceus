import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCodexRateLimits, observedSessionStats } from '../src/codex-usage.mjs';
import { usageView } from '../src/usage.mjs';
import { usageHeaderHtml, usageWarnHtml, usageDrawerBodyHtml, healthReportHtml } from '../public/usage-drawer.js';

const now = Date.parse('2026-12-25T12:00:00Z');
const hour = 3600_000;
const epoch = (ms) => ms / 1000;
const window = (pct, minutes, reset = now + hour) => ({ used_percent: pct, window_minutes: minutes, resets_at: epoch(reset) });
const event = (at, primary, secondary, id = 'codex') => ({
  timestamp: new Date(at).toISOString(), type: 'event_msg',
  payload: { type: 'token_count', info: null, rate_limits: { limit_id: id, primary, secondary } },
});
const fmt = { esc: (s) => String(s ?? '').replaceAll('<', '&lt;'), clock: () => '12:00' };

test('usage header and details render both providers, missing data and indexed tokens', () => {
  const at = Date.now(); // real "now": a meter's reset time must still be in the future to read as live, not expired
  const limits = parseCodexRateLimits(event(at, window(22, 300, at + hour), null));
  const files = { at, session: { pct: 36, resetsAt: at + hour }, week: { pct: 60, resetsAt: at + 24 * hour } };
  const stats = observedSessionStats([{ id: 'codex:a', provider: 'codex', tokens: { input: 1234 } }], at);
  const usage = usageView(at, files, { limits, stats });

  const header = usageHeaderHtml(usage, fmt);
  assert.match(header, /Claude.*remaining/s);
  assert.doesNotMatch(header, /64%/);
  assert.match(header, /40%/);
  assert.match(header, /Codex.*5h.*78%/s);
  assert.doesNotMatch(header, /No data/);

  const body = usageDrawerBodyHtml(usage, '', null, false, fmt);
  assert.match(body, /<h2>Claude<\/h2>/);
  assert.match(body, /<h2>Codex<\/h2>/);
  assert.match(body, /1,234/);
  assert.match(body, /Codex rollout log · just now/);
  assert.match(body, /64% remaining/);
});

test('a usage load error and a spent limit both surface in the drawer body', () => {
  const body = usageDrawerBodyHtml(null, 'Could not load usage data.', null, false, fmt);
  assert.match(body, /Could not load usage data\./);
  const spent = usageView(now + hour, null, {});
  const warn = usageWarnHtml({ ...spent, full: ['Session'], meters: [{ label: 'Session', resetsAt: now + hour, key: 'session' }] }, fmt);
  assert.match(warn, /limit used up/);
  assert.match(warn, /Session at 100%/);
});

test('diagnostics render as checking, failed, or a sorted, escaped report', () => {
  assert.equal(healthReportHtml(null, true, fmt), '<p role="status">Checking dependencies…</p>');
  assert.equal(healthReportHtml(null, false, fmt), '');
  assert.match(healthReportHtml({ error: true }, false, fmt), /Diagnostics failed/);
  const report = { at: now, checks: [
    { name: 'A', status: 'pass', message: 'ok' },
    { name: 'B', status: 'fail', message: '<bad>', fix: 'Retry' },
  ] };
  const html = healthReportHtml(report, false, fmt);
  assert.match(html, /Failed.*<strong>B<\/strong>.*&lt;bad>.*Retry.*Passed.*<strong>A<\/strong>/s);
  assert.doesNotMatch(html, /<bad>/);
});
