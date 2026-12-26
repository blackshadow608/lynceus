import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Fill in the setup questions omitted from the selected fixture assertions.
// The corpus test checks every value against the loader and application fallbacks.
export function setupKeys({ git, expected }) {
  if (!git) return {};
  const defaults = expected.source === 'defaults';
  return {
    'git.base': defaults ? 'main' : 'origin/main', 'git.branch_prefix': defaults ? '' : 'fx',
    'worktree.parent': '..', 'worktree.name': '{repo}-{slug}', 'worktree.link': null,
    'worktree.setup': defaults ? [] : null, 'checks.run': [], 'review.pr': null,
    'deliver.merge': 'me', 'deliver.method': null, 'deliver.doc': null,
    'monitor.success': 'the first production run after the merge succeeded',
    'monitor.tools': [], 'monitor.doc': null, 'done.steps': [],
    ...expected.keys,
  };
}

// Call with a fresh scratch root. Keep the candidate profile outside the managed checkout.
export function buildScenario(root, setup, history = setup) {
  if (!/^[a-z0-9-]+$/.test(history.id)) throw new Error('Invalid scenario id');
  const repo = 'synthetic-' + history.id;
  const dir = path.join(root, 'projects', repo);
  const local = path.join(root, 'profiles', repo + '.toml');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir);
  for (const [file, text] of Object.entries(setup.files)) {
    if (!['README.md', 'package.json', 'docs/agents/delivery.toml'].includes(file)) throw new Error('Unexpected fixture file');
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  if (setup.local !== null) fs.writeFileSync(local, setup.local, { flag: 'wx' });
  if (setup.git) {
    const git = (...args) => execFileSync('git', args, {
      cwd: dir, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' },
    });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Seed');
    if (setup.remote) {
      git('remote', 'add', 'origin', 'https://example.invalid/' + repo + '.git');
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    }
  }

  return { repo, dir, local, rows: historyRows(repo, history) };
}

// Each run lasts one minute. Only the aggregate reader sees these rows.
export function historyRows(repo, history) {
  const iso = minute => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  return (history.runs || []).map(([item, minute, outcome, phase, model, effort, source], i) => ({
    scope: 'repo:' + repo, session_id: 'sample-' + i, item_id: String(item), label: 'item-' + item,
    started_at: iso(minute), ended_at: iso(minute + 1), outcome, first_pause: outcome === 'done' ? null : outcome,
    phase, model, effort, source, detail: null,
  }));
}
