import { stageStartButton, TABS } from '../public/stage-controls.js';
import { filterList } from '../public/list-filter.js';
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
test('Board search opens matching groups and restores their previous state', () => {
  const row = { dataset: { text: 'quiet feature' }, hidden: false };
  const group = { dataset: { k: 'closed' }, open: false, querySelector: () => row.hidden ? null : row };
  let query = 'quiet';
  const app = { querySelectorAll: selector => selector === '[data-text]' ? [row]
    : selector === 'details[data-k]' ? [group] : [] };
  const opened = new Set(), searchOpened = new Map();
  const filter = () => filterList(app, { q: query, board: true, chip: 'all', opened, searchOpened });
  filter();
  assert.equal(group.open, true);
  query = 'other';
  filter();
  assert.equal(group.open, false);
  query = '';
  filter();
  assert.equal(group.open, false);
  opened.add('closed');
  group.open = true;
  query = 'quiet';
  filter();
  query = '';
  filter();
  assert.equal(group.open, true);
});

function featurePage(overrides, stageOpen = null) {
  const local = {
    ...context, current: { stageOpen }, TABS: [],
    offered: (_, name) => name === 'worktree_remove', stageStartButton, deliverButton: () => '',
    monitorButton: () => '', cleanupCard: () => '', driverBox: () => '',
    agentsPill: () => '', failedPill: () => '', me: () => '', featureTab: () => '',
    count: () => '', more: (key, label, body) => body,
  };
  const view = runInNewContext([
    section('const esc =', 'const enc ='), section('const stageNow =', '// One step of the server'),
    section('function stagePanel(', '// The session that drives'), section('function stageStrip(', '\n// ---- session '),
    'featureView',
  ].join('\n'), local);
  return view({ title: 'Example', repo: 'repo', home: 'example.md', vaultName: 'vault',
    worktree: { list: [{ repo: 'repo' }] }, kind: 'feature', progress: {}, questions: [], sessionList: [],
    review: {}, decisions: [], docs: [], outputs: { files: [] }, failed: [],
    ...overrides });
}

test('closed feature keeps historical stages and hides the estimate action', () => {
  const html = featurePage({ closed: '2026-12-25',
    stages: [{ id: 'monitor', label: 'Monitor', state: 'current' }] });
  assert.doesNotMatch(html, /Estimate with Codex|data-start="monitor"|the stage now/);
  assert.match(html, /Historical pipeline/);
  assert.match(html, /data-stage="monitor"/);
  assert.match(html, /Reopen/);
  assert.match(html, /data-stage="_worktree"/);
});

const stages = [
  { id: 'plan', label: 'Plan', state: 'done', files: [], allowed: true },
  { id: 'check', label: 'Check', state: 'current', files: [], done: 'reviewed', allowed: true },
  { id: 'ship', label: 'Ship', state: 'todo', files: [], allowed: true },
  { id: 'soak', label: 'Soak', state: 'todo', files: [], allowed: false, why: '"check" may not move to "soak"' },
  { id: 'end', label: 'Closed', state: 'todo', files: [], allowed: true },
];

test('strip, Set stage and Move to use server permissions even with profile and default notices', () => {
  const html = featurePage({ stages, stageSource: 'files', progress: { total: 2, done: 1, unit: 'tickets' },
    workflowErrors: ['the repo profile is still being read', 'the repository "default" cannot have its own workflow: the key "default" always means the fallback'] }, '_set');
  assert.doesNotMatch(html, /Invalid workflow|Compute it/);
  assert.match(html, /data-stage="soak" disabled title="&quot;check&quot; may not move to &quot;soak&quot;"/);
  assert.match(html, /disabled data-key="Stage" data-value="Soak" title="&quot;check&quot; may not move to &quot;soak&quot;"/);
  assert.match(html, /disabled data-key="Stage" data-value="Check"/);
  assert.deepEqual([...html.matchAll(/data-act="key" data-key="Stage" data-value="([^"]*)"/g)].map(m => m[1]),
    ['Ship', 'Plan', 'Ship', 'Closed']);
  assert.match(html, /class="btn small" [^>]+1 of 2 tickets are still open[^>]+>Move to Ship ›/);
  assert.match(featurePage({ stages, progress: { total: 2, done: 2 } }), /class="btn small primary" [^>]+>Move to Ship ›/);
  assert.match(featurePage({ stages, progress: { total: 2, done: 2 }, failed: [{}] }), /class="btn small" [^>]+A check failed[^>]+>Move to Ship ›/);
});

