import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// "Needs you" is one rule: the Board, the feature page and the Tasks page list the same items of a feature,
// also the task lines of its other notes (not only the home note and its work notes).
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-needs-all-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-03', LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: path.join(root, 'state.json'),
});
fs.mkdirSync(path.join(root, 'projects', 'app'), { recursive: true });
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
put('Tasks/Inbox.md', '# Inbox\n');
// The home note sits beside the feature folder, as `Plans/webshop/checkout.md` does beside `Plans/webshop/checkout/`.
put('Plans/app/live.md', '# Live\n\n**Stage:** Build\n\n## Tasks\n\n- [ ] #ai home blocked\n  - repo: app\n  - done when: x\n  - blocked: needs a key\n- [ ] #me home open\n- [ ] untagged home late 📅 2026-12-01\n');
put('Plans/app/live/deploy.md', '# Deploy\n\n- [ ] #ai deploy blocked\n  - repo: app\n  - done when: x\n  - blocked: waits for access\n- [ ] #me deploy late 📅 2026-12-01\n- [ ] #me deploy open\n- [ ] untagged deploy late 📅 2026-12-01\n- [x] #me deploy done late 📅 2026-12-01 ✅ 2026-12-02\n');
put('Work/app/me-live.md', '# Work on me-live\n\nPlan: Plans/app/live\n\n- [ ] #me work note late 📅 2026-11-30\n');
put('Plans/app/old.md', '# Old\n\n**Stage:** Build\n**Closed:** 2026-11-20\n');
put('Plans/app/old/deploy.md', '- [ ] #ai closed blocked\n  - repo: app\n  - done when: x\n  - blocked: no\n');
// A feature in the computed stage Done, not closed: a blocked task in its home note and one in another note.
put('Plans/app/shipped.md', '# Shipped\n\n**Stage:** Done\n\n## Tasks\n\n- [ ] #ai shipped home blocked\n  - repo: app\n  - done when: x\n  - blocked: needs a key\n');
put('Plans/app/shipped/deploy.md', '# Deploy\n\n- [ ] #ai shipped deploy blocked\n  - repo: app\n  - done when: x\n  - blocked: waits\n- [ ] #me shipped late 📅 2026-12-01\n');

// A project owns the review rounds right under its repo folder.
put('Plans/proj/project.md', '# Proj\n\n**Repo:** proj\n\n## Tasks\n\n- [ ] #me project open\n');
put('Plans/proj/reviews/round-1.md', '# Review round 1 — Proj\n\n**Round:** 1\n\n## Comments\n\n- [ ] project comment open\n- [ ] project comment blocked\n  - blocked: needs a decision\n- [x] project comment done ✅ 2026-12-02\n');

// A project in stage Done (scenario A) and a closed project (scenario B) wait for nobody, as a feature does.
put('Plans/projdone/project.md', '# Projdone\n\n**Repo:** projdone\n**Stage:** Done\n\n## Tasks\n\n- [ ] #ai projdone task blocked\n  - repo: app\n  - done when: x\n  - blocked: waits\n');
put('Plans/projdone/reviews/round-1.md', '# Review round 1 — Projdone\n\n**Round:** 1\n\n## Comments\n\n- [ ] projdone comment blocked\n  - blocked: needs a decision\n');
put('Plans/projclosed/project.md', '# Projclosed\n\n**Repo:** projclosed\n**Closed:** 2026-11-20\n\n## Tasks\n\n- [ ] #ai projclosed task blocked\n  - repo: app\n  - done when: x\n  - blocked: waits\n');
put('Plans/projclosed/reviews/round-1.md', '# Review round 1 — Projclosed\n\n**Round:** 1\n\n## Comments\n\n- [ ] projclosed comment blocked\n  - blocked: needs a decision\n');

// A single plan file (no Stage line, no project in its repo): a `doc`.
put('Plans/app/runbook.md', '# Runbook\n\n- [ ] #ai runbook blocked\n  - repo: app\n  - done when: x\n  - blocked: needs a key\n- [ ] #me runbook late 📅 2026-12-01\n- [ ] #me runbook open\n');

const { board, feature, tasksPage } = await import('../src/model.mjs');
const WANT = ['deploy blocked', 'deploy late', 'home blocked', 'work note late'];

test('the Board, the feature page and the Tasks page list the same items of a feature, from all its notes', () => {
  const b = board().needs.find((f) => f.key === 'app/live');
  assert.ok(b, 'the Board lists the feature');
  assert.deepEqual(b.items.map((i) => i.text).sort(), WANT);
  const f = feature('app/live', { visit: false });
  assert.deepEqual(f.needsMeItems.map((i) => i.text).sort(), WANT);
  assert.equal(f.needsMe, WANT.length);
  // A task of another note says so, and the page opens that note.
  assert.deepEqual(f.needsMeItems.filter((i) => i.other).map((i) => [i.text, i.rel]).sort(),
    [['deploy blocked', 'Plans/app/live/deploy.md'], ['deploy late', 'Plans/app/live/deploy.md']]);
  const strip = tasksPage().needs.filter((n) => n.kind === 'task' && !/^runbook/.test(n.label)).map((n) => n.label).sort();
  assert.deepEqual(strip, WANT);
});

