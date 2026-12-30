// The form owns the request and Start button. Only Claude and Codex have readiness checks.
const LABEL = { claude: 'Claude', codex: 'Codex' };

export function preflightBoxHtml(state, { esc }) {
  if (state === 'no-folder') return '<div class="card pad red"><span class="badge b-failed">Blocked</span> No folder is available. Check the project folder or worktree and reopen this form.</div>';
  if (state === 'loading') return '<span class="badge b-ready">Checking…</span>';
  if (state === 'error') return '<div class="card pad amber"><span class="badge b-needs-me">Unverified</span> Could not check readiness. You can still try to start.</div>';
  if (!state?.checks?.length || !LABEL[state.provider]) return '';

  const { checks, provider } = state;
  if (checks.every((c) => c.status === 'pass')) {
    return `<span class="badge b-done">${LABEL[provider]} is ready in this folder.</span>`;
  }
  const blocked = checks.some((c) => c.status === 'fail');
  const badge = blocked ? '<span class="badge b-failed">Blocked</span>' : '<span class="badge b-needs-me">Unverified</span>';
  const rows = checks.map(({ name, status, message, fix }) => {
    const advice = fix && (status === 'fail' || status === 'warn') ? ' ' + esc(fix).replace(/`([^`]+)`/g, '<code>$1</code>') : '';
    return `<li><b>${esc(name)}</b> · ${status === 'skip' ? 'Skipped. ' : ''}${esc(message)}${advice}</li>`;
  });
  return `<div class="card pad ${blocked ? 'red' : 'amber'}">${badge}<ul>${rows.join('')}</ul></div>`;
}
