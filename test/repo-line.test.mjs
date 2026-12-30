import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The `repo:` line is read one way (`taskRepo` in src/vault.mjs): the Tasks page groups a task and links its
// "Queue ›" to the same queue the Queue page shows it in.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-repo-line-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: path.join(root, 'projects'), LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-03', LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: path.join(root, 'state.json'),
});
fs.mkdirSync(path.join(root, 'projects', 'app'), { recursive: true });
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
fs.mkdirSync(path.join(vault, 'Tasks'), { recursive: true });
fs.writeFileSync(path.join(vault, 'Tasks', 'Inbox.md'), `# Inbox

- [ ] #ai two repos
  - repo: data-lineage, lib
  - done when: x
- [ ] #ai vault only
  - repo: none (vault only)
  - done when: x
- [ ] #ai backticked
  - repo: \`app\`
  - done when: x
`);
fs.mkdirSync(path.join(vault, 'Plans', 'app'), { recursive: true });
fs.writeFileSync(path.join(vault, 'Plans', 'app', 'live.md'), `# Live

**Stage:** Build
**Repo:** app

## Tasks

- [ ] #ai feature backticked
  - repo: \`app\`
  - done when: x
- [ ] #ai feature vault only
  - repo: none (vault only)
  - done when: x
- [ ] #ai feature none
  - repo: none
  - done when: x
`);
// A task in another note of the feature (not its home note, not a work note), and one in a work note.
fs.mkdirSync(path.join(vault, 'Plans', 'app', 'live'), { recursive: true });
fs.writeFileSync(path.join(vault, 'Plans', 'app', 'live', 'deploy.md'), '# Deploy\n\n- [ ] #ai other note\n  - repo: app\n  - done when: x\n');
fs.mkdirSync(path.join(vault, 'Work', 'app'), { recursive: true });
fs.writeFileSync(path.join(vault, 'Work', 'app', 'me-live.md'), '# Work on me-live\n\nPlan: Plans/app/live\n\n- [ ] #ai work note task\n  - repo: app\n  - done when: x\n');
const { tasksPage, taskGroups, featureItems } = await import('../src/model.mjs');
const { scanQueue, taskRepo } = await import('../src/vault.mjs');

const rows = () => Object.fromEntries(tasksPage().state.todo.filter((r) => r.kind === 'task').map((r) => [r.label, r]));
const queueOf = (label) => taskGroups().groups.find((g) => g.tasks.some((t) => t.label === label));

test('taskRepo: the last repo: line, backticks off, the whole value; none as the first word is none', () => {
  const t = (...values) => ({ sub: values.map((value) => ({ key: 'repo', value })) });
  assert.equal(taskRepo(t()), null);
  assert.equal(taskRepo(t('`app`')), 'app');
  assert.equal(taskRepo(t('data-lineage, lib')), 'data-lineage, lib');
  assert.equal(taskRepo(t('None (vault only)')), 'none');
  assert.equal(taskRepo(t('old', 'app')), 'app');
  assert.equal(taskRepo(t('nonesuch')), 'nonesuch');
});

test('a repo: line with two names: the same group and scope on the Tasks page as the queue on the Queue page', () => {
  const r = rows()['two repos'];
  assert.equal(r.repo, 'data-lineage, lib');
  assert.equal(r.scope, 'repo:data-lineage, lib');
  assert.equal(r.group.key, r.scope);
  assert.equal(queueOf('two repos').key, r.scope);
});

test('repo: none (vault only) is no repo everywhere: "agent cannot start", Personal, no queue scope', () => {
  const r = rows()['vault only'];
  assert.deepEqual(r.cannot, ['repo']);
  assert.equal(r.scope, null);
  assert.equal(r.group.key, 'personal');
  assert.equal(queueOf('vault only').key, 'none');
  const q = scanQueue().find((t) => t.label === 'vault only');
  assert.deepEqual([q.repo, q.dir, q.ready], [null, null, false]);
  assert.match(q.why, /repo: none/);
});

test('a backticked repo is the folder: ready, the same queue on both pages', () => {
  const r = rows().backticked;
  assert.equal(r.scope, 'repo:app');
  assert.equal(r.cannot, null);
  assert.equal(r.start.ready, true);
  assert.equal(queueOf('backticked').key, 'repo:app');
});

test('a feature task reads its repo: line the same way: a backticked repo is the folder, none is no code repo', () => {
  const items = Object.fromEntries(featureItems('app/live').items.map((i) => [i.label, i]));
  const b = items['feature backticked'];
  assert.deepEqual([b.ready, b.repo, b.dir], [true, 'app', path.join(root, 'projects', 'app')], 'the queue check is named by this repo');
  assert.equal(rows()['feature backticked'].start.ready, true, 'the Tasks page row has "Start ›"');
  for (const label of ['feature vault only', 'feature none']) {
    const i = items[label];
    assert.deepEqual([i.ready, i.dir], [false, null]);
    assert.equal(i.why, 'repo: none, not work in a code repo', 'not "<projects>/none folder not found"');
    assert.equal(rows()[label].start.why, i.why);
  }
});

test('a feature task in another note: one ready rule on both pages, with a reason that names home and work notes', () => {
  const queued = (label) => taskGroups().groups.find((g) => g.key === 'app/live').tasks.find((t) => t.label === label);
  const other = queued('other note'), work = queued('work note task');
  // Not in `featureItems` (home note and work notes only): not ready on the Queue page and on the Tasks page, same reason.
  assert.equal(featureItems('app/live').items.some((i) => i.label === 'other note'), false);
  assert.deepEqual([other.ready, rows()['other note'].start.ready], [false, false]);
  assert.match(other.why, /home note and its work notes/);
  assert.equal(rows()['other note'].start.why, other.why);
  // A work-note task is in the queue of the feature: ready on both pages.
  assert.deepEqual([work.ready, rows()['work note task'].start.ready], [true, true]);
});
