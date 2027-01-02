// The Board: the feature list (`boardRow`/`boardView`) and the "New feature" form inside it.
// Plain module: the page imports it, and the tests import it too. Every outside need (formatting,
// badges, the live `current` UI state, DOM reads of the new-feature form) is an explicit argument,
// so this file owns rendering only and nothing it cannot see.

import { slugOf } from './feature-id.js';
export { slugOf };

// What the click also does, said before the click: a repo with a git folder gets a worktree.
// `helpers.formRepo(b)` and `helpers.formTitle()` read the live form inputs (or fall back to `b`
// when the form is not yet in the DOM); the page owns that DOM read, this module only renders.
export function newFeatureWarnings(b, helpers) {
  const { profileWarnings, formRepo } = helpers;
  const repo = formRepo(b);
  return repo && b.gitRepos.includes(repo) ? profileWarnings(b.wtPlans?.[repo]?.profile) : '';
}

export function newFeatureWorktreeLine(b, helpers, preview) {
  const { esc, branchOf, formRepo, formTitle } = helpers;
  const repo = formRepo(b), slug = helpers.formSlug?.() || slugOf(formTitle());
  if (!repo) return 'Choose a repo to see if it also gets a worktree.';
  if (!b.gitRepos.includes(repo)) return `<code>${esc(b.projectsDir)}/${esc(repo)}</code> has no git folder: only the note is made.`;
  const p = b.wtPlans?.[repo], at = (x) => esc(String(x || '').replaceAll('{slug}', slug || '<name>'));
  if (!p) return `Also makes the git worktree <code>${esc(b.projectsDir)}/${esc(repo)}-${esc(slug || '<name>')}</code> on branch <code>${esc(branchOf(slug || '<name>'))}</code>, from the branch its main checkout is on, and runs its setup command (if one is set). The tool never merges.`;
  const base = preview?.repo === repo ? preview.base : p.base;
  const src = p.profile.reading ? 'profile: reading…' : p.profile.error ? `the profile failed (${esc(p.profile.error)}): defaults` : p.profile.source ? `profile <code>${esc(p.profile.source)}</code>${p.profile.local ? ` + <code>${esc(p.profile.local)}</code>` : ''}` : 'no profile: defaults';
  const setup = p.setup ? `runs <code>${esc(p.setup)}</code>` : p.setupDefault ? 'runs the default setup (direnv, uv, when needed)' : 'runs no setup command';
  return `Also makes the git worktree <code>${at(p.folder)}</code> on branch <code>${at(p.branch)}</code>, from <code>${esc(base || '?')}</code>, and ${setup} (${src}). The tool never merges.`;
}

