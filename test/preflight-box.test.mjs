import test from 'node:test';
import assert from 'node:assert/strict';
import { preflightBoxHtml } from '../public/preflight-box.js';

const esc = (s) => String(s ?? '').replaceAll('<', '&lt;');
const row = (name, status, message, fix) => ({ name, status, message, fix });

test('before the answer: a loading line, no colour', () => {
  const html = preflightBoxHtml('loading', { esc });
  assert.match(html, /Checking…/);
  assert.doesNotMatch(html, /card pad (red|amber)/);
});

test('a failed request explains that the user can still start', () => {
  const html = preflightBoxHtml('error', { esc });
  assert.match(html, /card pad amber/);
  assert.match(html, /Unverified.*still try to start/);
});

test('no checks (an external executor, or a provider this module skips): no box', () => {
  assert.equal(preflightBoxHtml(null, { esc }), '');
  assert.equal(preflightBoxHtml({ provider: 'example', checks: [] }, { esc }), '');
});

test('a fail row: a red box with the word Blocked and the fix text, escaped', () => {
  const html = preflightBoxHtml({ provider: 'claude', checks: [
    row('Claude CLI', 'pass', 'Version available.'),
    row('Claude auth', 'fail', '<bad> could not verify sign-in.', 'Run `claude auth login`.'),
    row('Claude folder trust', 'fail', 'Folder trust was declined.', 'Open <app>.'),
  ] }, { esc });
  assert.match(html, /card pad red/);
  assert.match(html, /Blocked/);
  assert.match(html, /&lt;bad> could not verify sign-in\./);
  assert.ok(html.includes('Run <code>claude auth login</code>.'));
  assert.ok(html.includes('Open &lt;app>.'));
  assert.match(html, /Version available.*verify sign-in.*Folder trust was declined/);
  assert.doesNotMatch(html, /<bad>/);
});

test('the worst row being warn: an amber box naming what is unknown, no Blocked word', () => {
  const html = preflightBoxHtml({ provider: 'codex', checks: [
    row('Codex CLI', 'pass', 'Version available.'),
    row('Codex auth', 'pass', 'Signed in.'),
    row('Codex folder trust', 'warn', 'No trust record for this folder.', 'Run `codex` in this folder once and trust it.'),
  ] }, { esc });
  assert.match(html, /card pad amber/);
  assert.match(html, /Unverified/);
  assert.match(html, /Version available.*Signed in.*No trust record for this folder\./);
  assert.doesNotMatch(html, /Blocked/);
});

test('all three rows pass: one green line naming the provider, nothing behind a click', () => {
  const claude = preflightBoxHtml({ provider: 'claude', checks: [
    row('Claude CLI', 'pass', 'Version available.'),
    row('Claude auth', 'pass', 'Signed in.'),
    row('Claude folder trust', 'pass', 'Folder is trusted.'),
  ] }, { esc });
  assert.match(claude, /b-done/);
  assert.doesNotMatch(claude, /<li>|<details>/);
  assert.match(claude, /Claude is ready in this folder\./);
  assert.doesNotMatch(claude, /card pad (red|amber)/);

  const codex = preflightBoxHtml({ provider: 'codex', checks: [
    row('Codex CLI', 'pass', 'Version available.'),
    row('Codex auth', 'pass', 'Signed in.'),
    row('Codex folder trust', 'pass', 'Folder is trusted.'),
  ] }, { esc });
  assert.match(codex, /Codex is ready in this folder\./);
});

test('a fail outranks a warn: the box is red, not amber', () => {
  const html = preflightBoxHtml({ provider: 'claude', checks: [
    row('Claude CLI', 'fail', 'Version unavailable.', 'Install Claude Code and check LYNCEUS_CLAUDE.'),
    row('Claude auth', 'skip', 'CLI unavailable.'),
    row('Claude folder trust', 'warn', 'No trust record for this folder.'),
  ] }, { esc });
  assert.match(html, /card pad red/);
  assert.match(html, /Blocked/);
  assert.match(html, /Version unavailable.*Skipped.*No trust record/);
  assert.equal(html.split('Install Claude Code').length, 2);
  assert.doesNotMatch(html, /card pad amber/);
});

test('a missing folder is blocked before any provider check', () => {
  const html = preflightBoxHtml('no-folder', { esc });
  assert.match(html, /Blocked.*No folder is available/);
  assert.doesNotMatch(html, /ready in this folder|still try to start/);
});
