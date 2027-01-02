// A snapshot belongs to one request. No timer or cache can turn yesterday's review into a current one.
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { config, ROOT, resolveExecutable } from './config.mjs';
import { pythonFile } from './profile.mjs';

const request = new AsyncLocalStorage();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const binding = f => digest([f.key, f.repo, f.worktrees, f.unclearTree]);
const tokenPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})\.[a-f0-9]{64}$/;
const boardReads = new Map();
const queue = [];
let active = 0;

async function capture(f) {
  // A single round cannot attest to several checkouts. Never switch to the main
  // checkout when a named worktree disappears.
  const [tree] = f.worktrees;
  if (f.unclearTree || f.worktrees.length > 1 || (tree && (tree.repo !== f.repo || !tree.branch))) return null;
  const dir = tree?.dir || path.join(config.projectsDir, f.repo);
  if (!/^[\w.-]+$/.test(f.repo) || ['.', '..'].includes(f.repo) ||
      path.dirname(dir) !== path.resolve(config.projectsDir) || (tree && path.basename(dir) === f.repo)) return null;
  const file = await pythonFile();
  const git = resolveExecutable('git', fs.realpathSync.native(config.projectsDir), { allowLocal: false });
  if (!file || !git || path.resolve(git.file).startsWith(path.resolve(config.projectsDir) + path.sep)) return null;
  if (active >= 4) await new Promise(resolve => queue.push(resolve));
  else active++;
  try {
    const args = ['-I', '-B', path.join(ROOT, 'src/review_snapshot.py'), config.projectsDir, f.repo, path.basename(dir), tree?.branch || '', git.file];
    const result = await new Promise(resolve => execFile(file, args, { timeout: 3500, maxBuffer: 1024, encoding: 'utf8' },
      (err, out) => resolve(err ? '' : out.trim())));
    return /\.(clean|local)$/.test(result) && tokenPattern.test(result.slice(0, -6)) ? result : null;
  } finally {
    if (queue.length) queue.shift()();
    else active--;
  }
}

export async function inspectReviews(scan, key, fn, autoOnly = false) {
  const values = new Map();
  // On installations without receipts the ordinary board needs no pre-scan.
  if (!key && !fs.existsSync(receipts())) return request.run(values, fn);
  const features = scan();
  const exact = features.find(f => f.key === key || f.folder === key || f.home === key || 'Plans/' + f.key === key);
  const matches = key ? (exact ? [exact] : features.filter(f => f.key.endsWith('/' + key))) :
    features.filter(f => !f.release && !f.finished && witnessed(f) &&
      (!autoOnly || f.kv.some(k => /^stage$/i.test(k.key))) &&
      f.stages.some(s => s.state === 'current' && ['reviewed', 'delivered'].includes(s.done)));
  // Share an in-flight board read across cards in the same checkout. Action and
  // detail reads always get their own observation, including after a long wait.
  if (!key || matches.length === 1) await Promise.all(matches.map(async f => {
    if (f.kind !== 'feature' || f.release || f.finished) return;
    const target = digest([f.repo, f.worktrees, f.unclearTree]);
    let read = !key && boardReads.get(target);
    if (!read) {
      read = capture(f).catch(() => null);
      if (!key) {
        boardReads.set(target, read);
        read.finally(() => boardReads.delete(target));
      }
    }
    values.set(binding(f), await read);
  }));
  return request.run(values, fn);
}

export function committedReviewHead(f) {
  const state = request.getStore()?.get(binding(f));
  return state?.endsWith('.clean') ? state.split('.')[0] : null;
}

export function reviewToken(f, number) {
  const state = request.getStore()?.get(binding(f));
  return state ? state.split('.')[0] + '.' + digest([f.key, number, state]) : null;
}

// A token in a note alone proves nothing. Only a confirmed save or a real review
// launch records its issuance in the local data root. No code or project paths.
const receipts = () => path.join(config.dataDir, 'review-states');
const receipt = (f, n, token) => path.join(receipts(), digest([f.key, n, token]));
export function issueReview(f, n, token) {
  if (!token || token !== reviewToken(f, n)) throw new Error('Review state changed or unavailable. Reload and review again.');
  fs.mkdirSync(receipts(), { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(receipts()).isDirectory()) throw new Error('Invalid review data directory.');
  const file = receipt(f, n, token);
  if (!fs.existsSync(file)) fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
}

function witnessed(f) {
  const round = f.rounds.find(r => r.kind === 'code');
  if (!round || !tokenPattern.test(round.codeState) || (round.repo && round.repo !== f.repo) ||
      f.rounds.filter(r => r.n === round.n).length !== 1) return false;
  try {
    return fs.lstatSync(receipts()).isDirectory() && fs.lstatSync(receipt(f, round.n, round.codeState)).isFile();
  } catch { return false; }
}

export function reviewStatus(f) {
  const round = f.rounds.find(r => r.kind === 'code');
  if (!round) return null;
  const now = reviewToken(f, round.n);
  if (!now || !witnessed(f)) return 'unknown';
  return now === round.codeState ? 'current' : 'stale';
}
