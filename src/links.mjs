// Which feature a session belongs to. Pure functions: no config, no files except realpath.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const expand = (p) => (p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

// The `## Worktrees` section of a home note: one line per repo, `- <repo>: <folder> — branch <branch>`.
export function worktreesOf(md) {
  const out = [];
  let inside = false;
  for (const line of String(md || '').split('\n')) {
    const h = line.match(/^##+\s+(.+?)\s*$/);
    if (h) { inside = /^worktrees$/i.test(h[1]); continue; }
    if (!inside) continue;
    const m = line.match(/^[-*]\s+([A-Za-z0-9._-]+):\s+(.+?)(?:\s+[—–-]+\s+branch\s+(\S+))?\s*$/);
    if (m) out.push({ repo: m[1], dir: path.resolve(expand(m[2].replace(/^`|`$/g, ''))), branch: m[3] || null, line: line.trim() });
  }
  return out;
}

// The notes of a feature: its prefixes, its exact files, and its work notes (`Work/<repo>/<branch>.md`).
// `scanVault` also puts the work notes into `exact`; a feature that only lists them in `workNotes` still owns them.
const ownsRel = (f, rel) => (f.prefixes || []).some((p) => rel.startsWith(p)) || (f.exact || []).includes(rel) || (f.workNotes || []).some((n) => n.rel === rel);

const realOf = (dir) => { try { return fs.realpathSync(dir); } catch { return dir; } };
const inside = (cwd, dir) => cwd === dir || cwd.startsWith(dir + path.sep);

// What `reasonsFor` needs to know about all features at once:
// - `worktreeOf(cwd)`: the feature whose listed worktree holds this folder (the deepest one wins);
// - `noteOwner(rel)`: the feature (not a project) a vault note belongs to, so a project does not take its features' notes;
// - `inMain(cwd, repo)`: the folder is the main checkout `<projects>/<repo>` or inside it (agents' `.claude/worktrees/`).
export function linkContext(features, { projects } = {}) {
  const trees = features.flatMap((f) => (f.worktrees || []).map((w) => ({ f, dirs: [...new Set([w.dir, realOf(w.dir)])] })))
    .sort((a, b) => b.dirs[0].length - a.dirs[0].length);
  const owners = features.filter((f) => f.kind !== 'project');
  return {
    worktreeOf: (cwd) => (cwd ? trees.find((t) => t.dirs.some((d) => inside(cwd, d)))?.f || null : null),
    noteOwner: (rel) => owners.find((f) => ownsRel(f, rel)) || null,
    inMain: (cwd, repo) => {
      if (!cwd || !repo || !projects) return false;
      const main = path.join(projects, repo);
      return [main, realOf(main)].some((d) => inside(cwd, d));
    },
  };
}

// Why a session is linked to a feature; empty = not linked.
// A session that ran inside a feature's worktree belongs to that feature only.
export function reasonsFor(s, f, ctx) {
  const home = ctx?.worktreeOf(s.cwd) || null;
  if (home && home !== f) return [];
  const own = (rel) => ownsRel(f, rel);
  // A project's prefixes cover the notes of its features too; those notes belong to the feature.
  const hit = f.kind === 'project' && ctx ? (rel) => own(rel) && !ctx.noteOwner(rel) : own;
  const r = [];
  if (home === f) r.push('worktree');
  if (s.run?.feature_key === f.key) r.push('started');
  if ((s.refsW || []).some(hit)) r.push('wrote');
  if (s.repo === f.repo && s.branch && ((f.workNotes || []).some((n) => n.branch === s.branch) || (f.slug && s.branch.includes(f.slug)))) r.push('branch');
  if ((s.refsR || []).some(hit)) r.push('read');
  if (!r.includes('read') && !r.includes('wrote') && (s.refsM || []).some(hit)) r.push('mentioned');
  // Only a session of the main checkout: a feature worktree whose `## Worktrees` line was removed is no project session.
  if (f.kind === 'project' && s.repo === f.repo && !home && (!ctx || ctx.inMain(s.cwd, f.repo))) r.push('repo');
  return r;
}
