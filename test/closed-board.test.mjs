import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const context = {
  esc: String, enc: encodeURIComponent, plain: String, STATES: {}, opened: new Set(),
  searchOpened: new Map(), current: {}, agentsPill: () => '', failedPill: () => '',
  stepLine: () => 'working', ago: () => '', app: {}, document: {},
};
function load(code) { return runInNewContext(code, context); }

test('closed Board rows show Closed and omit the next step', () => {
  const row = load('(' + section('function boardRow(', '\nfunction boardView(') + ')');
  const html = row({ title: 'Example', key: 'example', repo: 'repo', closed: '2026-12-25',
    stage: 'Monitor', workState: 'Monitor', stages: [{ state: 'current' }],
    progress: { total: 0 }, nextStep: { text: 'Run monitor' }, agents: { working: true } });
  assert.match(html, /stage-word[^>]*>Closed/);
  assert.doesNotMatch(html, /Run monitor|working/);
});

test('Board search opens matching groups and restores their previous state', () => {
  const row = { dataset: { text: 'quiet feature' }, hidden: false };
  const group = { dataset: { k: 'closed' }, open: false, querySelector: () => row.hidden ? null : row };
  let query = 'quiet';
  context.current = {};
  load('function boardView() {}');
  context.current.render = load('boardView');
  context.document.getElementById = () => ({ value: query });
  context.app.querySelectorAll = (selector) => selector === '[data-text]' ? [row]
    : selector === 'details[data-k]' ? [group] : [];
  const filter = load('(' + section('function applyFilter()', '\nfunction paint(') + ')');
  filter();
  assert.equal(group.open, true);
  query = 'other';
  filter();
  assert.equal(group.open, false);
  query = '';
  filter();
  assert.equal(group.open, false);
  context.opened.add('closed');
  group.open = true;
  query = 'quiet';
  filter();
  query = '';
  filter();
  assert.equal(group.open, true);
});

test('closed feature keeps historical stages and hides the estimate action', () => {
  const local = {
    ...context, current: {}, TABS: [], enc: encodeURIComponent,
    offered: (_, name) => name === 'worktree_remove', stageStartButton: () => '', deliverButton: () => '',
    monitorButton: () => '', cleanupCard: () => '', driverBox: () => '',
    agentsPill: () => '', failedPill: () => '', me: () => '', featureTab: () => '',
    stagePanel: () => '', count: () => '', more: (key, label, body) => body,
  };
  const view = runInNewContext('(' + section('function featureView(', '\n// ---- session ') + ')', local);
  const html = view({ title: 'Example', repo: 'repo', home: 'example.md', vaultName: 'vault',
    worktree: { list: [{ repo: 'repo' }] }, closed: '2026-12-25', kind: 'feature', progress: {}, questions: [], sessionList: [],
    review: {}, decisions: [], docs: [], outputs: { files: [] }, failed: [],
    stages: [{ id: 'monitor', label: 'Monitor', state: 'current' }] });
  assert.doesNotMatch(html, /Estimate with Codex|data-start="monitor"|the stage now/);
  assert.match(html, /Historical pipeline/);
  assert.match(html, /data-stage="monitor"/);
  assert.match(html, /Reopen/);
  assert.match(html, /data-stage="_worktree"/);
});

test('failed work stays filterable even when every ticket is done', () => {
  const row = load('(' + section('function boardRow(', '\nfunction boardView(') + ')');
  const f = { title: 'Review', key: 'app/demo', repo: 'app', failedChecks: 1,
    stages: [{ state: 'current' }], progress: { total: 1, done: 1, unit: 'tickets' } };
  assert.match(row(f), /data-failed="1"/);
  assert.match(row(f), /Review failed checks/);
  assert.doesNotMatch(row(f), /All done/);
  assert.match(row({ ...f, closed: '2026-12-25' }), /data-failed="0"/);
});
