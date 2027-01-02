import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boardRow, boardView, newFeatureWarnings, newFeatureWorktreeLine, slugOf } from '../public/board.js';

// `workflowFor` (src/workflow-config.mjs) reads `config.local.json` fresh on every call once a stage is computed
// from it: name a scratch file so this test never depends on the checkout's own `config.local.json`.
process.env.LYNCEUS_CONFIG_LOCAL = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-board-')), 'none.json');

// Minimal stand-ins for the formatting and badge helpers board.js takes explicitly. `stepLine`
// returns a fixed marker so a test can tell whether boardRow called it at all (a closed card must not).
const STATES = { 'needs-me': 'For you', doing: 'In progress', review: 'In review', ready: 'Ready', todo: 'To do', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled' };
const helpers = {
  esc: String, enc: encodeURIComponent, plain: String, plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`,
  count: (n) => `<count>${n}</count>`, head: (title) => `<head>${title}</head>`, more: (key, label, body) => `<more>${label}${body}</more>`,
  STATES, agentsPill: () => '', failedPill: () => '', stepLine: () => 'working', ago: () => '',
  profileWarnings: () => '', branchOf: (slug) => `feature-${slug}`,
  formRepo: (b) => b.chosenRepo || b.repoNames[0] || '', formTitle: () => '',
};

test('closed Board rows show Closed and omit the next step', () => {
  const html = boardRow({
    title: 'Example', key: 'example', repo: 'repo', closed: '2026-12-25',
    stage: 'Monitor', workState: 'Monitor', stages: [{ state: 'current' }],
    progress: { total: 0 }, nextStep: { text: 'Run monitor' }, agents: { working: true },
  }, helpers);
  assert.match(html, /stage-word[^>]*>Closed/);
  assert.doesNotMatch(html, /Run monitor|working/);
});

test('failed work stays filterable even when every ticket is done', () => {
  const f = { title: 'Review', key: 'app/demo', repo: 'app', failedChecks: 1,
    stages: [{ state: 'current' }], progress: { total: 1, done: 1, unit: 'tickets' } };
  assert.match(boardRow(f, helpers), /data-failed="1"/);
  assert.match(boardRow(f, helpers), /Review failed checks/);
  assert.doesNotMatch(boardRow(f, helpers), /All done/);
  assert.match(boardRow({ ...f, closed: '2026-12-25' }, helpers), /data-failed="0"/);
});

const board = (extra = {}) => ({
  needs: [], features: [], setup: null, totals: { features: 0, sessions: 0, active: 0 },
  planFiles: [], repoNames: ['app'], gitRepos: ['app'], wtPlans: {}, projectsDir: '/projects', ...extra,
});

test('the board shows the new-feature form only while adding, and marks the active chip', () => {
  assert.doesNotMatch(boardView(board(), { addingFeature: false, chip: 'all' }, helpers), /New feature<\/div>/);
  const html = boardView(board(), { addingFeature: true, chip: 'me' }, helpers);
  assert.match(html, /New feature<\/div>/);
  assert.match(html, /class="btn small on" data-chip="me" aria-pressed="true"/);
});

test('the new-feature warning and worktree line read the chosen repo, not just the first one', () => {
  const b = board({ repoNames: ['app', 'other'], gitRepos: ['app'], chosenRepo: 'other' });
  assert.equal(newFeatureWarnings(b, helpers), '');
  assert.match(newFeatureWorktreeLine(b, helpers), /has no git folder/);
  assert.match(newFeatureWorktreeLine(board({ chosenRepo: 'app' }), helpers), /feature-/);
});

test('slugOf matches the slug rule of src/write.mjs', () => {
  assert.equal(slugOf('  Fix   the Login Bug!! '), 'fix-the-login-bug');
  assert.equal(slugOf('a'.repeat(80)), 'a'.repeat(60));
});

test('Board renders a feature waiting for the owner', () => {
  const html = boardRow({ title: 'Review', key: 'app/demo', repo: 'app', needsMe: 2,
    stages: [{ state: 'current' }], progress: { total: 0 } }, helpers);
  assert.match(html, /2 items wait for you/);
});

test('New feature keeps a fresh preview while the title changes and resets it for another repo', () => {
  const plan = { folder: '/app-{slug}', branch: '{slug}', base: 'other/feature', profile: {} };
  const b = board({ gitRepos: ['app', 'second'], wtPlans: { app: plan, second: { ...plan, base: 'trunk' } } });
  const preview = { repo: 'app', base: 'main' };
  const render = title => newFeatureWorktreeLine(b, { ...helpers, formTitle: () => title }, preview);
  assert.match(render(''), /from <code>main/);
  assert.match(render('New Title'), /app-new-title.*from <code>main/);
  b.chosenRepo = 'second';
  assert.match(render('New Title'), /from <code>trunk/);
});

test('New feature opens on a populated board with items waiting for the owner', () => {
  const b = board({ features: [{ key: 'app/demo', title: 'Demo', repo: 'app', needsMe: 2,
    stages: [], progress: { total: 0 } }] });
  const html = boardView(b, { addingFeature: true, chip: 'all' }, helpers);
  assert.match(html, /title="2 items wait for you"/);
  assert.match(html, /id="nf-title"/);
});

test('Russian feature names get a deterministic safe ID, independent of the display title', () => {
  assert.equal(slugOf('Проверка данных'), 'proverka-dannyh');
  assert.equal(slugOf('Ёж'), 'yozh');
  assert.equal(slugOf('Проект 2'), 'proekt-2');
});
