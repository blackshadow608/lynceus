import path from 'node:path';
import { checksOf, detectText, profileForGuide } from './profile.mjs';
import { workflowFor } from './workflow-config.mjs';

// Repository evidence is data. Don't interpolate it into a launch or render it as markup.
function display(value) {
  const text = JSON.stringify(value) ?? 'unknown';
  if (/https?:\/\/|secrets\.|(?:password|api[_-]?key|token|secret)\s*[:=]/i.test(text)) return '[inspect locally]';
  return text.length > 400 ? text.slice(0, 397) + '…' : text;
}

export async function checkPreview({ repo, cwd, scope = '.' }) {
  const [profile, result] = await Promise.all([
    profileForGuide(cwd), detectText(path.join(cwd, scope), { preview: true }),
  ]);
  if (!result.ok) return 'Preview unavailable. Verify Git and Python, then inspect the sources manually. No checks proposed.';
  const data = JSON.parse(result.text);
  if (data.scope !== scope) throw new Error('The checkout changed. Reopen Rules.');
  const { stages, source, errors } = workflowFor(repo);
  const { run } = checksOf(cwd, repo, profile);
  const origin = profile.source ? profile.origins?.['checks.run'] : 'workflow.json';
  const active = profile.config && !profile.error && origin;
  const explicit = active && profile.source && origin !== 'default';
  const sourceOf = layer => layer === 'repo' ? 'repo (docs/agents/delivery.toml)'
    : layer === 'local' ? `local (${repo}.toml)` : layer;
  const workflowSource = source === 'builtin' ? 'workflow.json' : 'workflows.' + (source === 'repo' ? repo : 'default');
  const lines = [
    `${repo} / ${scope} · tracked paths, working files · nothing run or saved`,
    data.head ? `HEAD ${data.head} identifies the commit only. Local changes and CI results unverified.`
      : 'No commit. A feature worktree needs a base first.',
    'Stack clues: ' + (data.manifests.join(', ') || 'unknown'),
    'Rules to verify: ' + (data.rules.join(', ') || 'none detected'),
    '',
    'After each queue item · Lynceus · cwd=worktree root',
    active ? `${sourceOf(origin)} checks.run=${display(run)} · ${run.length ? 'first failure stops the queue' : 'no command'} · branch and cleanliness checks still apply`
      : 'Profile unresolved. Verify the loader and origins before proposing changes.',
  ];
  if (profile.warnings?.length) lines.push('Profile warnings: check the sources in Repo profiles first.');
  if (profile.source && active) {
    for (const [key, layer] of Object.entries(profile.origins || {})) {
      if (layer === 'default' || !/^(review|deliver|monitor|done)\./.test(key)) continue;
      const [section, field] = key.split('.');
      lines.push(`Profile instruction · ${sourceOf(layer)} ${key}=${display(profile.config[section][field])}`);
    }
  }
  lines.push('', `Feature stages · Lynceus (${workflowSource})`, `${stages.map(s => s.label + '=' + s.done).join(' → ')}`);
  if (errors.length) lines.push('Workflow errors block moves. Check settings before relying on these stages.');
  const has = fact => stages.some(s => s.done === fact);
  if (has('reviewed')) lines.push('Review · finish work and clear the latest code review. ' +
    (data.remote ? 'Remote present: normally need PR approval.' : 'A recorded PR also needs approval.'));
  else lines.push('Review · no reviewed stage. Manual recommendation: review the tested diff.');
  if (has('delivered')) lines.push('Delivery · merged PRs or local branch ancestry. A verified direct release can substitute for PR evidence.');
  else lines.push('Delivery · no delivered stage. Verify integration manually.');
  if (has('monitored')) lines.push('After delivery · dated Monitored ok, or matching receipt under stable monitoring policy.');
  else lines.push('After delivery · no monitored stage. Confirm the result manually.');
  lines.push('Manual · match tests to the reviewed SHA and smoke to the delivered SHA. Pending or stale results stay open. Review never authorizes merge or publication.',
    '', 'Repository evidence · verify applicability, timing and CI filters. No host status or required jobs inferred.');
  const candidates = data.layout.map(line => 'Consider before review · ' + line);
  for (const { command, cwd: dir, source: file, rule, kind, trigger, context } of data.checks) {
    const evidence = `${display(command)} · ${file} · cwd=${dir}`;
    if (kind === 'CI') candidates.push(`CI · ${evidence} · on ${trigger}${context ? ' · ' + context : ''}`);
    else {
      const covered = active && dir === '.' && run.includes(command);
      const conflict = rule && explicit && !covered;
      const label = conflict ? 'Conflict to check · rule vs profile (no exact queue match)'
        : rule ? 'Rule to verify' : kind === 'suite' ? 'Review candidate' : 'Static check candidate';
      candidates.push(`${label} · ${evidence} · ${trigger || 'trigger unconfirmed'}${covered ? ' · already configured' : ''}`);
    }
  }
  if (!candidates.length && !run.length) lines.push('No check detected in tracked files. Identify the first user action and expected result, then propose one regression test.');
  lines.push(...candidates.slice(0, 32));
  if (candidates.length > 32) lines.push(`${candidates.length - 32} more. Narrow the scope or inspect sources before deciding.`);
  return lines.join('\n');
}
