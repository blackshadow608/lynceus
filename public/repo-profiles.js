// The server resolves each key. This view never infers precedence from a value.
const labels = {
  repo: 'Repository', local: 'Local Lynceus', default: 'Default', settings: 'Lynceus settings',
  workflow: 'workflow.json', loader: 'Profile loader', override: 'Override',
};

const names = {
  'git.base': 'Base branch', 'git.branch_prefix': 'Branch prefix',
  'worktree.parent': 'Parent folder', 'worktree.name': 'Worktree name',
  'worktree.link': 'Linked files', 'worktree.setup': 'Setup commands',
  'checks.run': 'Checks after each item', 'review.pr': 'Open a pull request',
  'deliver.merge': 'Who merges', 'deliver.method': 'Merge method', 'deliver.doc': 'Delivery guide',
  'monitor.success': 'Success condition', 'monitor.tools': 'Monitoring tools',
  'monitor.doc': 'Monitoring guide', 'done.steps': 'Cleanup steps',
};

function display({ key, value }) {
  if (value === null) return ['worktree.link', 'worktree.setup'].includes(key) ? 'Automatic' : 'Not set';
  if (value === '') return '""';
  if (Array.isArray(value) && !value.length) return key === 'checks.run' ? '[] · No checks' : '[]';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function repoProfiles(p, { esc, head, opened }) {
  if (!p) return '';
  const row = (r) => {
    const id = 'profile-' + r.repo;
    const values = [...(r.values || [])].sort((a, b) => Number(a.origin === 'default') - Number(b.origin === 'default'));
    const sources = Object.entries(r.files || {});
    const status = r.reading ? 'Reading…' : r.error ? 'Failed' : r.local ? 'Repository + local'
      : sources.length ? labels[sources[0][0]] : r.source ? 'Profile' : 'Defaults';
    const paths = sources.map(([layer, file]) => `<div><b>${esc(labels[layer])}</b> <code>${esc(file)}</code></div>`).join('');
    const fields = values.map((field) => `<tr><th scope="row">${names[field.key] ? `<div>${esc(names[field.key])}</div>` : ''}<code>${esc(field.key)}</code></th>
      <td><code>${esc(display(field))}</code></td><td><span class="origin origin-${esc(field.origin)}">${esc(labels[field.origin])}</span></td></tr>`).join('');
    return `<details class="repo-profile" data-k="${esc(id)}"${opened.has(id) ? ' open' : ''}>
      <summary><b>${esc(r.repo)}</b>${r.warnings ? `<span class="badge b-needs-me">${r.warnings} ⚠</span>` : ''}
        <span class="meta">${esc(status)}</span></summary>
      <div class="profile-body">
    <div class="bar">${(r.guides || []).map((g) => `<button type="button" class="btn small" data-guide="${esc(g.guide)}" data-repo="${esc(r.repo)}" aria-label="${esc(g.item)} for ${esc(r.repo)}">${esc(g.item)} ›</button>`).join('')}</div>
      ${r.error ? `<p class="bad">${esc(r.error)}. Using defaults.</p>` : ''}
        ${(r.warningList || []).map((w) => `<p class="amber">${esc(w)}</p>`).join('')}
        ${paths || esc(r.source || (r.reading ? 'Reading profiles…' : 'No active profile file.'))}
        ${fields ? `<table class="ptable"><thead><tr><th>Setting</th><th>Value</th><th>Source</th></tr></thead><tbody>${fields}</tbody></table>` : ''}
      </div></details>`;
  };
  return `<section>${head('Repo profiles', p.repos.length, '<span class="meta">Read-only</span>')}
    <p class="meta">Each setting comes from the repository first, then your local Lynceus profile, then defaults. A repository list replaces the whole local list, even when empty.</p>
    ${p.dir ? `<p class="meta" style="overflow-wrap:anywhere">To keep settings outside a repository, use <code>${esc(p.dir)}/&lt;repo&gt;.toml</code>.</p>` : ''}
    ${p.repos.length ? `<div class="card">${p.repos.map(row).join('')}</div>` : '<p class="meta">No git repo under the projects folder.</p>'}</section>`;
}
