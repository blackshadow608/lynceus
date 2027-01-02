// Facts from git and GitHub that the stage rules of `workflow.json` read (`stagesOf` in `src/vault.mjs`).
// A page load must not wait for them: git facts are cached 30 s; PR facts come from `gh pr view`, are cached
// (also in `data/pr.json`, so a restart does not ask again) and asked at most once per `PR_TTL_MS` per PR,
// in the background. An answer that changed calls the `onFacts` callbacks (the server tells the pages).
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { config } from './config.mjs';

const GIT_TTL_MS = 30_000;
const prTtl = () => Number(process.env.LYNCEUS_PR_TTL_MS) || 5 * 60_000;
export const ghBin = () => process.env.LYNCEUS_GH || 'gh';

export const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/;

// ---- the repo's own files: no git run -------------------------------------------

export const mainOf = (repo) => path.join(config.projectsDir, repo);
// A main checkout has a `.git` folder; a git worktree has a `.git` file.
export const isGitMain = (dir) => { try { return fs.statSync(path.join(dir, '.git')).isDirectory(); } catch { return false; } };
export const headBranch = (dir) => {
  try { return fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8').match(/^ref: refs\/heads\/(.+)$/m)?.[1] || null; } catch { return null; }
};
export const hasRemote = (dir) => {
  try { return /^\[remote "/m.test(fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8')); } catch { return false; }
};

// ---- is the feature branch in the branch the main checkout is on? --------------------

const gitCache = new Map();

function mergedNow(main, branch) {
  const head = headBranch(main);
  if (!head || head === branch) return false;
  const run = (args) => execFileSync('git', args, { cwd: main, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
  try {
    // A branch still at the commit it was made from has no work of its own: it is "in" every later main, but not delivered.
    let first = '';
    try { first = fs.readFileSync(path.join(main, '.git', 'logs', 'refs', 'heads', branch), 'utf8').split('\n')[0]; } catch { /* no reflog */ }
    const made = first.includes('branch: Created from') ? first.split(' ')[1] : null;
    if (made && run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) === made) return false;
    execFileSync('git', ['merge-base', '--is-ancestor', `refs/heads/${branch}`, `refs/heads/${head}`], { cwd: main, stdio: 'ignore', timeout: 5000 });
    return true;
  } catch { return false; } // exit 1 = not an ancestor; no branch, no git, a timeout: not delivered
}

// Local repo delivery: the feature branch is an ancestor of the main checkout's branch.
export function branchDelivered(main, branch) {
  const key = `${main}\0${branch}`;
  const hit = gitCache.get(key);
  if (hit && Date.now() - hit.at < GIT_TTL_MS) return hit.value;
  const value = mergedNow(main, branch);
  gitCache.set(key, { at: Date.now(), value });
  return value;
}

// A direct release is evidence about the tagged commit, independent of the checked-out
// branch or files. Re-read the tag, main and recorded feature refs on every scan so changes take effect at once.
const releases = new Map();
export function verifiedRelease(main, evidence, branches = []) {
  const match = /^direct (v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)) ([0-9a-f]{40}(?:[0-9a-f]{24})?)$/.exec(evidence);
  if (!match || !isGitMain(main)) return null;
  const [, tag, commit] = match;
  const tagRef = `refs/tags/${tag}`;
  const branchRefs = branches.map((branch) => `refs/heads/${branch}`);
  const git = (...args) => execFileSync('git', ['--git-dir=.git', '--no-replace-objects', ...args], {
    cwd: main, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
  }).trim();
  try {
    const refs = git('for-each-ref', '--format=%(refname) %(objectname)', tagRef, 'refs/remotes/origin/main', 'refs/heads/main', ...branchRefs);
    const ids = new Map(refs.split('\n').map((line) => line.split(' ')));
    const target = ids.get(tagRef);
    const tip = ids.get('refs/remotes/origin/main') || ids.get('refs/heads/main');
    const featureTips = branchRefs.map((ref) => ids.get(ref));
    if (!target || !tip || featureTips.some((id) => !id)) return null;
    const revisions = featureTips.join(' ');
    const key = `${main}\0${tag}`;
    const hit = releases.get(key);
    if (hit?.target === target && hit.tip === tip && hit.revisions === revisions && Date.now() - hit.at < GIT_TTL_MS) {
      return hit.commit === commit ? { tag, commit } : null;
    }
    if (git('rev-parse', '--verify', `${target}^{commit}`) !== commit) return null;
    git('merge-base', '--is-ancestor', commit, tip);
    for (const revision of featureTips) git('merge-base', '--is-ancestor', revision, commit);
    if (JSON.parse(git('cat-file', 'blob', `${commit}:package.json`)).version !== tag.slice(1)) return null;
    releases.set(key, { target, tip, revisions, commit, at: Date.now() });
    return { tag, commit };
  } catch { return null; } // Missing history, malformed manifest, unavailable git or timeout.
}

// ---- pull requests ------------------------------------------------------------------

const prs = new Map(); // url → { state, reviewDecision, at } | { error, at }
const asked = new Map(); // url → time of the last ask, kept also after a failure
const pending = new Set();
const running = new Set(); // urls with an ask on the way
const followers = [];
let loaded = false;

export const onFacts = (fn) => followers.push(fn);
// A read-only command sets this once: `prFacts` then answers from the cache and never starts `gh`.
let cacheOnly = false;
export const prCacheOnly = () => { cacheOnly = true; };
const prFile = () => path.join(config.dataDir, 'pr.json');

function load() {
  if (loaded) return;
  loaded = true;
  try {
    for (const [url, v] of Object.entries(JSON.parse(fs.readFileSync(prFile(), 'utf8')))) {
      if (v && typeof v === 'object') { prs.set(url, v); asked.set(url, Number(v.at) || 0); }
    }
  } catch { /* no cache yet */ }
}

function save() {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(prFile(), JSON.stringify(Object.fromEntries(prs)));
  } catch { /* the cache is only a help */ }
}

function ask(url) {
  if (running.has(url)) return;
  running.add(url);
  asked.set(url, Date.now());
  const job = new Promise((resolve) => {
    execFile(ghBin(), ['pr', 'view', url, '--json', 'state,reviewDecision,headRefOid'], { timeout: 20_000, maxBuffer: 1e6 }, (err, out, errOut) => {
      let next;
      try {
        if (err) throw new Error(String(errOut || err.message).trim().split('\n').pop().slice(0, 200));
        const j = JSON.parse(out);
        const headRefOid = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(j.headRefOid) ? j.headRefOid : null;
        next = { ...(headRefOid && { headRefOid }), state: String(j.state || '').toUpperCase(), reviewDecision: String(j.reviewDecision || '').toUpperCase(), at: Date.now() };
      } catch (e) {
        // A failed ask keeps the last good answer and tries again after the cache time.
        const was = prs.get(url);
        next = was && !was.error ? { ...was, error: e.message, tried: Date.now() } : { error: e.message, at: Date.now() };
      }
      const was = prs.get(url);
      prs.set(url, next);
      save();
      if (!was || was.state !== next.state || was.reviewDecision !== next.reviewDecision || was.headRefOid !== next.headRefOid || !!was.error !== !!next.error) {
        for (const fn of followers) { try { fn(); } catch (e) { console.error(e.message); } }
      }
      resolve();
    });
  }).finally(() => { pending.delete(job); running.delete(url); });
  pending.add(job);
}

// What the cache knows about a PR now: `{ state, reviewDecision }`, or null when it was never answered.
// Never waits: a missing or old answer starts one background ask (at most one per cache time per PR).
export function prFacts(url) {
  if (!url || !PR_URL.test(url)) return null;
  load();
  if (!cacheOnly && Date.now() - (asked.get(url) || 0) >= prTtl()) ask(url);
  const v = prs.get(url);
  return v && v.state ? v : null;
}

// The same for a click that must be right ("Remove worktree"): a cached MERGED answer is final; any other waits for a fresh ask.
export async function prFactsNow(url) {
  if (!url || !PR_URL.test(url)) return null;
  load();
  if (prs.get(url)?.state !== 'MERGED') { ask(url); await settle(); }
  const v = prs.get(url);
  return v && v.state ? v : null;
}

export const prMerged = (f) => f?.state === 'MERGED';
// A merged PR passed its review.
export const prApproved = (f) => f?.state === 'MERGED' || (f?.state === 'OPEN' && f.reviewDecision === 'APPROVED');

// For a test: wait for the asks that run now, or forget every cached fact.
export const settle = () => Promise.all([...pending]);
export function forget() {
  gitCache.clear(); releases.clear(); prs.clear(); asked.clear(); running.clear();
  loaded = false;
}