test('a closed feature waits for nobody on the Board', () => {
  assert.equal(board().needs.some((f) => f.key === 'app/old'), false);
});

test('a closed feature or a feature in stage Done waits for nobody on any page: Board list and row, feature page, Tasks page', () => {
  const shipped = /^shipped /;
  for (const key of ['app/shipped', 'app/old']) {
    const b = board();
    assert.equal(b.needs.some((f) => f.key === key), false, `Board list: ${key}`);
    assert.equal(b.features.find((f) => f.key === key).needsMe, 0, `Board row: ${key}`);
    const f = feature(key, { visit: false });
    assert.deepEqual([f.needsMe, f.needsMeItems], [0, []], `feature page: ${key}`);
  }
  assert.equal(feature('app/shipped', { visit: false }).finished, true);
  const page = tasksPage();
  assert.equal(page.needs.some((n) => shipped.test(n.label) || /closed blocked/.test(n.label)), false);
  // The Tasks page hides the open tasks of a feature in stage Done (no row to open from the strip either).
  const rows = [...page.state.blocked, ...page.state.todo, ...page.state.needsMe];
  assert.equal(rows.some((r) => shipped.test(r.label)), false);
});

test('review comments of a project: in its "Review comments" group, and a blocked one in "Needs you" on every page', () => {
  const page = tasksPage();
  const group = page.comments.find((c) => c.key === 'proj');
  assert.ok(group, 'the Tasks page has a group for the project');
  assert.deepEqual(group.rows.map((r) => r.label), ['project comment open', 'project comment blocked']);
  assert.deepEqual(page.needs.filter((n) => n.kind === 'comment').map((n) => n.label), ['project comment blocked']);
  assert.deepEqual(board().needs.find((f) => f.key === 'proj').items.map((i) => i.text), ['project comment blocked']);
  assert.deepEqual(feature('proj', { visit: false }).needsMeItems.map((i) => i.text), ['project comment blocked']);
});

test('an untagged late line outside the Inbox is in "Needs you" on no page; an untagged late Inbox line is on the Tasks page', () => {
  const late = /untagged .* late/;
  assert.equal(board().needs.flatMap((f) => f.items).some((i) => late.test(i.text)), false);
  assert.equal(feature('app/live', { visit: false }).needsMeItems.some((i) => late.test(i.text)), false);
  assert.equal(tasksPage().needs.some((n) => late.test(n.label)), false);
  put('Tasks/Inbox.md', '# Inbox\n\n- [ ] untagged inbox late 📅 2026-12-01\n');
  assert.deepEqual(tasksPage().needs.filter((n) => late.test(n.label)).map((n) => n.needs.why), ['overdue']);
  put('Tasks/Inbox.md', '# Inbox\n');
});

test('a project in stage Done or a closed project waits for nobody on any page, as a feature does', () => {
  const b = board();
  const page = tasksPage();
  const rowsOf = (list) => list.flatMap((g) => g.rows).map((r) => r.label);
  const open = [...page.state.blocked, ...page.state.todo, ...page.state.needsMe].map((r) => r.label);
  for (const key of ['projdone', 'projclosed']) {
    assert.equal(b.needs.some((f) => f.key === key), false, `Board list: ${key}`);
    assert.equal(b.features.find((f) => f.key === key).needsMe, 0, `Board row: ${key}`);
    const f = feature(key, { visit: false });
    assert.deepEqual([f.needsMe, f.needsMeItems], [0, []], `project page: ${key}`);
    assert.equal(page.needs.some((n) => n.label.startsWith(key)), false, `Tasks page strip: ${key}`);
    assert.equal(open.some((l) => l.startsWith(key)), false, `Tasks page state sections: ${key}`);
  }
  // Stage Done: its task and comment are hidden. Closed: both only under "Left open", the comment in its group.
  assert.equal(page.leftOpen.some((r) => r.label.startsWith('projdone')), false);
  assert.equal(page.comments.some((c) => c.key === 'projdone'), false);
  assert.deepEqual(page.leftOpen.filter((r) => r.label.startsWith('projclosed')).map((r) => r.label), ['projclosed task blocked']);
  assert.deepEqual(rowsOf(page.comments.filter((c) => c.key === 'projclosed')), ['projclosed comment blocked']);
  assert.equal(page.comments.find((c) => c.key === 'projclosed').rows.every((r) => !r.needs), true);
});

test('a single plan file (doc): its items are in "Needs you" on the Board list, its row, its page and the Tasks page', () => {
  const WANT_DOC = ['runbook blocked', 'runbook late'];
  const b = board();
  assert.equal(b.planFiles.find((f) => f.key === 'app/runbook').needsMe, WANT_DOC.length, 'Board plan-file row');
  assert.deepEqual(b.needs.find((f) => f.key === 'app/runbook')?.items.map((i) => i.text).sort(), WANT_DOC, 'Board list');
  assert.deepEqual(feature('app/runbook', { visit: false }).needsMeItems.map((i) => i.text).sort(), WANT_DOC, 'page');
  assert.deepEqual(tasksPage().needs.filter((n) => /^runbook/.test(n.label)).map((n) => n.label).sort(), WANT_DOC, 'Tasks page');
});
