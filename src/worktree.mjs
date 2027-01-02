// A feature's own git worktree beside the repo: `<projects>/<repo>-<slug>` on branch `<branchPrefix>-<slug>`, or where
// and how the repo's profile says (`src/profile.mjs`: base branch, branch name, folder, links, setup).
// The base comparison runs only on POST. Only creation runs the setup command.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { config } from './config.mjs';
import { scanVault } from './vault.mjs';
import { PR_URL, prFactsNow, prMerged } from './stagegit.mjs';
import { featureId } from '../public/feature-id.js';
import { actInternal } from './write.mjs';
import { profileOf, profileNow, profileBase, treeSettings, profileLabel } from './profile.mjs';

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SETUP_MS = 300_000;

const git = (args, cwd, env = process.env) => new Promise((resolve) => execFile('git', args, { cwd, env, timeout: 60_000, maxBuffer: 8e6 },
  (err, out, errOut) => resolve({ ok: !err, code: err ? err.code : 0, out: String(out || '').trim(), err: String(errOut || err?.message || '').trim(), timedOut: !!err?.killed })));

// The setup command in a process group of its own: at the time limit the whole group is killed,
// not only `sh` (a child like `uv sync` would go on running). SIGTERM first, SIGKILL 2 s later.
function runSetup(cmd, cwd, ms) {
  return new Promise((resolve) => {
    let out = '', err = '', timedOut = false, done = false, hard = null;
    const child = spawn('/bin/sh', ['-c', cmd], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = (sig) => { try { process.kill(-child.pid, sig); } catch { /* the group is gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill('SIGTERM'); hard = setTimeout(() => kill('SIGKILL'), 2000); }, ms);
    const end = (ok, why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(hard);
      resolve({ ok: ok && !timedOut, out: out.trim(), err: (err.trim() || why || '').trim(), timedOut });
    };
    child.stdout.on('data', (d) => { out = (out + d).slice(-8000); });
    child.stderr.on('data', (d) => { err = (err + d).slice(-8000); });
    child.on('error', (e) => end(false, e.message));
    // `close`: also every child that kept the output open has ended.
    child.on('close', (code, signal) => end(code === 0, code ? `exit code ${code}` : signal ? `killed by ${signal}` : ''));
  });
}

export const homeShort = (p) => (p.startsWith(os.homedir() + path.sep) ? `~/${p.slice(os.homedir().length + 1)}` : p);

// Read from the main checkout's files, so a page load runs no git: its branch, and whether a branch exists.
const isMain = (main) => { try { return fs.statSync(path.join(main, '.git')).isDirectory(); } catch { return false; } };
const branchOf = (main) => { try { return fs.readFileSync(path.join(main, '.git', 'HEAD'), 'utf8').match(/^ref: refs\/heads\/(.+)$/m)?.[1] || null; } catch { return null; } };
function hasBranch(main, branch, namespace = 'heads') {
  if (fs.existsSync(path.join(main, '.git', 'refs', namespace, branch))) return true;
  try { return fs.readFileSync(path.join(main, '.git', 'packed-refs'), 'utf8').split('\n').some((l) => l.endsWith(` refs/${namespace}/${branch}`)); } catch { return false; }
}

// Configured short branch names must never resolve to tags. A slash can also
// belong to a local branch (e.g. release/next).
function profileRef(main, base) {
  if (base.startsWith('refs/')) return base;
  if (base.includes('/') && (hasBranch(main, base, 'remotes') || !hasBranch(main, base))) return `refs/remotes/${base}`;
  return `refs/heads/${base}`;
}

// Git removes this private metadata with the linked worktree. Never follow
// an arbitrary gitdir from a feature note outside this repo's worktree records.
function reviewFile(main, folder) {
  const pointer = fs.readFileSync(path.join(folder, '.git'), 'utf8').trim();
  if (!pointer.startsWith('gitdir: ')) throw new Error('Missing worktree record.');
  const admin = fs.realpathSync(path.resolve(folder, pointer.slice(8)));
  if (path.dirname(admin) !== fs.realpathSync(path.join(main, '.git', 'worktrees'))) {
    throw new Error('Unexpected worktree record.');
  }
  return path.join(admin, 'lynceus-base');
}

function savedBase(main, tree) {
  try {
    const saved = JSON.parse(fs.readFileSync(reviewFile(main, tree.dir), 'utf8'));
    if (saved.branch === tree.branch && /^refs\/(heads|remotes)\/\S+$/.test(saved.ref) &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(saved.commit)) return saved;
  } catch { /* Older worktrees have only the creation reflog. */ }
  return null;
}

const baseCache = new Map();
const shaOf = (main, a, b) => {
  try {
    const sha = execFileSync('git', ['merge-base', a, b], { cwd: main, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 12) : null;
  } catch { return null; } // no branch, no ref, no git, a timeout
};
// The profile's base ref, from the cache only (no page waits for the loader). A profile that did not apply has none.
const baseRefOf = (main) => {
  const ref = profileBase(profileOf(main));
  return typeof ref === 'string' && /^[\w][\w./-]*$/.test(ref) ? profileRef(main, ref) : null;
};
function mergeBase(main, branch, selected) {
  const ref = selected || baseRefOf(main);
  const key = `${main}\0${branch}\0${selected || ''}\0${ref || ''}`;
  const hit = baseCache.get(key);
  if (hit && Date.now() - hit.at < 30_000) return hit.value;
  let value = ref ? shaOf(main, `refs/heads/${branch}`, ref) : null;
  const head = branchOf(main);
  if (!value && !selected && head && head !== branch) value = shaOf(main, `refs/heads/${branch}`, `refs/heads/${head}`);
  baseCache.set(key, { at: Date.now(), value });
  return value;
}
export function baseOf(f, projects = config.projectsDir, repo = f.repo) {
  const main = path.join(projects, repo);
  const w = (f.worktrees || []).find((x) => x.repo === repo && x.branch);
  const saved = w?.dir && savedBase(main, w);
  if (saved) return mergeBase(main, w.branch, saved.ref) || saved.commit.slice(0, 12);
  let first = '';
  try { first = w ? fs.readFileSync(path.join(main, '.git', 'logs', 'refs', 'heads', w.branch), 'utf8').split('\n')[0] : ''; } catch { /* no reflog */ }
  if (w) {
    const selected = first.match(/\tbranch: Created from (refs\/(?:heads|remotes)\/\S+)$/)?.[1];
    const mb = mergeBase(main, w.branch, selected);
    if (mb) return mb;
  }
  const sha = first.includes('branch: Created from') && first.split(' ')[1];
  if (/^[0-9a-f]{40}$/.test(sha || '')) return sha.slice(0, 12);
  return !hasBranch(main, 'main') && hasBranch(main, 'master') ? 'master' : 'main';
}

// The base of every worktree folder of the feature, for the review start form: `{ <folder>: { repo, base } }`.
export function treeBases(f, projects = config.projectsDir) {
  const out = {};
  for (const w of f.worktrees || []) if (w.dir) out[w.dir] = { repo: w.repo, base: baseOf(f, projects, w.repo) };
  return out;
}

const NO_PROFILE = { source: null, warnings: [], config: null, error: null };

const plannedBase = (settings) => settings.base || branchOf(settings.main);

// What "Make worktree" would make for one repo. `why` = why it cannot, read from the files; the click checks again with git.
// `setup` is the command line, or null; `setupDefault`: the profile names no setup, so the helper's default runs.
export function planOf({ projects = config.projectsDir, repo, slug }) {
  const main = path.join(projects, repo);
  const git = isMain(main);
  const t = treeSettings({ projects, repo, slug, profile: git ? profileOf(main) : NO_PROFILE });
  const { folder, branch } = t;
  const base = git ? plannedBase(t) : null;
  // A detached checkout can still start from the recorded default after a choice.
  const why = !git ? `${homeShort(main)} has no git folder`
    : fs.existsSync(folder) ? `the folder ${homeShort(folder)} already exists`
    : hasBranch(main, branch) ? `the branch ${branch} already exists in ${repo}` : null;
  return {
    repo, main, folder, branch, base, from: t.from, why,
    setup: t.setup?.length ? t.setup.join(' && ') : null, setupDefault: t.setup === null,
    link: t.link, profile: profileLabel(t.profile, homeShort),
  };
}

// POST only. Wait for the same profile as Make, even before the first page has read it.
export async function basePreview(args) {
  const { commit, ...preview } = await compareBase(args);
  return preview;
}

async function compareBase({ projects = config.projectsDir, repo, slug = '{slug}' }) {
  if (!gitRepos(projects).includes(repo) || path.dirname(real(path.join(projects, repo))) !== real(projects)) {
    throw new Error('Choose a git repo in the projects folder.');
  }
  const main = path.join(projects, repo);
  const settings = treeSettings({ projects, repo, slug, profile: await profileNow(main) });
  const base = plannedBase(settings);
  const from = settings.base ? settings.from : 'defaults';
  const preview = { base, from, defaultBranch: null, ahead: null, subjects: [], same: null, why: null };
  const unknown = (why) => ({ ...preview, why });
  // Even a missing object in a partial clone must not trigger a network read.
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };
  const read = (...args) => git(args, main, env);
  const origin = await read('symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD');
  if (origin.ok && origin.out) preview.defaultBranch = origin.out;
  else if (origin.code === 1) {
    const local = await read('for-each-ref', '--format=%(refname)', 'refs/heads/main', 'refs/heads/master');
    if (!local.ok) return unknown('Git could not list the local branches.');
    const refs = local.out.split('\n');
    preview.defaultBranch = ['main', 'master'].find((name) => refs.includes(`refs/heads/${name}`)) || null;
  } else return unknown('Git could not read the default branch.');
  if (!preview.defaultBranch) return unknown('No origin/HEAD, main or master branch was found.');
  if (!base) return unknown('The main checkout is not on a branch.');

  // Resolve once so the count and subjects describe the same commits, even if a branch moves.
  const tip = (ref) => read('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`);
  const [start, end] = await Promise.all([
    tip(origin.ok ? 'refs/remotes/origin/HEAD' : `refs/heads/${preview.defaultBranch}`),
    tip(settings.base ? profileRef(main, base) : `refs/heads/${base}`),
  ]);
  if (!start.ok || !start.out) return unknown('Git could not find the default branch commit.');
  if (!end.ok || !end.out) return unknown('Git could not find the base commit.');
  const range = `${start.out}..${end.out}`;
  const count = await read('rev-list', '--count', range, '--');
  if (!count.ok || !/^\d+$/.test(count.out)) return unknown('Git could not count the extra commits.');
  const log = await read('log', '--no-show-signature', '--no-notes', '--format=%s', '-3', range, '--');
  if (!log.ok) return unknown('Git could not read the commit subjects.');
  return { ...preview, commit: end.out, ahead: Number(count.out), subjects: log.out ? log.out.split('\n') : [], same: start.out === end.out };
}

// Re-read at the click, before either write. Keep the exact branch namespace from the
// comparison: a tag with the same short name must not become the starting commit.
async function checkedBase(repo, slug, base, autoBase) {
  const p = await compareBase({ repo, slug });
  const main = path.join(config.projectsDir, repo);
  // A green button is permission to take this checkout only while it is green.
  if (autoBase !== undefined) {
    if (base !== undefined || p.from === 'profile' || autoBase !== p.base || p.ahead !== 0) {
      throw new Error('Choose the branch to start from. Reload the panel.');
    }
    base = autoBase;
  } else if (base === undefined) {
    if (!p.same && p.from !== 'profile') {
      const choices = [];
      for (const name of new Set([p.base, p.defaultBranch].filter(Boolean))) {
        const ref = name === p.base || !name.includes('/') ? 'refs/heads/' + name
          : 'refs/remotes/' + name.replace(/^remotes\//, '');
        const result = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', ref + '^{commit}'], main,
          { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' });
        if (result.ok) choices.push(JSON.stringify({ base: name }));
      }
      const reason = p.why || 'The checkout and default branch point to different commits.';
      const hint = choices.length ? 'Ask which base to use, then retry with ' + choices.join(' or ') + '.'
        : 'No usable branch found. Restore a local branch first.';
      const error = new Error('Choose the branch to start from. Reload the panel. ' + reason);
      error.baseChoice = reason + ' Checkout: ' + (p.base || 'detached') + ', default: ' +
        (p.defaultBranch || 'unknown') + '. ' + hint;
      throw error;
    }
    base = p.base;
  }
  if (!base || (base !== p.base && base !== p.defaultBranch)) {
    throw new Error('That branch was not offered. Reload the panel.');
  }
  const configured = p.from === 'profile' && base === p.base;
  // The only local defaults are main and master. Git keeps the remotes/
  // prefix on an ambiguous short remote name.
  const remote = base !== p.base && base.includes('/');
  const ref = configured ? profileRef(main, base) : remote ? `refs/remotes/${base.replace(/^remotes\//, '')}` : `refs/heads/${base}`;
  const fetch = configured && ref.startsWith('refs/remotes/');
  if (p.why && !(await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], main)).ok) {
    // An absent local release/foo can look like a remote ref. Only an actual
    // configured remote can supply a missing commit at creation time.
    if (fetch && (await git(['remote'], main)).out.split('\n').includes(ref.split('/')[2])) return { base, ref, fetch };
    throw new Error(`Git could not find ${base}. Reload the panel.`);
  }
  // Pin a green comparison so a later ref update cannot change the approved tip.
  return { base, ref, fetch, commit: !configured && base === p.base && p.ahead === 0 ? p.commit : undefined };
}

// The workflow helper's defaults (the author's workflow helper) for a profile
// with no `[worktree] link` / `setup`: link `.claude`, `.envrc`, `.python-version` when the checkout has them
// and git ignores them; run `direnv allow` for an `.envrc` and `uv sync --all-extras` for a `uv.lock`, when installed.
const LINK_DEFAULTS = ['.claude', '.envrc', '.python-version'];
const ignored = async (main, rel) => (await git(['check-ignore', '-q', rel], main)).ok;
const onPath = (cmd) => (process.env.PATH || '').split(':').some((d) => d && fs.existsSync(path.join(d, cmd)));
async function defaultLinks(main) {
  const out = [];
  for (const rel of LINK_DEFAULTS) if (fs.existsSync(path.join(main, rel)) && await ignored(main, rel)) out.push(rel);
  return out;
}
async function defaultSetup(main, links) {
  const out = [];
  const envrc = links.includes('.envrc') || (fs.existsSync(path.join(main, '.envrc')) && !await ignored(main, '.envrc'));
  if (envrc && onPath('direnv')) out.push('direnv allow');
  if (fs.existsSync(path.join(main, 'uv.lock')) && onPath('uv')) out.push('uv sync --all-extras');
  return out;
}

// The link is no part of the repo: when the repo does not ignore it, `.claude/work` goes into `info/exclude`
// of the common git dir (all worktrees share it), so `git status` stays clean and `git add -A` skips it.
async function excludeLink(folder, rel = '.claude/work') {
  if ((await git(['check-ignore', '-q', rel], folder)).ok) return;
  const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], folder);
  if (!common.ok || !common.out) throw new Error(`git common dir not found: ${common.err.slice(0, 200)}`);
  const file = path.join(common.out, 'info', 'exclude');
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${rel}\n`);
}

// The profile's base names a remote branch (`origin/master`): fetch it first, as the workflow's /plant does.
// A failed fetch (no network) is said in the result; the worktree is made from the last fetched state.
async function fetchBase(main, base) {
  const [remote, ...rest] = base.split('/');
  if (!rest.length || !(await git(['remote'], main)).out.split('\n').includes(remote)) return null;
  const got = await git(['fetch', '--quiet', remote, rest.join('/')], main);
  return got.ok ? null : `git fetch ${remote} ${rest.join('/')} failed, so the worktree starts at the last fetched ${base}: ${got.err.slice(0, 200)}`;
}

// Make the worktree: refuse when the folder or the branch exists, make the links, copy the `.claude/work`
// link, run the setup. Folder, branch, base, links and setup come from the repo's profile, else the old
// defaults (`treeSettings`). `setup` (a command line) replaces the setup, for tests.
// A failed link or setup keeps the worktree: the result says what failed.
export async function makeTree({ projects = config.projectsDir, repo, slug, choice, setup, setupMs = SETUP_MS }) {
  if (!NAME.test(String(repo || ''))) throw new Error('Choose a repo: a folder name, letters, digits, dots and dashes only.');
  if (!NAME.test(String(slug || ''))) throw new Error('This feature has no slug a branch can be named after.');
  const main = path.join(projects, repo);
  if (!isMain(main)) throw new Error(`${homeShort(main)} has no git folder. A feature of a repo without git keeps only its note.`);
  const t = treeSettings({ projects, repo, slug, profile: await profileNow(main) });
  const { folder, branch } = t;
  if (fs.existsSync(folder)) throw new Error(`The folder ${homeShort(folder)} already exists. Nothing was made.`);
  if (!(await git(['check-ref-format', '--branch', branch], main)).ok) throw new Error(`${branch} is no valid branch name (from the profile of ${repo}). Nothing was made.`);
  if ((await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], main)).ok) throw new Error(`The branch ${branch} already exists in ${repo}. Nothing was made.`);
  const { base, ref = t.base ? profileRef(main, base) : `refs/heads/${base}`, fetch = !!t.base } = choice ?? { base: plannedBase(t) };
  if (!base) throw new Error(`${homeShort(main)} is not on a branch. Check out a branch there first.`);
  const fetchError = fetch && ref.startsWith('refs/remotes/') ? await fetchBase(main, ref.slice('refs/remotes/'.length)) : null;
  if (!(await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], main)).ok) throw new Error(`The base ${base} is not in ${homeShort(main)}. Nothing was made.`);
  const made = await git(['worktree', 'add', '-b', branch, folder, choice?.commit || ref], main);
  if (!made.ok) throw new Error(`git worktree add failed: ${made.err.slice(0, 300)}`);
  const created = await git(['rev-parse', '--verify', 'HEAD'], folder);
  if (!created.ok) throw new Error('Could not read the new worktree commit.');
  fs.writeFileSync(reviewFile(main, folder), JSON.stringify({ branch, ref, commit: created.out }), { flag: 'wx' });
  // The profile's links: each entry the checkout has becomes a symlink to it; one git does not ignore
  // goes into `info/exclude`, so the new folder stays clean for the queue's start check.
  const linkList = t.link ?? (t.from === 'profile' ? await defaultLinks(main) : []);
  const links = [], linkNotes = [];
  for (const rel of linkList) {
    const source = path.join(main, rel), target = path.join(folder, rel);
    if (!fs.existsSync(source)) { linkNotes.push(`${rel}: not in ${homeShort(main)}, not linked`); continue; }
    if (fs.lstatSync(target, { throwIfNoEntry: false })) { linkNotes.push(`${rel}: the branch has it already, not linked`); continue; }
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.symlinkSync(source, target);
      links.push(rel);
      await excludeLink(folder, rel);
    } catch (e) { linkNotes.push(`${rel}: ${e.message}`); }
  }
  // Repos reach the vault through `.claude/work`; a new worktree gets the same link.
  // The worktree exists now: a failed link is reported like a failed setup, so the note line is still written.
  const link = path.join(main, '.claude', 'work');
  let linked = false, linkError = null;
  try {
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && !fs.existsSync(path.join(folder, '.claude', 'work'))) {
      const target = fs.readlinkSync(link);
      try {
        fs.mkdirSync(path.join(folder, '.claude'), { recursive: true });
        fs.symlinkSync(target, path.join(folder, '.claude', 'work'));
        linked = true;
      } catch (e) {
        linkError = `${e.message}. Make it by hand: ln -s ${target} ${homeShort(path.join(folder, '.claude', 'work'))}`;
      }
      if (linked) {
        try { await excludeLink(folder); } catch (e) { linkError = `The link was made, but it could not be added to the git exclude file: ${e.message}. Add the line .claude/work to .git/info/exclude of ${repo} by hand.`; }
      }
    }
  } catch (e) {
    linkError = `${homeShort(link)} cannot be read: ${e.message}`;
  }
  const cmd = setup !== undefined ? setup : (t.setup ?? await defaultSetup(main, linkList)).join(' && ');
  let ran = null;
  if (cmd) {
    const r = await runSetup(cmd, folder, setupMs);
    ran = { cmd, ok: r.ok, timedOut: r.timedOut, output: [r.out, r.ok ? '' : r.err].filter(Boolean).join('\n').slice(-4000) };
  }
  return { repo, folder, branch, base, linked, linkError, links, linkNotes, fetchError, from: t.from, profile: profileLabel(t.profile, homeShort), setup: ran };
}

// The real path, also for a folder that is gone (its parent still exists): git lists real paths.
const real = (p) => { try { return fs.realpathSync(p); } catch { const a = path.resolve(p); try { return path.join(fs.realpathSync(path.dirname(a)), path.basename(a)); } catch { return a; } } };
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// Remove the worktree folder `dir` of `repo`: `git worktree remove`, no --force. The branch stays and nothing is merged.
// Refused while the folder has uncommitted changes, or its branch has commits that are not in the branch the
// main checkout is on ("is HEAD an ancestor", not a branch name list). `merged` (every `**PR:**` PR of the feature is
// MERGED, `worktreeOp`) skips the ancestor check: a squash or GitHub merge never makes the branch an ancestor, and
// the main checkout may not be pulled yet; uncommitted changes are still refused. The `.claude/work` link that
// `makeTree` made is no change: it is taken out just before git runs, and put back if git refuses.
export async function removeTree({ projects = config.projectsDir, repo, dir, merged = false }) {
  if (!NAME.test(String(repo || ''))) throw new Error('Choose a repo: a folder name, letters, digits, dots and dashes only.');
  const main = path.join(projects, repo);
  if (!isMain(main)) throw new Error(`${homeShort(main)} has no git folder.`);
  const head = await git(['symbolic-ref', '--short', '-q', 'HEAD'], main);
  if (!head.ok || !head.out) throw new Error(`${homeShort(main)} is not on a branch. Check out the branch the work is merged into first.`);
  const base = head.out;
  const listed = await git(['worktree', 'list', '--porcelain'], main);
  const trees = listed.out.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => real(l.slice(9)));
  if (!dir || real(dir) === real(main)) throw new Error(`${homeShort(String(dir || ''))} is not a worktree of ${repo}. Nothing was removed.`);
  if (!fs.existsSync(dir)) {
    // A folder that is gone and that git does not list any more (pruned): nothing is left to remove, only the note line.
    // A listed one: git drops only this folder's record (a prune would drop the records of every missing folder of the repo).
    if (trees.includes(real(dir))) {
      const dropped = await git(['worktree', 'remove', dir], main);
      if (!dropped.ok) throw new Error(`git worktree remove failed: ${dropped.err.slice(0, 300)}`);
    }
    return { repo, folder: homeShort(dir), branch: null, removed: false };
  }
  if (!trees.includes(real(dir))) throw new Error(`${homeShort(String(dir))} is not a worktree of ${repo}. Nothing was removed.`);
  const link = path.join(dir, '.claude', 'work');
  const status = await git(['status', '--porcelain', '-uall'], dir);
  if (!status.ok) throw new Error(`git status failed in ${homeShort(dir)}: ${status.err.slice(0, 300)}`);
  const changed = status.out.split('\n').filter((l) => l && l !== '?? .claude/work');
  const onBranch = (await git(['symbolic-ref', '--short', '-q', 'HEAD'], dir)).out || null;
  const branch = onBranch || 'HEAD';
  if (changed.length) {
    throw new Error(`${branch} in ${homeShort(dir)} has uncommitted changes (${plural(changed.length, 'file')}): ${changed.slice(0, 5).map((l) => l.replace(/^\S+\s+/, '')).join(', ')}${changed.length > 5 ? ', …' : ''}. Commit or drop them first. Nothing was removed.`);
  }
  const anc = merged ? { ok: true, code: 0 } : await git(['merge-base', '--is-ancestor', 'HEAD', base], dir);
  if (anc.code === 1) {
    const n = Number((await git(['rev-list', '--count', `${base}..HEAD`], dir)).out) || 0;
    throw new Error(`The branch ${branch} has ${plural(n, 'commit')} that ${n === 1 ? 'is' : 'are'} not in ${base} (${homeShort(main)} is on ${base}). Merge it into ${base} first: the tool never merges. A squash or rebase merge does not count: git then still sees these commits as new, unless the feature has a **PR:** link of this repo (its remote) and every such PR is merged. Nothing was removed.`);
  }
  if (!anc.ok) throw new Error(`git could not check whether ${branch} is in ${base}: ${anc.err.slice(0, 300)}`);
  const target = fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.readlinkSync(link) : null;
  if (target != null) fs.unlinkSync(link);
  const done = await git(['worktree', 'remove', dir], main);
  if (!done.ok) {
    if (target != null) try { fs.symlinkSync(target, link); } catch { /* the folder stays; the link is only a convenience */ }
    throw new Error(`git worktree remove failed: ${done.err.slice(0, 300)}`);
  }
  return { repo, folder: homeShort(dir), branch: onBranch, removed: true };
}

// The worktrees of a feature for its page, and the repos it can still get one in (its own repo first).
export function worktreeInfo(f, repos) {
  if (f.kind !== 'feature' || !f.slug || !f.home) return null;
  const has = new Set(f.worktrees.map((w) => w.repo));
  const choices = [f.repo, ...repos.filter((r) => r !== f.repo)].filter((r) => !has.has(r) && NAME.test(r))
    .map((repo) => planOf({ repo, slug: f.slug })).filter((p) => p.repo === f.repo || !p.why?.endsWith('has no git folder'))
    .map((p) => ({ repo: p.repo, folder: homeShort(p.folder), branch: p.branch, base: p.base, main: homeShort(p.main), setup: p.setup, setupDefault: p.setupDefault, link: p.link, from: p.from, profile: p.profile, why: p.why }));
  const main = path.join(config.projectsDir, f.repo);
  return {
    list: f.worktrees.map((w) => ({ repo: w.repo, folder: homeShort(w.dir), dir: w.dir, branch: w.branch, exists: fs.existsSync(w.dir) })),
    canRemove: isOver(f), choices, main: homeShort(main),
    // The profile the feature's repo uses: for its worktree and the queue's checks.
    profile: { repo: f.repo, ...profileLabel(isMain(main) ? profileOf(main) : NO_PROFILE, homeShort) },
  };
}

// A feature is done or closed: it has a **Closed:** line, or its pipeline reached the last stage.
export const isOver = (f) => !!(f.finished || f.kv?.some((k) => /^closed/i.test(k.key) && k.value));

// `owner/repo` (lower case) of a GitHub remote URL (https or ssh) or of a PR URL; null for anything else.
const ghRepo = (u) => /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/pull\/\d+)?\/?$/i.exec(String(u).trim())?.slice(1, 3).join('/').toLowerCase() || null;

// The GitHub repos the remotes of `main` point to.
async function remoteRepos(main) {
  const names = (await git(['remote'], main)).out.split('\n').filter(Boolean);
  const urls = await Promise.all(names.map((n) => git(['remote', 'get-url', n], main)));
  return new Set(urls.map((u) => ghRepo(u.out)).filter(Boolean));
}

// The PRs of this repo: the `**PR:**` links of the feature whose `owner/repo` is a remote of the repo's main checkout.
// True when there is at least one and every one is MERGED, asked fresh (`gh`; a click). A `**PR:**` line with no link says
// nothing about its repo, so it holds the check; a PR of another repo of the feature does not count for this one.
async function prsMerged(f, repo, projects = config.projectsDir) {
  const lines = f.kv.filter((k) => k.key.toLowerCase() === 'pr').map((k) => k.value);
  const urls = lines.map((t) => t.match(new RegExp(PR_URL.source, 'g')) || []);
  if (!lines.length || urls.some((u) => !u.length)) return false;
  const remotes = await remoteRepos(path.join(projects, repo));
  const mine = [...new Set(urls.flat())].filter((u) => remotes.has(ghRepo(u)));
  if (!mine.length) return false;
  return (await Promise.all(mine.map(prFactsNow))).every(prMerged);
}

// POST /api/worktree. A preview needs only a repo. `make`: the worktree, then its line under `## Worktrees` in the home note.
// `remove`: the worktree of a done or closed feature, then its line; the branch stays. Refused while
// `users(dir)` (`folderUsers` of `src/queue.mjs`, passed in by the server, so this module does not load
// the queue) names a queue run or a busy session in the folder.
export async function worktreeOp({ op, key, repo, slug, base, autoBase }, { users } = {}) {
  if (op === 'preview' && key === undefined) return basePreview({ repo, slug });
  if (!['preview', 'make', 'remove'].includes(op)) throw new Error('Unknown worktree action.');
  const f = scanVault().features.find((x) => x.key === key);
  if (!f) throw new Error('This feature is not in the vault any more.');
  if (f.kind !== 'feature' || !f.slug || !f.home) throw new Error('Only a feature gets its own worktree; a project works in the main checkout.');
  if (op === 'preview') return basePreview({ repo: repo === undefined ? f.repo : repo, slug: f.slug });
  repo = String(repo || f.repo);
  if (op === 'remove') {
    if (!isOver(f)) throw new Error('Only a done or closed feature can have its worktree removed.');
    const w = f.worktrees.find((x) => x.repo === repo);
    if (!w) throw new Error(`This feature has no worktree of ${repo}.`);
    if (!users) throw new Error('The tool cannot check who works in the folder. Nothing was removed.');
    const who = await users(w.dir);
    if (who) throw new Error(`${who} Nothing was removed.`);
    const out = await removeTree({ repo, dir: w.dir, merged: await prsMerged(f, repo) });
    try {
      actInternal({ action: 'unworktree', file: f.home, line: w.line });
    } catch (e) {
      throw new Error(`The worktree ${homeShort(w.dir)} was removed, but its line could not be taken out of the note: ${e.message} Delete the line under "## Worktrees" by hand.`);
    }
    return out;
  }
  if (f.worktrees.some((w) => w.repo === repo)) throw new Error(`This feature already has a worktree of ${repo}.`);
  return addTree({ file: f.home, repo, slug: f.slug, choice: await checkedBase(repo, f.slug, base, autoBase) });
}

// The worktree, then its line under `## Worktrees` in the home note `file`.
async function addTree({ file, repo, slug, choice }) {
  const out = await makeTree({ repo, slug, choice });
  try {
    actInternal({ action: 'worktree', file, repo, folder: homeShort(out.folder), branch: out.branch });
  } catch (e) {
    throw new Error(`The worktree ${homeShort(out.folder)} (branch ${out.branch}) was made, but its line could not be written to the note: ${e.message} Add the line under "## Worktrees" by hand.`);
  }
  return { ...out, folder: homeShort(out.folder) };
}

// The repos that have a git folder under the projects folder (a worktree is no repo: its `.git` is a file).
// Every folder the `## Worktrees` lines of the features name, when it exists.
export const treeFolders = () => [...new Set(scanVault().features.flatMap((f) => (f.worktrees || []).map((w) => w.dir)).filter((d) => d && fs.existsSync(d)))];

export function gitRepos(projects = config.projectsDir) {
  try {
    return fs.readdirSync(projects).filter((r) => NAME.test(r) && isMain(path.join(projects, r))).sort();
  } catch { return []; }
}

// The repos a feature or a "New feature" may use: the repos with notes under `Plans/` and `Work/`, and the main
// checkouts under the projects folder that have no notes yet. A worktree folder or a plain folder is never one.
export const repoChoices = (vaultRepos, projects = config.projectsDir) => [...new Set([...vaultRepos, ...gitRepos(projects)])].sort();

// What "Create the feature" makes in each git repo, for the form's line before the click; `{slug}` stands for the slug.
export const newFeaturePlans = (projects = config.projectsDir) => Object.fromEntries(gitRepos(projects).map((repo) => {
  const p = planOf({ projects, repo, slug: '{slug}' });
  return [repo, { folder: homeShort(p.folder), branch: p.branch, base: p.base, from: p.from, setup: p.setup, setupDefault: p.setupDefault, profile: p.profile }];
}));

// POST /api/newfeature, after a click on "Create the feature". The note first; then, when the repo
// has a git folder, its worktree. A failed worktree keeps the note and is returned as `worktreeError`
// (the feature page then offers "Make worktree"). A repo without git gets only the note.
export async function newFeatureOp(body) {
  const repo = String(body.repo || '').trim();
  if (!String(body.title || '').trim()) throw new Error('Give the feature a name.');
  const slug = featureId(body.title, body.slug);
  const choice = gitRepos().includes(repo) || body.base !== undefined || body.autoBase !== undefined
    ? await checkedBase(repo, slug, body.base, body.autoBase) : null;
  const made = actInternal({ ...body, repo, slug, action: 'newFeature' });
  const out = { key: made.key, file: made.file, worktree: null, worktreeError: null };
  if (!choice) return out;
  try {
    out.worktree = await addTree({ file: made.file, repo, slug: made.slug, choice });
  } catch (e) {
    out.worktreeError = e.message;
  }
  return out;
}
