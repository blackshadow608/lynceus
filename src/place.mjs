import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';

export const STRONG = ['worktree', 'started', 'wrote', 'branch', 'mentioned', 'repo'];

// Folders a new session can start in. A feature with worktrees: only those, its own repo first.
// Else where its sessions ran before, then the repo folder.
export function startDirs(f) {
  if (f.worktrees?.length) return [...f.worktrees].sort((a, b) => (b.repo === f.repo) - (a.repo === f.repo)).map((w) => w.dir).filter((d) => fs.existsSync(d));
  const counts = {};
  for (const s of f.sessions) if (s.cwd && s.reasons.some((x) => STRONG.includes(x))) counts[s.cwd] = (counts[s.cwd] || 0) + 1;
  const dirs = Object.entries(counts).sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  const guess = path.join(config.projectsDir, f.repo);
  if (!dirs.includes(guess)) dirs.push(guess);
  return dirs.filter((d) => fs.existsSync(d)).slice(0, 5);
}

// Where a queue item of this feature runs; `repo` = the `repo:` line of a task (`**Repo:**` of a ticket), if any.
// A feature with worktrees: its worktree of that repo (else of its own repo). Without: as before.
// `why` = why there is no folder.
export function placeOf(f, repo) {
  if (!f.worktrees?.length) {
    const dir = repo ? path.join(config.projectsDir, repo) : startDirs(f)[0] || null;
    return { dir, why: !dir ? 'no folder known for this feature' : !fs.existsSync(dir) ? 'folder not found' : null };
  }
  const w = f.worktrees.find((x) => x.repo === (repo || f.repo));
  return !w ? { dir: null, why: `this feature has no worktree of ${repo || f.repo}` }
    : !fs.existsSync(w.dir) ? { dir: null, why: `its worktree ${w.dir} is not there` } : { dir: w.dir, why: null };
}