// One feature = two lines. Line 1: name and where it lives. Line 2: the next step.
// Right side: where it is in the pipeline, how much is done, what waits for you, when it last moved.
export function boardRow(f, helpers) {
  const { esc, enc, plain, plural, STATES, agentsPill, failedPill, stepLine, ago } = helpers;
  const p = f.progress;
  const doc = f.kind === 'doc';
  const at = f.stages.findIndex((s) => s.state === 'current');
  const pos = at < 0 ? f.stages.length : at + 1;
  const n = f.nextStep;
  const nextLine = f.closed ? '' : f.failedChecks ? '<span class="next-word failed">Review failed checks</span>' : n ? `<span class="next-word">${n.state ? STATES[n.state] : 'Next'}</span> ${esc(plain(n.text))}`
    : p.total && p.done === p.total ? `<span class="next-word done">All ${esc(p.unit)} done</span>` : '';
  // One glyph for the card's overall state, in the same priority the colour groups below use it.
  // It never stands alone: every state it names is also a word in a badge or the stage pill beside it.
  const glyph = f.closed ? 'done' : f.failedChecks ? 'failed' : f.needsMe ? 'needs' : f.agents?.working ? 'live' : f.stalled ? 'stalled' : f.unseen ? 'new' : 'quiet';
  const GLYPH_WORD = { done: 'Closed', failed: 'Failed checks', needs: 'Needs you', live: 'Agent working', stalled: 'Stalled', new: 'Changed', quiet: 'Quiet' };
  return `<a class="frow fcard" href="#/f/${enc(f.key)}" data-text="${esc((f.title + ' ' + f.key).toLowerCase())}"
      data-failed="${!f.closed && f.failedChecks ? 1 : 0}" data-me="${f.needsMe ? 1 : 0}" data-active="${f.active ? 1 : 0}" data-new="${f.unseen ? 1 : 0}" data-stalled="${f.stalled ? 1 : 0}">
    <span class="fglyph g-${glyph}" title="${esc(GLYPH_WORD[glyph])}" aria-hidden="true"></span>
    <span class="one fcard-main"><span class="t">${esc(f.title)}</span> <span class="tag">${esc(f.repo)}</span>${f.closed ? '' : agentsPill(f.agents, f.key)}${failedPill(f.failedChecks, f.passedCheck)}${f.unseen ? ' <span class="badge b-new" title="Changed since your last visit">new</span>' : ''}${f.stalled ? ' <span class="badge b-stalled" title="Work has started, is not finished, and nothing moved for 2 weeks or more">✕ stalled</span>' : ''}
      ${nextLine ? `<div class="meta one">${nextLine}</div>` : ''}${!f.closed && f.agents?.working ? stepLine(f.doing, f.doing?.id) : ''}</span>
    <span class="fcard-stage">${doc ? '<span class="meta">plan file</span>' : `<span class="stage-word" title="${esc(f.stage)}">${esc(f.closed ? 'Closed' : f.workState || f.stage)}</span> <span class="meta num">${pos}/${f.stages.length}</span>
      <div class="strip" title="${esc(f.stages.map((s) => `${s.state === 'done' ? '✓' : s.state === 'current' && !f.closed ? '●' : '○'} ${s.label}`).join('  '))}">${f.stages.map((s) => `<i class="${s.state === 'current' && f.closed ? '' : s.state === 'current' && s.final && f.finished ? 'done' : s.state}"></i>`).join('')}</div>`}</span>
    <span class="fcard-progress" title="${p.done} of ${p.total} ${p.unit} done">${!doc && p.total ? `<b class="num">${p.done}/${p.total}</b> <span class="meta">${p.unit}</span><div class="meter${p.done === p.total ? ' full' : ''}"><i style="width:${(100 * p.done) / p.total}%"></i></div>` : !doc ? '<span class="meta">no tickets yet</span>' : ''}</span>
    <span class="fcard-needs">${f.needsMe ? `<span class="badge b-needs-me" title="${plural(f.needsMe, 'item')} wait for you">${f.needsMe} for you</span>` : ''}</span>
    <span class="meta num fcard-ago" title="Last activity">${ago(f.lastActivity)}</span>
  </a>`;
}

