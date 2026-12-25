import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const requiredJobs = ['test (ubuntu-latest)', 'test (macos-latest)'];
const pending = new Set(['queued', 'in_progress', 'requested', 'waiting', 'pending']);
const unsuccessful = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'neutral', 'skipped', 'stale', 'startup_failure']);
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const result = (status, reason, runs = []) => ({ status, runs, reason });

// A single page must account for the entire result. Never pick a run or job
// from a partial list, since a newer run or duplicate job may be on another page.
async function readList(fetchImpl, url, key) {
  const controller = new AbortController();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('GitHub request timed out'));
        controller.abort();
      }, 10_000);
    });
    const request = async () => {
      const response = await fetchImpl(url, {
        method: 'GET', redirect: 'error', signal: controller.signal,
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      });
      if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}`);
      const body = await response.json();
      const items = body?.[key];
      if (!Array.isArray(items) || !Number.isSafeInteger(body.total_count) || body.total_count < 0) {
        throw new Error(`Malformed GitHub ${key} response`);
      }
      if (body.total_count !== items.length || items.length > 100 || response.headers?.get('link')) {
        throw new Error(`Incomplete GitHub ${key} list (pagination)`);
      }
      return items;
    };
    return await Promise.race([request(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function stateOf(item) {
  if (pending.has(item.status) && item.conclusion === null) return 'waiting';
  if (item.status === 'completed') {
    if (item.conclusion === 'success') return 'passed';
    if (unsuccessful.has(item.conclusion)) return 'failed';
  }
  return 'unknown';
}

async function verifyRef({ repo, sha, ref, fetchImpl }) {
  const base = `https://api.github.com/repos/${repo}/actions`;
  let evidence = [];
  try {
    const query = new URLSearchParams({ branch: ref, event: 'push', head_sha: sha, per_page: '100' });
    const runs = await readList(fetchImpl, `${base}/workflows/test.yml/runs?${query}`, 'workflow_runs');
    const matching = [];
    for (const run of runs) {
      if (!run || typeof run.head_branch !== 'string' || typeof run.head_sha !== 'string' || typeof run.event !== 'string') {
        throw new Error('Malformed workflow run');
      }
      if (run.head_branch !== ref || run.head_sha !== sha || run.event !== 'push') continue;
      if (!positiveInteger(run.id) || !positiveInteger(run.run_number) || !positiveInteger(run.run_attempt)) {
        throw new Error('Malformed workflow run identity');
      }
      if (run.path !== undefined && run.path !== '.github/workflows/test.yml' &&
          run.path !== `.github/workflows/test.yml@refs/${ref === 'main' ? 'heads' : 'tags'}/${ref}`) continue;
      matching.push(run);
    }
    if (!matching.length) return result('waiting', `${ref}: no exact push run found`);
    // run_number increases for each new run of this workflow. A rerun keeps
    // its run number and increments run_attempt, irrespective of update time.
    matching.sort((a, b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt);
    const run = matching[0];
    if (matching.some((other, index) => index > 0 && (
      (other.run_number === run.run_number && (other.id !== run.id || other.run_attempt === run.run_attempt)) ||
      (other.id === run.id && other.run_number !== run.run_number)
    ))) throw new Error('Ambiguous latest workflow run');
    evidence = [{ ref, url: `https://github.com/${repo}/actions/runs/${run.id}`, id: run.id, attempt: run.run_attempt }];
    const state = stateOf(run);
    if (state !== 'passed') return result(state, `${ref}: workflow run ${state} (${run.conclusion ?? run.status})`, evidence);

    const jobs = await readList(fetchImpl, `${base}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, 'jobs');
    if (jobs.some((job) => !job || typeof job.name !== 'string')) throw new Error('Malformed workflow job');
    for (const name of requiredJobs) {
      const matches = jobs.filter((job) => job.name === name);
      if (matches.length !== 1) throw new Error(`Expected exactly one ${name} job in the latest attempt`);
      const job = matches[0];
      if ((job.run_id !== undefined && job.run_id !== run.id) ||
          (job.run_attempt !== undefined && job.run_attempt !== run.run_attempt) ||
          (job.head_sha !== undefined && job.head_sha !== sha)) throw new Error(`${name} job identity disagrees with workflow run`);
      const jobState = stateOf(job);
      if (jobState !== 'passed') return result(jobState, `${ref}: ${name} ${jobState} (${job.conclusion ?? job.status})`, evidence);
    }
    return result('passed', `${ref}: both required jobs passed`, evidence);
  } catch (error) {
    return result('unknown', `${ref}: ${error?.message ?? String(error)}`, evidence);
  }
}

export async function verifyCI({ repo, tag, sha, fetchImpl = globalThis.fetch } = {}) {
  if (typeof repo !== 'string' || !/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo) || /\/(?:\.|\.\.)$/.test(repo) ||
      typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag) ||
      typeof sha !== 'string' || !/^[a-f\d]{40}$/i.test(sha) || typeof fetchImpl !== 'function') {
    return result('unknown', 'Expected a GitHub owner/repo, stable tag vX.Y.Z and full commit SHA');
  }
  const checks = await Promise.all(['main', tag].map((ref) => verifyRef({ repo, sha: sha.toLowerCase(), ref, fetchImpl })));
  const status = ['failed', 'unknown', 'waiting', 'passed'].find((status) => checks.some((check) => check.status === status));
  const runs = checks.flatMap((check) => check.runs);
  if (status === 'passed' && runs[0].id === runs[1].id) return result('unknown', 'Main and tag returned the same workflow run', runs);
  return result(status, checks.map((check) => check.reason).join('; '), runs);
}

// Usage: node src/release-ci.mjs owner/repo vX.Y.Z <full-sha>
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [repo, tag, sha, ...extra] = process.argv.slice(2);
  const check = extra.length ? result('unknown', 'Expected exactly three arguments: owner/repo tag sha') : await verifyCI({ repo, tag, sha });
  console.log(JSON.stringify(check));
  process.exitCode = check.status === 'passed' ? 0 : 1;
}
