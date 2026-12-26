// Only called after a verified install, outside rollback. The release driver
// names every feature and local branch. Never discover targets from the board.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { matchesOrigin } from '../src/release-ci.mjs';

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

export function cleanupTargets(entries, repo) {
  const name = repo.split('/')[1];
  const seen = new Set();
  return entries.map(entry => {
    const [key, branch, ...extra] = entry.split('=');
    const [project, slug, ...tail] = key.split('/');
    check(project === name && !tail.length && !extra.length && /^[a-z0-9][a-z0-9-]*$/.test(slug || '') &&
      /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(branch || '') && branch.endsWith('-' + slug) &&
      !seen.has(key) && !seen.has(branch), 'Expected unique --cleanup project/slug=prefix-slug');
    seen.add(key);
    seen.add(branch);
    return { key, project, slug, branch };
  });
}

function git(cwd, ...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'],
  }).trimEnd();
}

// Git normally discards ignored files on worktree removal. Only disposable
// browser and Python test output is expected in these feature checkouts.
const scratch = /^(?:\.playwright-mcp\/(?:\.gitignore|console-[\dTZ.-]+\.log|page-[\dTZ.-]+\.yml)|\.pytest_cache\/(?:\.gitignore|CACHEDIR.TAG|README.md|v\/cache\/(?:nodeids|lastfailed|stepwise))|profile-loader\/(?:tests\/)?__pycache__\/[\w.-]+\.pyc)$/;

export async function finishFeature(target, release, api, projects) {
  const { key, project, slug, branch } = target;
  const { repo, sha, tag } = release;
  const main = path.join(projects, project);
  const dir = path.join(projects, project + '-' + slug);
  const ref = 'refs/heads/' + branch;
  const guard = { key, cleanupBranch: branch, folder: dir };
  const local = (...args) => git(main, ...args);
  const tip = () => local('for-each-ref', '--format=%(objectname)', ref);
  const read = async () => {
    await api.idle();
    const rows = (await api.get('/api/board')).features.filter(f => f.key === key);
    const f = rows[0];
    check(rows.length === 1 && f.repo === project && f.kind === 'feature' && f.allDone &&
      !f.needsMe && !f.active && f.failedChecks === 0 && f.cleanupEligible === true, 'Feature has unresolved work or an unsupported delivery policy');
    return f;
  };
  check(matchesOrigin(local('remote', 'get-url', '--all', 'origin'), repo) &&
    local('symbolic-ref', 'HEAD') === 'refs/heads/main' && local('rev-parse', 'HEAD') === sha &&
    local('rev-parse', 'refs/tags/' + tag + '^{commit}') === sha, 'Project must be on the exact released main and tag');
  local('check-ref-format', ref);
  const f = await read();
  const head = tip();
  if (f.closed && !f.cleanupTree && !head && !fs.existsSync(dir)) return 'already clean';
  check(head && /^[0-9a-f]{40}$/.test(head), 'Missing or ambiguous local branch');
  local('merge-base', '--is-ancestor', head, sha);
  function verifyTree(row) {
    check(row.cleanupTree?.branch === branch && row.cleanupTree.dir === dir &&
      fs.realpathSync(dir) === dir && git(dir, 'symbolic-ref', 'HEAD') === ref &&
      git(dir, 'rev-parse', 'HEAD') === head &&
      git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir') === path.join(main, '.git'),
    'Worktree ownership or branch changed');
    check(!git(dir, 'status', '--porcelain', '-uall') &&
      git(dir, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z').split('\0').every(file => !file || scratch.test(file)),
    'Worktree has local files');
    check(!git(dir, 'worktree', 'list', '--porcelain', '-z').split('\0\0').some(record =>
      record.startsWith('worktree ' + dir + '\0') && record.includes('\0locked')), 'Worktree locked');
  }
  verifyTree(f);
  if (!f.closed) {
    await api.read('do', { ...guard, step: 'close', tasks: 'keep' });
  }
  const closed = await read();
  check(closed.closed, 'Closure was not confirmed');
  verifyTree(closed);
  await api.read('do', { ...guard, step: 'worktree_remove', repo: project });
  const result = await read();
  check(result.closed && !result.cleanupTree && !fs.existsSync(dir) &&
    !local('worktree', 'list', '--porcelain', '-z').split('\0').includes('worktree ' + dir) &&
    tip() === head && local('rev-parse', 'HEAD') === sha, 'Removal incomplete or branch moved');
  local('branch', '-d', '--', branch);
  check(!tip(), 'Local branch still exists');
  return 'cleaned';
}