const locked = (why) => stages.map(s => s.state === 'current' ? s : { ...s, allowed: false, why });

test('an invalid workflow lists each error above the read-only strip and keeps pin removal', () => {
  const workflowErrors = ['bad <key>', 'missing "delivered"'];
  const html = featurePage({ stages: locked(workflowErrors[0]), stageSource: 'note', workflowErrors }, '_set');
  assert.equal(html.match(/card pad amber/g)?.length, 1);
  assert.match(html, /Invalid workflow[\s\S]*<li>bad &lt;key&gt;<\/li><li>missing &quot;delivered&quot;<\/li>[\s\S]*class="stages/);
  assert.equal(html.match(/data-stage="\w+" disabled/g)?.length, stages.length);
  assert.match(html, /disabled [^>]*title="bad &lt;key&gt;">Move to Ship ›/);
  assert.doesNotMatch(html, /data-act="key" data-key="Stage" data-value="[^"]/);
  assert.match(html, /data-value=""[^>]*>Compute it ›/);
});

test('a stale pin names the missing stage and can be cleared even with a computed stage', () => {
  const html = featurePage({ stages: locked('Remove the unknown stage first.'), stageSource: 'files',
    stalePin: { word: '<retired>' } }, '_set');
  assert.match(html, /Stage set by hand.*has no stage named “&lt;retired&gt;”/);
  assert.doesNotMatch(html, /Invalid workflow|Inferred|data-act="key" data-key="Stage" data-value="[^"]/);
  assert.equal(html.match(/data-act="key" data-key="Stage" data-value=""/g)?.length, 2);
});

test('a pin beyond missing evidence has an explanation and a keyboard-accessible way to clear it', () => {
  const html = featurePage({ stages, stageSource: 'files', blockedPin: 'Cannot use <Archive>. Complete Check first.' });
  assert.match(html, /Cannot use &lt;Archive&gt;\. Complete Check first\. .*data-value=""[^>]*>Compute it/);
  assert.doesNotMatch(html, /This feature is done/);
});

test('the stage button opens only the offered form and escapes the selected label', () => {
  assert.ok(TABS.some(([id]) => id === 'decisions'));
  const step = { stage: true, offered: false, kind: 'plan', label: 'Write <outline>' };
  const button = () => stageStartButton({ steps: [step] }, s => s.replace('<', '&lt;'));
  assert.equal(button(), '');
  step.offered = true;
  assert.match(button(), /data-start="plan">▶ Write &lt;outline>/);
  step.kind = 'stage';
  assert.match(button(), /data-start="stage"/);
});

test('Plan tab displays the card rule with or without a document, including a project home', () => {
  const view = runInNewContext([
    section('const esc =', 'const enc ='), section('function planReader(', '// Review rounds:'), 'planReader',
  ].join('\n'), { current: {}, docCache: new Map([['home.md', { text: 'Example' }]]), md: () => 'Example' });
  for (const planDocs of [[], ['home.md']]) {
    const card = { planDocs, stages: [{ done: 'hasPlan', rule: 'a home note or <active> work' }] };
    assert.match(view(card), /a home note or &lt;active&gt; work/);
    assert.doesNotMatch(view({ ...card, stages: [] }), /home note or/);
  }
});
