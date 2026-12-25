import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// Only the independent verifier writes receipts. A dashboard read never makes network calls.
let boot;
export function setBootCommit(commit) { boot = commit; }
function file(dir, key) {
  return path.join(dir, 'stable-monitor', createHash('sha256').update(key).digest('hex') + '.json');
}
export function saveReceipt(dir, result) {
  const target = file(dir, result.key);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = target + '.' + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(result), { mode: 0o600 });
  fs.renameSync(temp, target);
}
export function stableMonitor(dir, key, policy, release, closed = false) {
  if (!policy.length) return null;
  const repo = policy.length === 1 && /^github-stable ([\w.-]+\/[\w.-]+)$/.exec(policy[0])?.[1];
  const pending = (reason) => ({ status: 'waiting', reason });
  if (!repo) return pending('Check the Monitoring policy');
  if (!release) return pending('Verify direct delivery before monitoring');
  if (!closed && boot !== release.commit) return pending('Start stable at ' + release.tag);
  let r;
  try { r = JSON.parse(fs.readFileSync(file(dir, key), 'utf8')); } catch { /* missing, partial or unreadable */ }
  if (r?.key !== key || r.repo !== repo || r.tag !== release.tag || r.sha !== release.commit)
    return pending('Verify CI and stable installation for ' + release.tag);
  if (r.status !== 'passed') return { status: r.status === 'failed' ? 'failed' : 'waiting', reason: String(r.reason || 'Check CI and installation') };
  if (r.installed !== release.commit || r.smoke !== true || !Array.isArray(r.runs) ||
      r.mac?.sha !== release.commit || r.mac?.platform !== 'darwin' || r.mac?.status !== 'passed' ||
      r.runs.length !== 1 || !r.runs.every(run => run?.ref === 'main' && Number.isSafeInteger(run.id) && run.id > 0 &&
        run.url === 'https://github.com/' + repo + '/actions/runs/' + run.id && Number.isSafeInteger(run.attempt) && run.attempt > 0) ||
      !(Date.parse(r.at) <= Date.now())) return pending('Verify complete CI and smoke evidence');
  return { status: 'passed', reason: 'CI and stable smoke checks passed for ' + release.tag, runs: r.runs, at: r.at };
}
