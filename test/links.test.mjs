import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { worktreesOf, linkContext, reasonsFor } from '../src/links.mjs';

const HOME = os.homedir();

test('worktreesOf reads one line per repo, with or without a branch, and expands ~', () => {
  const md = [
    '# Feature', '', '## Decisions', '', '- 2026-12-03 x — why: y', '',
    '## Worktrees', '',
    '- webshop: ~/projects/webshop-feat — branch me-feat',
    '- lib: /tmp/lib-feat',
    '', '## Tasks', '', '- [ ] #me something',
  ].join('\n');
  assert.deepEqual(worktreesOf(md), [
    { repo: 'webshop', dir: path.join(HOME, 'projects/webshop-feat'), branch: 'me-feat', line: '- webshop: ~/projects/webshop-feat — branch me-feat' },
    { repo: 'lib', dir: '/tmp/lib-feat', branch: null, line: '- lib: /tmp/lib-feat' },
  ]);
});

test('worktreesOf ignores lines outside the section and a note with no section', () => {
  assert.deepEqual(worktreesOf('## Tasks\n\n- webshop: ~/x — branch y\n'), []);
  assert.deepEqual(worktreesOf(''), []);
});

// A repo "app" with a project note, a feature folder "board" and a loose feature note "wt".
const project = { key: 'app', repo: 'app', slug: null, kind: 'project', prefixes: ['Plans/app/', 'Work/app/'], exact: [], workNotes: [], worktrees: [] };
const board = { key: 'app/board', repo: 'app', slug: 'board', kind: 'feature', prefixes: ['Plans/app/board/'], exact: ['Plans/app/board.md'], workNotes: [], worktrees: [] };
const wt = { key: 'app/wt', repo: 'app', slug: 'wt', kind: 'feature', prefixes: [], exact: ['Plans/app/wt.md'], workNotes: [],
  worktrees: [{ repo: 'app', dir: '/work/app-wt', branch: 'me-wt' }] };
const features = [project, board, wt];
const ctx = linkContext(features, { projects: '/work' });
const session = (over) => ({ cwd: '/work/app', repo: 'app', branch: 'me-queue', refsW: [], refsR: [], refsM: [], run: null, ...over });
const linkedTo = (s) => features.filter((f) => reasonsFor(s, f, ctx).length).map((f) => f.key);

test('a session inside a listed worktree belongs to that feature only', () => {
  const s = session({ cwd: '/work/app-wt', branch: 'me-wt', refsR: ['Plans/app/project.md', 'Plans/app/board.md'] });
  assert.deepEqual(linkedTo(s), ['app/wt']);
  assert.ok(reasonsFor(s, wt, ctx).includes('worktree'));
});

test('an agent worktree inside the feature folder still counts as the feature folder', () => {
  const s = session({ cwd: '/work/app-wt/.claude/worktrees/agent-1' });
  assert.deepEqual(linkedTo(s), ['app/wt']);
});

test('a folder that only starts with the same name is not inside the worktree', () => {
  const s = session({ cwd: '/work/app-wt2' });
  assert.ok(!linkedTo(s).includes('app/wt'));
});

test('a main-checkout session that wrote only a feature note links to that feature, not to the project', () => {
  const s = session({ refsW: ['Plans/app/board.md'] });
  assert.deepEqual(reasonsFor(s, project, ctx), ['repo']);
  assert.deepEqual(reasonsFor(s, board, ctx), ['wrote']);
});

test('a main-checkout session that wrote the project note links to the project', () => {
  const s = session({ refsW: ['Plans/app/project.md'] });
  assert.deepEqual(reasonsFor(s, project, ctx), ['wrote', 'repo']);
  assert.deepEqual(reasonsFor(s, board, ctx), []);
});

test('a session started from the tool for a feature keeps "started"', () => {
  const s = session({ run: { feature_key: 'app/board' } });
  assert.deepEqual(reasonsFor(s, board, ctx), ['started']);
});

test('the project counts "repo" only for the main checkout and its agent worktrees', () => {
  assert.deepEqual(reasonsFor(session({ cwd: '/work/app/.claude/worktrees/agent-1' }), project, ctx), ['repo']);
  // A feature worktree whose `## Worktrees` line was removed: the folder is still named `<repo>-<slug>`.
  const old = session({ cwd: '/work/app-old', branch: 'me-old' });
  assert.equal(old.repo, 'app');
  assert.deepEqual(reasonsFor(old, project, ctx), []);
  assert.deepEqual(linkedTo(old), []);
});

test('a feature\'s work note belongs to the feature, not to the project, also when only workNotes lists it', () => {
  const old = { key: 'app/old', repo: 'app', slug: 'old', kind: 'feature', prefixes: [], exact: ['Plans/app/old.md'], worktrees: [],
    workNotes: [{ branch: 'me-old', rel: 'Work/app/me-old.md' }] };
  const all = [project, old];
  const c = linkContext(all, { projects: '/work' });
  const s = session({ cwd: '/elsewhere/tool', repo: 'tool', branch: 'x', refsW: ['Work/app/me-old.md'] });
  assert.deepEqual(reasonsFor(s, project, c), []);
  assert.deepEqual(reasonsFor(s, old, c), ['wrote']);
  assert.equal(c.noteOwner('Work/app/me-old.md'), old);
  assert.equal(c.noteOwner('Work/app/me-queue.md'), null);
});
