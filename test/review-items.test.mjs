import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// One agent review per worktree folder: the item of the review session names the round and the repo of its folder,
// so two folders review at the same time, and the same folder twice is refused. Against the stub Claude.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-review-items-'));
process.env.LYNCEUS_CONFIG_LOCAL = path.join(root, 'none.json');
const vault = path.join(root, 'vault');
const projects = path.join(root, 'projects');
const state = path.join(root, 'state.json');
fs.mkdirSync(vault, { recursive: true });
fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
Object.assign(process.env, {
  LYNCEUS_VAULT: vault, LYNCEUS_DATA: path.join(root, 'data'), LYNCEUS_PROJECTS: projects, LYNCEUS_SESSIONS: path.join(root, 'sessions'),
  LYNCEUS_TODAY: '2026-12-07', LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: path.join(root, 'profiles'),
  LYNCEUS_CLAUDE: path.join(here, 'stub-claude.mjs'), STUB_STATE: state,
});
const { feature, startSession, reviewItem, reviewOfItem } = await import('../src/model.mjs');
const { runMap } = await import('../src/runmap.mjs');
const { allRuns } = await import('../src/store.mjs');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
const put = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(vault, rel)), { recursive: true });
  fs.writeFileSync(path.join(vault, rel), text);
};
after(() => fs.rmSync(root, { recursive: true, force: true }));

for (const name of ['app', 'svc']) {
  const dir = path.join(projects, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'c0');
  git(dir, 'worktree', 'add', '-q', '-b', 'me-feat', path.join(projects, `${name}-feat`));
}
const appDir = path.join(projects, 'app-feat');
const svcDir = path.join(projects, 'svc-feat');
put('Plans/app/feat.md', `# Feat\n\n**Repo:** app\n\n## Worktrees\n\n- app: ${appDir} — branch me-feat\n- svc: ${svcDir} — branch me-feat\n`);
put('Plans/app/feat/issues/01-t.md', '# 01 — t\n\n**Status:** done\n');
put('Plans/app/feat/reviews/round-1.md', '# Review round 1 — Feat\n\n**Round:** 1\n**Date:** 2026-12-06\n\n## Comments\n\n- [x] one ✅ 2026-12-06\n');

const review = () => feature('app/feat', { visit: false }).review;
const start = (cwd, item) => startSession({ key: 'app/feat', cwd, item, prompt: 'Review it.', name: 'review' });

test('the review item names the round and the repo of each folder', () => {
  const r = review();
  assert.equal(r.nextRound, 2);
  assert.deepEqual(r.items, { [appDir]: 'review round 2: app', [svcDir]: 'review round 2: svc' });
  assert.equal(r.item, 'review round 2: app');
  assert.deepEqual(reviewOfItem('review round 2: svc'), { n: 2, repo: 'svc' });
  assert.deepEqual(reviewOfItem('review round 2'), { n: 2, repo: null });
  assert.equal(reviewOfItem('Review round 2: 3 comments'), null);
  assert.equal(reviewOfItem(reviewItem(5, 'x')).n, 5);
});

test('two folders review at the same time; the same folder twice is refused', async () => {
  const { items } = review();
  await start(appDir, items[appDir]);
  await start(svcDir, items[svcDir]);
  assert.deepEqual(Object.values(allRuns()).map((r) => r.item).sort(), ['review round 2: app', 'review round 2: svc']);
  await assert.rejects(start(appDir, items[appDir]), /already open/);
  await assert.rejects(start(svcDir, items[svcDir]), /already open/);
});

test('runMap keeps one entry per review session, and the sessions carry their round and repo', async () => {
  const run = (id, item) => ({ id, agent: 'working', startTs: '2026-12-07T10:00:00Z', run: { item, started_at: '2026-12-07T10:00:00Z', prompt: `Home note: ${vault}/Plans/app/feat.md` } });
  const map = runMap([run('a', 'review round 2: app'), run('b', 'review round 2: svc')], vault);
  const key = (w) => `Plans/app/feat.md\n${w}`;
  assert.equal(map.get(key('review round 2: app')).id, 'a');
  assert.equal(map.get(key('review round 2: svc')).id, 'b');
  // A review is not a round fix: no entry for the comments of a round.
  assert.equal(map.has(key('#round')), false);
});

test('the review prompt says: take N when you write the file, the next free one if it is there', () => {
  const p = feature('app/feat', { visit: false }).prompts.review;
  assert.match(p, /Take N when you write the file/);
  assert.match(p, /if round-N\.md is there by then, take the next free number/);
  assert.match(p, /Never overwrite a file/);
});
