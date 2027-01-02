import path from 'node:path';
import { checksOf, detectText, profileSnapshot } from './profile.mjs';
import { workflowFor } from './workflow-config.mjs';

// Output is also read by agents. Send citations and familiar check names, never arbitrary arguments,
// profile instructions, custom stage labels, condition expressions or snippets from a repository.
const citation = value => /^[\p{L}\p{N}_.@+/: -]{1,200}$/u.test(value) ? value : '[inspect source locally]';
const known = /^(?:(?:npm|pnpm|yarn|bun) (?:test|run (?:lint|check|typecheck|test|test-types|format:check))|make (?:check|lint|test)|go (?:test|vet) \.\/\.\.\.|node --test|(?:uv run )?(?:ruff check|pytest)(?: \.| src| tests)?)$/;
function commandName(command, dir, scope, verifiedTarget = false) {
  if (verifiedTarget && /^uv run --group dev (?:ruff check \w[\w.-]*(?:\/\w[\w.-]*)*|(?:--python \d{1,2}(?:\.\d{1,2}){0,2} )?pytest tests)\/$/.test(command)) return command;
  if (known.test(command)) return command;
  const target = path.posix.relative(dir, scope);
  if (target && command === `pytest ${target}/tests`) return command;
  return 'Check (inspect command locally)';
}

function eventOf(trigger) {
  const main = /^push: branches: (?:\[\s*['"]?main['"]?\s*\]|- ['"]?main['"]?)$/;
  if (main.test(trigger)) return 'After integration · push to main only';
  if (/^(?:pull_request|\[pull_request\]|pull_request:)$/.test(trigger)) return 'PR event';
  if (main.test(trigger.replace(/ pull_request:$/, ''))) return 'PR event and push to main';
  return 'Verify events, branches and paths';
}

function evidence({ command, cwd, source, kind, rule, script, trigger, context, verifiedTarget }, scope) {
  const check = `${commandName(command, cwd, scope, verifiedTarget)} · ${citation(source)}`;
  if (kind === 'CI') {
    // Detector projects context onto known platform values and presence flags.
    const environment = context.replace(/(?:job|step) if=verify/g, 'condition to verify');
    return `CI · ${eventOf(trigger)} · ${check} · cwd=${citation(cwd)} · ${environment}`;
  }
  const label = rule ? 'Rule to verify' : kind === 'static' ? 'Static check candidate'
    : kind === 'script' ? 'Script candidate (inspect effects)' : 'Review candidate';
  const when = trigger || (kind === 'layout' ? 'suggested before review' : 'trigger unknown');
  return `${label} · ${check} · ${script ? 'package' : 'inferred'} cwd=${citation(cwd)} · ${when}`;
}

function report(summary, details) {
  return { summary, details, text: [...summary, '', ...details].join('\n') };
}

export async function checkPreview({ repo, cwd, scope = '.' }) {
  const [profile, result] = await Promise.all([
    profileSnapshot(cwd), detectText(path.join(cwd, scope), { preview: true }),
  ]);
  if (!result.ok) return report(['Preview unavailable. Verify Git and Python.'], ['Inspect sources manually. No checks proposed.']);
  const data = JSON.parse(result.text);
  if (data.scope !== scope) throw new Error('The checkout changed. Reopen Rules.');
  const { stages, source, errors } = workflowFor(repo, { snapshot: profile });
  const { run } = checksOf(cwd, repo, profile);
  const origin = profile.source ? profile.origins?.['checks.run'] : 'workflow.json';
  const active = profile.config && !profile.error && origin;
  const sourceOf = layer => layer === 'repo' ? 'repo (docs/agents/delivery.toml)'
    : layer === 'local' ? `local (${repo}.toml)` : layer;
  const workflowSource = source === 'builtin' ? 'workflow.json' : 'workflows.' + (source === 'repo' ? repo : 'default');
  const has = fact => stages.some(s => s.done === fact);
  const checks = data.checks.map(c => evidence(c, scope));
  for (const { label, source, cwd, trigger } of data.hints || []) {
    checks.push(label + ' · ' + citation(source) + (cwd ? ' · config cwd=' + citation(cwd) : '') + ' · ' + trigger);
  }
  const later = checks.some(line => line.startsWith('CI · After integration'));
  const summary = [
    `${repo} / ${scope} · No checks run. No changes saved.`,
    !active ? 'Queue · Profile unresolved. Verify the loader and settings.'
      : `Queue · ${run.length ? run.length + ' configured' : 'no command'} after each item at the worktree root.`,
    has('reviewed') ? 'Review · Lynceus checks finished work and a clean code round.'
      : 'Review · no reviewed stage. Review the diff manually.',
    has('delivered') ? 'Delivery · Lynceus checks integration. Review gives no merge permission.'
      : 'Delivery · verify integration manually. Review gives no merge permission.',
    has('monitored') ? 'After delivery · Lynceus checks a dated result or required receipt.'
      : 'After delivery · confirm the outcome manually.',
  ];
  if (later) summary.push('After integration · check push CI on main at the delivered SHA. No PR result inferred.');
  if (errors.length) summary.push('Workflow errors block moves. Check settings before relying on these stages.');
  if (!data.head) summary.push('No commit. A feature worktree needs a base first.');
  if (!checks.length && !run.length) summary.push('No check detected in tracked files. Identify the first user action and expected result.');
  const details = [
    data.head ? `HEAD ${data.head} identifies a commit only. Local changes and CI unverified.` : 'No tested SHA.',
    'Working files at tracked paths · ' + (data.manifests.map(citation).join(', ') || 'stack unknown'),
    'Rule sources · ' + (data.rules.map(citation).join(', ') || 'none detected'),
    `Stage definitions · ${workflowSource} · main checkout only`,
  ];
  if (active) {
    const commands = run.slice(0, 20).map(cmd => commandName(cmd, '.', '.'));
    if (run.length > commands.length) commands.push('… inspect full list locally');
    details.push(`${sourceOf(origin)} checks.run=${JSON.stringify(commands)} · ${run.length ? 'first failure stops the queue. ' : ''}Branch and cleanliness checks still apply.`);
    for (const [key, layer] of Object.entries(profile.origins || {})) {
      if (layer !== 'default' && /^(review|deliver|monitor|done)\./.test(key))
        details.push(`${key} set by ${sourceOf(layer)} · verify locally`);
    }
  }
  if (profile.warnings?.length) details.push('Profile warnings. Verify sources before proposing changes.');
  if (has('reviewed') && data.remote) details.push('Remote present. Standard review requires a linked, approved PR unless direct release is verified.');
  if (has('delivered')) details.push('Check merged PRs, local ancestry or a verified direct release.');
  details.push('Queue, manual and CI checks have separate triggers. Verify cwd, tools, filters and environment. Inspect complex paths and shell steps manually. No host status checked.',
    ...checks.slice(0, 32));
  if (checks.length > 32) details.push(`${checks.length - 32} more. Narrow the scope or inspect sources.`);
  details.push('If authorized, record agreed scope and checks in the plan or ticket. Without a feature, repeat this preview with the same scope.');
  return report(summary, details);
}