export function boardView(b, ui, helpers) {
  const { esc, enc, plain, plural, count, head, more } = helpers;
  const total = b.needs.reduce((a, f) => a + f.items.length, 0);
  // One row per feature: its name, how many items wait, and the first one.
  const needs = b.needs.map((f) => `<a class="row" href="#/f/${enc(f.key)}?tab=${f.items[0].manualPr ? 'review' : 'work'}"><span class="need-name one"><b>${esc(f.title)}</b></span>${count(f.items.length)}
    <span class="txt one">${esc(plain(f.items[0].text))}${f.items.length > 1 ? ` <span class="meta">+ ${f.items.length - 1} more</span>` : ''}</span></a>`).join('');
  const chips = [['all', 'All', b.features.length], ['me', 'Needs you', b.features.filter((f) => f.needsMe).length], ['failed', 'Failed checks', b.features.filter((f) => !f.closed && f.failedChecks).length], ['active', 'Active features', b.features.filter((f) => f.active).length],
    ['new', 'Changed', b.features.filter((f) => f.unseen).length], ['stalled', 'Stalled', b.features.filter((f) => f.stalled).length]];
  const live = b.features.filter((f) => !f.closed && !f.finished), closed = b.features.filter((f) => f.closed || f.finished);
  // Only a closed feature leaves the lists. One with all tasks done still has stages to go
  // (review, deliver), so it stays where its last activity puts it.
  const blocked = live.filter(f => f.failedChecks);
  const recent = live.filter(f => !f.failedChecks && !f.quiet), quiet = live.filter(f => !f.failedChecks && f.quiet);
  const row = (f) => boardRow(f, helpers);
  const block = (title, list) => (list.length ? `<div data-wrap><div class="group">${title}</div><div class="card">${list.map(row).join('')}</div></div>` : '');
  const setup = b.setup && b.setup.state !== 'ok' ? `<div class="card pad amber" id="setup-box"><p><b>Set up first.</b> ${esc(b.setup.text)}</p><p>Run <code>${esc(b.setup.command)}</code> in the Lynceus folder, then restart the tool.</p></div>` : '';
  const noFeatures = b.totals.features || b.planFiles.length ? '' : '<p class="empty" id="no-features">No features yet. Press "New feature" to start one.</p>';
  return `<div class="board-head">
    <div><h1>Board</h1><div class="meta">${plural(b.totals.features, 'feature')} · ${plural(b.totals.sessions, 'session')} · ${plural(b.totals.active, 'active session')}</div></div>
    ${ui.addingFeature ? '' : '<button type="button" class="btn primary" data-form="feature"><span aria-hidden="true">＋</span> New feature</button>'}
  </div>
  ${setup}
  ${total ? `<section>${head('<span class="badge b-needs-me">!</span> Needs you', total)}<div class="card amber">${needs}</div></section>` : ''}
  <section>
  <div class="board-toolbar">
    <label class="board-search"><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.8"/><path d="m13 13 4.5 4.5"/></svg>
      <input type="search" id="filter" aria-label="Filter features" placeholder="Search features" aria-keyshortcuts="/" autocomplete="off"><kbd>/</kbd>
    </label>
    <div class="board-chips">${chips.map(([id, label, n]) => `<button type="button" class="btn small${ui.chip === id ? ' on' : ''}" data-chip="${id}" aria-pressed="${ui.chip === id}">${label} ${count(n)}</button>`).join('')}</div>
  </div>
  ${ui.addingFeature ? `<div class="card pad form" style="margin-bottom:16px"><div class="label">New feature</div>
    <div class="two"><div><div class="label">Repo it belongs to</div><select id="nf-repo">${b.repoNames.map((r) => `<option>${esc(r)}</option>`).join('')}<option value="">Another repo…</option></select>
        <input type="text" id="nf-repo-other" placeholder="Folder name under ~/projects" autocomplete="off" hidden style="margin-top:8px"></div>
      <div><label class="label" for="nf-title">Display name</label><input type="text" id="nf-title" placeholder="Short name of the feature" autocomplete="off"></div></div>
    <div><label class="label" for="nf-slug">Identifier for note and branch (optional)</label><input id="nf-slug" maxlength="60" placeholder="From display name" autocomplete="off"></div>
    <div><div class="label">Problem (one line, can be filled later)</div><input type="text" id="nf-problem" autocomplete="off"></div>
    <div><div class="label">Goal (one line, can be filled later)</div><input type="text" id="nf-goal" autocomplete="off"></div>
    <div id="nf-warn">${newFeatureWarnings(b, helpers)}</div>
    <div class="bar"><button type="button" class="btn primary" data-newfeature="1">Create the feature</button><button type="button" class="btn" data-form="">Cancel</button></div>
    <p class="meta">This writes one plan note, <code>Plans/&lt;repo&gt;/&lt;name&gt;.md</code>, with a "Kind: feature" line; its stage is worked out from the notes and files. The feature then opens; start a planning session there. <code>/to-spec</code> and <code>/to-tickets</code> later add its spec and tickets.</p>
    <p class="meta" id="nf-wt">${newFeatureWorktreeLine(b, helpers)}</p></div>` : ''}
  ${noFeatures}${block('Failed checks', blocked)}${block('Moved in the last 2 weeks', recent)}${block('Quiet for 2 weeks or more', quiet)}
  ${closed.length ? `<div data-wrap style="margin-top:16px">${more('closed', `Done and closed ${count(closed.length)}`, `<div class="card">${closed.map(row).join('')}</div>`)}</div>` : ''}
  <div id="no-matches" class="empty" role="status" hidden>No matching features. <button type="button" class="btn small" data-reset-board>Clear filters</button></div>
  ${b.planFiles.length ? `<div data-wrap style="margin-top:16px">${more('plan-files', `${plural(b.planFiles.length, 'single plan file')}`, `<div class="card">${b.planFiles.map(row).join('')}</div>`)}</div>` : ''}
  </section>`;
}
