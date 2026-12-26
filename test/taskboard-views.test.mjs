import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The Tasks page, "by state" and "by feature / repo" views, tickets and review comments.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-views-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
process.env.LYNCEUS_VAULT = vault;
process.env.LYNCEUS_DATA = path.join(root, 'data');
process.env.LYNCEUS_PROJECTS = path.join(root, 'projects');
process.env.LYNCEUS_TODAY = '2026-12-03';
const { taskBoard } = await import('../src/taskboard.mjs');

const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
const ticket = (n, title, status, extra = '') => put(`Plans/app/tix/issues/0${n}-${title}.md`, `# 0${n} — ${title}\n\n**Status:** ${status}\n${extra}\nBody\n`);
const label = (rows) => rows.map((r) => r.label);

put('Tasks/Inbox.md', `# Inbox

- [ ] #ai agent task for a repo
  - repo: webshop
- [ ] #ai agent task with repo none
  - repo: none
- [ ] #me personal task
- [/] #me #now personal doing
- [ ] #me blocked one
  - blocked: waits
- [ ] untagged inbox line
`);
put('Plans/app/tix/plan.md', '# Tix\n\n**Stage:** Build\n\n## Tasks\n\n- [ ] #ai #now tix task\n- [/] #me tix doing task\n');
ticket(1, 'ready', 'ready-for-agent');
ticket(2, 'going', 'in progress');
ticket(3, 'stuck', 'ready-for-agent', '**Blocked by:** 02\n');
ticket(4, 'human', 'needs-human');
ticket(5, 'built', 'implemented');
ticket(6, 'finished', 'done');
ticket(7, 'asking', 'ready-for-agent', '**Research:** done\n\n## Research\n\n- question: which one?\n');
put('Plans/app/tix/reviews/round-1.md', '- [ ] #ai comment open\n- [/] comment doing\n- [x] comment fixed\n- [-] comment dropped\n  - blocked: x\n- [ ] comment blocked\n  - blocked: waits\n');
put('Plans/app/old/plan.md', '# Old\n\n**Stage:** Build\n**Closed:** 2026-11-20\n\n## Tasks\n\n- [ ] #me old task\n');
put('Plans/app/old/issues/01-left.md', '# 01 — left\n\n**Status:** ready-for-agent\n');
put('Plans/app/old/reviews/round-1.md', '- [ ] old comment\n');
put('Plans/app/shipped/plan.md', '# Shipped\n\n**Stage:** Done\n');
put('Plans/app/shipped/issues/01-x.md', '# 01 — shipped ticket\n\n**Status:** ready-for-agent\n');
put('Plans/app/shipped/reviews/round-1.md', '- [ ] shipped comment\n');
put('Plans/web/project.md', '# Web\n\n## Tasks\n\n- [ ] #me project task\n');
put('Plans/web/issues/01-proj.md', '# 01 — project ticket\n\n**Status:** ready-for-agent\n');

const board = taskBoard();

test('by state: five sections, tickets and tasks together', () => {
  const s = board.state;
  assert.deepEqual(label(s.doing).sort(), ['02 going', 'personal doing', 'tix doing task']);
  assert.deepEqual(label(s.blocked), ['blocked one', '03 stuck']);
  assert.deepEqual(label(s.needsMe).sort(), ['04 human', '07 asking']);
  assert.deepEqual(label(s.review), ['05 built']);
  assert.deepEqual(label(s.todo).sort(), ['01 project ticket', '01 ready', 'agent task for a repo', 'agent task with repo none', 'personal task', 'project task', 'tix task']);
});

test('a ready ticket shows as todo; a done ticket does not show', () => {
  const all = Object.values(board.state).flat();
  assert.equal(all.find((r) => r.label === '01 ready').state, 'todo');
  assert.ok(!all.some((r) => r.label === '06 finished'));
  assert.equal(all.find((r) => r.label === '04 human').state, 'needs-me');
  assert.equal(all.find((r) => r.label === '03 stuck').state, 'blocked');
});

test('tickets do not show in by week', () => {
  const week = Object.values(board.week).flat();
  assert.ok(week.length > 0 && week.every((r) => r.kind === 'task'));
});

test('a ticket row carries its feature and file for the click', () => {
  const t = board.state.review[0];
  assert.equal(t.kind, 'ticket');
  assert.equal(t.feature.key, 'app/tix');
  assert.equal(t.file, 'Plans/app/tix/issues/05-built.md');
});

test('by feature / repo: feature, project, repo, Personal', () => {
  const g = Object.fromEntries(board.groups.map((x) => [x.key, x]));
  assert.deepEqual(board.groups.map((x) => x.kind), ['feature', 'project', 'repo', 'personal']);
  assert.equal(g['app/tix'].rows.length, 8);
  assert.deepEqual(label(g['repo:webshop'].rows), ['agent task for a repo']);
  assert.deepEqual(label(g.web.rows).sort(), ['01 project ticket', 'project task']);
  assert.deepEqual(label(g.personal.rows).sort(), ['agent task with repo none', 'blocked one', 'personal doing', 'personal task']);
});

test('review comments: a group per feature, open ones only, never in the state sections or groups', () => {
  assert.deepEqual(board.comments.map((c) => c.key), ['app/old', 'app/tix']);
  const tix = board.comments.find((c) => c.key === 'app/tix');
  assert.deepEqual(label(tix.rows), ['comment open', 'comment doing', 'comment blocked']);
  assert.deepEqual(tix.rows.map((r) => r.state), ['todo', 'doing', 'blocked']);
  assert.equal(tix.rows[0].ref, '1:0');
  assert.equal(tix.rows[0].round, 1);
  const rows = [...Object.values(board.state).flat(), ...board.groups.flatMap((g) => g.rows), ...Object.values(board.week).flat()];
  assert.ok(!rows.some((r) => r.kind === 'comment'));
});

test('a feature in stage Done shows no ticket and no comment', () => {
  const all = [...Object.values(board.state).flat(), ...board.leftOpen, ...board.comments.flatMap((c) => c.rows)];
  assert.ok(!all.some((r) => /shipped/.test(r.label)));
});

test('a closed feature: its tickets go to Left open', () => {
  assert.deepEqual(label(board.leftOpen).sort(), ['01 left', 'old task']);
});

test('a ref opens the comment: the index counts the live comments of the round', () => {
  const doing = board.comments.find((c) => c.key === 'app/tix').rows[1];
  assert.equal(doing.ref, '1:1');
});
