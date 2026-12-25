import { pluginTasks } from './plugin-tasks.js';
import { buildArgs, codexChoice, promptFor, startRun } from './provider.js';
import { matchNotes } from './notepick.js';
import { launchPrompt, swapFolder } from './swapbase.js';
const app = document.getElementById('app');
const drawer = document.getElementById('drawer');
// The route is the URL hash: a plain href="#app" would reroute to the Board. Focus main instead.
document.querySelector('.skip-link').addEventListener('click', (e) => { e.preventDefault(); app.focus(); });
const opened = new Set(); // open <details> survive a refresh
const searchOpened = new Map(); // prior state of groups opened by a Board search
const docCache = new Map();

// The settings the page needs (`GET /api/settings`): one source with the server. The page starts after the answer; the defaults hold only if the request fails.
const settings = { branchPrefix: '', ticketKey: '[A-Z][A-Z0-9]+-\\d+', ticketKeyExample: 'ABC-123' };
Object.assign(settings, await fetch('/api/settings').then((r) => r.json()).catch(() => ({})));
const keyRe = () => new RegExp(`^(?:${settings.ticketKey})$`, 'u');
// A typed key is taken as it is when it matches; else in capitals (the common case of `abc-12`).
const keyOf = (v) => { const t = String(v).trim(); return keyRe().test(t) ? t : t.toUpperCase(); };
const keyHint = () => `A ticket key looks like ${settings.ticketKeyExample}.`;
const branchOf = (slug) => (settings.branchPrefix ? `${settings.branchPrefix.replace(/-+$/, '')}-${slug}` : slug);

// ---- formatting ------------------------------------------------------------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = encodeURIComponent;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const fmtNum = (n) => (n == null ? '—' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
const fmtDur = (ms) => {
  const s = Math.round((ms || 0) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
};
const ago = (ts) => {
  if (!ts) return '';
  const m = Math.round((Date.now() - Date.parse(ts)) / 60000);
  if (m < 2) return 'now';
  if (m < 60) return `${m} min ago`;
  if (m < 1440) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} d ago`;
};
const clock = (ts) => (ts ? new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '');
const dayShort = (ts) => new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const dayLong = (ts) => new Date(ts).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
const dayKey = (ts) => new Date(ts).toDateString();
const when = (ts) => (ts ? (dayKey(ts) === dayKey(Date.now()) ? clock(ts) : dayShort(ts)) : '');

// Text for one-line places: markdown markers removed.
const plain = (s) => String(s || '')
  .replace(/\[\[([^\]|]+\|)?([^\]]+)\]\]/g, '$2').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/(\*\*|~~|`)/g, '').replace(/\s+/g, ' ').trim();

const STATES = { 'needs-me': 'For you', doing: 'In progress', review: 'In review', ready: 'Ready', todo: 'To do', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled' };
const ORDER = Object.keys(STATES);
const badge = (state, fixed) => `<span class="badge b-${state}${fixed ? ' fixed' : ''}">${state === 'done' ? '✓ ' : ''}${STATES[state]}</span>`;
const count = (n) => `<span class="count">${n}</span>`;
// Who works now. This is the agent, not the task: "In progress" on a task only says its line is marked.
const AGENT = {
  working: ['b-live', 'agent working', 'An agent is working on this right now'],
  waiting: ['b-needs-me', '! agent waits for you', 'The agent stopped and needs you: a question, a permission, or a limit'],
  unknown: ['b-blocked', 'state unknown', 'Lynceus cannot verify this turn’s live state.'],
  stopped: ['b-blocked', 'agent stopped', 'The agent ended its turn and is idle. Nothing is being done.'],
};
const agentPill = (state) => (AGENT[state] ? `<span class="badge ${AGENT[state][0]}" title="${AGENT[state][2]}">${AGENT[state][1]}</span>` : '');
const isCodex = (id) => typeof id === 'string' && id.startsWith('codex:');
// A Claude session key is the bare id Claude printed; every other provider's key starts with `<provider>:`
// (`sessionIdentity` of src/session-id.mjs). Only Claude has `claude attach` and Herdr.
const isClaude = (id) => typeof id === 'string' && !id.includes(':');
const providerName = (id) => isCodex(id) ? 'Codex' : isClaude(id) ? 'Claude' : id.split(':')[0];
const herdrButton = (id) => isClaude(id) ? `<button type="button" class="btn small" data-herdr="${esc(id)}">Open in Herdr</button>` : '';
const live = (on) => (on ? agentPill('working') : '');

// What a working agent does now, in plain words, and how long ago. `data-step` is the session id:
// stepsRefresh() changes these in place, so they stay live under an open panel too.
const agoSec = (ts) => {
  const sec = Math.max(0, Math.round((Date.now() - Date.parse(ts)) / 1000));
  return sec < 5 ? 'just now' : sec < 60 ? `${sec} s ago` : ago(ts);
};
const stepSpan = (d, id, cls = '') => (d ? `<span class="step ${cls}" data-step="${esc(id)}" data-ts="${esc(d.ts || '')}" title="${esc(d.text)}"><span class="stxt">${esc(d.text)}</span><span class="sago meta">${esc(d.ts ? agoSec(d.ts) : '')}</span></span>` : '');
const stepLine = (d, id) => (d ? `<div class="meta one">${stepSpan(d, id, 'inline')}</div>` : '');
// Where an item stands in the running queue (`plan` comes from the server). `p` is one entry of plan.places.
// No entry = the run does not hold this item at all (for example a task for you).
const placePill = (p, none = 'not an agent task') => {
  if (!p) return `<span class="badge b-blocked" title="${esc(`The running queue does not take this item: ${none}`)}">not in this run: ${esc(none)}</span>`;
  const first = p.research ? ': research first' : '';
  if (p.code === 'now') return p.paused ? '<span class="badge b-needs-me" title="The queue paused on this item. Open the queue for the reason and recovery action.">paused here</span>' : `<span class="badge b-live" title="The queue is working on this item now">${p.research ? 'research running now' : 'running now'}</span>`;
  if (p.code === 'next') return `<span class="badge b-new" title="The queue takes this item next">next${first}</span>`;
  if (p.code === 'line') return `<span class="badge b-new" title="The queue takes this item as number ${p.n} from now">#${p.n} in line${first}</span>`;
  const why = p.why || '';
  return `<span class="badge b-blocked" title="${esc(`The running queue will not reach this item: ${why}`)}">not in this run: ${esc(why.split(':')[0])}</span>`;
};
// Research before building: where an item marked "research first" stands (phase from the server).
const RESEARCH = {
  research: ['b-new', 'research first', 'A research session runs before the build. It writes findings and questions under the item and builds nothing.'],
  answers: ['b-needs-me', '! waits for your answers', 'The research session asked questions. No queue takes this item until you answer them.'],
  build: ['b-done', 'researched', 'The research is done and every question has an answer. The build session gets them in its prompt.'],
};
const researchPill = (phase) => (RESEARCH[phase] ? `<span class="badge ${RESEARCH[phase][0]}" title="${RESEARCH[phase][2]}">${RESEARCH[phase][1]}</span>` : '');
// The queue's count: how many items it still takes, and what it leaves.
const planLine = (plan) => {
  const parts = [`${plural(plan.will, 'item')} left in this run`];
  if (plan.will < plan.left) parts.push(`you asked for ${plan.left}, but only ${plan.will} can start, so it ends early`);
  if (plan.past) parts.push(`${plural(plan.past, 'more item')} ready, past the count`);
  return parts.join(' · ');
};
// A box on a page of the feature that the running queue works on.
const runBanner = (plan) => (plan ? `<div class="card pad ${plan.status === 'paused' ? 'amber' : 'blue'}" style="margin-bottom:16px"><div class="bar"><span class="badge ${plan.status === 'paused' ? 'b-needs-me' : 'b-live'}">${plan.status === 'paused' ? 'Paused' : 'queue running'}</span><div><b>${esc(plan.title)}</b><div class="meta">${planLine(plan)}</div></div><span class="spacer"></span><a class="btn" href="#/queue?scope=${enc(plan.scope)}">Show it ›</a></div></div>` : '');
// A failed validation the agent reported (signal). A later "pass" clears it.
const checkPill = (s) => (s.signal?.validation?.result === 'fail' ? `<span class="badge b-failed" title="${esc('The agent reported a failed check: ' + (s.signal.validation.text || 'no details'))}">✕ check failed</span>` : '');
const failedPill = (n, pass) => (n ? `<span class="badge b-failed" title="Agents reported a failed check in ${plural(n, 'session')} of this feature">✕ ${n} check${n === 1 ? '' : 's'} failed</span>` : pass ? `<span class="badge b-done" title="${esc([pass.ts, pass.text].filter(Boolean).join(' — '))}">✓ Check passed</span>` : '');
// For a feature: how many agents work on it, and how many wait. Each label opens the list of those sessions.
const agentsPill = (a, key) => (a ? `${a.working ? `<span class="badge b-live click" role="button" tabindex="0" data-agents="${esc(key)}" data-state="working" title="Agents working on this feature right now. Click to see which.">${plural(a.working, 'agent')} working ›</span>` : ''}${a.waiting ? `<span class="badge b-needs-me click" role="button" tabindex="0" data-agents="${esc(key)}" data-state="waiting" title="Agents that stopped and need you. Click to see which, since when and why.">! ${plural(a.waiting, 'agent')} wait${a.waiting === 1 ? 's' : ''} for you ›</span>` : ''}` : '');
const me = (n) => (n ? `<span class="badge b-needs-me" title="${plural(n, 'item')} wait for you">${n} for you</span>` : '');
const REASONS = { worktree: 'it ran in this feature\'s worktree', started: 'you started it from this tool', wrote: 'it edited files of this feature', branch: 'it ran on the same branch', read: 'it read files of this feature', mentioned: 'its prompt linked to this feature', repo: 'it ran in this repo' };

// `issues/01-ci-waits.md` → `01 ci waits`; other files → path inside the feature folder.
function docName(rel, folder) {
  const base = rel.split('/').pop().replace(/\.md$/, '');
  if (rel.includes('/issues/')) return base.replace(/-/g, ' ');
  return folder && rel.startsWith(folder + '/') ? rel.slice(folder.length + 1).replace(/\.md$/, '') : rel.split('/').slice(-2).join('/').replace(/\.md$/, '');
}
const more = (key, label, body) => `<details class="more" data-k="${esc(key)}"${opened.has(key) ? ' open' : ''}><summary class="btn small">${label}</summary>${body}</details>`;
const head = (title, n, right = '') => `<div class="sec-head"><h2>${title}</h2>${n === '' || n == null ? '' : count(n)}<span class="spacer"></span>${right}</div>`;

// ---- small markdown renderer -------------------------------------------------

function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (m, p, t) => `<a href="#" data-doc="${p}.md">${t || p.split('/').pop()}</a>`)
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
}

// With `toc`, headings get ids and are collected for a table of contents.
function md(text, toc) {
  const lines = String(text || '').split('\n');
  const out = [];
  const isList = (l) => /^\s*([-*]|\d+\.) /.test(l);
  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.trimStart().startsWith('```')) {
      const code = [];
      for (i++; i < lines.length && !lines[i].trimStart().startsWith('```'); i++) code.push(lines[i]);
      i++;
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
    } else if (/^#{1,6} /.test(l)) {
      const n = Math.min(4, l.match(/^#+/)[0].length);
      const title = l.replace(/^#+ /, '');
      let id = '';
      if (toc && n <= 3) { id = ` id="h-${toc.length}"`; toc.push({ id: `h-${toc.length}`, level: n, text: plain(title) }); }
      out.push(`<h${n}${id}>${inline(title)}</h${n}>`);
      i++;
    } else if (isRow(l) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) {
      const hd = cells(l);
      const rows = [];
      for (i += 2; i < lines.length && isRow(lines[i]); i++) rows.push(cells(lines[i]));
      out.push(`<div class="tbl"><table><tr>${hd.map((c) => `<th>${inline(c)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</table></div>`);
    } else if (isList(l)) {
      const items = [];
      for (; i < lines.length && (isList(lines[i]) || /^\s+\S/.test(lines[i])); i++) {
        const m = lines[i].match(/^(\s*)(?:[-*]|\d+\.) (.*)$/);
        if (!m) { items[items.length - 1].text += ' ' + lines[i].trim(); continue; }
        items.push({ pad: Math.floor(m[1].length / 2), text: m[2] });
      }
      out.push('<ul>' + items.map((it) => {
        const box = it.text.match(/^\[(.)\] (.*)$/);
        const body = box ? `${box[1] === ' ' ? '☐' : box[1] === '/' ? '◐' : box[1] === '-' ? '☒' : '☑'} ${inline(box[2])}` : inline(it.text);
        return `<li style="margin-left:${it.pad * 18}px${box ? ';list-style:none' : ''}">${body}</li>`;
      }).join('') + '</ul>');
    } else if (l.startsWith('>')) {
      const q = [];
      for (; i < lines.length && lines[i].startsWith('>'); i++) q.push(lines[i].replace(/^> ?/, ''));
      out.push(`<blockquote>${inline(q.join(' '))}</blockquote>`);
    } else if (!l.trim()) {
      i++;
    } else {
      const p = [];
      for (; i < lines.length && lines[i].trim() && !isList(lines[i]) && !/^(#{1,6} |```|>)/.test(lines[i].trimStart()) && !isRow(lines[i]); i++) p.push(lines[i]);
      out.push(`<p>${p.map(inline).join('<br>')}</p>`);
    }
  }
  return out.join('\n');
}

// ---- rows --------------------------------------------------------------------

// Tickets open their file; tasks open a detail panel (they are lines inside a note).
function workItems(f) {
  const many = new Set(f.tasks.map((t) => t.file)).size > 1;
  return {
    tickets: f.tickets.map((t) => ({ state: t.needs?.why === 'answers' ? 'needs-me' : t.state, phase: t.research?.phase, id: t.num, text: t.title, side: t.total ? `${t.done}/${t.total}` : '', rel: t.rel, pid: t.rel, tip: t.needs?.text || t.status, needs: t.needs, session: f.running[`${t.num} ${t.title}`] })),
    tasks: f.tasks.map((t, i) => ({
      state: t.needs?.why === 'answers' ? 'needs-me' : t.state, phase: t.research?.phase, needs: t.needs,
      text: t.label, side: many ? docName(t.file, f.folder) : '', task: i, pid: `${t.file}#${t.label}`, tip: t.blockedWhy ? `Blocked: ${t.blockedWhy}` : t.needs?.text || t.ctx, session: f.running[t.label],
    })),
  };
}
// The mark of a row of this feature, while its work queue runs. Other queues mark nothing here.
const placeOnRow = (id) => { const pl = current.data?.plan; return pl && pl.scope === current.data.key ? placePill(pl.places[id]) : ''; };
const NO_AGENT = '<span class="badge b-blocked" title="The line is marked in progress, but no agent is open on it. Nobody is working on it now.">no agent</span>';
const itemRow = (it, withBadge = true) => `<a href="#" class="row" ${it.task != null ? `data-task="${it.task}"` : `data-doc="${esc(it.rel)}"`} title="${esc(it.tip || 'Open')}">
  ${withBadge ? badge(it.state, true) : ''}${it.id ? `<span class="id">${esc(it.id)}</span>` : ''}<span class="txt one">${inline(it.text)}</span>${CLOSED.includes(it.state) ? '' : researchPill(it.phase) + placeOnRow(it.pid)}${CLOSED.includes(it.state) ? '' : it.session ? agentPill(it.session.agent) : it.state === 'doing' || it.state === 'review' ? NO_AGENT : ''}<span class="meta num">${esc(it.side)}</span></a>`;

const sessionRow = (s, sub = '', attrs = '', time = when(s.endTs)) => `<a class="srow" href="#/s/${s.id}" ${attrs} title="${s.reasons?.length ? 'Linked because ' + s.reasons.map((r) => REASONS[r]).join(', and ') : 'Open session'}">
  <span class="meta num">${time}</span>
  <span class="one"><span class="t">${esc(s.title)}</span> <span class="meta">${esc(providerName(s.id))}</span> ${agentPill(s.agent)}${checkPill(s)}${s.agent === 'working' ? stepLine(s.doing, s.id) : ''}${sub ? `<div class="meta one">${sub}</div>` : ''}</span>
  <span class="meta num">${plural(s.prompts, 'prompt')} · ${fmtDur(s.activeMs)} · ${plural(s.toolCalls, 'call')}</span></a>`;

// ---- board -------------------------------------------------------------------

// One feature = two lines. Line 1: name and where it lives. Line 2: the next step.
// Right side: where it is in the pipeline, how much is done, what waits for you, when it last moved.
function boardRow(f) {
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
      <div class="strip" title="${esc(f.stages.map((s) => `${s.state === 'done' ? '✓' : s.state === 'current' && !f.closed ? '●' : '○'} ${s.label}`).join('  '))}">${f.stages.map((s) => `<i class="${s.state === 'current' && f.closed ? '' : s.state === 'current' && s.final ? 'done' : s.state}"></i>`).join('')}</div>`}</span>
    <span class="fcard-progress" title="${p.done} of ${p.total} ${p.unit} done">${!doc && p.total ? `<b class="num">${p.done}/${p.total}</b> <span class="meta">${p.unit}</span><div class="meter${p.done === p.total ? ' full' : ''}"><i style="width:${(100 * p.done) / p.total}%"></i></div>` : !doc ? '<span class="meta">no tickets yet</span>' : ''}</span>
    <span class="fcard-needs">${f.needsMe ? `<span class="badge b-needs-me" title="${plural(f.needsMe, 'item')} wait for you">${f.needsMe} for you</span>` : ''}</span>
    <span class="meta num fcard-ago" title="Last activity">${ago(f.lastActivity)}</span>
  </a>`;
}

function boardView(b) {
  const total = b.needs.reduce((a, f) => a + f.items.length, 0);
  // One row per feature: its name, how many items wait, and the first one.
  const needs = b.needs.map((f) => `<a class="row" href="#/f/${enc(f.key)}?tab=work"><span class="need-name one"><b>${esc(f.title)}</b></span>${count(f.items.length)}
    <span class="txt one">${esc(plain(f.items[0].text))}${f.items.length > 1 ? ` <span class="meta">+ ${f.items.length - 1} more</span>` : ''}</span></a>`).join('');
  const chips = [['all', 'All', b.features.length], ['me', 'Needs you', b.features.filter((f) => f.needsMe).length], ['failed', 'Failed checks', b.features.filter((f) => !f.closed && f.failedChecks).length], ['active', 'Active features', b.features.filter((f) => f.active).length],
    ['new', 'Changed', b.features.filter((f) => f.unseen).length], ['stalled', 'Stalled', b.features.filter((f) => f.stalled).length]];
  const live = b.features.filter((f) => !f.closed && !f.finished), closed = b.features.filter((f) => f.closed || f.finished);
  // Only a closed feature leaves the lists. One with all tasks done still has stages to go
  // (review, deliver), so it stays where its last activity puts it.
  const blocked = live.filter(f => f.failedChecks);
  const recent = live.filter(f => !f.failedChecks && !f.quiet), quiet = live.filter(f => !f.failedChecks && f.quiet);
  const block = (title, list) => (list.length ? `<div data-wrap><div class="group">${title}</div><div class="card">${list.map(boardRow).join('')}</div></div>` : '');
  const setup = b.setup && b.setup.state !== 'ok' ? `<div class="card pad amber" id="setup-box"><p><b>Set up first.</b> ${esc(b.setup.text)}</p><p>Run <code>${esc(b.setup.command)}</code> in the Lynceus folder, then restart the tool.</p></div>` : '';
  const noFeatures = b.totals.features || b.planFiles.length ? '' : '<p class="empty" id="no-features">No features yet. Press "New feature" to start one.</p>';
  return `<div class="board-head">
    <div><h1>Board</h1><div class="meta">${plural(b.totals.features, 'feature')} · ${plural(b.totals.sessions, 'session')} · ${plural(b.totals.active, 'active session')}</div></div>
    ${current.addingFeature ? '' : '<button type="button" class="btn primary" data-form="feature"><span aria-hidden="true">＋</span> New feature</button>'}
  </div>
  ${setup}
  ${total ? `<section>${head('<span class="badge b-needs-me">!</span> Needs you', total)}<div class="card amber">${needs}</div></section>` : ''}
  <section>
  <div class="board-toolbar">
    <label class="board-search"><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.8"/><path d="m13 13 4.5 4.5"/></svg>
      <input type="search" id="filter" aria-label="Filter features" placeholder="Search features" aria-keyshortcuts="/" autocomplete="off"><kbd>/</kbd>
    </label>
    <div class="board-chips">${chips.map(([id, label, n]) => `<button type="button" class="btn small${current.chip === id ? ' on' : ''}" data-chip="${id}" aria-pressed="${current.chip === id}">${label} ${count(n)}</button>`).join('')}</div>
  </div>
  ${current.addingFeature ? `<div class="card pad form" style="margin-bottom:16px"><div class="label">New feature</div>
    <div class="two"><div><div class="label">Repo it belongs to</div><select id="nf-repo">${b.repoNames.map((r) => `<option>${esc(r)}</option>`).join('')}<option value="">Another repo…</option></select>
        <input type="text" id="nf-repo-other" placeholder="Folder name under ~/projects" autocomplete="off" hidden style="margin-top:8px"></div>
      <div><div class="label">Name</div><input type="text" id="nf-title" placeholder="Short name of the feature" autocomplete="off"></div></div>
    <div><div class="label">Problem (one line, can be filled later)</div><input type="text" id="nf-problem" autocomplete="off"></div>
    <div><div class="label">Goal (one line, can be filled later)</div><input type="text" id="nf-goal" autocomplete="off"></div>
    <div id="nf-warn">${newFeatureWarnings(b)}</div>
    <div class="bar"><button type="button" class="btn primary" data-newfeature="1">Create the feature</button><button type="button" class="btn" data-form="">Cancel</button></div>
    <p class="meta">This writes one plan note, <code>Plans/&lt;repo&gt;/&lt;name&gt;.md</code>, with a "Kind: feature" line; its stage is worked out from the notes and files. The feature then opens; start a planning session there. <code>/to-spec</code> and <code>/to-tickets</code> later add its spec and tickets.</p>
    <p class="meta" id="nf-wt">${newFeatureWorktreeLine(b)}</p></div>` : ''}
  ${noFeatures}${block('Failed checks', blocked)}${block('Moved in the last 2 weeks', recent)}${block('Quiet for 2 weeks or more', quiet)}
  ${closed.length ? `<div data-wrap style="margin-top:16px">${more('closed', `Done and closed ${count(closed.length)}`, `<div class="card">${closed.map(boardRow).join('')}</div>`)}</div>` : ''}
  <div id="no-matches" class="empty" role="status" hidden>No matching features. <button type="button" class="btn small" data-reset-board>Clear filters</button></div>
  ${b.planFiles.length ? `<div data-wrap style="margin-top:16px">${more('plan-files', `${plural(b.planFiles.length, 'single plan file')}`, `<div class="card">${b.planFiles.map(boardRow).join('')}</div>`)}</div>` : ''}
  </section>`;
}

// The slug rule of `slugOf` in src/write.mjs.
const slugOf = (title) => title.replace(/\s+/g, ' ').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

// What the click also does, said before the click: a repo with a git folder gets a worktree.
const nfValue = (id) => document.getElementById(id)?.value.trim() || '';
const nfRepo = () => nfValue('nf-repo') || nfValue('nf-repo-other');
const nfRefresh = () => {
  const p = document.getElementById('nf-wt'), w = document.getElementById('nf-warn');
  if (p) p.innerHTML = newFeatureWorktreeLine(current.data);
  if (w) w.innerHTML = newFeatureWarnings(current.data);
};
// Each warning of a profile check (the loader's `warnings`), above the button that uses the profile. Never blocks.
const profileWarnings = (profile) => (profile?.warningList?.length
  ? `<div class="card pad amber" style="margin:8px 0"><p><b>The profile may be out of date</b> (${plural(profile.warningList.length, 'warning')}). Nothing is blocked.</p><ul>${profile.warningList.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : '');
function newFeatureWarnings(b) {
  const repo = document.getElementById('nf-repo') ? nfRepo() : b.repoNames[0] || '';
  return repo && b.gitRepos.includes(repo) ? profileWarnings(b.wtPlans?.[repo]?.profile) : '';
}
function newFeatureWorktreeLine(b) {
  const repo = document.getElementById('nf-repo') ? nfRepo() : b.repoNames[0] || '', slug = slugOf(nfValue('nf-title'));
  if (!repo) return 'Choose a repo to see if it also gets a worktree.';
  if (!b.gitRepos.includes(repo)) return `<code>${esc(b.projectsDir)}/${esc(repo)}</code> has no git folder: only the note is made.`;
  const p = b.wtPlans?.[repo], at = (x) => esc(String(x || '').replaceAll('{slug}', slug || '<name>'));
  if (!p) return `Also makes the git worktree <code>${esc(b.projectsDir)}/${esc(repo)}-${esc(slug || '<name>')}</code> on branch <code>${esc(branchOf(slug || '<name>'))}</code>, from the branch its main checkout is on, and runs its setup command (if one is set). The tool never merges.`;
  const src = p.profile.reading ? 'profile: reading…' : p.profile.error ? `the profile failed (${esc(p.profile.error)}): defaults` : p.profile.source ? `profile <code>${esc(p.profile.source)}</code>` : 'no profile: defaults';
  const setup = p.setup ? `runs <code>${esc(p.setup)}</code>` : p.setupDefault ? 'runs the default setup (direnv, uv, when needed)' : 'runs no setup command';
  return `Also makes the git worktree <code>${at(p.folder)}</code> on branch <code>${at(p.branch)}</code>, from <code>${esc(p.base || '?')}</code>, and ${setup} (${src}). The tool never merges.`;
}

// ---- feature -----------------------------------------------------------------

const CLOSED = ['done', 'cancelled'];
function grouped(items) {
  return ORDER.filter((s) => items.some((i) => i.state === s)).map((s) => {
    const list = items.filter((i) => i.state === s);
    return `<div class="group">${badge(s)} ${count(list.length)}</div><div class="card">${list.map((it) => itemRow(it, false)).join('')}</div>`;
  }).join('');
}

// A row for a file on disk: open it in the editor, or show it in the file manager.
const editorName = () => { const e = current.data?.editor; return e ? e[0].toUpperCase() + e.slice(1) : 'editor'; };
const fileRow = (p, label, side = '') => `<div class="row"><span class="txt mono one" title="${esc(p)}">${esc(label)}</span>${side}
  <button type="button" class="btn small" data-open="${esc(p)}" data-how="edit" title="Open the file in ${editorName()}, inside its project">Open in ${editorName()}</button><button type="button" class="btn small" data-open="${esc(p)}" data-how="reveal" title="Show the file in the file manager (on Linux: its folder)">Show in folder</button></div>`;
const prButton = (u) => `<a class="btn small" href="${esc(u)}" target="_blank" rel="noreferrer">${esc(u.replace('https://github.com/', '').replace('/pull/', ' #'))} ↗</a>`;
const homeShort = (p, home) => (home && p.startsWith(home + '/') ? '~/' + p.slice(home.length + 1) : p);

// Boxes in columns, left to right: a box sits one column after the last box it waits for.
// items: { id, deps }; box(item, style) returns the HTML of one box.
function flowGraph(items, W, box) {
  const by = new Map(items.map((x) => [x.id, x]));
  const level = new Map();
  const depth = (x, path = new Set()) => {
    if (level.has(x.id)) return level.get(x.id);
    if (path.has(x.id)) return 0;
    path.add(x.id);
    const deps = x.deps.map((d) => by.get(d)).filter(Boolean);
    const n = deps.length ? 1 + Math.max(...deps.map((d) => depth(d, path))) : 0;
    level.set(x.id, n);
    return n;
  };
  items.forEach((x) => depth(x));
  const H = 66, GX = 48, GY = 10;
  const cols = [];
  for (const x of items) (cols[level.get(x.id)] ||= []).push(x);
  const pos = {};
  cols.forEach((col, c) => col.forEach((x, r) => { pos[x.id] = { x: c * (W + GX), y: r * (H + GY) }; }));
  const width = cols.length * (W + GX) - GX;
  const height = Math.max(...cols.map((c) => c.length)) * (H + GY);
  const edges = items.flatMap((x) => x.deps.filter((d) => pos[d]).map((d) => {
    const a = pos[d], z = pos[x.id];
    const x1 = a.x + W, y1 = a.y + H / 2, x2 = z.x, y2 = z.y + H / 2, mx = (x1 + x2) / 2;
    return `<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}"/>`;
  }));
  const nodes = items.map((x) => box(x, `left:${pos[x.id].x}px;top:${pos[x.id].y}px;width:${W}px`));
  return `<div class="graph-scroll"><div class="graph" style="width:${width}px;height:${height}px"><svg width="${width}" height="${height}">${edges.join('')}</svg>${nodes.join('')}</div></div>`;
}

function ticketGraph(tickets) {
  const graph = flowGraph(tickets.map((t) => ({ id: t.num, deps: t.blockedBy, t })), 224, ({ t }, style) => `<button type="button" class="node" style="${style}" data-doc="${esc(t.rel)}" title="${esc(t.title)}">
    <div class="hd"><span class="mono">${esc(t.num)}</span>${badge(t.state)}<span style="margin-left:auto" class="num">${t.total ? `${t.done}/${t.total}` : ''}</span></div>
    <div class="ttl">${esc(t.title)}</div></button>`);
  return `${graph}<p class="meta">A line means "blocked by". n/m = checklist items done. Click a box to read the ticket.</p>`;
}

// The steps of the plan file. A step's state comes from its tickets, or else from the file's words.
function planGraph(steps) {
  return flowGraph(steps.map((s) => ({ id: s.id, deps: s.after, s })), 196, ({ s }, style) => `<button type="button" class="node" style="${style}" data-sec="${esc(s.heading)}" title="${esc(s.label)}${s.heading ? ` · read &quot;${esc(s.heading)}&quot;` : ''}">
    <div class="hd">${s.state ? badge(s.state) : ''}${s.tickets.length ? `<span class="mono one">${esc(s.tickets.join(', '))}</span>` : ''}<span style="margin-left:auto" class="num">${s.ticketsTotal ? `${s.ticketsDone}/${s.ticketsTotal}` : ''}</span></div>
    <div class="ttl">${esc(s.label)}</div></button>`);
}

// The 5-line summary Claude wrote from the plan file. Each line opens the section it comes from.
function summaryBlock(f, where) {
  const s = f.summary;
  const file = docName(s.doc, f.folder);
  const rows = s.lines.map((l) => `<a href="#" class="row" data-sec="${esc(l.heading)}" title="${l.heading ? `Read the part &quot;${esc(l.heading)}&quot;` : 'Read the file from the top'}">
    <span class="txt one">${esc(l.text)}</span><span class="meta one sec">${esc(l.heading || `top of ${file}`)}</span></a>`).join('');
  const state = s.state === 'building' ? `<span class="badge b-doing" title="Claude reads ${esc(file)} and writes the summary. It takes less than a minute.">${s.lines.length ? 'Updating' : 'Building'}</span>`
    : s.state === 'failed' ? '<span class="badge b-needs-me">Failed</span>' : '';
  const right = where === 'overview' ? `<button type="button" class="btn small" data-tab="plan">${s.plan.length ? 'Plan map' : 'Plan'} ›</button>`
    : s.builtAt && s.state === 'ready' ? '<button type="button" class="btn small" data-summary="1" title="Ask Claude to write the summary and the plan map again">Build again</button>' : '';
  const failed = s.state === 'failed' ? `<div class="card pad" style="margin-top:10px"><div class="bar"><span>Could not build the summary: ${esc(s.error)}</span><span class="spacer"></span><button type="button" class="btn small" data-summary="1">Try again</button></div></div>` : '';
  const empty = s.state === 'building' ? `<p class="empty">Claude is reading <code>${esc(file)}</code> to write a 5-line summary. This takes less than a minute.</p>` : '';
  return `${head('Summary', '', state + right)}${rows || empty ? `<div class="card">${rows || empty}</div>` : ''}${failed}
    ${where === 'plan' && s.builtAt ? `<p class="meta">Written by Claude (${esc(s.model)}) from <code>${esc(file)}</code>, ${when(s.builtAt)}. It is built again when the file changes. Click a line to read its part.</p>` : ''}`;
}

const TABS = [['overview', 'Overview'], ['plan', 'Plan'], ['work', 'Work'], ['review', 'Review'], ['decisions', 'Decisions'], ['questions', 'Questions'], ['sessions', 'Sessions'], ['activity', 'Activity'], ['files', 'Files']];

function planReader(f) {
  if (!f.planDocs.length) return '<section><p class="empty">This feature has no plan or spec file.</p></section>';
  const rel = f.planDocs.includes(current.planDoc) ? current.planDoc : f.planDocs[0];
  if (!docCache.has(rel)) {
    fetch(`/api/doc?path=${enc(rel)}`).then((r) => (r.ok ? r.json() : null)).then((d) => { docCache.set(rel, d); paint(true); });
    return '<section><p class="empty">Loading…</p></section>';
  }
  const toc = [];
  const body = md(docCache.get(rel)?.text || '', toc);
  const sum = f.summary?.doc === rel ? f.summary : null;
  return `<section>${f.planDocs.length > 1 ? `<div class="bar" style="margin-bottom:16px">${f.planDocs.slice(0, 14).map((d) => `<button type="button" class="btn small${d === rel ? ' on' : ''}" data-plandoc="${esc(d)}">${esc(docName(d, f.folder))}</button>`).join('')}</div>` : ''}
    ${sum ? `<div class="plan-top">${summaryBlock(f, 'plan')}</div>${sum.plan.length ? `<div class="plan-top">${head('Plan map', sum.plan.length)}${planGraph(sum.plan)}
      <p class="meta">A line means "comes after". n/m = its tickets done. Click a box to read its part.</p></div>` : ''}` : ''}
    <div class="reader"><nav class="toc"><div class="label">Contents</div>${toc.map((h) => `<button type="button" class="l${h.level}" data-jump="${h.id}">${esc(h.text)}</button>`).join('') || '<span class="meta">No headings.</span>'}</nav>
    <article class="md">${body}</article></div></section>`;
}

// Review rounds: my comments, saved as `reviews/round-N.md`. Open comments are fixed by sessions of the fix queue.
function reviewTab(f) {
  const r = f.review;
  if (!r.canWrite) return '<section><p class="empty">This feature is one plan file with no folder, so there is nowhere to keep review rounds. Put it in a folder <code>Plans/&lt;repo&gt;/&lt;name&gt;/</code>.</p></section>';
  const queue = `#/queue?scope=${enc('fix:' + f.key)}`;
  const form = current.addingRound ? `<div class="card pad form${r.rounds.length ? '' : ' blue'}"><div class="label">Round ${r.nextRound}: write your own comments</div>
      <p style="margin:0">Use this when <b>you</b> looked at the work and want things changed. To have an agent do the review, press Cancel and use "Start an agent review".</p>
      <textarea id="round-text" rows="8" placeholder="One comment per line: what is wrong, and what you want instead."></textarea>
      <div class="bar"><button type="button" class="btn primary" data-round="save">Save my comments</button><button type="button" class="btn" data-round="start">Save and go to the fixes ›</button><button type="button" class="btn" data-form="">Cancel</button></div>
      <p class="meta">Saving writes a new note <code>${esc(r.folder)}/reviews/round-${r.nextRound}.md</code>, one line per comment. Nothing runs yet. "Go to the fixes" opens the page where one session fixes all of them; a session starts only when you press Run there.</p></div>`
    : `<button type="button" class="btn" data-form="round" title="You write the comments yourself; they become round ${r.nextRound}">✎ Write my own comments</button>`;
  const blockedNote = [r.blocked && `${r.blocked} blocked, waits for you.`, r.answers && `${r.answers} wait${r.answers === 1 ? 's' : ''} for your answers to research questions: open ${r.answers === 1 ? 'it' : 'them'} to answer.`].filter(Boolean).join(' ');
  const buttons = r.ready ? `<span class="spacer"></span>${offered(f, 'fix_all', (s) => s.offered) ? `<a class="btn primary" href="#/queue?scope=${enc('fixall:' + f.key)}">Fix them in one session ›</a>` : ''}<a class="btn" href="${queue}">One session per comment ›</a>` : '';
  const next = r.open ? `<div class="card pad${r.ready ? ' blue' : ''}" style="margin-top:16px"><div class="bar"><div><b>${plural(r.open, 'comment')} to fix</b>
      <div class="meta">${r.ready} can start now.${r.ready ? ' One session for all of them is faster and cheaper, because it reads the code once. A session per comment keeps each fix apart.' : ''} ${blockedNote}</div></div>${buttons}</div></div>`
    : r.blocked ? `<div class="card pad amber" style="margin-top:16px"><b>${blockedNote}</b><div class="meta">No comment is left for an agent. Open a comment to read why, then answer it or drop it.</div></div>` : '';
  // The place of a comment: its own item in a per-comment run, or the place of its round in a one-session run.
  const plan = f.plan && f.plan.scope !== f.key ? f.plan : null;
  const whole = plan?.scope.startsWith('fixall:');
  const placeOfComment = (c, rd) => {
    if (!plan || c.state === 'done' || c.state === 'cancelled') return '';
    if (!whole || c.research?.phase === 'research') return placePill(plan.places[c.id], 'not in the queue');
    if (c.research?.phase === 'answers') return placePill({ code: 'out', why: 'waits for your answers' });
    return placePill(c.state === 'blocked' ? { code: 'out', why: 'blocked' } : plan.places[rd.id], 'round is done');
  };
  const comment = (c, rd) => {
    const run = f.running[c.label], ses = commentSession(f, rd.n, c);
    const note = c.result ? `<div class="meta one" title="${esc(plain(c.result))}">${esc(plain(c.result))}</div>` : c.blockedWhy ? `<div class="meta one">${c.state === 'cancelled' ? 'Was blocked' : 'Blocked'}: ${esc(plain(c.blockedWhy))}</div>` : '';
    return `<div class="row click${c.state === 'cancelled' ? ' dropped' : ''}" tabindex="0" data-comment="${rd.n}:${rd.comments.indexOf(c)}" title="Read the whole comment and its result"><span class="txt one"><b>${inline(c.label)}</b>${note}</span>${c.state === 'todo' ? researchPill(c.research?.phase) : ''}${placeOfComment(c, rd)}${run && c.state !== 'done' ? agentPill(run.agent) + (run.agent === 'working' ? stepSpan(run.doing, run.id) : '') : ''}${ses ? `<a class="btn small" href="#/s/${ses.id}">Session ›</a>` : ''}${c.state === 'todo' || c.state === 'blocked' ? `<button type="button" class="btn small" data-drop="${esc(rd.rel)}" data-line="${esc(c.line)}" title="Marks the comment cancelled (- [-]) in the round note, so no fix session takes it">Drop</button>` : ''}${badge(c.state)}</div>`;
  };
  const word = { fixed: ['b-done', '✓ Fixed'], fixing: ['b-doing', 'Fixing'], open: ['b-todo', 'Open'] };
  const round = (rd) => `<section><div class="sec-head"><h2>Round ${rd.n}</h2>${rd.kind === 'tickets' ? '<span class="badge b-todo" title="A review of the tickets before the build. Its fix changes the ticket files, not code.">Tickets</span>' : ''}<span class="badge ${word[rd.status][0]}">${word[rd.status][1]}</span>${whole && rd.status !== 'fixed' && plan.places[rd.id] ? placePill(plan.places[rd.id]) : ''}${count(`${rd.done}/${rd.total}`)}
      <span class="meta">${rd.date ? dayShort(rd.date) : ''}</span><span class="spacer"></span><a href="#" class="btn small" data-doc="${esc(rd.rel)}">Open the note</a></div>
    <div class="card">${rd.comments.map((c) => comment(c, rd)).join('') || '<p class="empty">No comment lines in this note.</p>'}</div></section>`;
  const prCard = current.addingRound ? '' : prStep(f);
  const agent = offered(f, 'review') && !current.addingRound ? `<button type="button" class="btn${r.open || offered(f, 'open_pr') ? '' : ' primary'}" data-start="stage" data-prompt="review" title="An agent reads the changes and the home note, and writes its findings as round ${r.nextRound}">▶ Start an agent review</button>` : '';
  return `<section>${runBanner(plan)}${current.addingRound ? '' : `<p class="meta" style="margin-bottom:10px">Round ${r.nextRound} is next. A round is one list of review comments: an agent can write it, or you can.</p>`}<div class="bar">${agent}${form}<span class="spacer"></span><span class="meta">${r.rounds.length ? `${plural(r.rounds.length, 'round')} so far` : 'No round yet'}</span></div>${next}${prCard}
    ${r.rounds.length ? '' : '<p class="empty">Read what the agents built, then write your comments here. They are saved as a note and the next step fixes them.</p>'}</section>${r.rounds.map(round).join('')}`;
}

// The PR step at the end of the review: "Open PR ›" (a session runs the profile's `[review] pr`), then "Read PR comments ›"
// (its open review comments become the next round). A repo whose profile has no `[review] pr` gets no PR button.
function prStep(f) {
  const r = f.review, p = r.pr;
  if (offered(f, 'open_pr')) return `<div class="card pad blue" style="margin-top:16px"><div class="bar"><div><b>The review is clean. Next: open the PR.</b>
      <div class="meta">A session runs <code>${esc(p.step)}</code> in the feature's worktree: it pushes the branch, opens the PR and writes the <code>**PR:**</code> line in the home note.</div></div>
      <span class="spacer"></span><button type="button" class="btn primary" data-start="pr">▶ Open PR ›</button></div></div>`;
  if (offered(f, 'read_pr_comments')) return `<div class="card pad" style="margin-top:16px"><div class="bar"><div><b>PR:</b> ${p.urls.map((u) => `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(u.replace('https://github.com/', ''))}</a>`).join(', ')}
      <div class="meta">"Read PR comments" turns its open review comments into round ${r.nextRound}. Comments already in a round are skipped.</div></div>
      <span class="spacer"></span><button type="button" class="btn" data-pr-read="1">Read PR comments ›</button></div></div>`;
  if (p.step && p.why) return `<p class="meta" style="margin-top:12px">Open PR (<code>${esc(p.step)}</code>) waits: ${esc(p.why)}.</p>`;
  if (p.remote && !p.step && !p.reading) return '<p class="meta" style="margin-top:12px">This repo\'s profile has no <code>[review] pr</code> step, so there is no PR button. Open the PR yourself and add a line <code>**PR:** &lt;url&gt;</code> to the home note.</p>';
  return '';
}

// "Read PR comments ›": the server reads the PR with `gh` and writes the new comments as the next round.
async function readPr(btn) {
  const f = current.data;
  btn.disabled = true;
  btn.textContent = 'Reading the PR…';
  let out;
  try { out = await post('/api/pr-comments', { key: f.key, expect: f.review.nextRound }); } catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = 'Read PR comments ›'; return; }
  current.text = null;
  await load(false);
  toast(out.text);
}

function featureTab(f, tab) {
  const { tickets, tasks } = workItems(f);
  const all = [...tickets, ...tasks];
  const real = f.sessionList.filter((s) => s.prompts > 0);

  if (tab === 'plan') return planReader(f);
  if (tab === 'review') return reviewTab(f);
  if (tab === 'work') {
    if (!all.length) return `<section>${taskForm(f)}<p class="empty">No tickets or tasks in the files of this feature.</p>${f.home && !current.addingTask ? '<button type="button" class="btn" data-form="task">+ Add task</button>' : ''}</section>`;
    const view = current.workView === 'map' && f.tickets.length ? 'map' : current.workView === 'all' ? 'all' : 'open';
    const keep = (list) => (view === 'open' ? list.filter((i) => !CLOSED.includes(i.state)) : list);
    const openCount = all.filter((i) => !CLOSED.includes(i.state)).length;
    const btn = (id, label) => `<button type="button" data-view="${id}" class="btn small${view === id ? ' on' : ''}">${label}</button>`;
    const lists = `${keep(tickets).length ? grouped(keep(tickets)) : ''}
      ${keep(tasks).length ? `${tickets.length ? `<section>${head('Tasks outside tickets', keep(tasks).length)}` : ''}${grouped(keep(tasks))}${tickets.length ? '</section>' : ''}` : ''}`;
    const ready = f.queue.filter((i) => i.ready).length;
    const workPlan = f.plan?.scope === f.key ? f.plan : null;
    const runBox = workPlan ? runBanner(workPlan) : f.queue.length ? `<div class="card pad${ready ? ' blue' : ''}" style="margin-bottom:16px"><div class="bar"><div><b>Run this work one by one</b>
      <div class="meta">${ready} of ${f.queue.length} open items can start now. One fresh session per item, in the repo folder.</div></div><span class="spacer"></span>
      <a class="btn${ready ? ' primary' : ''}" href="#/queue?scope=${enc(f.key)}">Open the queue ›</a></div></div>` : '';
    return `<section>${runBox}${taskForm(f)}<div class="bar"><b>${f.progress.done} of ${f.progress.total} ${f.progress.unit} done</b>${ticketReviewButton(f)}${f.home && !current.addingTask ? '<button type="button" class="btn small" data-form="task">+ Add task</button>' : ''}<span class="spacer"></span>
      ${btn('open', `Open ${count(openCount)}`)}${btn('all', `All ${count(all.length)}`)}${f.tickets.length ? btn('map', 'Dependency map') : ''}</div>
      ${view === 'map' ? `<div style="margin-top:14px">${ticketGraph(f.tickets)}</div>` : lists.trim() || `<div class="card pad" style="margin-top:14px">${badge('done')} Nothing is open. Press "All" to see finished work.</div>`}
      ${view === 'open' && real.length ? `<section>${head('Sessions doing this work', '', `<button type="button" class="btn small" data-tab="sessions">All sessions ›</button>`)}<div class="card">${real.slice(0, 3).map((s) => sessionRow(s)).join('')}</div></section>` : ''}</section>`;
  }
  if (tab === 'decisions') {
    const form = current.addingDecision ? `<div class="card pad form"><div class="label">New decision</div>
        <input type="text" id="dec-text" placeholder="What was decided" autocomplete="off">
        <input type="text" id="dec-why" placeholder="Why (the reason)" autocomplete="off">
        <div class="bar"><button type="button" class="btn primary" data-act="decision">Save to the note</button><button type="button" class="btn" data-form="">Cancel</button></div></div>`
      : f.home ? `<button type="button" class="btn" data-form="decision">+ Add decision</button>` : '';
    if (!f.decisions.length) return `<section>${form}<p class="empty">The home note has no decisions yet.</p></section>`;
    const days = [];
    f.decisions.forEach((d, i) => {
      if (!days.length || days.at(-1).date !== d.date) days.push({ date: d.date, items: [] });
      days.at(-1).items.push(d.why
        ? `<details class="dec" data-k="dec-${esc(f.key)}-${i}"${opened.has(`dec-${f.key}-${i}`) ? ' open' : ''}><summary><span class="txt"><b>${inline(d.text)}</b></span></summary><div class="why"><span class="label">Why</span> ${inline(d.why)}</div></details>`
        : `<div class="row" style="padding-left:40px"><span class="txt">${inline(d.text)}</span></div>`);
    });
    return `<section><div class="bar">${form}<span class="spacer"></span><span class="meta">Click a decision to see why.</span></div>${days.map((d) => `<div class="group">${d.date ? dayLong(d.date) : 'No date'}</div><div class="card">${d.items.join('')}</div>`).join('')}</section>`;
  }
  if (tab === 'questions') {
    if (!f.questions.length) return '<section><p class="empty">The home note has no questions section.</p></section>';
    const open = f.questions.filter((q) => !q.answered), closed = f.questions.filter((q) => q.answered);
    const row = (q, i) => `<div class="row" style="align-items:baseline"><span class="count">${i + 1}</span><span class="txt">${inline(q.text)}</span></div>`;
    const openRow = (q, i) => {
      const id = f.questions.indexOf(q);
      if (current.answering !== id) return `<div class="row"><span class="count">${i + 1}</span><span class="txt">${inline(q.text)}</span><button type="button" class="btn small" data-form="answer" data-q="${id}">Answer</button></div>`;
      return `<div class="row" style="align-items:flex-start"><span class="count">${i + 1}</span><div class="txt form"><b>${inline(q.text)}</b>
        <textarea id="answer-text" rows="3" placeholder="Your answer. It is written into the note next to the question."></textarea>
        <div class="bar"><button type="button" class="btn primary" data-act="answer" data-q="${id}">Save answer</button><button type="button" class="btn" data-form="">Cancel</button></div></div></div>`;
    };
    return `<section>${head('Open', open.length)}<div class="card">${open.map(openRow).join('') || '<p class="empty">No open questions.</p>'}</div>
      ${closed.length ? `<div style="margin-top:14px">${more('qa-' + f.key, `Answered ${count(closed.length)}`, `<div class="card">${closed.map(row).join('')}</div>`)}</div>` : ''}</section>`;
  }
  if (tab === 'sessions') {
    const hidden = f.sessionList.length - real.length;
    return `<section><div class="card">${real.slice(0, 15).map((s) => sessionRow(s)).join('') || '<p class="empty">No sessions linked yet.</p>'}</div>
      ${real.length > 15 ? `<div style="margin-top:14px">${more('ses-' + f.key, `${real.length - 15} older sessions`, `<div class="card">${real.slice(15).map((s) => sessionRow(s)).join('')}</div>`)}</div>` : ''}
      ${hidden ? `<p class="meta">${plural(hidden, 'session')} with no prompt not shown.</p>` : ''}</section>`;
  }
  if (tab === 'activity') {
    const days = new Map();
    for (const e of f.timeline) {
      const k = dayKey(e.ts);
      if (!days.has(k)) days.set(k, { ts: e.ts, sessions: [], docs: [] });
      days.get(k)[e.type === 'session' ? 'sessions' : 'docs'].push(e);
    }
    const fileRow = (e) => `<a href="#" class="row" data-doc="${esc(e.rel)}"><span class="meta num">${clock(e.ts)}</span><span class="badge b-blocked fixed">File changed</span><span class="txt one">${esc(docName(e.rel, f.folder))}</span></a>`;
    return `<section>${[...days.values()].map((d, i) => `<div class="group">${dayLong(d.ts)}</div><div class="card">
      ${d.sessions.map((e) => `<a class="row" href="#/s/${e.id}"><span class="meta num">${clock(e.ts)}</span><span class="badge b-doing fixed">Session</span><span class="txt one"><b>${esc(e.text)}</b></span><span class="meta num">${plural(e.prompts, 'prompt')}</span></a>`).join('')}
      ${d.docs.slice(0, 3).map(fileRow).join('')}</div>
      ${d.docs.length > 3 ? `<div style="margin-top:8px">${more(`act-${f.key}-${i}`, `${d.docs.length - 3} more files changed`, `<div class="card">${d.docs.slice(3).map(fileRow).join('')}</div>`)}</div>` : ''}`).join('') || '<p class="empty">Nothing yet.</p>'}</section>`;
  }
  if (tab === 'files') {
    const out = f.outputs;
    const written = out.files.map((x) => fileRow(x.path, homeShort(x.path, f.home_), `<span class="meta num">${plural(x.sessions, 'session')}</span>`));
    return `<section>${head('Notes', f.docs.length)}<div class="card">${f.docs.map((d) => `<a href="#" class="row" data-doc="${esc(d.rel)}"><span class="txt one">${esc(docName(d.rel, f.folder))}</span><span class="meta num">${when(d.mtime)}</span></a>`).join('')}</div></section>
      ${out.prs.length ? `<section>${head('Pull requests seen in its sessions', out.prs.length)}<div class="bar">${out.prs.map(prButton).join('')}</div></section>` : ''}
      ${written.length ? `<section>${head('Files its sessions wrote', written.length)}<div class="card">${written.slice(0, 12).join('')}</div>
        ${written.length > 12 ? `<div style="margin-top:10px">${more('out-' + f.key, `${written.length - 12} more files`, `<div class="card">${written.slice(12).join('')}</div>`)}</div>` : ''}</section>` : ''}`;
  }

  // overview: now, next, what waits for you (`needsOf` on the server), what is open
  const waiting = all.filter((i) => i.needs);
  // Review comments that wait for me open their panel in the Review tab.
  const comments = f.needsMeItems.filter((n) => n.ref);
  const commentNeed = (n) => `<a class="row" href="#/f/${enc(f.key)}?tab=review&comment=${enc(n.ref)}" title="${esc(n.why)}"><span class="tag">comment</span><span class="txt one">${esc(plain(n.text))} <span class="meta">${esc(n.why)}</span></span></a>`;
  // Tasks of the feature's other notes (not the home note or a work note) open their note.
  const others = f.needsMeItems.filter((n) => n.other);
  const otherNeed = (n) => `<a href="#" class="row" data-doc="${esc(n.rel)}" title="${esc(n.why)}"><span class="tag">${esc(docName(n.rel, f.folder))}</span><span class="txt one">${esc(plain(n.text))} <span class="meta">${esc(n.why)}</span></span></a>`;
  const open = all.filter((i) => !i.needs && ['doing', 'review', 'ready', 'todo', 'blocked'].includes(i.state)).sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state));
  const about = f.kv.filter((k) => !/^(stage|now|next|kind)/i.test(k.key));
  const newSessions = f.since ? f.since.sessions.filter((s) => s.prompts > 0).length : 0;
  const since = f.since && (newSessions || f.since.docs.length)
    ? `<div class="bar meta"><span class="newdot"></span>Since your last visit (${when(f.since.ts)}):
      ${newSessions ? `<button type="button" class="btn small" data-tab="sessions">${plural(newSessions, 'session')}</button>` : ''}
      ${f.since.docs.length ? `<button type="button" class="btn small" data-tab="activity">${plural(f.since.docs.length, 'file')} changed</button>` : ''}</div>` : '';
  const allBtn = (tab, label) => `<button type="button" class="btn small" data-tab="${tab}">${label} ›</button>`;
  // 8px rhythm between sections comes from `.f-overview` spacing rules in feature.css, not inline styles here.
  return `<div class="f-overview">${since}
    ${f.now || f.next || current.editing ? `<section class="${(f.now || current.editing === 'Now') && (f.next || current.editing === 'Next') ? 'two' : ''}">
      ${noteCard(f, 'Now', 'Now', f.now, '')}${noteCard(f, 'Next', 'Next step', f.next, ' blue')}</section>` : ''}
    ${f.home && (!f.now || !f.next) && !current.editing ? `<div class="bar">${!f.now ? '<button type="button" class="btn small" data-edit="Now">+ Write what is happening now</button>' : ''}${!f.next ? '<button type="button" class="btn small" data-edit="Next">+ Write the next step</button>' : ''}</div>` : ''}
    ${waiting.length + comments.length + others.length ? `<section>${head('<span class="badge b-needs-me">!</span> Needs you', waiting.length + comments.length + others.length)}<div class="card amber">${waiting.slice(0, 6).map((it) => itemRow(it, false)).join('')}${others.slice(0, 6).map(otherNeed).join('')}${comments.slice(0, 6).map(commentNeed).join('')}</div></section>` : ''}
    ${open.length ? `<section>${head('Open work', open.length, `${f.home ? '<button type="button" class="btn small" data-form="task">+ Add task</button>' : ''}${allBtn('work', 'All work')}`)}<div class="card">${open.slice(0, 6).map((it) => itemRow(it)).join('')}</div></section>` : ''}
    ${!waiting.length && !open.length && all.length ? `<section><div class="card pad">${badge('done')} All tickets and tasks are done.</div></section>` : ''}
    ${f.summary ? `<section>${summaryBlock(f, 'overview')}</section>` : ''}
    ${real.length ? `<section>${head('Latest sessions', '', allBtn('sessions', 'All sessions'))}<div class="card">${real.slice(0, 3).map((s) => sessionRow(s)).join('')}</div></section>` : ''}
    ${about.length || f.intro ? `<section>${more('about-' + f.key, 'About this feature', `<div class="card pad">${about.length ? `<dl class="kv">${about.map((k) => `<dt>${esc(k.key)}</dt><dd>${inline(k.value)}</dd>`).join('')}</dl>` : `<p>${inline(f.intro)}</p>`}</div>`)}</section>` : ''}</div>`;
}

// The form for a new task. It is written into the home note under `## Tasks`.
function taskForm(f) {
  if (!current.addingTask || !f.home) return '';
  return `<div class="card pad form" style="margin-bottom:16px"><div class="label">New task</div>
    <input type="text" id="task-text" placeholder="What must be done, in one line" autocomplete="off">
    <div class="two"><div><div class="label">Who does it</div><select id="task-owner"><option value="ai">An agent</option><option value="me">Me</option></select></div>
      <div><div class="label">Done when (an agent needs this)</div><input type="text" id="task-done" placeholder="How to know it is finished" autocomplete="off"></div></div>
    <div class="bar"><button type="button" class="btn primary" data-act="addTask" data-then="start">Add and start a session</button><button type="button" class="btn" data-act="addTask">Add only</button><button type="button" class="btn" data-form="">Cancel</button></div>
    <p class="meta">The task is written into <code>${esc(f.home)}</code> under "Tasks". An agent task also gets <code>repo: ${esc(f.repo)}</code>.</p></div>`;
}

// The Now / Next box: text, or a small form while it is edited.
function noteCard(f, key, label, value, cls) {
  if (current.editing === key) {
    return `<div class="card pad form${cls}"><div class="label">${label}</div><textarea id="edit-text" rows="3">${esc(value)}</textarea>
      <div class="bar"><button type="button" class="btn primary" data-act="key" data-key="${key}">Save to the note</button><button type="button" class="btn" data-edit="">Cancel</button></div></div>`;
  }
  if (!value) return '';
  return `<div class="card pad${cls}"><div class="bar"><div class="label" style="margin:0">${label}</div><span class="spacer"></span>${f.home ? `<button type="button" class="btn small" data-edit="${key}">Edit</button>` : ''}</div><div class="big" style="margin-top:6px">${inline(value)}</div></div>`;
}

// The stage now, and the one after it.
const stageNow = (f) => f.stages.findIndex((s) => s.state === 'current');

// "Move to Review ›": writes the Stage line. Blue when the work of the stage now looks finished, unless a check
// has failed: the failed-check card above already claims the one blocking action, so this stays a plain button.
function nextStageButton(f) {
  const i = stageNow(f), next = f.stages[i + 1];
  if (!f.home || i < 0 || !next) return '';
  const p = f.progress;
  const finished = f.stages[i].id !== 'build' || (p.total > 0 && p.done === p.total);
  const blocked = f.failed.length > 0;
  const hint = `${finished ? '' : `${p.total - p.done} of ${p.total} ${p.unit} are still open. `}${blocked ? 'A check failed above: resolve it first. ' : ''}`;
  return `<button type="button" class="btn small${finished && !blocked ? ' primary' : ''}" data-act="key" data-key="Stage" data-value="${esc(next.label)}" title="${esc(hint)}Writes **Stage:** ${esc(next.label)} into the home note.">Move to ${esc(next.label)} ›</button>`;
}

// One step of the server's step list (`steps` of GET /api/feature, src/steps.mjs): the page draws a step button only when
// its step is offered. `match` picks one entry of a per-repo, per-item or per-round step.
const stepOf = (f, name, match = () => true) => (f.steps || []).find((s) => s.step === name && match(s)) || null;
const offered = (f, name, match) => !!stepOf(f, name, match)?.offered;

// The session that does the work of the stage now, when the stage names one (`stage` of the review step; planning has
// its own button).
function stageStartButton(f) {
  const s = f.stages[stageNow(f)];
  const st = stepOf(f, 'review');
  if (!s || !st?.stage || !st.offered) return '';
  return `<button type="button" class="btn small primary" data-start="stage" data-prompt="review">▶ ${esc(s.startLabel || s.label + ' session')}</button>`;
}

// "Deliver ›" in stage Deliver: the start form runs the repo's deliver rules (profile `[deliver]`). The tool never merges.
function deliverButton(f) {
  const d = f.deliver;
  if (!d) return '';
  if (offered(f, 'deliver')) return `<button type="button" class="btn small primary" data-start="deliver" title="A session follows the repo's deliver rules${d.doc ? ` (${esc(d.doc)})` : ''}. It merges only if the profile says so or you tick the box in the form.">▶ Deliver ›</button>`;
  return d.why ? `<span class="meta" title="Deliver waits">Deliver waits: ${esc(d.why)}.</span>` : '';
}

// "Monitor ›" in stage Monitor: the start form runs the repo's monitor rules (profile `[monitor]`). The agent writes the
// `**Monitored:**` line; an `ok` line ends the stage.
function monitorButton(f) {
  const m = f.monitor;
  if (!m) return '';
  if (offered(f, 'monitor')) return `<button type="button" class="btn small primary" data-start="monitor" title="A session checks the change in production: ${esc(m.success)}. ${f.monitoring ? 'The independent verifier records CI and runtime evidence.' : 'It writes a **Monitored:** line in the home note.'}">▶ Monitor ›</button>`;
  return m.why ? `<span class="meta" title="Monitor waits">Monitor waits: ${esc(m.why)}.</span>` : '';
}

// "Review tickets ›" on the Work tab: a session checks the tickets with two reviewers before the build and writes a
// tickets round. Blue while nothing is started and no review exists; a plain button after that.
function ticketReviewButton(f) {
  const t = f.ticketReview, st = stepOf(f, 'ticket_review');
  if (!t) return '';
  if (st?.offered) return `<button type="button" class="btn small${st.primary ? ' primary' : ''}" data-start="ticketReview" title="A session reviews the tickets before the build, with a technical and a scope reviewer. It writes the findings as a review round (kind tickets) and changes no code.">▶ Review tickets ›</button>`;
  return t.why ? `<span class="meta" title="Review tickets waits">Review tickets waits: ${esc(t.why)}.</span>` : '';
}

// "Clean up ›" in the cleanup list of a done feature: a session in the repo's main checkout closes the tickets and runs the
// profile's `[done] steps`. The list itself is `cleanupCard`.
function cleanupButton(f) {
  const c = f.cleanup;
  if (!c || !offered(f, 'cleanup')) return '';
  return `<button type="button" class="btn small primary" data-start="cleanup" title="A session closes the open tickets in the vault and the tracker keys of the home note, and runs the profile's cleanup steps${c.steps.length ? `: ${esc(c.steps.join(', '))}` : ''}. It does not close the feature.">▶ Clean up ›</button>`;
}

// One cleanup list per done feature: worktree removed, tickets closed, the profile's steps, then the Closed line.
function cleanupCard(f) {
  const c = f.cleanup;
  if (!c) return '';
  const r = c.rows;
  const row = (done, label, detail, action = '') => `<div class="row"><span class="mark" style="width:22px">${done ? '✓' : '○'}</span><span class="txt one"><b>${esc(label)}</b> <span class="meta">${detail}</span></span>${action}</div>`;
  const trees = r.worktrees.list.filter((w) => offered(f, 'worktree_remove', (s) => s.repo === w.repo)).map((w) => `<button type="button" class="btn small" data-wt-remove="${esc(w.repo)}" title="Runs git worktree remove for ${esc(w.folder)}; the branch stays">Remove worktree (${esc(w.repo)})</button>`).join('');
  // The tracker keys of the home note: a plain list, no status; the cleanup session checks them.
  const keyText = r.tickets.keys.length ? `keys in the note: ${esc(r.tickets.keys.join(', '))}` : '';
  const ticketText = [r.tickets.vault.length ? `${plural(r.tickets.vault.length, 'vault ticket')} not done` : 'vault tickets done', keyText].filter(Boolean).join('; ');
  const stepText = r.steps.list.length ? `${r.steps.list.map((x) => `<code>${esc(x)}</code>`).join(', ')}${r.steps.ran ? ' — a cleanup session ended' : ''}` : 'none in the profile';
  const closeBtn = !offered(f, 'close') ? '' : `<button type="button" class="btn small${c.done ? ' primary' : ''}" data-stage="_close" title="Writes the Closed line">Close feature</button>`;
  const hint = c.why ? `<p class="meta" style="margin:6px 0 0">Clean up waits: ${esc(c.why)}.</p>` : '';
  return `<div class="card pad" style="margin-top:12px"><div class="bar"><b>Clean up</b><span class="spacer"></span>${cleanupButton(f)}</div>
    ${row(r.worktrees.done, 'Worktree removed', r.worktrees.done ? 'none left' : esc(r.worktrees.list.map((w) => w.folder).join(', ')), trees)}
    ${row(r.tickets.done, 'Tickets closed', ticketText)}
    ${row(r.steps.done, 'Cleanup steps', stepText)}
    ${row(r.closed.done, 'Closed line', r.closed.done ? esc(f.closed) : 'written by "Close feature"', closeBtn)}${hint}</div>`;
}

// What is still open when a feature is closed (task lines and tickets) comes from the server: `open` of the close step.
const openWork = (f) => stepOf(f, 'close')?.open || { tasks: [], tickets: [] };

function closePanel(f) {
  const w = openWork(f), n = w.tasks.length + w.tickets.length;
  const b = (how, label, cls = '') => `<button type="button" class="btn${cls}" data-close="${how}">${label}</button>`;
  return `<div class="card pad" style="margin-top:10px"><div class="bar"><b>Close this feature</b><span class="spacer"></span><button type="button" class="btn small" data-stage="_close">Do not close</button></div>
    <p>${n ? `${plural(w.tasks.length, 'task')} and ${plural(w.tickets.length, 'ticket')} are not done. Choose what happens to them:` : 'All its tasks and tickets are done.'}</p>
    <div class="bar">${n ? `${b('cancel', 'Close and mark them cancelled', ' primary')}${b('delete', 'Close and delete the task lines')}${b('keep', 'Close and leave them as they are')}` : b('keep', 'Close the feature', ' primary')}</div>
    <p class="meta">Closing writes a <code>**Closed:**</code> line with today's date into the home note; "Reopen" removes it. Cancelled = the line stays, marked <code>- [-]</code>, and a ticket gets status "cancelled". Deleted = the task lines and their sub-lines are removed from the note (tickets are files: they are only marked cancelled). Done tasks are never touched.</p></div>`;
}

// The feature's own git worktrees, and "Make worktree" for a repo that has none yet.
// The repo profile the worktree and the queue's checks follow (`src/profile.mjs`), or the defaults.
function profileLine(p) {
  if (!p) return '';
  if (p.reading) return `<p class="meta">Profile of ${esc(p.repo)}: reading…</p>`;
  if (p.error) return `<p class="meta"><span class="badge b-needs-me">profile failed</span> ${esc(p.repo)}: ${esc(p.error)}. Defaults are used: <code>worktreeSetup</code> in <code>config.local.json</code>, <code>checks</code> in <code>workflow.json</code>.</p>`;
  if (!p.source) return `<p class="meta">No profile: defaults. ${esc(p.repo)} has no <code>docs/agents/delivery.toml</code> and no <code>${esc(p.repo)}.toml</code> in the profiles folder, so the worktree and the queue's checks use <code>worktreeSetup</code> in <code>config.local.json</code> and <code>checks</code> in <code>workflow.json</code>.</p>`;
  return `<p class="meta">Repo profile of ${esc(p.repo)}: <code>${esc(p.source)}</code>${p.warnings ? ` <span class="badge b-needs-me">${plural(p.warnings, 'warning')}</span>` : ''}. The worktree and the queue's checks follow it.</p>`;
}

function worktreePanel(f) {
  const w = f.worktree, res = current.wtResult?.key === f.key ? current.wtResult : null;
  const own = w.choices.find((c) => c.repo === f.repo), others = w.choices.filter((c) => c !== own);
  const make = (c, cls = ' small') => { const st = stepOf(f, 'worktree_make', (s) => s.repo === c.repo); return !st?.offered ? `<span class="meta">Cannot: ${esc(st?.why || c.why)}.</span>` : `<button type="button" class="btn${cls}" data-worktree="${esc(c.repo)}">Make worktree in ${esc(c.repo)}</button>`; };
  const what = (c) => `It makes the folder <code>${esc(c.folder)}</code> on a new branch <code>${esc(c.branch)}</code>${c.base ? `, from <code>${esc(c.base)}</code> (${c.from === 'profile' ? 'the profile\'s base' : `the branch <code>${esc(c.main)}</code> is on now`})` : ''}.
    ${c.link?.length ? `It links <code>${esc(c.link.join(', '))}</code> from the main checkout.` : c.from === 'profile' && !c.link ? 'It links <code>.claude</code>, <code>.envrc</code> and <code>.python-version</code> from the main checkout when git ignores them (the profile names no links).' : ''}
    ${c.setup ? `Then it runs <code>${esc(c.setup)}</code> in the new folder.` : c.setupDefault ? 'Then it runs <code>direnv allow</code> for an <code>.envrc</code> and <code>uv sync --all-extras</code> for a <code>uv.lock</code>, when installed (the profile names no setup).' : c.from === 'reading' ? 'The profile is still being read: this text may change in a moment.' : c.from === 'profile' ? 'The profile names no setup command.' : `No setup command is set for ${esc(c.repo)} (<code>worktreeSetup</code> in <code>config.local.json</code>).`}
    Then it writes the folder under <code>## Worktrees</code> in the home note. The tool never merges: you merge the branch yourself.`;
  const setup = (x) => (!x ? '<p class="meta">No setup command ran.</p>' : `<p>${x.ok ? `${badge('done')} Setup <code>${esc(x.cmd)}</code> ran.`
    : `<b>Setup failed${x.timedOut ? ' (time limit, 5 minutes)' : ''}:</b> <code>${esc(x.cmd)}</code>. The worktree stays. Run the command by hand in the new folder.`}</p>${x.output ? `<pre class="screen">${esc(x.output)}</pre>` : ''}`);
  return `<div class="card pad" style="margin-top:10px"><div class="bar"><b>Worktree</b><span class="spacer"></span><button type="button" class="btn small" data-stage="_worktree">Close</button></div>
    ${profileLine(w.profile)}
    ${w.list.length ? `<p>This feature works in its own folder. Every session of it starts there.</p><div class="card">${w.list.map((x) => `<div class="row"><b>${esc(x.repo)}</b><span class="txt one mono">${esc(x.folder)}</span><span class="meta">branch ${esc(x.branch || 'not named')}</span>${x.exists ? '' : '<span class="badge b-needs-me">folder not there</span><span class="meta">fix or delete its line under ## Worktrees in the home note</span>'}${offered(f, 'worktree_remove', (s) => s.repo === x.repo) ? `<button type="button" class="btn small" data-wt-remove="${esc(x.repo)}">Remove worktree</button>` : ''}</div>`).join('')}</div>
      ${offered(f, 'worktree_remove') ? `<p class="meta">This feature is done or closed. "Remove worktree" runs <code>git worktree remove</code> and takes the line out of <code>## Worktrees</code> in the home note. The branch stays. Files that git ignores (for example <code>node_modules</code> or <code>.env</code>) are deleted with the folder. It is refused while a queue or a session works in the folder, the folder has uncommitted changes, or the branch has commits that are not in the branch the main checkout is on. The tool never merges: merge the branch yourself first.</p>` : ''}`
      : `<p>No worktree yet: sessions of this feature run in the main checkout <code>${esc(w.main)}</code>, together with other work in that repo.</p>`}
    ${current.wtRemoveFailed?.key === f.key ? `<div class="card pad amber" style="margin-top:10px"><p><b>Not removed.</b> ${esc(current.wtRemoveFailed.message)}</p></div>` : ''}
    ${current.wtRemoved?.key === f.key ? `<div class="card pad" style="margin-top:10px"><p>${badge('done')} ${current.wtRemoved.removed ? `Removed <code>${esc(current.wtRemoved.folder)}</code>.${current.wtRemoved.branch ? ` The branch <code>${esc(current.wtRemoved.branch)}</code> stays.` : ''}` : `The folder <code>${esc(current.wtRemoved.folder)}</code> was already gone. Its line is taken out of the note.`}</p></div>` : ''}
    ${current.wtFailed?.key === f.key ? `<div class="card pad amber" style="margin-top:10px"><p><b>The feature is made, but its worktree was not.</b> ${esc(current.wtFailed.message)}</p><p class="meta">The note stays. Fix this and click "Make worktree" below, or keep working in the main checkout.</p></div>` : ''}
    ${res ? `<div class="card pad${(res.setup && !res.setup.ok) || res.linkError ? ' amber' : ''}" style="margin-top:10px"><p>${badge('done')} Made <code>${esc(res.folder)}</code> on branch <code>${esc(res.branch)}</code> from <code>${esc(res.base)}</code>. New sessions of this feature start there.</p>${res.links?.length ? `<p class="meta">Linked from the main checkout: <code>${esc(res.links.join(', '))}</code>.</p>` : ''}${res.linkNotes?.length ? `<p class="meta">Not linked: ${esc(res.linkNotes.join('; '))}.</p>` : ''}${res.fetchError ? `<p><b>Fetch failed:</b> ${esc(res.fetchError)}</p>` : ''}${res.linkError ? `<p><b>The <code>.claude/work</code> link was not made:</b> ${esc(res.linkError)}. The worktree stays.</p>` : ''}${setup(res.setup)}</div>` : ''}
    ${own ? `<div class="label" style="margin-top:12px">Make a worktree</div><p>${what(own)}</p>${profileWarnings(own.profile)}<div class="bar">${make(own, ' primary')}</div>` : ''}
    ${others.length ? `<details class="more"><summary class="btn small">Another repo (${others.length}) ›</summary><p class="meta">For a feature that also changes another repo. Same steps, in that repo.</p><div class="card">${others.map((c) => `${profileWarnings(c.profile)}<div class="row"><b>${esc(c.repo)}</b><span class="txt one mono" title="${esc(c.branch)} from ${esc(c.base || '?')}">${esc(c.folder)}</span>${make(c)}</div>`).join('')}</div></details>` : ''}</div>`;
}

function stagePanel(f) {
  if (current.stageOpen === '_close') return closePanel(f);
  if (current.stageOpen === '_worktree' && f.worktree) return worktreePanel(f);
  if (current.stageOpen === '_set') {
    return `<div class="card pad" style="margin-top:10px"><div class="bar"><b>Set the stage by hand</b><span class="spacer"></span><button type="button" class="btn small" data-stage="_set">Close</button></div>
      <p class="meta">This writes a <code>**Stage:**</code> line into the home note. It then wins over the guess from the files.</p>
      <div class="bar">${f.stages.map((s) => `<button type="button" class="btn small" data-act="key" data-key="Stage" data-value="${esc(s.label)}">${esc(s.label)}</button>`).join('')}
        ${f.stageSource === 'note' ? '<button type="button" class="btn small" data-act="key" data-key="Stage" data-value="">Remove the line, use the guess</button>' : ''}</div></div>`;
  }
  const s = f.stages.find((x) => x.id === current.stageOpen);
  if (!s) return '';
  const stateWord = f.closed ? 'historical pipeline' : s.state === 'done' ? 'done' : s.state === 'current' ? 'the stage now' : 'not reached';
  return `<div class="card pad" style="margin-top:10px"><div class="bar"><b>${esc(s.label)}</b><span class="meta">${stateWord}</span><span class="spacer"></span><button type="button" class="btn small" data-stage="${s.id}">Close</button></div>
    <p>This stage is done when ${esc(s.rule)}.${s.auto && !f.closed ? ' When that holds, the feature moves to the next stage by itself.' : ''}</p>
    <div class="bar">${s.files.map((r) => `<a href="#" class="btn small" data-doc="${esc(r)}">${esc(docName(r, f.folder))}</a>`).join('') || '<span class="meta">No such file yet.</span>'}</div></div>`;
}

// The session that drives this feature through the MCP (`do` calls in its log): one line, its state as a word in a box.
const DRIVER = { working: ['', 'b-live', 'driving'], waiting: ['amber', 'b-needs-me', '! waits for you'], stopped: ['', 'b-blocked', 'idle'] };
function driverBox(f) {
  const d = f.driver;
  if (!d) return '';
  const [card, cls, word] = DRIVER[d.agent] || ['', 'b-blocked', 'ended'];
  const args = d.last.args && d.last.args !== '{}' ? ` ${d.last.args}` : '';
  return `<div class="card pad ${card}" style="margin-top:12px"><a class="row" href="#/s/${esc(d.id)}" title="The session that runs the steps of this feature through the MCP tools. Click to open it."><span class="txt one"><b>Driver</b> ${esc(plain(d.name))} · last call: do ${esc(d.last.step)}${esc(args)}</span><span class="badge ${cls}">${word}</span><span class="meta num">${ago(d.last.ts)}</span></a></div>`;
}

function featureView(f) {
  const tab = TABS.some((t) => t[0] === current.tab) ? current.tab : 'overview';
  const counts = {
    work: f.progress.total ? `${f.progress.done}/${f.progress.total}` : '', review: f.review.open + f.review.blocked || '', decisions: f.decisions.length || '',
    questions: f.questions.filter((q) => !q.answered).length || '', sessions: f.sessionList.filter((s) => s.prompts > 0).length || '', files: f.docs.length + f.outputs.files.length,
  };
  const guess = f.stageSource === 'files'
    ? `<span class="meta" title="The stage is a guess from the files (rules in workflow.json).${f.stageAhead?.length ? ' Files for a later stage also exist: ' + f.stageAhead.join(', ') + '.' : ''} To set it yourself, add a line **Stage:** to the home note.">Inferred${f.stageAhead?.length ? ' ⚠' : ''}</span>` : '';
  const obsidian = f.home && !f.homeMissing ? `obsidian://open?vault=${enc(f.vaultName)}&file=${enc(f.home.replace(/\.md$/, ''))}` : null;
  const p = f.progress;
  const stageTip = (s) => (s.tab ? `Open ${s.tab === 'plan' ? 'the plan' : s.tab === 'review' ? 'the review rounds' : s.view === 'all' ? 'all tickets and tasks' : 'the open work and its sessions'}` : s.files.length === 1 ? 'Open ' + docName(s.files[0], f.folder) : 'Show what this stage needs');
  // One prominent action (the stage's own session, deliver, monitor, or a fresh plan) stands alone in the bar;
  // everything rarer (estimate, Obsidian, worktree, set stage, close) groups behind "⋯ More" so it never wraps
  // into an orphaned "Close feature" on a narrow screen.
  const suggested = f.closed ? '' : stageStartButton(f) || deliverButton(f) || monitorButton(f);
  const nextAction = f.closed ? '' : (suggested
    || (offered(f, 'plan') ? '<button type="button" class="btn small primary" data-start="plan" title="Starts with a resume brief: summary, state, decisions and open questions">▶ New planning session</button>' : ''));
  const secondary = [
    suggested && offered(f, 'plan') ? '<button type="button" class="btn small" data-start="plan">New planning session</button>' : '',
    !f.closed ? '<button type="button" class="btn small" data-estimate="preview">Estimate with Codex</button>' : '',
    obsidian ? `<a class="btn small" href="${obsidian}">Open in Obsidian</a>` : '',
    (f.worktree && (!f.closed || offered(f, 'worktree_remove'))) ? `<button type="button" class="btn small" data-stage="_worktree" title="${f.worktree.list.length ? 'Where this feature works: its own git worktree' : 'Give this feature its own git worktree, so its sessions do not mix with other work'}">${f.worktree.list.length ? 'Worktree' : 'Make worktree'}</button>` : '',
    !f.closed && f.home ? '<button type="button" class="btn small" data-stage="_set" title="Set the stage by hand">Set stage</button>' : '',
    f.home && f.closed ? '<button type="button" class="btn small" data-act="key" data-key="Closed" data-value="" title="Removes the Closed line from the home note">Reopen</button>'
      : offered(f, 'close') ? '<button type="button" class="btn small" data-stage="_close">Close feature</button>' : '',
  ].filter(Boolean).join('');
  return `<div class="f-head">
    <nav class="f-crumb"><a href="#/">Board</a><span class="f-crumb-sep">/</span><span class="f-crumb-repo">${esc(f.repo)}</span></nav>
    <div class="bar feature-toolbar f-head-row">
      <div class="f-head-main"><h1 class="f-title">${esc(f.title)}</h1><div class="f-pills">${agentsPill(f.agents, f.key)}${failedPill(f.failed.length, f.passedCheck)}${me(f.needsMe)}</div></div>
      <span class="spacer"></span>
      ${nextAction}${secondary ? more(`tbmenu-${f.key}`, '⋯ More', `<div class="bar menu-body">${secondary}</div>`) : ''}
    </div>
    ${f.agents?.working ? `<div class="f-doing">${stepLine(f.doing, f.doing?.id)}</div>` : ''}
  </div>
  ${f.homeMissing ? `<p class="meta f-note">This feature has tickets but no plan note yet. The first change you make here (stage, close, Now / Next, a decision or a task) creates <code>${esc(f.home)}</code>.</p>` : ''}
  ${f.finished && !f.closed ? `<div class="card pad f-note">${badge('done')} This feature is done: its last stage is reached.${f.stageMoved ? ` It moved from ${esc(f.stageMoved.from)} to ${esc(f.stageMoved.to)} by itself, because every check of ${esc(f.stageMoved.from)} is ticked.` : ''} It is under "Done and closed" on the Board.</div>` : ''}
  ${f.closed ? `<div class="card pad f-note"><span class="badge b-blocked">Closed</span> This feature was closed on ${esc(f.closed)}. It is off the board lists and no queue runs it.</div>` : ''}
  ${f.closed ? '' : cleanupCard(f)}
  ${driverBox(f)}
  ${f.monitoring ? `<div class="card pad f-note"><b>Release verification · ${esc(f.monitoring.status)}</b><p>${esc(f.monitoring.reason)}</p></div>` : ''}
  ${f.failed.length ? `<div class="card pad red f-failed"><div class="f-failed-head"><span class="label">A check failed</span>${f.home ? '<button type="button" class="btn small primary" data-act="key" data-key="Rechecked">Record successful recheck</button>' : ''}</div>${f.failed.map((x) => `<a class="row" href="#/s/${x.id}" title="${esc(x.text || 'no details')} — open the session"><span class="txt wrap"><b>${esc(x.title)}</b> — ${esc(x.text || 'no details')}</span><span class="meta num">${ago(x.ts)}</span></a>`).join('')}</div>` : ''}
  ${f.kind === 'doc' ? '' : f.closed ? `<div class="stages f-stepper" title="Historical pipeline">${f.stages.map((s, i) => `${i ? '<span class="arrow">›</span>' : ''}<button type="button" class="stage ${s.state === 'done' ? 'done' : ''}" data-stage="${s.id}">${esc(s.label)}</button>`).join('')}</div>${stagePanel(f)}` : `<div class="stages f-stepper">${f.stages.map((s, i) => `${i ? '<span class="arrow">›</span>' : ''}<button type="button" class="stage ${s.state === 'current' && s.final ? 'done' : s.state}${current.stageOpen === s.id ? ' open' : ''}" data-stage="${s.id}" title="${esc(stageTip(s))}">${s.state === 'done' || (s.state === 'current' && s.final) ? '<span class="mark">✓</span>' : ''}${esc(s.state === 'current' && f.workState || s.label)}</button>`).join('')}${guess}${f.stageSource === 'note' && f.home ? '<span class="badge b-stage" title="A **Stage:** line in the home note sets the stage. The files and notes do not move it.">Stage set by hand</span><button type="button" class="btn small" data-act="key" data-key="Stage" data-value="" title="Removes the **Stage:** line. The stage is then worked out from the notes and files.">Compute it ›</button>' : ''}${f.closed ? '' : nextStageButton(f)}</div>${stagePanel(f)}`}
  <div class="progress">${p.total ? `<div class="meter${p.done === p.total ? ' full' : ''}"><i style="width:${(100 * p.done) / p.total}%"></i></div><b class="num">${p.done} of ${p.total}</b><span class="meta">${p.unit} done</span>` : ''}
    <span class="spacer"></span><span class="meta">Last activity ${ago(f.lastActivity)}</span></div>
  <nav class="tabs f-tabs">${TABS.map(([id, label]) => `<button type="button" class="tab${id === tab ? ' on' : ''}" data-tab="${id}">${label}${counts[id] ? count(counts[id]) : ''}</button>`).join('')}</nav>
  ${featureTab(f, tab)}`;
}

// ---- session -----------------------------------------------------------------

// `claude-in-chrome: browser_batch` → `browser`; other servers keep their name.
const toolGroup = (t) => (t.includes(': ') ? t.split(': ')[0].replace('claude-in-chrome', 'browser').replace(/^claude_ai_/, '') : t);
const shortPath = (p, s) => (s.cwd && p.startsWith(s.cwd + '/') ? p.slice(s.cwd.length + 1) : s.home && p.startsWith(s.home + '/') ? '~/' + p.slice(s.home.length + 1) : p);

function stepRow(st, s, n) {
  if (st.kind !== 'prompt' && !st.actions.length && !st.reply) {
    return `<div class="row meta"><span style="width:26px"></span><span class="num">${clock(st.ts)}</span><span class="txt mono one">${esc(st.text.slice(0, 120))}</span></div>`;
  }
  const groups = {};
  for (const a of st.actions) groups[toolGroup(a.tool)] = (groups[toolGroup(a.tool)] || 0) + 1;
  const failed = st.actions.filter((a) => a.error).length;
  const first = plain(st.reply).slice(0, 170);
  const key = `st-${s.id}-${st.i}`;
  const title = st.kind === 'prompt' ? st.text.split('\n')[0] : st.kind === 'start' ? 'Before the first prompt' : st.text;
  return `<details class="stp" data-k="${key}"${opened.has(key) ? ' open' : ''}>
    <summary title="Click to open this step"><span class="n">${st.kind === 'prompt' ? n : '·'}</span><span class="meta num">${clock(st.ts)}</span><span class="q one">${esc(title)}</span>
      <span class="meta num">${st.actions.length ? plural(st.actions.length, 'call') + ' · ' : ''}${fmtDur(st.durationMs)}</span>
      <span class="ans meta one">${first ? esc(first) : st.kind === 'prompt' ? 'No answer yet.' : ''}</span></summary>
    <div class="body">
      ${st.kind === 'prompt' ? `<div><div class="label">You asked</div><div class="prompt">${esc(st.text)}</div></div>` : ''}
      ${st.actions.length ? `<div><div class="label">Agent did · ${plural(st.actions.length, 'tool call')}</div>
        <div class="chips">${Object.entries(groups).sort((a, b) => b[1] - a[1]).map(([t, c]) => `<span class="chip">${esc(t)} × ${c}</span>`).join('')}${failed ? `<span class="chip err">✕ ${failed} failed</span>` : ''}</div>
        ${more('c-' + key, 'Show each call', `<div class="calls">${st.actions.map((a) => `<div><span class="meta">${clock(a.ts)}</span><span>${a.error ? '✕ ' : ''}${esc(a.tool)}</span><span class="mono one" title="${esc(a.label)}">${esc(shortPath(a.label, s))}</span></div>`).join('')}</div>`)}</div>` : ''}
      ${st.reply ? `<div><div class="label">Agent answered</div><div class="md">${md(st.reply)}</div></div>` : ''}
    </div></details>`;
}

// One agent signal = one line: a word in a box, then its text.
const SIGNAL = {
  validation: (e) => (e.result === 'fail' ? ['b-failed', '✕ check failed'] : ['b-done', '✓ check passed']),
  input: () => ['b-needs-me', 'asks you'],
  stage: (e) => ['b-ready', 'stage → ' + e.to],
};
function signalRow(e) {
  const [cls, word] = SIGNAL[e.type](e);
  return `<div class="row"><span class="meta num">${clock(e.ts)}</span><span class="badge ${cls}">${esc(word)}</span><span class="txt one" title="${esc(e.text)}">${esc(e.text)}</span></div>`;
}

function sessionView(s) {
  if (s.external) return `<div class="bar"><a class="btn small" href="#/sessions">‹ Sessions</a>
    ${s.features.map(f => `<a class="btn small" href="#/f/${enc(f.key)}">${esc(f.title)}</a>`).join('')}</div>
    <section><div class="label">External executor · ${esc(s.provider)}</div><h1>${esc(s.title)}</h1>
    <p>${s.agent === 'stopped' ? 'Finished' : 'Completion unconfirmed'} · <code>${esc(s.id)}</code></p>
    <p class="meta">This is the saved launch. Check the executor for its transcript and live controls.</p></section>
    <section class="card pad"><div class="label">Folder</div><p class="mono">${esc(s.cwd)}</p>
    <div class="label">Prompt</div><div style="white-space:pre-wrap;overflow-wrap:anywhere">${esc(s.run.prompt)}</div></section>`;

  const groups = {};
  for (const [t, c] of Object.entries(s.tools)) groups[toolGroup(t)] = (groups[toolGroup(t)] || 0) + c;
  const tools = Object.entries(groups).sort((a, b) => b[1] - a[1]);
  const max = tools[0]?.[1] || 1;
  let n = 0;
  const facts = [['Provider', providerName(s.id)], ['Folder', shortPath(s.cwd || '', { home: s.home })], ['Branch', s.branch], ['Model', s.model], ['Tokens written', fmtNum(s.tokens.output)], ['Context now', fmtNum(s.contextTokens)], ['Source', s.pendingLog ? 'Waiting for session log' : s.archived ? 'archive copy' : 'live log']].filter((x) => x[1]);
  const stat = (v, l) => `<div class="stat"><b>${v}</b><span class="meta">${l}</span></div>`;
  // Notes open inside the page; other files open in the editor.
  const outRows = s.filesWritten.map((p) => (p.startsWith(s.vaultPath + '/') && p.endsWith('.md')
    ? `<a href="#" class="row" data-doc="${esc(p.slice(s.vaultPath.length + 1))}"><span class="txt mono one">${esc(shortPath(p, s))}</span></a>`
    : fileRow(p, shortPath(p, s))));
  return `<div class="bar"><a class="btn small" href="#/sessions">‹ Sessions</a><span class="meta">${esc(s.repo || '')}</span><span class="spacer"></span>
    ${s.agent === 'waiting' ? `<button type="button" class="btn small primary" data-answer="${esc(s.id)}" title="See what the agent asks and answer it here">Answer the agent ›</button>` : ''}
    ${herdrButton(s.id)}
    ${s.features.filter((f) => f.kind !== 'doc').map((f) => `<a class="btn small" href="#/f/${enc(f.key)}" title="Linked because ${f.reasons.map((r) => REASONS[r]).join(', and ')}">Feature: ${esc(f.title)} ›</a>`).join('')}</div>
  <div class="bar" style="margin-top:14px"><h1>${esc(s.title)}</h1>${agentPill(s.agent) || '<span class="badge b-blocked" title="This session is closed">no agent</span>'}</div>
  ${s.signal.validation?.result === 'fail' ? `<div class="card pad red" style="margin-top:12px"><div class="label">The agent reported a failed check · ${ago(s.signal.validation.ts)}</div><div>${esc(s.signal.validation.text || 'No details.')}</div></div>` : ''}
  ${s.agent === 'working' ? `<div class="card pad blue" style="margin-top:12px"><div class="label">Doing now</div><div class="big">${stepSpan(s.doing, s.id, 'inline') || 'No tool call yet.'}</div>
    ${s.recent?.length ? `<div class="calls recent" style="margin-top:10px">${s.recent.map((a) => `<div><span class="meta">${agoSec(a.ts)}</span><span>${a.error ? '✕ ' : ''}${esc(a.text)}</span></div>`).join('')}</div>` : ''}
    ${whatBlock(s.id)}</div>` : ''}
  ${s.signal.input && s.agent !== 'working' ? `<div class="card pad amber" style="margin-top:12px"><div class="label">The agent asks you · ${ago(s.signal.input.ts)}</div><div>${esc(s.signal.input.text)}</div></div>` : ''}
  ${(s.agent === 'waiting' || s.agent === 'stopped') && s.lastMessage ? `<div class="card pad ${s.agent === 'waiting' ? 'amber' : ''}" style="margin-top:12px"><div class="label">${s.agent === 'waiting' ? 'The agent waits for you. Its last message' : 'The agent stopped. Its last message'}</div><div>${esc(s.lastMessage)}</div></div>` : ''}
  <div class="stats">${stat(s.prompts, s.prompts === 1 ? 'prompt' : 'prompts')}${stat(fmtDur(s.activeMs), 'working')}${stat(s.toolCalls, 'tool calls')}${s.errors ? stat(s.errors, 'failed') : ''}
    <div class="stat"><span class="meta">${dayShort(s.startTs)}</span> <b style="margin-left:5px">${clock(s.startTs)}–${clock(s.endTs)}</b></div></div>
  <section>${more('sd-' + s.id, 'Details: tools, files, model', `<div class="card pad two">
    <div><div class="label">Calls by tool</div>${tools.slice(0, 10).map(([t, c]) => `<div class="hbar" title="${esc(t)}: ${plural(c, 'call')}"><span class="name one">${esc(t)}</span><span><div class="b" style="width:${(100 * c) / max}%"></div></span><span class="num">${c}</span></div>`).join('') || '<p class="meta">No tool calls.</p>'}
      <dl class="kv" style="margin-top:16px">${facts.map(([k, v]) => `<dt class="meta">${k}</dt><dd class="one">${esc(v)}</dd>`).join('')}</dl></div>
    <div>${s.skills.length ? `<div class="label">Skills</div><div class="chips">${s.skills.map((k) => `<span class="chip">${esc(k)}</span>`).join('')}</div>` : ''}
      ${s.subagentList.length ? `<div class="label" style="margin-top:14px">Subagents</div>${s.subagentList.map((a) => `<div class="one">${a.finished ? '✓' : '◐'} ${esc(a.description || a.type)}</div>`).join('')}` : ''}</div></div>`)}</section>
  ${s.run ? `<section><div class="card pad blue"><div class="label">Started from this tool${s.run.item ? ' · ' + esc(s.run.item) : ''} · ${esc(s.run.model || 'your model setting')}, effort ${esc(s.run.effort || 'from your setting')}</div><div class="prompt" style="background:none;padding:0">${esc(s.run.prompt)}</div>
    ${isCodex(s.id) ? '' : `<p class="meta">To talk to it: <code>claude attach ${esc(s.id.slice(0, 8))}</code> or <code>claude agents</code> in a terminal.</p>`}</div></section>` : ''}
  ${s.signals.length ? `<section>${head('Agent signals', s.signals.length)}<div class="card">${s.signals.slice().reverse().map(signalRow).join('')}</div></section>` : ''}
  ${s.filesWritten.length || s.prs.length ? `<section>${head('Outputs', s.filesWritten.length + s.prs.length)}
    ${s.prs.length ? `<div class="bar" style="margin-bottom:10px"><span class="meta">Pull requests seen:</span>${s.prs.map(prButton).join('')}</div>` : ''}
    ${s.filesWritten.length ? `<div class="card">${outRows.slice(0, 6).join('')}</div>${outRows.length > 6 ? `<div style="margin-top:10px">${more('of-' + s.id, `${outRows.length - 6} more files`, `<div class="card">${outRows.slice(6).join('')}</div>`)}</div>` : ''}` : ''}</section>` : ''}
  <section>${head('Steps', s.steps.filter((x) => x.kind === 'prompt').length, '<button type="button" class="btn small" data-all="open">Open all</button><button type="button" class="btn small" data-all="close">Close all</button>')}
  <div class="card">${s.steps.map((st) => stepRow(st, s, st.kind === 'prompt' ? ++n : n)).join('')}</div></section>`;
}

function sessionsView(list) {
  const empty = list.filter((s) => !s.prompts).length;
  const days = [];
  for (const s of list) {
    if (!days.length || dayKey(days.at(-1).ts) !== dayKey(s.endTs)) days.push({ ts: s.endTs, rows: [] });
    const sub = [s.repo, s.branch, ...s.features.map((f) => '→ ' + f.title)].filter(Boolean).map(esc).join(' · ');
    const attrs = `data-text="${esc((s.title + ' ' + s.repo + ' ' + (s.branch || '')).toLowerCase())}" data-linked="${s.features.length ? 1 : 0}" data-empty="${s.prompts ? 0 : 1}"`;
    days.at(-1).rows.push(sessionRow(s, sub, attrs, clock(s.endTs)));
  }
  return `<div class="bar"><h1>Sessions</h1><span class="spacer"></span><span class="meta">${list.length - empty} with prompts</span></div>
  <div class="bar" style="margin-top:14px"><input type="search" id="filter" placeholder="Filter by title, repo, branch (press /)" autocomplete="off">
    <label><input type="checkbox" id="only-unlinked"> only with no feature</label>
    <label><input type="checkbox" id="show-empty"> show ${empty} with no prompt</label></div>
  ${days.map((d) => `<div data-wrap><div class="group">${dayLong(d.ts)}</div><div class="card">${d.rows.join('')}</div></div>`).join('')}`;
}

// ---- Queue: every #ai task of the vault, grouped by project -----------------

const homeDir = (dir) => String(dir || '').replace(/^\/Users\/[^/]+/, '~');
// Every queue that runs or waits for you, one box each: its project, its folder, what it does now.
function tasksView(d) {
  const plans = d.plans || [];
  const banner = !d.runs.length ? '' : `<section>${head('Queues running', d.runs.length)}<div class="card">${d.runs.map((run) => {
    const plan = plans.find((p) => p.scope === run.scope);
    return `<div class="row"><span class="badge ${run.status === 'paused' ? 'b-needs-me' : 'b-live'}">${run.status === 'paused' ? 'Paused' : 'running'}</span>
    <span class="txt"><b>${esc(run.title)}</b> <span class="meta mono">${esc(homeDir(run.dir))}</span>
      <div class="meta one">${run.current ? esc(plain(run.current.label)) : run.status === 'paused' ? esc(run.reason || 'Paused') : 'Starting the next item…'}${run.waiting ? ' — it waits for another session' : ''}${plan ? ` · ${planLine(plan)}` : ''}</div></span>
    <a class="btn" href="#/queue?scope=${enc(run.scope)}">Show it ›</a></div>`;
  }).join('')}</div></section>`;
  const planIn = (g) => plans.find((p) => p.scope === g.key);
  const row = (t, g) => `<a href="#" class="row" data-doc="${esc(t.file)}" title="Open the note"><span class="txt one">${inline(t.label)} ${t.week ? `<span class="badge b-new">#${t.week}</span>` : ''}
    ${t.why ? `<div class="meta one">Cannot start: ${esc(t.why)}</div>` : ''}</span>${researchPill(t.phase)}${planIn(g) ? placePill(planIn(g).places[`${t.file}#${t.label}`], 'not in the queue') : ''}${t.ready ? '<span class="badge b-done">ready</span>' : '<span class="badge b-blocked">not ready</span>'}</a>`;
  const group = (g) => `<section>
    <div class="sec-head"><h2>${g.kind === 'feature' ? `<a href="#/f/${enc(g.key)}" style="color:inherit">${esc(g.title)}</a>` : esc(g.title)}</h2>${g.repo ? `<span class="tag">${esc(g.repo)}</span>` : ''}
      ${count(g.tasks.length)}<span class="meta">${g.ready} ready</span>${planIn(g) ? `<span class="meta">· ${planLine(planIn(g))}</span>` : ''}<span class="spacer"></span>
      ${g.kind === 'none' ? '' : `<a class="btn small${g.ready ? ' primary' : ''}" href="#/queue?scope=${enc(g.key)}">${g.ready ? '▶ Run one by one ›' : 'Open the queue ›'}</a>`}</div>
    ${g.kind === 'none' ? '<p class="meta">These tasks have no <code>repo:</code> line, so the tool does not know where an agent would work. Add the line under the task to make it runnable.</p>' : ''}
    <div class="card">${g.tasks.slice(0, 4).map((t) => row(t, g)).join('')}</div>
    ${g.tasks.length > 4 ? `<div style="margin-top:8px">${more('tg-' + g.key, `${g.tasks.length - 4} more`, `<div class="card">${g.tasks.slice(4).map((t) => row(t, g)).join('')}</div>`)}</div>` : ''}</section>`;
  return `<div class="bar"><h1>Queue</h1><span class="spacer"></span><span class="meta">${plural(d.total, 'open task')} for agents in ${plural(d.groups.filter((g) => g.kind !== 'none').length, 'project')}</span></div>
  <p class="meta">Every open <code>#ai</code> task in your notes, grouped by the project it belongs to. A queue runs the tasks of one project, one after another. Nothing runs from this page.</p>
  ${banner}${d.groups.map(group).join('') || '<p class="empty">No open #ai tasks.</p>'}`;
}

// ---- Tasks: tasks, tickets and review comments in three views ---------------------

let boardTab = 'week';
// The tasks ticked for a bulk edit, by note and raw line. A live repaint keeps them; a line that is gone from the page is dropped.
const bulkSel = new Map();
let bulkErr = null, bulkBusy = false;
const selKey = (file, line) => `${file}\n${line}`;
const BOARD_TABS = [['week', 'by week'], ['state', 'by state'], ['feature', 'by feature / repo']];

// A ticket opens its panel on its feature page; a comment opens its panel there too.
const featureLink = (r) => (r.kind === 'ticket' ? `#/f/${enc(r.feature.key)}?tab=work&ticket=${enc(r.file)}` : `#/f/${enc(r.feature.key)}?tab=review&comment=${enc(r.ref)}`);

// The agent on a row (`runMap` on the server): its live mark, and its step while it works.
// An agent task marked in progress with no open agent says so; one the queue skips says why.
const agentOnRow = (t) => {
  if (CLOSED.includes(t.state)) return '';
  const a = t.agent;
  const mark = a ? `${a.research ? '<span class="tag">research</span>' : ''}${agentPill(a.agent)}${a.agent === 'working' ? stepSpan(a.doing, a.id, 'inline') : ''}`
    : t.owner === 'ai' && t.state === 'doing' ? NO_AGENT : '';
  const cannot = t.cannot ? `<span class="badge b-blocked" title="The queue skips this task until it has a ${esc(t.cannot.map((m) => `${m}:`).join(' and a '))} line">agent cannot start: no ${esc(t.cannot.join(' / '))}</span>` : '';
  return mark + cannot;
};
// An agent task row: "Start ›" when the queue could start it now (it opens the start form), the reason when it
// could not, and a link to its queue. The pick of the model runs when the form opens, not here.
const startBits = (t) => {
  if (t.kind !== 'task' || t.owner !== 'ai' || CLOSED.includes(t.state)) return '';
  const s = t.start;
  const go = s?.ready ? '<button type="button" class="btn small primary" data-bstart title="Opens the start form: you see the folder and the full prompt, and start from there">Start ›</button>' : '';
  const why = s && !s.ready && s.why && !t.cannot ? `<span class="meta" title="Why an agent cannot start this task now">${esc(s.why)}</span>` : '';
  const queue = t.scope ? `<a class="btn small" href="#/queue?scope=${enc(t.scope)}" data-qlink title="Open its queue on the Queue page">Queue ›</a>` : '';
  return go + why + queue;
};
const NEEDS_WORD = { blocked: 'agent blocked', answers: 'questions', waiting: 'agent waits', 'needs-human': 'needs you', overdue: 'past due', plugin: 'plugin' };

function needsStrip(list, d) {
  if (!list.length) return '';
  const row = (n) => {
    const inner = `<span class="badge ${n.failed ? 'b-failed' : 'b-needs-me'} fixed">${n.failed ? 'failed' : NEEDS_WORD[n.needs.why] || 'needs you'}</span><span class="txt one${n.failed ? ' bad' : ''}">${esc(plain(n.label))} <span class="meta">${esc(n.needs.text)}</span></span>${n.note ? `<span class="meta note">${esc(n.note)}</span>` : ''}`;
    if (n.kind === 'session') return `<a class="row" href="#/s/${enc(n.id)}" title="Open the session">${inner}</a>`;
    if (n.kind === 'plugin') return `<a class="row" href="#/plugins/${enc(n.plugin)}" title="Open the plugin page">${inner}</a>`;
    // A task opens its panel, as its row does (unblock, answer, edit); only a line the page does not show opens the note.
    if (n.kind === 'task' && findTaskRow(d, n.file, n.line)) return `<div class="row click" data-tfile="${esc(n.file)}" data-tline="${esc(n.line)}" title="Open the task">${inner}<span class="meta">›</span></div>`;
    if (n.kind === 'task') return `<a class="row" href="#" data-doc="${esc(n.file)}" title="Open the note">${inner}</a>`;
    return `<a class="row" href="${featureLink(n)}" title="Open the ${n.kind}">${inner}</a>`;
  };
  return `<section>${head('<span class="badge b-needs-me">!</span> Needs you', list.length)}<div class="card amber">${list.map(row).join('')}</div></section>`;
}

// The bar of the bulk edit, always there so the rows do not jump. One click writes every ticked line, all or none.
function bulkBar() {
  const b = (op, to, label, title = '') => `<button type="button" class="btn small" data-bulk="${op}" data-to="${to}"${bulkBusy || !bulkSel.size ? ' disabled' : ''}${title ? ` title="${esc(title)}"` : ''}>${label}</button>`;
  const grp = (name, btns) => `<span class="label" style="margin:0">${name}</span>${btns}`;
  const n = bulkSel.size;
  return `<div class="card pad bulkbar" id="bulkbar"><div class="bar"><b>${n ? `${n} selected` : 'Tick tasks to edit many at once'}</b>
    ${grp('State', `${b('task', 'todo', 'To do')}${b('task', 'doing', 'In progress')}${b('task', 'done', 'Done')}${b('task', 'cancelled', 'Cancelled')}`)}
    ${grp('Week', `${b('week', 'now', 'Now')}${b('week', 'next', 'Next')}${b('week', 'none', 'None')}`)}
    ${grp('Owner', `${b('owner', 'me', 'You')}${b('owner', 'ai', 'Agent', 'A task with no repo or done when then says "agent cannot start"')}`)}
    ${grp('Priority', `${b('priority', 'high', '⏫ High')}${b('priority', 'medium', '🔼 Medium')}${b('priority', 'none', 'None')}`)}
    <span class="spacer"></span><button type="button" class="btn small" data-bulk-clear${n ? '' : ' disabled'}>Clear</button></div>
    ${bulkErr ? `<div class="bulkmsg">${esc(bulkErr)}</div>` : ''}</div>`;
}

function boardTasksView(d) {
  const live = new Set(taskRows(d).filter((r) => !CLOSED.includes(r.state)).map((r) => selKey(r.file, r.line)));
  for (const k of [...bulkSel.keys()]) if (!live.has(k)) bulkSel.delete(k);
  if (!bulkSel.size && !bulkBusy) bulkErr = null;
  const row = (t, noOwner = false) => {
    const add = noOwner && t.kind === 'task' ? '<button type="button" class="btn small" data-addme title="Writes #me in front of the task">add me</button><button type="button" class="btn small" data-addai title="Opens the task: an agent task needs a repo and a done when">add ai</button>' : '';
    const pick = t.kind === 'task' && !CLOSED.includes(t.state) ? `<input type="checkbox" class="sel" data-sel${bulkSel.has(selKey(t.file, t.line)) ? ' checked' : ''}${bulkBusy ? ' disabled' : ''} aria-label="Select this task for a bulk edit" title="Select for a bulk edit">` : '';
    const inner = `${pick}${add}${badge(t.state, true)}<span class="tag own">${t.owner || ''}</span>${t.kind === 'task' ? '' : `<span class="tag">${t.kind}</span>`}<span class="txt one">${esc(plain(t.label))}</span>
    ${agentOnRow(t)}${startBits(t)}${t.week ? `<span class="tag">${t.week}</span>` : ''}${t.priority ? `<span class="tag">${t.priority}</span>` : ''}
    ${t.due ? `<span class="due${t.overdue ? ' late' : ''}" title="${t.overdue ? 'Past its due date' : 'Due date'}">📅 ${esc(t.due)}</span>` : ''}
    <span class="meta note">${esc(t.note)}</span>`;
    return t.kind === 'task' ? `<div class="row click" data-tfile="${esc(t.file)}" data-tline="${esc(t.line)}" title="Open the task">${inner}<span class="meta">›</span></div>`
      : `<a class="row click" href="${featureLink(t)}" title="Open the ${t.kind}">${inner}</a>`;
  };
  const card = (rows, noOwner = false) => `<div class="card">${rows.map((t) => row(t, noOwner)).join('')}</div>`;
  const open = (title, rows, none, right = '') => `<section>${head(title, rows.length, right)}${rows.length ? card(rows) : `<p class="empty">${none}</p>`}</section>`;
  const addBtn = (pre = {}) => `<button type="button" class="btn small" data-nt="open" data-note="${esc(pre.note || '')}" data-repo="${esc(pre.repo || '')}" data-week="${esc(pre.week || '')}" title="${pre.note ? 'Adds to the note of this group' : 'Adds to the Inbox'}">+ Add</button>`;
  const folded = (key, title, rows) => (rows.length ? `<section>${more(key, `${title} (${rows.length}) ›`, card(rows))}</section>` : '');
  // "By week" is about tasks only: tickets do not show there.
  const tasksOnly = (rows) => (boardTab === 'week' ? rows.filter((r) => r.kind === 'task') : rows);
  const tabs = `<nav class="tabs">${BOARD_TABS.map(([id, label]) => `<button type="button" class="tab${id === boardTab ? ' on' : ''}" data-bt="${id}">${label}</button>`).join('')}</nav>`;

  let sections;
  if (boardTab === 'week') {
    sections = `${open('Now', d.week.now, 'Nothing is marked for now.', addBtn({ week: 'now' }))}${open('Next', d.week.next, 'Nothing is marked for next.', addBtn({ week: 'next' }))}${folded('bt-backlog', 'Backlog', d.week.backlog)}`;
  } else if (boardTab === 'state') {
    const s = d.state;
    sections = [['In progress', s.doing, 'Nothing is in progress.'], ['Blocked', s.blocked, 'Nothing is blocked.'], ['Needs me', s.needsMe, 'Nothing waits for you.'],
      ['Review', s.review, 'Nothing is in review.'], ['Todo', s.todo, 'Nothing to do.']].map(([t, rows, none]) => open(t, rows, none)).join('');
  } else {
    const kindTag = { feature: 'feature', project: 'project', repo: 'repo', personal: '' };
    sections = d.groups.map((g) => `<section><div class="sec-head"><h2>${g.kind === 'feature' || g.kind === 'project' ? `<a href="#/f/${enc(g.key)}" style="color:inherit">${esc(g.title)}</a>` : esc(g.title)}</h2>${kindTag[g.kind] ? `<span class="tag">${kindTag[g.kind]}</span>` : ''}${count(g.rows.length)}<span class="spacer"></span>${addBtn({ note: g.home, repo: g.repo })}</div>${card(g.rows)}</section>`).join('')
      || '<p class="empty">No open tasks or tickets.</p>';
  }
  const noOwner = d.noOwner.length ? `<section>${head('No owner', d.noOwner.length)}<p class="meta">Untagged lines of the Inbox. Choose who does each one.</p>${card(d.noOwner, true)}</section>` : '';
  const doneToday = d.doneToday.length ? `<section>${head('Done today', d.doneToday.length)}${card(d.doneToday)}</section>` : '';
  const comments = d.comments.map((c) => `<section>${head(`Review comments: ${esc(c.title)}`, c.rows.length)}${card(c.rows)}</section>`).join('');
  const r1 = `<span class="badge ${d.inProgress > 3 ? 'b-failed' : 'b-todo'}" title="Your own tasks in progress (#me). Rule R1: at most 3.">In progress ${d.inProgress} / 3</span>`;
  return `<div class="bar"><h1>Tasks</h1><span class="spacer"></span><button type="button" class="btn primary small" data-nt="open" title="Adds to the Inbox">+ New task</button>${r1}</div>${needsStrip(d.needs, d)}${tabs}${bulkBar()}
  <div style="margin-top:18px">${sections}${noOwner}${doneToday}${comments}
  ${folded('bt-left', 'Left open in closed features', tasksOnly(d.leftOpen))}</div>`;
}

// One click on the bulk bar: one write over every ticked line. A refusal names the line and writes nothing; the ticks stay.
async function bulkWrite(op, to) {
  if (!bulkSel.size || bulkBusy) return;
  const picked = [...bulkSel.values()];
  bulkBusy = true; bulkErr = null; paint(true);
  try {
    await post('/api/act', { action: 'bulk', op, to, items: picked });
    bulkSel.clear();
    current.text = null;
    await load(false).catch(() => {});
    bulkBusy = false;
    paint(true);
    toast(`${picked.length} task${picked.length === 1 ? '' : 's'} saved to the notes${op === 'owner' && to === 'ai' ? '. A task with no repo or done when says "agent cannot start"' : ''}`);
  } catch (e) {
    bulkErr = e.message;
    bulkBusy = false;
    paint(true);
    toast(e.message, true);
  }
}

// ---- the task panel of the Tasks page ------------------------------------------------
// A click on a task row opens the panel. It is built once from the row the page showed, and a repaint
// of the page does not touch it, so a draft in it survives. Every button writes with the raw line of that row:
// a note that changed meanwhile raises a refusal, and nothing is written. After a write the panel opens
// again from the fresh row, found by the new line the write returned.

const taskRows = (d) => [...Object.values(d?.state || {}), d?.noOwner || [], d?.doneToday || [], d?.leftOpen || []].flat().filter((r) => r.kind === 'task');
const findTaskRow = (d, file, line) => taskRows(d).find((r) => r.file === file && r.line === line);
const panelKey = (file, line) => `btask:${enc(file)}|${enc(line)}`;

// The folders the server accepts; an old value that is not one of them shows as written and is not offered.
// `own`: the repo of a feature or project when the task is in its home note; the server accepts it there, also when it has
// no folder under the projects folder (e.g. `Plans/leadership/`).
function repoPick(id, now, keep = false, own = null) {
  const list = [...new Set([...(current.data?.repos || []), ...(own ? [own] : []), 'none'])];
  const odd = now && !list.includes(now) ? `<span class="meta" title="Not a folder under the projects folder: choose another repo to replace it">now: ${esc(now)}</span>` : '';
  return `<select id="${id}">${keep && list.includes(now) ? '' : '<option value="">Choose a repo…</option>'}${list.map((r) => `<option${r === now ? ' selected' : ''}>${esc(r)}</option>`).join('')}</select>${odd}`;
}

// The note picked in the Move group of the open panel.
let tpTarget = null;
const tpNotes = () => (current.data?.notes || []).filter((n) => n.file !== current.taskPanel?.file);

function tpList() {
  const list = document.getElementById('tp-list');
  const hits = matchNotes(tpNotes(), ntVal('tp-find'));
  list.hidden = false;
  list.innerHTML = hits.length ? hits.slice(0, 10).map((n) => `<div class="row click" data-tp-note="${esc(n.file)}"><span class="tag">${esc(n.kind)}</span><span class="txt one">${esc(n.label)}</span><span class="meta note">${esc(n.file)}</span></div>`).join('')
    + (hits.length > 10 ? `<div class="meta" style="padding:6px 12px">${hits.length - 10} more: type more of the name</div>` : '') : '<p class="empty">No note has this in its name.</p>';
}

function openBoardTask(row, { agentForm = false } = {}) {
  const x = row.detail || {};
  const open = !CLOSED.includes(row.state);
  const one = (act, to, label, on, title = '') => `<button type="button" class="btn small${on ? ' on' : ''}" data-tp="${act}" data-to="${esc(to)}"${title ? ` title="${esc(title)}"` : ''}>${label}</button>`;
  const states = [['todo', row.state === 'blocked' ? 'Unblock (to do)' : 'To do'], ['doing', 'In progress'], ['done', 'Done'], ['cancelled', 'Cancelled']]
    .filter(([v]) => v !== row.state).map(([v, l]) => one('state', v, l, false)).join('');
  const rows = [['Owner', row.owner === 'me' ? 'You' : row.owner === 'ai' ? 'Agent' : 'No owner'], ['Ticket', x.key], ['Context', x.ctx], ['Done on', x.doneDate],
    ...(x.sub || []).filter((s) => !RESEARCH_KEYS.test(s.key)).map((s) => [s.key[0].toUpperCase() + s.key.slice(1), s.value]), ['Section', x.section]].filter((r) => r[1]);
  // With two `repo:` lines the row and the queue use the last one (`taskRepo` in src/vault.mjs).
  const subOf = (k) => (k === 'repo' ? [...(x.sub || [])].reverse() : x.sub || []).find((v) => v.key === k)?.value || '';
  const own = row.group?.home === row.file ? row.group.repo : null;
  // The leading key, by the server's one rule (`leadingKey` in src/markers.mjs); a bracketed key further on is part of the words.
  const curKey = x.lead || '';
  const textBusy = row.state === 'doing' ? 'The task is in progress: change its text after it stops.' : ['working', 'waiting'].includes(row.agent?.agent) ? 'An agent session works on this task: change its text after it stops.' : '';
  const moveBusy = ['working', 'waiting'].includes(row.agent?.agent) ? 'An agent session works on this task: move it after it stops.' : '';
  tpTarget = null;
  const priority = ['high', 'medium'].includes(row.priority) ? row.priority : row.priority ? 'other' : 'none';
  const group = (title, body) => `<div class="tp-group"><div class="label">${title}</div><div class="bar">${body}</div></div>`;
  const edits = open ? `
    ${group('Block with a reason', `<input type="text" id="tp-block" placeholder="Why is it blocked?" value="${esc(row.state === 'blocked' ? x.blockedWhy || '' : '')}" maxlength="300"><button type="button" class="btn small" data-tp="block" title="Sets the box to [ ] and writes the sub-line blocked: under the task">${row.state === 'blocked' ? 'Change the reason' : 'Block'}</button>`)}
    ${group('Week', `${one('week', 'now', 'Now', row.week === 'now')}${one('week', 'next', 'Next', row.week === 'next')}${one('week', 'none', 'None', !row.week)}`)}
    ${group('Priority', `${one('priority', 'high', '⏫ High', priority === 'high')}${one('priority', 'medium', '🔼 Medium', priority === 'medium')}${one('priority', 'none', 'None', priority === 'none', priority === 'other' ? 'The line has a low priority mark (🔽 or ⏬); None removes it' : '')}`)}
    ${group('Due date', `<input type="date" id="tp-due" value="${esc(row.due || '')}"><button type="button" class="btn small" data-tp="due" data-to="set">Save date</button>${row.due ? '<button type="button" class="btn small" data-tp="due" data-to="">Clear</button>' : ''}`)}
    ${group('Owner', `${one('owner', 'me', 'You (#me)', row.owner === 'me')}${row.owner === 'ai' ? '<span class="btn small on">Agent (#ai)</span>' : one('agentform', '', 'Agent (#ai) …', false)}`)}
    ${row.owner === 'ai' ? '' : `<div class="tp-group" id="tp-agent"${agentForm ? '' : ' hidden'}><div class="label">An agent task needs a repo and a done when</div><div class="bar">${repoPick('tp-arepo', subOf('repo'), false, own)}<input type="text" id="tp-adone" placeholder="Done when: how the agent knows it is finished" value="${esc(subOf('done when'))}" maxlength="500"><button type="button" class="btn small primary" data-tp="owner" data-to="ai">Make it an agent task</button></div></div>`}
    ${group('Key', `${one('taskkey', 'none', 'None', !curKey)}${one('taskkey', 'DEV', '[DEV]', curKey === 'DEV')}${one('taskkey', 'FIX', '[FIX]', curKey === 'FIX')}<input type="text" id="tp-key" placeholder="${esc(settings.ticketKeyExample)}" value="${esc(keyRe().test(curKey) ? curKey : '')}" maxlength="20" style="flex:0 1 110px"><button type="button" class="btn small" data-tp="taskkey" data-to="set">Set ticket key</button>`)}
    ${group('Text', `<input type="text" id="tp-text" value="${esc(row.label)}" maxlength="500"${textBusy ? ' disabled' : ''}><button type="button" class="btn small" data-tp="text"${textBusy ? ` disabled title="${esc(textBusy)}"` : ' title="Changes the words, with any #5658 or link among them; the markers, the key and the ctx part stay"'}>Save text</button>${textBusy ? `<span class="meta">${esc(textBusy)}</span>` : aiButton('words')}`)}
    <div id="ai-out" hidden></div>
    <div class="tp-group"><div class="label">Move to another note</div><div class="bar"><b id="tp-move-label">Pick a note</b><button type="button" class="btn small" data-tp="move"${moveBusy ? ` disabled title="${esc(moveBusy)}"` : ' title="Moves the task line and its sub-lines to the end of ## Tasks of that note"'}>Move</button>${moveBusy ? `<span class="meta">${esc(moveBusy)}</span>` : ''}</div>
      <input type="text" id="tp-find" placeholder="Find the note: type part of its name" autocomplete="off" style="margin-top:6px"><div id="tp-list" class="card" hidden></div></div>
    ${['done when', 'repo', 'context'].map((k) => group(k[0].toUpperCase() + k.slice(1), `${k === 'repo' ? repoPick('tp-sub-repo', subOf('repo'), true, own) : `<input type="text" id="tp-sub-${k.replace(' ', '-')}" value="${esc(subOf(k))}" maxlength="500">`}<button type="button" class="btn small" data-tp="sub" data-key="${k}" data-to="set">Save</button>${subOf(k) ? `<button type="button" class="btn small" data-tp="sub" data-key="${k}" data-to="remove">Remove</button>` : ''}`)).join('')}` : '';
  showDrawer(plain(row.label),
    `${badge(row.state)}<a href="#" class="btn small" data-doc="${esc(row.file)}">Open the note</a><span>${esc(row.file)}</span>`,
    `<div id="tp-stale" class="card pad amber" style="margin-bottom:14px" hidden>This task is not on the page any more: it changed, it is done, or it moved. Close the panel and open the task again before you edit.</div>
    <div id="tp-msg" class="card pad amber" style="margin-bottom:14px" hidden></div>
    <pre class="prompt tp-line">${esc(row.line.trim())}</pre>
    <div class="card pad" style="margin-bottom:16px"><div class="bar"><span class="label" style="margin:0">Mark as</span>${states}
      <span class="spacer"></span>${open ? `<button type="button" class="btn small" data-tp="delete" title="Removes the task line and its sub-lines from the note">Delete…</button>` : ''}</div>
      ${edits}</div>
    ${researchCard(x.research, { file: row.file, line: row.line, panel: panelKey(row.file, row.line), open: row.owner === 'ai' && open })}
    ${open ? agentLine(row.agent) : ''}
    <dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${inline(v)}</dd>`).join('')}</dl>`);
  current.taskPanel = { file: row.file, line: row.line };
}

// After a live repaint: is the line of the open panel still in the note?
function markPanelStale() {
  const p = current.taskPanel;
  if (!p || drawer.hidden) return;
  const el = document.getElementById('tp-stale');
  if (el) el.hidden = !!findTaskRow(current.data, p.file, p.line);
}

async function boardTaskAct(el) {
  const p = current.taskPanel, d = el.dataset;
  if (!p || el.disabled) return;
  // Only a click right after the first one confirms a delete.
  for (const b of document.querySelectorAll('[data-tp=delete][data-sure]')) if (b !== el) { b.textContent = 'Delete…'; delete b.dataset.sure; }
  if (d.tp === 'delete' && !d.sure) { el.dataset.sure = '1'; el.textContent = 'Really delete?'; return; }
  const val = (id) => document.getElementById(id)?.value.trim() || '';
  let body;
  if (d.tp === 'state') body = { action: 'task', to: d.to };
  else if (d.tp === 'block') body = { action: 'block', reason: val('tp-block') };
  else if (d.tp === 'week') body = { action: 'week', to: d.to };
  else if (d.tp === 'priority') body = { action: 'priority', to: d.to };
  else if (d.tp === 'due') body = { action: 'due', to: d.to === 'set' ? val('tp-due') : '' };
  else if (d.tp === 'owner') body = { action: 'owner', to: d.to, repo: d.to === 'ai' ? val('tp-arepo') : undefined, doneWhen: d.to === 'ai' ? val('tp-adone') : undefined };
  else if (d.tp === 'taskkey') body = { action: 'taskKey', to: d.to === 'set' ? keyOf(val('tp-key')) : d.to };
  else if (d.tp === 'text') body = { action: 'text', text: val('tp-text') };
  else if (d.tp === 'sub') body = { action: 'sub', key: d.key, value: d.to === 'remove' ? '' : val(`tp-sub-${d.key.replace(' ', '-')}`) };
  else if (d.tp === 'move') body = { action: 'moveTask', to: tpTarget };
  else if (d.tp === 'agentform') { const f = document.getElementById('tp-agent'); if (f) { f.hidden = !f.hidden; if (!f.hidden) document.getElementById('tp-adone')?.focus(); } return; }
  else body = { action: 'deleteTask' };
  const msg = document.getElementById('tp-msg');
  if (body.action === 'owner' && body.to === 'ai' && (!body.repo || !body.doneWhen)) { msg.textContent = 'An agent task needs a repo and a done when. Fill in both.'; msg.hidden = false; return; }
  if (body.action === 'taskKey' && (el.classList.contains('on') || (d.to === 'set' && body.to === document.getElementById('tp-key')?.defaultValue))) { msg.textContent = 'This is the key already.'; msg.hidden = false; return; }
  if (body.action === 'taskKey' && d.to === 'set' && !keyRe().test(body.to)) { msg.textContent = keyHint(); msg.hidden = false; return; }
  if (body.action === 'sub' && d.to !== 'remove' && !body.value) { msg.textContent = d.key === 'repo' ? 'Choose a repo first.' : 'Write the text first, or use Remove.'; msg.hidden = false; return; }
  if (body.action === 'block' && !body.reason) { msg.textContent = 'Write why the task is blocked.'; msg.hidden = false; return; }
  if (body.action === 'moveTask' && !body.to) { msg.textContent = 'Pick the note to move the task to first.'; msg.hidden = false; return; }
  if (body.action === 'due' && d.to === 'set' && !body.to) { msg.textContent = 'Pick a date first.'; msg.hidden = false; return; }
  msg.hidden = true;
  let out;
  try { out = await post('/api/act', { ...body, file: p.file, line: p.line }); } catch (e) {
    // The refusal stays in the panel: nothing was written.
    msg.textContent = e.message; msg.hidden = false;
    if (d.tp === 'delete') { el.textContent = 'Delete…'; delete el.dataset.sure; }
    return;
  }
  current.text = null;
  await load(false);
  const fresh = body.action === 'deleteTask' ? null : findTaskRow(current.data, out.file || p.file, out.line);
  if (fresh) { openBoardTask(fresh); toast(body.action === 'moveTask' ? `Moved to ${fresh.file}` : 'Saved to the note'); } else { drawer.hidden = true; toast(body.action === 'deleteTask' ? 'Task deleted' : 'Saved to the note'); }
}

// ---- the new-task form ---------------------------------------------------------------
// A drawer form: the page does not repaint under it (`typing()`), so a draft survives. `pre` says where "+ Add" was
// clicked: a note (the home note of a group), a week (a week section), a repo (a group of a repo). The server checks every value.
let ntNote = null;
const ntVal = (id) => document.getElementById(id)?.value.trim() || '';
const select = (id, options, now = '') => `<select id="${id}">${options.map(([v, l]) => `<option value="${esc(v)}"${v === now ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;

function openNewTask(pre = {}) {
  const notes = current.data?.notes || [];
  ntNote = notes.some((n) => n.file === pre.note) ? pre.note : notes[0].file; // the server lists the Inbox first
  const field = (label, inner) => `<div><div class="label">${label}</div>${inner}</div>`;
  showDrawer('New task', `<span>${esc(pre.week ? `week: ${pre.week}` : 'a task is one line in a note')}</span>`,
    `<div class="card pad form">
    <div id="nt-msg" class="card pad amber" hidden></div>
    ${field('Text', `<div class="bar ai-in"><input type="text" id="nt-text" placeholder="What must be done, in one line" maxlength="500" autocomplete="off">${aiButton('task')}</div>`)}
    <div id="ai-out" hidden></div>
    <div class="two">${field('Who does it', select('nt-owner', [['', 'Choose…'], ['me', 'Me (#me)'], ['ai', 'An agent (#ai)']]))}
      ${field('Key', `<div class="bar">${select('nt-key', [['none', 'No key'], ['DEV', '[DEV]'], ['FIX', '[FIX]'], ['ticket', 'Ticket key…']])}<input type="text" id="nt-askey" placeholder="${esc(settings.ticketKeyExample)}" maxlength="20" hidden></div>`)}</div>
    <div class="two">${field('Week', select('nt-week', [['none', 'None'], ['now', 'Now'], ['next', 'Next']], pre.week || 'none'))}${field('Priority', select('nt-priority', [['none', 'None'], ['high', '⏫ High'], ['medium', '🔼 Medium']]))}</div>
    ${field('Due date (optional)', '<input type="date" id="nt-due">')}
    <div id="nt-agent" class="two" hidden>${field('Repo (an agent runs there)', `<span id="nt-repo-box" data-own="${esc(ntOwnRepo())}">${repoPick('nt-repo', pre.repo || '', false, ntOwnRepo())}</span>`)}${field('Done when', '<input type="text" id="nt-done" placeholder="How the agent knows it is finished" maxlength="500" autocomplete="off">')}</div>
    <div><div class="label">Note</div><div class="bar"><b id="nt-note-label"></b><span class="meta" id="nt-note-file"></span></div>
      <input type="text" id="nt-find" placeholder="Find another note: type part of its name" autocomplete="off" style="margin-top:6px"><div id="nt-list" class="card" hidden></div></div>
    <div class="bar"><button type="button" class="btn primary" data-nt="add">Add task</button><button type="button" class="btn" data-nt="cancel">Cancel</button></div></div>`);
  ntShowNote();
  document.getElementById('nt-text').focus();
}

const ntOwnRepo = () => (current.data?.notes || []).find((x) => x.file === ntNote)?.repo || '';

function ntShowNote() {
  const n = (current.data?.notes || []).find((x) => x.file === ntNote);
  document.getElementById('nt-note-label').textContent = n?.label || ntNote;
  document.getElementById('nt-note-file').textContent = ntNote;
  // Another note: the repo list follows its own repo (a home note's repo is offered only there).
  const box = document.getElementById('nt-repo-box');
  if (box && box.dataset.own !== ntOwnRepo()) {
    box.dataset.own = ntOwnRepo();
    box.innerHTML = repoPick('nt-repo', ntVal('nt-repo'), false, ntOwnRepo());
  }
}

function ntList() {
  const list = document.getElementById('nt-list');
  const hits = matchNotes(current.data?.notes || [], ntVal('nt-find'));
  list.hidden = false;
  list.innerHTML = hits.length ? hits.slice(0, 10).map((n) => `<div class="row click" data-nt-note="${esc(n.file)}"><span class="tag">${esc(n.kind)}</span><span class="txt one">${esc(n.label)}</span><span class="meta note">${esc(n.file)}</span></div>`).join('')
    + (hits.length > 10 ? `<div class="meta" style="padding:6px 12px">${hits.length - 10} more: type more of the name</div>` : '') : '<p class="empty">No note has this in its name.</p>';
}

async function ntAdd() {
  const button = drawer.querySelector('[data-nt="add"]');
  if (!button || button.disabled) return;
  const msg = document.getElementById('nt-msg');
  const fail = (t) => { msg.textContent = t; msg.hidden = false; };
  const owner = ntVal('nt-owner'), pick = ntVal('nt-key');
  const key = pick === 'ticket' ? keyOf(ntVal('nt-askey')) : pick;
  const body = { action: 'addTask', file: ntNote, text: ntVal('nt-text'), owner, key, week: ntVal('nt-week'), priority: ntVal('nt-priority'), due: ntVal('nt-due'),
    repo: owner === 'ai' ? ntVal('nt-repo') : undefined, doneWhen: owner === 'ai' ? ntVal('nt-done') : undefined };
  if (!body.text) return fail('Write the task first.');
  if (!owner) return fail('Choose who does the task.');
  if (pick === 'ticket' && !keyRe().test(key)) return fail(keyHint());
  if (owner === 'ai' && (!body.repo || !body.doneWhen)) return fail('An agent task needs a repo and a done when. Fill in both.');
  const note = document.getElementById('nt-note-label')?.textContent || body.file;
  const url = current.url, gen = aiCheck.gen;
  const sameDrawer = () => aiCheck.gen === gen && !drawer.hidden && document.getElementById('nt-msg') === msg;
  button.disabled = true;
  msg.hidden = true;
  let out;
  try { out = await post('/api/act', body); } catch (e) {
    button.disabled = false;
    if (sameDrawer()) fail(e.message);
    return;
  }
  current.text = null;
  // A late save must not close another drawer or repaint under its draft.
  if (!sameDrawer() || current.url !== url) return;
  const focus = document.activeElement;
  const restoreFocus = drawer.contains(focus) || focus === document.body;
  drawer.hidden = true;
  if (current.render === boardTasksView && boardTab === 'week' && body.week === 'none') opened.add('bt-backlog');
  try { await load(false); } catch { /* The write succeeded; a refresh can retry the read. */ }
  if (aiCheck.gen !== gen || !drawer.hidden || current.url !== url) return;
  // Restore keyboard access only if the user has not moved focus while loading.
  if (restoreFocus && (document.activeElement === focus || document.activeElement === document.body)) {
    const row = [...app.querySelectorAll('[data-tfile]')].find((r) => r.dataset.tfile === (out?.file || body.file) && r.dataset.tline === out?.line);
    const target = row || app.querySelector('[data-nt="open"]');
    if (target) { if (row) row.tabIndex = -1; target.focus(); }
  }
  toast(`Added to ${note}`);
}

function ntClick(el) {
  const d = el.dataset;
  if (d.nt === 'open') openNewTask({ note: d.note, week: d.week, repo: d.repo });
  else if (d.nt === 'cancel') drawer.hidden = true;
  else if (d.nt === 'add') ntAdd();
}

// ---- "Check with AI" ---------------------------------------------------------
// One call on a click (`POST /api/check`, `src/wording.mjs`). In the new-task form (`task`) it suggests the words, the
// `done when:` of an agent task, the note, the repo and similar items; in the panel's text edit (`words`) only the words.
// Each part has its own Accept, which only fills the form: Save stays its own click and never waits for the call.
// `aiCheck.gen` changes with every drawer: an answer for a closed form is dropped.
const aiCheck = { gen: 0, tries: [], last: null, answer: null, busy: false };
const aiBox = (inner) => { const el = document.getElementById('ai-out'); if (el) { el.innerHTML = inner; el.hidden = !inner; } };
const aiButton = (mode) => `<button type="button" class="btn small" data-ai="check" data-mode="${mode}" title="Asks ${mode === 'words' ? 'for clearer words' : 'for clearer words, the note, the repo and similar items that already exist'}. Nothing is written.">Check with AI</button>`;

function aiReset() { aiCheck.gen++; aiCheck.tries = []; aiCheck.last = null; aiCheck.answer = null; aiCheck.busy = false; }

function aiInput(mode) {
  if (mode === 'words') return { text: document.getElementById('tp-text')?.value || '', owner: findTaskRow(current.data, current.taskPanel?.file, current.taskPanel?.line)?.owner || null };
  return { text: ntVal('nt-text'), owner: ntVal('nt-owner') || null };
}

async function aiAsk(mode, again) {
  if (aiCheck.busy) return;
  const { text, owner } = aiInput(mode);
  if (!text.trim()) { aiBox('<div class="card pad amber">Write the task first.</div>'); return; }
  if (again && aiCheck.last) aiCheck.tries.push({ answer: aiCheck.last, note: ntVal('ai-note') });
  else if (!again) aiCheck.tries = [];
  const gen = aiCheck.gen;
  aiCheck.busy = true;
  const wait = async () => {
    const n = await fetch('/api/ai-queue').then((r) => r.json()).then((x) => x.pending).catch(() => 0);
    if (gen !== aiCheck.gen || !aiCheck.busy) return;
    aiBox(`<div class="card pad"><span class="meta">Checking…${n > 1 ? ` waiting for ${plural(n - 1, 'other call')} before this one` : ''}</span></div>`);
  };
  aiBox('<div class="card pad"><span class="meta">Checking…</span></div>');
  // One poll at a time, so slow answers never stack up requests.
  (async () => { while (gen === aiCheck.gen && aiCheck.busy) { await new Promise((r) => setTimeout(r, 1500)); if (gen === aiCheck.gen && aiCheck.busy) await wait(); } })();
  let out, err;
  try { out = await post('/api/check', { text, owner, mode, tries: aiCheck.tries }); } catch (e) { err = e; }
  if (gen !== aiCheck.gen) return;
  aiCheck.busy = false;
  if (err) { aiBox(`<div class="card pad amber">Check with AI failed: ${esc(err.message)}</div>`); return; }
  aiCheck.last = { line: out.line || '', doneWhen: out.doneWhen || '', note: out.note?.file || '', repo: out.repo || '', why: out.why || '', similar: out.similar.map((s) => `${s.text} — ${s.where}`) };
  aiCheck.answer = out;
  aiShow(mode, out);
}

function aiShow(mode, a) {
  const e = a.errors || {};
  const bad = (msg) => (msg ? `<div class="card pad amber">${esc(msg)}</div>` : '');
  const part = (label, body, accept) => `<div class="tp-group"><div class="label">${label}</div><div class="bar">${body}${accept ? `<button type="button" class="btn small" data-ai="${accept}">Accept</button>` : ''}</div></div>`;
  const parts = [
    a.line ? part('Words', `<span class="txt">${esc(a.line)}</span>`, 'line') : bad(e.line),
    a.doneWhen ? part('Done when', `<span class="txt">${esc(a.doneWhen)}</span>`, 'done') : '',
  ];
  if (mode !== 'words') {
    parts.push(a.note ? part('Note', `<b>${esc(a.note.label)}</b><span class="meta">${esc(a.note.file)}</span>`, 'note') : bad(e.note));
    parts.push(a.repo ? part('Repo', `<b>${esc(a.repo)}</b>`, 'repo') : bad(e.repo));
    if (a.why) parts.push(`<p class="meta">${esc(a.why)}</p>`);
    const item = (s) => `<div class="row" title="${esc(`${s.where}${s.why ? ` · ${s.why}` : ''}`)}"><span class="txt one">${esc(s.text)}</span><span class="meta note">${esc(s.where)}${s.why ? ` · ${esc(s.why)}` : ''}</span></div>`;
    parts.push(`<div class="tp-group"><div class="label">Similar items (${a.similar.length ? 'check that it is not done or planned already' : 'none found'})</div>${a.similar.map(item).join('')}</div>`);
    parts.push(bad(e.similar));
  }
  aiBox(`<div class="card pad form">${parts.filter(Boolean).join('')}
    <div class="bar ai-in"><input type="text" id="ai-note" placeholder="Your note for another try: shorter, name the ticket…" maxlength="300" autocomplete="off"><button type="button" class="btn small" data-ai="again" data-mode="${mode}">Try again</button></div>
    ${aiCheck.tries.length ? `<p class="meta">Try ${aiCheck.tries.length + 1}: the earlier answers and your notes were sent.</p>` : ''}</div>`);
}

function aiAccept(el, what) {
  const a = aiCheck.answer;
  if (!a) return;
  const set = (id, v) => { const x = document.getElementById(id); if (x) x.value = v; };
  if (what === 'line') set(document.getElementById('tp-text') ? 'tp-text' : 'nt-text', a.line);
  else if (what === 'done') set('nt-done', a.doneWhen);
  else if (what === 'note') { ntNote = a.note.file; ntShowNote(); }
  else if (what === 'repo') set('nt-repo', a.repo);
  // The repo field is part of an agent task only: the form sends it when the owner is an agent.
  el.textContent = what === 'repo' && ntVal('nt-owner') !== 'ai' ? 'Accepted ✓ (used when an agent does it)' : 'Accepted ✓';
}

function aiClick(el) {
  const d = el.dataset;
  if (d.ai === 'check' || d.ai === 'again') aiAsk(d.mode, d.ai === 'again');
  else aiAccept(el, d.ai);
}

// ---- queue -------------------------------------------------------------------

// The model and effort an item starts with; hover says where they come from.
const runBadge = (r) => !r ? '' : r.source === 'picking'
  ? `<span class="badge b-run" title="${esc(r.how)}">picking model…</span>`
  : `<span class="badge b-run${r.source === 'default' ? ' dim' : ''}" title="${esc(r.how)}">${esc(r.model)} · ${esc(r.effort)}</span>`;

function queueView(q) {
  const run = q.run;
  const ready = q.items.filter((i) => i.ready), waiting = q.items.filter((i) => !i.ready);
  const manual = waiting.filter((i) => i.manualStart);
  // The run order from the server: the ready items, and the tickets that wait only for items before them.
  const inRun = (q.order || []).map((id) => q.items.find((i) => i.id === id)).filter(Boolean);
  const notReady = waiting.filter((i) => !i.manualStart && !inRun.includes(i));
  const num = (id) => (q.items.find((i) => i.id === id)?.label || '').split(' ')[0];
  const fix = /^fix(all)?:/.test(q.scope), whole = q.scope.startsWith('fixall:');
  const scopeLink = fix ? `<a class="btn small" href="#/f/${enc(q.scope.replace(/^fix(all)?:/, ''))}?tab=review">‹ Review</a>` : `<a class="btn small" href="#/tasks">‹ Queue</a>${q.scope.startsWith('repo:') ? '' : `<a class="btn small" href="#/f/${enc(q.scope)}?tab=work">Feature page ›</a>`}`;
  const startBtn = (n, label) => `<button type="button" class="btn${n === 1 ? ' primary' : ''}" data-queue="start" data-count="${n}">▶ ${label}</button>`;
  const s = q.safety;
  const ok = (good, yes, no) => `<span class="badge ${good ? 'b-done' : 'b-needs-me'}">${good ? '✓ ' + yes : '! ' + no}</span>`;
  const safety = s ? `<div class="bar" style="margin-top:12px"><span class="meta mono">${esc(homeDir(s.dir))}</span>
    ${ok(s.git, 'git: every item gets a checkpoint', 'no git: one item per run, no undo')}
    ${s.git ? ok(!s.dirty, 'no uncommitted changes', `${plural(s.dirty, 'uncommitted change')}: commit them first`) : ''}
    ${ok(!s.busy.length, 'no other session in this folder', `another session works here: ${s.busy.join(', ')}`)}
    ${s.check ? `<span class="badge b-done" title="From ${esc(s.checkFrom || '')}: ${esc((s.checks || []).join(' ; '))}">✓ check runs after each item</span>` : `<span class="badge b-blocked" title="No [checks] run in the repo profile, and no checks entry in workflow.json">no check set</span>`}</div>` : '';
  const cur = run.current;
  let status;
  if (run.status === 'running') {
    status = `<div class="card pad blue"><div class="bar"><span class="badge b-live">running</span><b>${esc(run.title)}</b><span class="meta mono">${esc(homeDir(run.dir))}</span><span class="meta">${q.plan ? planLine(q.plan) : `${plural(run.left, 'item')} left to do`}</span><span class="spacer"></span>
        <button type="button" class="btn" data-queue="stop">Stop the queue</button></div>
      ${run.waiting ? `<p style="margin-top:10px">${esc(run.waiting)}</p><div class="bar"><button type="button" class="btn small" data-queue="force">Ignore it for this run</button><span class="meta">Use this only when you know that session will not change files in this folder, for example a chat that is only watching. Other sessions still make the queue wait.</span></div>` : ''}
      ${cur ? `<p class="big" style="margin-top:10px">Now: ${esc(plain(cur.label))}</p>${cur.run ? `<p class="meta">Runs on <b>${esc(cur.run.model)}</b>, effort <b>${esc(cur.run.effort)}</b>: ${esc(cur.run.how)}</p>` : ''}<div class="bar"><a class="btn small" href="#/s/${cur.sessionId}">Open its session ›</a>${herdrButton(cur.sessionId)}${isClaude(cur.sessionId) ? `<span class="meta">or in a terminal: <code>claude attach ${esc(cur.sessionId)}</code></span>` : ''}</div>` : '<p>Starting the next item…</p>'}
      <p class="meta">Checked every ${q.pollSeconds} seconds. "Stop the queue" does not stop the running session; it only starts no new one.</p></div>`;
  } else if (run.status === 'paused') {
    status = `<div class="card pad amber"><div class="bar"><span class="badge b-needs-me">Paused</span><b>${esc(run.title)}</b><span class="meta mono">${esc(homeDir(run.dir))}</span>${run.pausedAt ? `<span class="meta">since ${clock(run.pausedAt)} (${ago(run.pausedAt)})</span>` : ''}<span class="spacer"></span>
        <button type="button" class="btn" data-queue="resume">${run.pauseKind === 'check_failed' ? 'Retry checks and continue' : cur ? 'Skip it and continue' : 'Continue'}</button><button type="button" class="btn" data-queue="stop">Stop the queue</button></div>
      <p style="margin-top:10px">${esc(run.reason)}</p>
      ${run.mergeNote ? `<p class="meta" style="margin-top:8px"><span class="badge b-blocked">conflict</span> ${esc(run.mergeNote)}</p>` : ''}
      ${cur?.mergeable?.length ? `<div class="bar" style="margin-top:8px">${cur.mergeable.map((m) => `<button type="button" class="btn primary" data-merge="${esc(m.branch)}" title="Runs git merge in ${esc(cur.dir)}. On a conflict the merge is undone. Then the repo check runs and the queue goes on.">Merge ${esc(m.branch)} into ${esc(m.into)} and continue</button>`).join('')}</div>` : ''}
      ${cur ? `<div class="bar" style="margin-top:8px"><a class="btn small" href="#/s/${cur.sessionId}">Open its session ›</a></div>` : ''}</div>`;
  } else {
    status = `<div class="card pad"><div class="bar"><b>Nothing is running.</b><span class="spacer"></span>
      ${q.clash ? `<span class="meta">The queue of <b>${esc(q.clash.title)}</b> works in this folder.</span><a class="btn" href="#/queue?scope=${enc(q.clash.scope)}">Show it ›</a>` : ready.length ? `${startBtn(1, 'Run the next item')}${s?.git && inRun.length > 2 ? startBtn(3, 'Run 3') : ''}${s?.git && inRun.length > 1 ? startBtn(inRun.length, inRun.length > ready.length ? `Run all ${inRun.length}, in order` : `Run all ${inRun.length} ready`) : ''}` : '<span class="meta">No item is ready for the queue.</span>'}</div>
      ${safety}${run.reason ? `<p class="meta" style="margin-top:8px">Last run: ${esc(run.reason)}</p>` : ''}</div>`;
  }
  const row = (i, n) => `<a href="#" class="row" data-doc="${esc(i.doc)}" title="Open the note">
    <span class="count">${n}</span><span class="txt one"><b>${inline(i.label)}</b> ${i.repo ? `<span class="tag">${esc(i.repo)}</span>` : ''}${i.round ? `<span class="tag">round ${i.round}</span>` : ''}${i.week ? `<span class="badge b-new">#${i.week}</span>` : ''}
      ${!i.ready && i.after?.length ? `<div class="meta one">Starts when ${esc(i.after.map(num).join(', '))} ${i.after.length > 1 ? 'are' : 'is'} done</div>` : i.why ? `<div class="meta one">Not ready: ${esc(i.why)}</div>` : i.doneWhen ? `<div class="meta one">Done when: ${esc(plain(i.doneWhen))}</div>` : ''}</span>
    ${i.kind === 'task' && n !== '–' ? (i.first ? '<button type="button" class="btn small on" data-first="none" data-i="' + q.items.indexOf(i) + '" title="This task is marked to go first. Click to remove the mark.">⏫ first</button>' : '<button type="button" class="btn small" data-first="high" data-i="' + q.items.indexOf(i) + '" title="Run this task before the others. It writes the high-priority mark on the task line.">Do first</button>') : ''}
    ${researchPill(i.phase)}${runBadge(i.run)}<span class="badge ${i.kind === 'ticket' ? 'b-stage' : 'b-blocked'}">${i.kind}</span></a>`;
  return `<div class="bar">${scopeLink}</div>
  ${usageWarn() ? `<div style="margin-top:12px">${usageWarn()}</div>` : ''}
  <div class="bar" style="margin-top:14px"><h1>Queue: ${esc(q.title)}</h1></div>
  <p class="meta">${whole ? 'One session fixes all open comments of a round, one after another. It ticks each comment as it goes.' : fix ? 'The open comments of your review rounds, run one after another. Each comment gets its own new session.' : 'The work of this one project, run one item after another. Each item gets its own new session.'}</p>
  ${q.others.length ? `<section>${head('Other queues running', q.others.length)}<div class="card">${q.others.map((o) => `<a class="row" href="#/queue?scope=${enc(o.scope)}"><span class="badge ${o.status === 'paused' ? 'b-needs-me' : 'b-live'}">${o.status === 'paused' ? 'Paused' : 'running'}</span><span class="txt one"><b>${esc(o.title)}</b> <span class="meta mono">${esc(homeDir(o.dir))}</span></span><span class="meta">Show it ›</span></a>`).join('')}</div></section>` : ''}
  <section>${status}
    ${more('q-rules', 'How the queue keeps it safe', `<div class="card pad md"><ul>
      <li><b>One at a time, in this order.</b> Each item runs in a new session in the repo folder, on top of the finished work of the items before it.</li>
      <li><b>Tickets wait for their tickets.</b> A ticket that is blocked only by other tickets of this queue is in the line after them and starts when they are done. If one of them stops, the tickets that wait for it do not start.</li>
      <li><b>One writer per folder.</b> An item starts only when no other session is working in that folder. A folder has one queue: features in their own worktrees run their queues at the same time.</li>
      <li><b>Clean start.</b> An item starts only when git has no uncommitted change.</li>
      <li><b>Checkpoint.</b> The log shows the commit before and after each item, so one item can be looked at or undone alone.</li>
      <li><b>Gate.</b> After an item the folder must be clean again and the repo's check must pass, or the queue pauses.</li>
      <li><b>Blocked is skipped.</b> If the agent finds the task needs something that is not built, it writes <code>blocked:</code> and the queue goes on. The task waits for you.</li>
      <li><b>Any other stop pauses the queue.</b> It never stops or deletes a session.</li>
      <li><b>No git, no chain.</b> Without git a run does one item only.</li>
      <li><b>Model and effort per item</b> (the box on each row). A <code>model:</code> or <code>effort:</code> sub-line under the task (in a ticket: <code>**Model:**</code>, <code>**Effort:**</code>) wins. Otherwise a cheap model reads the task once and picks. Hover the box to see why.</li></ul></div>`)}</section>
  <section>${head('In this order', inRun.length)}<div class="card">${inRun.map((i, n) => row(i, n + 1)).join('') || '<p class="empty">No item is ready.</p>'}</div></section>
  ${manual.length ? `<section>${head('Ready to start manually', manual.length)}<div class="card">${manual.map((i) => `<a class="row" href="#/f/${enc(i.featureKey)}?tab=work&ticket=${enc(i.doc)}"><b class="txt one">${esc(i.label)}</b>${runBadge(i.run)}<span class="meta">Open ticket ›</span></a>`).join('')}</div></section>` : ''}
  ${notReady.length ? `<section>${more('qw-' + q.scope, `Not ready ${count(notReady.length)}`, `<div class="card">${notReady.map((i) => row(i, '–')).join('')}</div>`)}</section>` : ''}
  ${run.log.length ? `<section>${head('Log', '')}<div class="card">${run.log.map((l) => `<div class="row"><span class="meta num">${when(l.ts)} ${clock(l.ts)}</span><span class="txt">${esc(l.text)}</span>${l.sessionId ? `<a class="btn small" href="#/s/${l.sessionId}">Session ›</a>` : ''}</div>`).join('')}</div></section>` : ''}`;
}

// ---- workflow rules (read-only) ---------------------------------------------

// Inside Workflow/, a link [[01 Places]] or [[README]] means the file next to it.
const ruleLinks = (text) => text.replace(/\[\[(\d\d [^\]|/]+|README)(\|[^\]]+)?\]\]/g, '[[Workflow/$1$2]]');

// Each repo's profile (Workflow P21), read by the workflow loader: the worktree and the queue's checks follow it.
function profilesSection(p) {
  if (!p) return '';
  const row = (r) => `<div class="row"><b>${esc(r.repo)}</b><span class="txt one mono">${esc(r.reading ? 'profile: reading…' : r.error || r.source || 'no profile: defaults')}</span>${r.warnings ? `<span class="meta">${r.warnings} warning${r.warnings > 1 ? 's' : ''}</span>` : ''}<span class="badge ${r.error ? 'b-failed' : r.source ? 'b-done' : 'b-todo'} fixed">${r.reading ? 'reading' : r.error ? 'failed' : r.source ? 'profile' : 'defaults'}</span></div>`;
  return `<section>${head('Repo profiles', p.repos.length, '<span class="meta">Read-only. A repo\'s own <code>docs/agents/delivery.toml</code>, else <code>&lt;repo&gt;.toml</code> in the profiles folder.</span>')}
    <p class="meta">"Make worktree", "New feature" and the queue's check after each item follow the profile. No profile: <code>worktreeSetup</code> in <code>config.local.json</code> and <code>checks</code> in <code>workflow.json</code>.${p.dir ? ` Profiles folder: <code>${esc(p.dir)}</code>.` : ''}</p>
    ${p.repos.length ? `<div class="card">${p.repos.map(row).join('')}</div>` : '<p class="meta">No git repo under the projects folder.</p>'}</section>`;
}

function rulesView(d) {
  const bad = d.entries.filter((e) => !e.points).length;
  const entry = (e) => `<div class="row"><span class="txt one">${esc(e.name)} <span class="meta mono">${esc(e.file)}</span></span><span class="badge ${e.points ? 'b-done' : 'b-failed'} fixed">${!e.found ? 'not found' : e.points ? 'points to Workflow' : 'no pointer'}</span></div>`;
  return `<section>${head('Workflow rules', d.files.length, '<span class="meta">Read-only. Change them in Obsidian; the tool never writes <code>Workflow/</code>.</span>')}
    <p class="meta">One source: <code>Workflow/</code> in the vault. ${d.ids} IDs (P, F, R, W, A, S, G). Each place below must point to it.</p>
    ${d.files.length ? '' : '<p class="empty" id="no-rules">No rules yet: the notes folder has no <code>Workflow/</code> folder. Run <code>npm run setup</code>.</p>'}
    <div class="card">${d.entries.map(entry).join('')}</div>
    ${bad ? `<p class="meta">${bad} place${bad > 1 ? 's' : ''} without a pointer: see <code>Workflow/07 Gaps.md</code>.</p>` : ''}</section>
  ${profilesSection(d.profiles)}
  ${d.files.map((f) => `<section>${head(esc(f.name), '')}<div class="card"><article class="md">${md(ruleLinks(f.text).replace(/^# .*\n/, ''))}</article></div></section>`).join('')}`;
}

// ---- plugins ------------------------------------------------------------------
// `#/plugins`: one line per plugin. `#/plugins/<name>`: the core draws the header, the reason and the runs; the body is the
// `render(data, ui)` of the plugin's own `page.js` (contract and data attributes: docs/plugins.md).

// The state word in its box: [class, word, reason, reason is red].
function pluginWord(p) {
  const last = p.lastRun;
  if (p.state === 'broken') return ['b-failed', 'broken', p.why ? `broken: ${p.why}` : 'broken', true];
  if (p.state === 'not-set-up') return ['b-blocked', 'not set up', `not set up: ${p.why}`, false];
  if (p.runningSince) return ['b-doing', 'running', '', false];
  if (!last) return ['b-blocked', 'never run', '', false];
  if (!last.ok) return ['b-failed', 'failed', `failed: ${last.why}`, true];
  return ['b-done', `✓ updated ${ago(last.end)}`, '', false];
}

// "next 09:00", "next try 09:35" during a retry, "next tomorrow 09:00"; '' when nothing is planned (not ok, or it runs now).
function pluginNext(p, cap = false) {
  if (!p.next) return '';
  const day = new Date(p.next).toDateString(), now = new Date(), morrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const when = day === now.toDateString() ? clock(p.next) : `${day === morrow.toDateString() ? 'tomorrow' : dayShort(p.next)} ${clock(p.next)}`;
  return `${cap ? 'Next' : 'next'} ${p.retryUntil ? 'try ' : ''}${when}`;
}

const unseenDot = '<span class="dot" title="Changed since you last opened it"></span>';

// "Turn on notifications": the browser asks only after a click. Shows "on" once it is given.
function notifyButton() {
  if (!('Notification' in window)) return '<span class="meta">This browser has no notifications.</span>';
  const p = Notification.permission;
  if (p === 'granted') return '<span class="badge b-done" title="A change of a plugin list shows a browser notification">notifications on</span>';
  if (p === 'denied') return '<span class="meta" title="Allow notifications for this site in the browser settings">notifications are blocked in the browser</span>';
  return '<button type="button" class="btn small" data-notify-on title="The browser asks you once">Turn on notifications</button>';
}

function pluginListView(d) {
  const row = (p) => {
    const [cls, word, why, bad] = pluginWord(p);
    const next = pluginNext(p);
    return `<a class="row click" href="#/plugins/${enc(p.name)}" title="${esc(why || p.title)}"><span class="badge ${cls}">${esc(word)}</span><span class="txt one">${esc(p.title)}</span>${p.sandbox === 'wasm' ? '<span class="meta">isolated</span>' : ''}${p.unseen ? unseenDot : ''}${next ? `<span class="meta">${esc(next)}</span>` : ''}${p.state === 'broken' ? '' : `<span class="meta">${p.open} to do</span>`}</a>${why ? `<div class="plugin-why${bad ? ' bad' : ''}">${esc(why)}</div>` : ''}`;
  };
  return `<section class="plugin-library"><div class="sec-head"><h1>Plugins</h1>${count(d.plugins.length)}<span class="spacer"></span>${notifyButton()}<a class="btn primary" href="#/manage-plugins">Manage plugins</a></div>${d.plugins.length ? `<div class="card">${d.plugins.map(row).join('')}</div>` : '<p class="card pad meta">No active plugins. Open Manage plugins to review a staged plugin or enable an installed one.</p>'}</section>`;
}

// ---- manage plugins on the board (install, enable, disable, remove; docs/plugins.md) -------------------------------
// Local, ephemeral UI state: which action waits for its second click (`confirm`, a key like "enable:demo"), the trust
// checkbox of a pending "enable" and whether an action is in flight. Never the server's own idea of what is installed:
// that always comes from `GET /api/plugin-manager` through the normal live reload.
const pm = { confirm: null, trustAck: false, busy: false };

function pmTrustLine(p) {
  const bits = p.sandbox === 'wasm'
    ? ['<b>Isolated WebAssembly</b>', p.capabilities.includes('note:read') ? 'reads and replaces its note' : 'replaces its note without reading it']
    : ['<b>Full access</b> to files, network and processes', `runs <code>${esc((p.command || []).join(' '))}</code>`];
  if (p.custom) bits.push('loads a custom page with the board\'s own rights');
  if (p.schedule) bits.push(`scheduled ${esc(p.schedule)} daily`);
  if (p.note) bits.push(`keeps <code>${esc(p.note)}</code>`);
  return bits.join(' · ');
}

function pmStagedRow(p) {
  const key = `install:${p.name}:${p.signature}`;
  const confirming = pm.confirm === key;
  const action = !p.ok ? ''
    : confirming
      ? `<button type="button" class="btn small" data-pm-do="install" data-pm-name="${esc(p.name)}" data-pm-sig="${esc(p.signature)}"${pm.busy ? ' disabled' : ''}>Really install (stays disabled)?</button><button type="button" class="btn small" data-pm-cancel>No</button>`
      : `<button type="button" class="btn small" data-pm-confirm="${esc(key)}">Install ›</button>`;
  return `<div class="row"><span class="badge ${p.ok ? 'b-blocked' : 'b-failed'}">${p.ok ? 'staged' : 'broken'}</span><span class="txt one">${esc(p.title)}</span><span class="meta">${esc(p.name)}</span></div>
    <div class="plugin-why${p.ok ? '' : ' bad'}">${p.ok ? pmTrustLine(p) : esc(p.errors.join('; '))}</div>
    <div class="bar">${action}</div>`;
}

function pmManagedRow(p) {
  const [cls, word] = p.running ? ['b-doing', 'running'] : p.collision ? ['b-failed', 'name taken'] : p.enabled ? ['b-done', 'enabled'] : ['b-blocked', 'disabled'];
  let action;
  if (p.collision) {
    action = '<span class="meta">A plugin not installed here already uses this name; remove it by hand first.</span>';
  } else if (p.enabled) {
    const key = `disable:${p.name}`;
    action = pm.confirm === key
      ? `<button type="button" class="btn small" data-pm-do="disable" data-pm-name="${esc(p.name)}"${pm.busy ? ' disabled' : ''}>Really disable?</button><button type="button" class="btn small" data-pm-cancel>No</button>`
      : `<button type="button" class="btn small" data-pm-confirm="${esc(key)}"${p.running ? ' disabled' : ''} title="${p.running ? 'Its run is going.' : ''}">Disable ›</button>`;
  } else {
    const enableKey = `enable:${p.name}:${p.sourceSignature}`, removeKey = `remove:${p.name}`;
    if (pm.confirm === enableKey) {
      action = `<label class="meta"><input type="checkbox" data-pm-trust${pm.trustAck ? ' checked' : ''}> ${p.sandbox === 'wasm' ? 'Allow the note access shown above' : p.custom ? 'Trust this command and its custom page with full access' : 'Trust this command with full access'}</label>
        <button type="button" class="btn small" data-pm-do="enable" data-pm-sig="${esc(p.sourceSignature)}" data-pm-name="${esc(p.name)}"${pm.busy || !pm.trustAck ? ' disabled' : ''}>Really enable?</button><button type="button" class="btn small" data-pm-cancel>No</button>`;
    } else if (pm.confirm === removeKey) {
      action = `<button type="button" class="btn small" data-pm-do="remove" data-pm-name="${esc(p.name)}"${pm.busy ? ' disabled' : ''}>Really remove?</button><button type="button" class="btn small" data-pm-cancel>No</button>`;
    } else {
      action = `<button type="button" class="btn small" data-pm-confirm="${esc(enableKey)}">Enable ›</button><button type="button" class="btn small" data-pm-confirm="${esc(removeKey)}">Remove ›</button>`;
    }
  }
  return `<div class="row"><span class="badge ${cls}">${word}</span><span class="txt one">${esc(p.title)}</span><span class="meta">${esc(p.name)}</span></div>
    <div class="plugin-why">${pmTrustLine(p)}</div>
    <div class="bar">${action}</div>`;
}

function pluginManagerView(d) {
  return `<section class="plugin-library">
    <a class="meta" href="#/plugins">‹ Plugins</a>
    <h1>Manage plugins</h1>
    <p class="meta">Put a candidate plugin folder in <code>plugin-staging/</code>, then preview and install it here. It stays disabled until you enable it.</p>
    <h2>Staged</h2>
    ${d.staged.length ? `<div class="card">${d.staged.map(pmStagedRow).join('')}</div>` : '<p class="empty">No candidate in the staging folder.</p>'}
    <h2>Installed</h2>
    ${d.managed.length ? `<div class="card">${d.managed.map(pmManagedRow).join('')}</div>` : '<p class="empty">No plugin installed here yet.</p>'}
    ${d.unmanaged.length ? `<h2>Installed by hand</h2><div class="card">${d.unmanaged.map((n) => `<div class="row"><span class="txt one">${esc(n)}</span><span class="meta">not managed here</span></div>`).join('')}</div>` : ''}
  </section>`;
}

async function pmAction(action, name, extra = {}) {
  pm.busy = true;
  paint(true);
  const verb = { install: 'installed', enable: 'enabled', disable: 'disabled', remove: 'removed' }[action];
  try {
    await post(`/api/plugin-${action}`, { name, confirm: true, ...extra });
    toast(`${name}: ${verb}`);
  } catch (e) { toast(e.message, true); }
  pm.busy = false;
  pm.confirm = null;
  pm.trustAck = false;
  current.text = null;
  await load(false);
}

const pluginMods = new Map(); // `${name}/${v}` → { loading } | { mod } | { error }
const redCard = (text) => `<div class="card pad red">${esc(text)}</div>`;

// The page module of a plugin, loaded once per version of its files; the page paints again when it is there.
function pluginModule(d) {
  const key = `${d.name}/${d.v}`;
  let m = pluginMods.get(key);
  if (m) return m;
  for (const k of pluginMods.keys()) if (k.startsWith(`${d.name}/`)) pluginMods.delete(k);
  m = { loading: true };
  pluginMods.set(key, m);
  const done = (r) => { pluginMods.set(key, r); if (current.pluginPage === d.name && current.data) paint(true); };
  import(`/plugin-files/${enc(d.name)}/${d.page.split('/').map(enc).join('/')}?v=${d.v}`)
    .then((mod) => done(typeof mod.render === 'function' ? { mod } : { error: 'the module has no render function' }), (e) => done({ error: e.message || String(e) }));
  return m;
}

// `builtin:view`, docs/plugins.md "Sandboxed plugins": the note's own text, shown as it is (escaped, not run), for a
// plugin whose sandbox allows no custom JS/CSS of its own. The host draws this, not a module the plugin shipped.
function pluginDeclarativeView(d) {
  if (!d.text.trim()) return '<p class="empty">No text yet. Press Run again.</p>';
  return `<div class="card pad"><pre class="plugin-view">${esc(d.text)}</pre></div>`;
}

function pluginBody(d) {
  if (d.state === 'broken') return '';
  if (d.page === 'builtin:tasks') return pluginTasks(d, { esc, plain, more });
  if (d.page === 'builtin:view') return pluginDeclarativeView(d);
  const m = pluginModule(d);
  if (m.loading) return '<p class="empty">Loading the page…</p>';
  if (m.error) return redCard(`The page of this plugin could not be loaded: ${m.error}`);
  try {
    const html = m.mod.render(d, pluginUi);
    if (typeof html !== 'string') throw new Error('render must return a string of HTML');
    return html;
  } catch (e) { return redCard(`The page of this plugin failed: ${e.message}`); }
}

const fmtWhen = (ts) => `${dayShort(ts)} ${clock(ts)}`;

const CAP_WORD = { filesystem: 'files', network: 'network', process: 'processes', 'note:read': 'reads its note', 'note:write': 'writes its note' };

// Read-only: what the plugin can touch, derived from its manifest (`capabilitiesOf` in src/plugins.mjs), never a
// consent control. The manager asks for consent before enabling a package. Shown only for `sandbox: "wasm"`: a legacy plugin's page looks exactly as it always has.
function pluginSandboxBadge(d) {
  if (d.sandbox !== 'wasm') return '';
  const caps = (d.capabilities || []).map((c) => CAP_WORD[c] || c).join(', ') || 'nothing beyond running';
  return `<span class="badge b-blocked" title="Sandboxed: a bounded, isolated run with no filesystem, network or process access of its own. Can touch: ${esc(caps)}.">isolated</span>`;
}

function pluginPageView(d) {
  const [cls, word, why] = pluginWord({ state: d.state, why: d.why, runningSince: d.runningSince, lastRun: d.runs[0] });
  const running = !!d.runningSince, nx = pluginNext(d, true);
  const runs = d.runs.length ? more('plugin-runs', `Last ${plural(d.runs.length, 'run')} ›`, `<div class="card">${d.runs.map((r) => `<div class="row"><span class="badge ${r.ok ? 'b-done' : 'b-failed'}">${r.ok ? '✓ good' : 'failed'}</span><span class="txt one">${esc(fmtWhen(r.start))} · ${esc(fmtDur(Date.parse(r.end) - Date.parse(r.start)))}${r.why ? ` · ${esc(r.why)}` : ''}</span><span class="meta">${esc(r.by)}${r.by === 'schedule' && r.tries > 1 ? ` · ${r.tries} tries` : ''}</span></div>`).join('')}</div>`) : '';
  const state = d.state === 'broken' ? redCard(why) : d.state === 'not-set-up' ? `<div class="card pad">${esc(why)}</div>`
    : d.runs[0] && !d.runs[0].ok ? redCard(`The last run failed: ${d.runs[0].why}`) : '';
  const info = d.state === 'ok' ? `<p class="meta">${d.lastGood ? `Last good run ${esc(ago(d.lastGood.end))}.` : 'No good run yet.'}${running ? ` Running since ${esc(clock(d.runningSince))}.` : ''}${nx ? ` ${esc(nx)}${d.retryUntil ? `, retries until ${esc(clock(d.retryUntil))}` : ''}.` : ''}</p>` : '';
  return `<section class="plugin-page">
    <div class="sec-head"><a class="btn small" href="#/plugins">‹ Plugins</a><h2>${esc(d.title)}</h2><span class="badge ${cls}">${esc(word)}</span>${pluginSandboxBadge(d)}<span class="spacer"></span>
      ${d.note ? '<button type="button" class="btn small" data-plugin-open title="Opens the note in Obsidian">Open note</button>' : ''}
      ${d.state === 'ok' ? `<button type="button" class="btn small" data-plugin-run${running ? ' disabled' : ''} title="Runs the plugin again and puts its new note in place">${running ? 'Running…' : 'Run again'}</button>` : ''}</div>
    ${state}${info}
    <div class="plugin-body" data-plugin-body>${pluginBody(d)}</div>
    ${runs}</section>`;
}

// After each paint of a plugin page: its css, and no mark button while the run writes the note (the core refuses it too).
function pluginAfterPaint(d) {
  if (d.unseen && !document.hidden) pluginSeen(d.name);
  let link = document.getElementById('plugin-css');
  if (!d.css) link?.remove();
  else {
    const href = `/plugin-files/${enc(d.name)}/page.css?v=${d.v}`;
    if (!link) { link = document.createElement('link'); link.id = 'plugin-css'; link.rel = 'stylesheet'; document.head.append(link); }
    if (link.getAttribute('href') !== href) link.setAttribute('href', href);
  }
  if (d.runningSince) for (const b of app.querySelectorAll('[data-plugin-mark]')) { b.disabled = true; b.title = `The ${d.title} run is writing this note.`; }
}

const pluginReload = () => { current.text = null; return load(false).catch(() => {}); };

// A mark button of the plugin's page: the `task` write on the raw line the page showed. A refusal shows as a toast; the page
// reads the note again either way.
async function pluginMark(line, to) {
  const d = current.data;
  if (!d || current.pluginPage !== d.name) return false;
  if (d.runningSince) { toast(`The ${d.title} run is writing this note. Try again when it ends.`, true); return false; }
  let ok = false;
  try {
    await post('/api/act', { action: 'task', file: d.note, line, to });
    toast('Saved to the note');
    ok = true;
  } catch (e) { toast(e.message, true); }
  await pluginReload();
  return ok;
}

async function pluginRun() {
  const d = current.data;
  if (!d || current.pluginPage !== d.name) return;
  try {
    await post('/api/plugin-run', { name: d.name });
    toast(`${d.title} started`);
  } catch (e) { toast(e.message, true); }
  await pluginReload();
}

function pluginOpen() {
  const d = current.data;
  if (!d?.note) return;
  const a = document.createElement('a');
  a.href = `obsidian://open?vault=${enc(d.vault)}&file=${enc(d.note.replace(/\.md$/, ''))}`;
  a.click();
}

const pluginUi = { esc, ago, mark: pluginMark, runAgain: pluginRun, openNote: pluginOpen };

// The change ids (`changedAt`) this tab knows, by plugin; null until the first read. A change that is already there at the first
// read gives no notification: only a later one does.
let pluginChanges = null;

function notifyChange(p) {
  const bits = [p.change?.added ? `${p.change.added} new` : '', p.change?.removed ? `${p.change.removed} gone` : ''].filter(Boolean);
  const n = new Notification(`${p.title}: the list changed`, { tag: p.name, body: bits.join(' · ') || 'The list changed' });
  n.onclick = () => { window.focus(); location.hash = `#/plugins/${enc(p.name)}`; n.close(); };
}

// The Plugins link is always available to install a first plugin. Its green dot stays while a plugin has an unseen change. A new
// `changedAt` since this tab last looked shows one browser notification (the `tag` is the plugin name, so tabs share it).
async function loadPluginsNav() {
  try {
    const res = await fetch('/api/plugins');
    const { plugins } = await res.json();
    if (!res.ok || !Array.isArray(plugins)) return;
    document.getElementById('plugins-dot').hidden = !plugins.some((p) => p.unseen);
    const known = pluginChanges || new Map();
    for (const p of plugins) {
      if (pluginChanges && p.changedAt && known.has(p.name) && known.get(p.name) !== p.changedAt && 'Notification' in window && Notification.permission === 'granted') {
        try { notifyChange(p); } catch { /* the browser refused this one */ }
      }
      known.set(p.name, p.changedAt);
    }
    pluginChanges = known;
  } catch { /* the next push tries again */ }
}

// A plugin page that is open marks its change as seen: once when it opens, and again when a run changes it while it is open.
const seenBusy = new Set();
async function pluginSeen(name) {
  if (seenBusy.has(name)) return;
  seenBusy.add(name);
  try { await post('/api/plugin-seen', { name }); } catch { /* the next paint tries again */ }
  seenBusy.delete(name);
  loadPluginsNav();
}

// ---- routing, refresh, events ------------------------------------------------

let current = { url: null, text: null, data: null, render: null, live: false, tab: 'overview', workView: 'open', planDoc: null, jump: null, stageOpen: null, chip: 'all', answering: null, addingDecision: false, addingTask: false, addingRound: false, editing: null, start: null };

function parseRoute() {
  const [pathPart, query = ''] = (location.hash.slice(1) || '/').split('?');
  const params = new URLSearchParams(query);
  const tab = params.get('tab') || 'overview';
  if (pathPart.startsWith('/f/')) return { nav: 'board', url: `/api/feature?key=${enc(decodeURIComponent(pathPart.slice(3)))}`, render: featureView, live: false, tab, ticket: params.get('ticket'), comment: params.get('comment') };
  if (pathPart.startsWith('/s/')) return { nav: 'sessions', url: `/api/session?id=${enc(pathPart.slice(3))}`, render: sessionView, live: true };
  if (pathPart === '/sessions') return { nav: 'sessions', url: '/api/sessions', render: sessionsView, live: true };
  const scope = params.get('scope');
  if (pathPart === '/queue' && scope && scope !== 'all') return { nav: 'queue', url: `/api/queue?scope=${enc(scope)}`, render: queueView, live: true };
  if (pathPart === '/plugins') return { nav: 'plugins', url: '/api/plugins', render: pluginListView, live: true };
  if (pathPart === '/manage-plugins') return { nav: 'plugins', url: '/api/plugin-manager', render: pluginManagerView, live: true };
  if (pathPart.startsWith('/plugins/')) { let name = pathPart.slice(9); try { name = decodeURIComponent(name); } catch { /* a bad %-escape: the server says not found */ } return { nav: 'plugins', url: `/api/plugin?name=${enc(name)}`, render: pluginPageView, live: true, pluginPage: name }; }
  if (pathPart === '/rules') return { nav: 'rules', url: '/api/rules', render: rulesView, live: false };
  if (pathPart === '/board-tasks') return { nav: 'tasks', url: '/api/board-tasks', render: boardTasksView, live: true };
  if (pathPart === '/tasks' || pathPart === '/queue') return { nav: 'queue', url: '/api/tasks', render: tasksView, live: true };
  return { nav: 'board', url: '/api/board', render: boardView, live: true };
}

function applyFilter() {
  const q = (document.getElementById('filter')?.value || '').toLowerCase();
  const only = document.getElementById('only-unlinked')?.checked;
  const empties = document.getElementById('show-empty')?.checked;
  for (const el of app.querySelectorAll('[data-text]')) {
    const chip = current.chip !== 'all' && el.dataset[current.chip] === '0';
    el.hidden = (q && !el.dataset.text.includes(q)) || (only && el.dataset.linked === '1') || (el.dataset.empty === '1' && !empties) || chip;
  }
  // Search temporarily opens matching Board groups. Preserve their state across
  // refreshes and restore it when the search is cleared.
  for (const [k, wasOpen] of searchOpened) {
    const group = [...app.querySelectorAll('details[data-k]')].find((d) => d.dataset.k === k);
    if (group) group.open = wasOpen;
  }
  if (!q || current.render !== boardView) searchOpened.clear();
  else for (const group of app.querySelectorAll('details[data-k]')) {
    if (!group.querySelector('[data-text]:not([hidden])')) continue;
    const k = group.dataset.k;
    if (!searchOpened.has(k)) searchOpened.set(k, opened.has(k));
    group.open = true;
  }
  const empty = document.getElementById('no-matches');
  if (empty) empty.hidden = !app.querySelectorAll('[data-text]').length || !!app.querySelectorAll('[data-text]:not([hidden])').length;
  // A group with no visible row is noise.
  for (const w of app.querySelectorAll('[data-wrap]')) {
    const rows = [...w.querySelectorAll('[data-text]')];
    w.hidden = rows.length > 0 && rows.every((r) => r.hidden);
  }
}

function paint(keepScroll) {
  const keep = { q: document.getElementById('filter')?.value, only: document.getElementById('only-unlinked')?.checked, empties: document.getElementById('show-empty')?.checked, focus: document.activeElement?.id === 'filter' };
  const y = window.scrollY;
  app.innerHTML = current.data ? current.render(current.data) : '<p class="empty">Not found. It may have been moved or deleted.</p>';
  if (keepScroll) {
    const f = document.getElementById('filter');
    if (f && keep.q) { f.value = keep.q; if (keep.focus) f.focus(); }
    if (keep.only) document.getElementById('only-unlinked').checked = true;
    if (keep.empties) document.getElementById('show-empty').checked = true;
  }
  applyFilter();
  // Keep the active step and tab visible inside their own horizontal strips.
  for (const active of app.querySelectorAll('.stages .current, .tabs .on')) {
    const strip = active.parentElement;
    if (strip.scrollWidth > strip.clientWidth) {
      strip.scrollLeft = active.getBoundingClientRect().left - strip.getBoundingClientRect().left - (strip.clientWidth - active.offsetWidth) / 2;
    }
  }
  if (current.pluginPage && current.data) pluginAfterPaint(current.data);
  else document.getElementById('plugin-css')?.remove();
  window.scrollTo(0, keepScroll ? y : 0);
  // After a click on a summary line: once the plan file is on the page, show that line's section.
  if (current.jump != null && app.querySelector('article.md')) { jumpTo(current.jump); current.jump = null; }
  // The browser tab and history show which feature or session this is.
  const name = current.data?.title && current.render !== queueView ? plain(current.data.title) : '';
  document.title = name && name !== 'Lynceus' ? `${name} · Lynceus` : 'Lynceus';
}

function setTab(tab) {
  current.tab = tab;
  current.stageOpen = null;
  history.replaceState(null, '', `${location.hash.split('?')[0]}${tab === 'overview' ? '' : '?tab=' + tab}`);
  paint(true);
  if (current.jump == null) document.querySelector('.tabs')?.scrollIntoView({ block: 'nearest' });
}

const secKey = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Scroll the plan reader to a section. A section that is not found shows the top of the file.
function jumpTo(heading) {
  const art = app.querySelector('article.md');
  const want = secKey(heading);
  const el = (want && [...art.querySelectorAll('h1, h2, h3, h4')].find((h) => secKey(h.textContent) === want)) || art;
  el.scrollIntoView({ block: 'start' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1800);
}

// A summary line or a plan box: the Plan tab, at that section of the summary's file.
function goSection(heading) {
  current.planDoc = current.data.summary.doc;
  current.jump = heading;
  if (current.tab === 'plan') paint(true); else setTab('plan');
}

async function load(fresh) {
  const checksAsOf = new Date().toISOString();
  const r = parseRoute();
  if (fresh) {
    docCache.clear();
    if (!r.pluginPage) document.getElementById('plugin-css')?.remove();
    current = { ...current, ...r, pluginPage: r.pluginPage || null, text: null, data: null, tab: r.tab || 'overview', stageOpen: current.openWorktree ? '_worktree' : null, openWorktree: false, planDoc: null, jump: null, workView: 'open', answering: null, addingDecision: false, addingTask: false, addingFeature: false, addingRound: false, editing: null, taskPanel: null };
    for (const a of document.querySelectorAll('[data-nav]')) {
      const selected = a.dataset.nav === r.nav;
      a.classList.toggle('on', selected);
      if (selected) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
  }
  const route = current;
  const res = await fetch(r.url);
  const text = await res.text();
  if (route !== current || r.url !== current.url) return;
  if (!res.ok && res.status !== 404) throw new Error('Request failed (' + res.status + ')'); // the route changed while loading
  showStatus();
  if (text === current.text) return;
  current.text = text;
  current.checksAsOf = checksAsOf;
  current.data = res.ok ? JSON.parse(text) : null;
  paint(!fresh);
  markPanelStale();
  if (fresh && r.pluginPage && current.data && !document.hidden) pluginSeen(r.pluginPage);
  if (fresh && r.ticket && current.data?.tickets?.some((t) => t.rel === r.ticket)) await openDoc(r.ticket);
  if (fresh && r.comment) openComment(r.comment);
}

let drawerOpener;
function dismissDrawer() {
  if (drawer.hidden) return;
  drawer.hidden = true;
  if (drawerOpener?.isConnected) drawerOpener.focus({ preventScroll: true });
  drawerOpener = null;
}

function showDrawer(title, metaHtml, bodyHtml) {
  const opening = drawer.hidden;
  if (opening) drawerOpener = document.activeElement;
  current.taskPanel = null;
  aiReset();
  document.getElementById('drawer-title').textContent = title;
  document.getElementById('drawer-meta').innerHTML = metaHtml;
  document.getElementById('drawer-body').innerHTML = bodyHtml;
  drawer.hidden = false;
  if (opening) document.getElementById('drawer-close').focus({ preventScroll: true });
  document.getElementById('drawer-body').scrollTop = 0;
}

async function openDoc(rel) {
  const res = await fetch(`/api/doc?path=${enc(rel)}`);
  const doc = res.ok ? await res.json() : null;
  const text = doc?.text || '';
  const lines = (rel.startsWith('Workflow/') ? ruleLinks(text) : text).split('\n');
  const h1 = lines.findIndex((l) => l.startsWith('# '));
  const title = h1 >= 0 ? plain(lines[h1].slice(2)) : rel.split('/').pop();
  if (h1 >= 0) lines.splice(h1, 1);
  // Status and blockers first: they are what a ticket is opened for.
  const top = lines.filter((l) => /^\*\*(Status|Blocked by):\*\*/.test(l));
  const rest = lines.filter((l) => !top.includes(l));
  const ticket = current.data?.tickets?.find((t) => t.rel === rel);
  const tOpen = ticket && !CLOSED.includes(ticket.state) && ticket.state !== 'review';
  const actions = ticket ? `<div class="card pad" style="margin-bottom:16px"><div class="bar"><span class="label" style="margin:0">Set status</span>
      ${[['ready-for-agent', 'Ready for agent'], ['needs-human', 'Needs me'], ['done', 'Done']].map(([v, l]) => `<button type="button" class="btn small" data-act="status" data-rel="${esc(rel)}" data-value="${v}">${l}</button>`).join('')}
      <span class="spacer"></span>${!offered(current.data, 'start_item', (s) => s.id === rel) ? '' : `<button type="button" class="btn small primary" data-start="ticket" data-rel="${esc(rel)}">▶ Start ${ticket.research?.phase === 'research' ? 'research' : 'session'}</button>`}</div></div>
      ${researchCard(ticket.research, { file: rel, line: '', panel: `doc:${rel}`, open: tOpen })}` : '';
  showDrawer(title,
    `${ticket ? badge(ticket.state) : ''}${doc ? `<a class="btn small" href="obsidian://open?vault=${enc(doc.vault)}&file=${enc(rel.replace(/\.md$/, ''))}">Open in Obsidian</a>` : ''}<span>${esc(rel)}</span>`,
    doc ? actions + (ticket ? agentLine(current.data.running[`${ticket.num} ${ticket.title}`]) : '') + md([...top.map((l) => l + '\n'), ...rest].join('\n')) : '<p class="empty">This file is not in the vault.</p>');
}

// A task is one line in a note: show its fields, and a way to the note.
function openTask(i) {
  const t = current.data?.tasks?.[i];
  if (!t) return;
  const run = current.data.queue?.find((q) => q.id === `${t.file}#${t.label}`)?.run;
  const rows = [['Owner', t.owner === 'me' ? 'You' : t.owner === 'ai' ? 'Agent' : ''], ['Ticket', t.key], ['Context', t.ctx], ['Done on', t.doneDate], ...t.sub.filter((s) => !RESEARCH_KEYS.test(s.key)).map((s) => [s.key[0].toUpperCase() + s.key.slice(1), s.value]),
    ['Runs on', t.state !== 'done' && run && `${run.model}, effort ${run.effort} — ${run.how}`], ['Section', t.section]].filter((r) => r[1]);
  showDrawer(plain(t.label),
    `${badge(t.state)}<a href="#" class="btn small" data-doc="${esc(t.file)}">Open the note</a><span>${esc(t.file)}</span>`,
    `<div class="card pad" style="margin-bottom:16px"><div class="bar"><span class="label" style="margin:0">Mark as</span>
      ${[['done', 'Done'], ['doing', 'In progress'], ['todo', 'To do'], ['cancelled', 'Cancelled']].filter(([v]) => v !== t.state).map(([v, l]) => `<button type="button" class="btn small" data-act="task" data-i="${i}" data-to="${v}">${l}</button>`).join('')}
      ${t.state === 'done' ? '' : current.confirmDelete === i ? `<button type="button" class="btn small" style="border-color:var(--red);color:var(--red)" data-act="deleteTask" data-i="${i}">Yes, delete the line</button><button type="button" class="btn small" data-del="">No</button>` : `<button type="button" class="btn small" data-del="${i}" title="Removes the task line and its sub-lines from the note">Delete…</button>`}
      <span class="spacer"></span>${offered(current.data, 'start_item', (s) => s.task === i) ? `<button type="button" class="btn small primary" data-start="task" data-i="${i}">▶ Start ${t.research?.phase === 'research' ? 'research' : 'session'}</button>` : ''}</div></div>
    ${researchCard(t.research, { file: t.file, line: t.line, panel: `task:${i}`, open: t.owner === 'ai' && !CLOSED.includes(t.state) })}
    ${agentLine(current.data.running[t.label])}
    <dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${inline(v)}</dd>`).join('')}</dl>`);
}

// The session of a comment: one started for it alone, else the round session that fixes its round.
const commentSession = (f, n, c) => f.sessionList.find((x) => x.item === c.label) || f.sessionList.find((x) => x.round === n);

// A review comment in full: the rows of the Review tab cut the text to one line.
function openComment(ref) {
  const f = current.data;
  const [n, i] = ref.split(':').map(Number);
  const rd = f.review.rounds.find((r) => r.n === n), c = rd?.comments[i];
  if (!c) return;
  const ses = commentSession(f, n, c);
  const act = (to, label) => `<button type="button" class="btn small" data-setcomment="${to}" data-file="${esc(rd.rel)}" data-line="${esc(c.line)}">${label}</button>`;
  showDrawer(`Round ${n}, comment ${i + 1}`,
    `${badge(c.state)}<a href="#" class="btn small" data-doc="${esc(rd.rel)}">Open the round note</a>${ses ? `<a class="btn small" href="#/s/${ses.id}">Its fix session ›</a>` : ''}`,
    `<div class="card pad" style="margin-bottom:16px"><div class="bar"><span class="label" style="margin:0">Mark as</span>
      ${c.state !== 'done' ? act('done', 'Fixed') : ''}${c.state !== 'todo' ? act('todo', 'Open again') : ''}${c.state !== 'cancelled' ? act('cancelled', 'Dropped') : ''}</div></div>
    ${researchCard(c.research, { file: rd.rel, line: c.line, panel: `comment:${ref}`, open: c.state === 'todo' })}
    ${c.state === 'done' || c.state === 'cancelled' ? '' : agentLine(f.running[c.label])}
    <div class="label">Comment</div><div class="md" style="margin-bottom:16px"><p>${inline(c.label)}</p></div>
    ${c.result ? `<div class="label">What the fix did</div><div class="md" style="margin-bottom:16px"><p>${inline(c.result)}</p></div>` : ''}
    ${c.blockedWhy ? `<div class="label">${c.state === 'cancelled' ? 'Was blocked' : 'Blocked'}</div><div class="md"><p>${inline(c.blockedWhy)}</p></div>` : ''}`);
}

// Research before building, in a task, ticket or comment panel: the mark, what the research found,
// and its questions, each with my answer or a box to write it. `line` = the raw task line ('' for a ticket);
// `panel` says which panel to open again after a save.
const RESEARCH_KEYS = /^(research|findings?|question|answer)$/;
function researchCard(r, { file, line, panel, open }) {
  const attrs = `data-file="${esc(file)}" data-line="${esc(line)}" data-panel="${esc(panel)}"`;
  if (!r) {
    return open ? `<div class="bar" style="margin-bottom:14px"><button type="button" class="btn small" data-research="first" ${attrs} title="Writes ${line ? 'the sub-line research: first under the item' : 'the line **Research:** first into the ticket'}">Research first</button>
      <span class="meta">A research session reads the code and the notes and asks you questions. The build starts after you answer.</span></div>` : '';
  }
  if (r.phase === 'research') {
    return `<div class="card pad blue" style="margin-bottom:14px"><div class="bar">${researchPill('research')}<span>A research session runs first. It writes what it found and its questions here, and builds nothing.</span>
      <span class="spacer"></span>${open ? `<button type="button" class="btn small" data-research="none" ${attrs}>Remove the mark</button>` : ''}</div></div>`;
  }
  const head = r.phase === 'answers'
    ? `${researchPill('answers')}<span>${plural(r.open, 'question')} open. No queue takes this item until you answer ${r.open === 1 ? 'it' : 'all of them'}.</span>`
    : `${researchPill('build')}<span>${r.questions.length ? 'Every question has an answer.' : 'The research asked no question.'} The build session gets ${r.questions.length ? 'the findings and your answers' : 'the findings'} in its prompt.</span>`;
  const q = (x, k) => `<div style="margin-top:12px"><div><b>${inline(x.text)}</b></div>${x.answer ? `<div class="meta">Your answer: ${inline(x.answer)}</div>`
    : open ? `<textarea id="ra-${k}" rows="2" style="width:100%" placeholder="Your answer"></textarea><div class="bar" style="margin-top:6px"><button type="button" class="btn small primary" data-ranswer="${k}" data-q="${esc(x.text)}" ${attrs}>Save answer</button></div>`
      : '<div class="meta">Not answered.</div>'}</div>`;
  return `<div class="card pad${r.phase === 'answers' ? ' amber' : ''}" style="margin-bottom:14px"><div class="bar">${head}</div>
    ${r.findings.length ? `<div class="label" style="margin-top:12px">What the research found</div><div class="md"><ul>${r.findings.map((x) => `<li>${inline(x)}</li>`).join('')}</ul></div>` : ''}
    ${r.questions.length ? `<div class="label" style="margin-top:12px">Its questions</div>${r.questions.map(q).join('')}` : ''}</div>`;
}

// Open a panel again from its `data-panel` name, with fresh data.
function reopenPanel(panel) {
  const [kind, ...rest] = panel.split(':');
  if (kind === 'task') openTask(+rest[0]);
  else if (kind === 'btask') {
    const [file, line] = rest.join(':').split('|').map(decodeURIComponent);
    const row = findTaskRow(current.data, file, line);
    if (row) openBoardTask(row); else drawer.hidden = true;
  }
  else if (kind === 'comment') openComment(rest.join(':'));
  else if (kind === 'doc') { docCache.clear(); openDoc(rest.join(':')); }
}

// In a ticket or task panel: the agent on this item, or a plain "nobody works on it".
function agentLine(run) {
  if (!run) return '<p class="meta" style="margin:0 0 14px">No agent is open on this item. Nobody is working on it now.</p>';
  return `<div class="bar" style="margin-bottom:14px">${agentPill(run.agent)}<span class="meta">started ${ago(run.since)}</span>${run.agent === 'working' ? stepSpan(run.doing, run.id, 'inline') : ''}<a class="btn small" href="#/s/${run.id}">Open its session ›</a>${run.agent === 'waiting' ? `<button type="button" class="btn small primary" data-answer="${esc(run.id)}">Answer the agent ›</button>` : ''}${herdrButton(run.id)}</div>`;
}

// ---- answer a waiting agent --------------------------------------------------
// A dialog (the side panel) with the screen of a background session that waits for you, the
// choices on it as buttons, and a box for free text. The keys go to the session through the tool.

const answer = { id: null, data: null, busy: false, error: '', sent: false };

function answerPaint() {
  const { data, busy, error, sent } = answer;
  if (isCodex(answer.id)) {
    const field = (q) => {
      const options = (q.options || []).map((o) => `<option value="${esc(o.label)}">${esc(o.label)}</option>`).join('');
      return `<label class="form">${esc(q.question)}${options && !q.isOther
        ? `<select data-codex-question="${esc(q.id)}"><option value="">Choose an answer</option>${options}</select>`
        : `<input data-codex-question="${esc(q.id)}" type="${q.isSecret ? 'password' : 'text'}" autocomplete="off" list="opts-${esc(q.id)}"><datalist id="opts-${esc(q.id)}">${options}</datalist>`}</label>`;
    };
    document.getElementById('drawer-body').innerHTML = `${error ? `<p class="card pad red">${esc(error)}</p>` : ''}<p class="prompt">${esc(data.prompt || 'No request is waiting.')}</p>
      ${(data.questions || []).map(field).join('')}<div class="bar">${(data.decisions || []).map((d) => `<button class="btn" data-codex-decision="${esc(d)}" ${busy ? 'disabled' : ''}>${esc(d)}</button>`).join('')}
      ${data.kind === 'input' ? `<button class="btn primary" data-codex-decision="" ${busy ? 'disabled' : ''}>Send answers</button>` : ''}<button class="btn" data-answer-refresh="1">Refresh</button></div>`;
    return;
  }
  const waits = data.agent === 'waiting';
  const typeChoice = data.choices.find((c) => /^type something/i.test(c.label));
  const dis = busy ? ' disabled' : '';
  const choiceBtns = data.choices.map((c) => `<button type="button" class="btn" data-press="${c.key}"${dis}><b>${c.key}</b> ${esc(c.label.slice(0, 48))}</button>`).join('');
  const outcome = sent && !waits
    ? `<div class="card pad ${data.agent === 'working' ? 'blue' : ''}" style="margin-bottom:12px"><div class="label">Sent</div>${data.agent === 'working' ? 'The agent works again.' : data.agent ? 'The agent finished its turn.' : 'The session ended.'}</div>`
    : sent ? '<div class="card pad amber" style="margin-bottom:12px"><div class="label">Sent</div>The agent still waits: it asks something new.</div>' : '';
  document.getElementById('drawer-body').innerHTML = `${outcome}
    ${error ? `<div class="card pad red" style="margin-bottom:12px"><div class="label">Not sent</div>${esc(error)}</div>` : ''}
    <div class="label">What the session shows now</div>
    <pre class="screen">${esc(data.screen)}</pre>
    ${waits ? `<div class="label" style="margin-top:14px">Your answer</div>
      <div class="bar">${choiceBtns}<button type="button" class="btn" data-press="enter"${dis} title="Press Enter in the session: takes the choice that is marked ❯">Enter</button><button type="button" class="btn" data-press="esc"${dis} title="Press Esc in the session: cancels the question or the permission">Esc</button></div>
      ${data.canType ? `<div class="bar" style="margin-top:10px"><input id="answer-text" class="grow" type="text" placeholder="${typeChoice ? 'Type your own answer' : 'Type a reply'}" autocomplete="off"${dis}><button type="button" class="btn primary" data-send-text="${typeChoice ? typeChoice.key : ''}"${dis}>Send</button></div>` : ''}` : ''}
    <div class="bar" style="margin-top:14px"><button type="button" class="btn small" data-answer-refresh="1"${dis}>${busy ? 'Sending… (a few seconds)' : 'Refresh the screen'}</button><span class="meta">Keys go to the session as if you typed them in <code>claude attach</code>.</span></div>`;
}

async function openAnswer(id) {
  Object.assign(answer, { id, data: null, busy: false, error: '', sent: false });
  showDrawer('Answer the agent', '', '<p class="meta">Reading the screen of the session…</p>');
  await answerLoad();
}

async function answerLoad() {
  try {
    const res = await fetch(`/api/screen?id=${enc(answer.id)}`);
    const out = await res.json();
    if (!res.ok) throw new Error(out.error);
    answer.data = out;
    answer.error = '';
  } catch (e) {
    if (!answer.data) { document.getElementById('drawer-body').innerHTML = `<div class="card pad red"><div class="label">No screen</div>${esc(e.message)}</div>`; return; }
    answer.error = e.message;
  }
  answerPaint();
}

async function codexAnswer(decision) {
  if (answer.busy) return;
  const { id, turnId, requestId, token } = answer.data;
  const answers = Object.fromEntries([...document.querySelectorAll('[data-codex-question]')].map((el) => [el.dataset.codexQuestion, el.value]));
  answer.busy = true;
  try {
    await post('/api/reply', { id, turnId, requestId, token, answers, decision });
    if (answer.id === id) { drawer.hidden = true; toast('Answer sent'); current.text = null; await load(false); }
  } catch (e) { toast(e.message, true); } finally { answer.busy = false; }
}

async function answerSend(keys, text) {
  if (answer.busy) return;
  answer.busy = true;
  answerPaint();
  try {
    answer.data = await post('/api/reply', { id: answer.id, keys, text, screen: answer.data.screen });
    answer.error = '';
    answer.sent = true;
    current.text = null;
    load(false).catch(() => {});
    toast(answer.data.agent === 'waiting' ? 'Sent' : 'Sent. The agent goes on.');
  } catch (e) {
    answer.error = e.message;
  }
  answer.busy = false;
  answerPaint();
}

// ---- "What is it doing?" -----------------------------------------------------
// A button next to a working agent. Claude reads the session log and gives 2 to 3 lines (about 15 s).
// The answer stays in `what` and is drawn again after every reload, in the page and in a panel.

const what = {};
function whatInner(id) {
  const w = what[id] || {};
  if (w.busy) return '<span class="meta">Claude reads the log. It takes about 15 seconds…</span>';
  const btn = `<button type="button" class="btn small" data-what="${esc(id)}" title="Claude reads the session log and tells in 2 to 3 lines what the agent did and what it does now">${w.lines ? 'Ask again' : 'What is it doing?'}</button>`;
  return `${w.error ? `<div class="meta" style="color:var(--red);margin-bottom:6px">${esc(w.error)}</div>` : ''}${w.lines ? `<div class="what-lines">${w.lines.map((l) => `<div>${esc(l)}</div>`).join('')}<div class="meta">as of ${clock(w.builtAt)}</div></div>` : ''}${btn}`;
}
const whatBlock = (id) => `<div class="what" data-what-box="${esc(id)}">${whatInner(id)}</div>`;
function whatPaint(id) { for (const el of document.querySelectorAll('[data-what-box]')) if (el.dataset.whatBox === id) el.innerHTML = whatInner(id); }
async function whatAsk(id) {
  if (what[id]?.busy) return;
  what[id] = { ...what[id], busy: true, error: '' };
  whatPaint(id);
  try {
    const out = await post('/api/doing', { id });
    what[id] = { lines: out.lines, builtAt: out.builtAt };
  } catch (e) {
    what[id] = { ...what[id], busy: false, error: e.message };
  }
  whatPaint(id);
}

// ---- agents of a feature -----------------------------------------------------
// The list behind "N agents working" / "N agents wait for you": name, item, since when, and why
// (the last message). Open session, Open in Herdr, Stop. A session that waits in Claude's list but
// whose item is done in the notes is shown apart and is not counted.

const agents = { key: null, state: null, data: null, error: '', confirm: null, busy: false };

function agentRow(r) {
  const waits = r.state === 'waiting', done = r.state === 'finished';
  const why = r.state === 'working' ? '' : r.message || 'No message in the log.';
  const stopBtn = isCodex(r.id) && !r.canStop ? '' : !isCodex(r.id) && r.kind && r.kind !== 'background' ? '<span class="meta" title="This session is open in a terminal. Close it there.">in a terminal</span>'
    : agents.confirm === r.id ? `<button type="button" class="btn small" data-agent-stop="${esc(r.id)}" ${agents.busy ? 'disabled' : ''} title="Ends the session. Its log is kept.">Really stop?</button><button type="button" class="btn small" data-agent-cancel="1">No</button>`
      : `<button type="button" class="btn small" data-agent-ask="${esc(r.id)}" title="Ends the session. Its log is kept.">Stop</button>`;
  return `<div class="card pad ${waits ? 'amber' : ''}" style="margin-bottom:10px">
    <div class="bar" style="margin-bottom:6px"><b class="one">${esc(plain(r.name))}</b>${done ? '<span class="badge b-done" title="Claude lists it as waiting, but its item is done in the notes">✓ item done</span>' : ''}<span class="spacer"></span><span class="meta num" title="${esc(r.since || '')}">${r.state === 'working' ? 'started' : 'since'} ${when(r.since)} · ${ago(r.since)}</span></div>
    <div class="meta" style="margin-bottom:6px">${r.item ? `Item: ${esc(plain(r.item))}` : 'Not started from a task of this tool.'}</div>
    <div class="label">${r.state === 'working' ? 'Now' : done ? 'Last message (the item is done)' : 'Why it waits: its last message'}</div>
    <div style="margin-bottom:10px">${r.state === 'working' ? (stepSpan(r.doing, r.id, 'inline') || 'No tool call yet.') : esc(why)}</div>
    ${r.state === 'working' ? whatBlock(r.id) : ''}
    <div class="bar"><a class="btn small primary" href="#/s/${esc(r.id)}">Open session ›</a>${herdrButton(r.id)}${r.canReply ? `<button class="btn small" data-answer="${esc(r.id)}">Answer the agent</button>` : ''}${stopBtn}</div>
  </div>`;
}

function agentsPaint() {
  const { data, error } = agents;
  const body = document.getElementById('drawer-body');
  if (!data) { body.innerHTML = error ? `<div class="card pad red"><div class="label">No list</div>${esc(error)}</div>` : '<p class="meta">Reading the sessions…</p>'; return; }
  const open = data.rows.filter((r) => r.state !== 'finished'), done = data.rows.filter((r) => r.state === 'finished');
  const empty = data.state === 'working' ? 'No agent is working on this feature now.' : 'No agent waits for you now.';
  body.innerHTML = `${error ? `<div class="card pad red" style="margin-bottom:12px"><div class="label">Not done</div>${esc(error)}</div>` : ''}
    ${open.length ? open.map(agentRow).join('') : `<p class="meta">${empty}</p>`}
    ${done.length ? `<div class="label" style="margin-top:16px">Not counted: the item is done in the notes (${done.length})</div>${done.map(agentRow).join('')}` : ''}`;
}

async function agentsLoad() {
  try {
    const res = await fetch(`/api/agents?key=${enc(agents.key)}&state=${agents.state}`);
    const out = await res.json();
    if (!res.ok) throw new Error(out.error);
    agents.data = out;
  } catch (e) { agents.error = e.message; }
  agentsPaint();
}

async function openAgents(key, state) {
  Object.assign(agents, { key, state, data: null, error: '', confirm: null, busy: false });
  const f = current.data?.key === key ? current.data : current.data?.features?.find((x) => x.key === key);
  showDrawer(state === 'working' ? 'Agents working' : 'Agents that wait for you', f ? `<span class="meta">${esc(f.title)}</span>` : '', '');
  agentsPaint();
  await agentsLoad();
}

async function agentStop(id) {
  agents.busy = true;
  agentsPaint();
  try {
    await post('/api/stop', { id, turnId: agents.confirmTurn });
    agents.error = '';
    toast('Session stopped');
    current.text = null;
    load(false).catch(() => {});
  } catch (e) { agents.error = e.message; }
  agents.busy = false;
  agents.confirm = null;
  await agentsLoad();
}

// ---- actions -----------------------------------------------------------------

function toast(text, bad) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.className = bad ? 'bad' : '';
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, bad ? 6000 : 2500);
}

async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || 'It did not work.');
  return out;
}

// Each button writes one small change into a note, then the page reloads from the notes.
async function doAct(el) {
  const f = current.data, d = el.dataset;
  const val = (id) => document.getElementById(id)?.value || '';
  const body = {
    task: () => ({ file: f.tasks[+d.i].file, line: f.tasks[+d.i].line, to: d.to }),
    deleteTask: () => ({ file: f.tasks[+d.i].file, line: f.tasks[+d.i].line }),
    close: () => ({ file: f.home, tasks: d.how, items: d.how === 'keep' ? [] : openWork(f).tasks, tickets: d.how === 'keep' ? [] : openWork(f).tickets }),
    status: () => ({ file: d.rel, status: d.value, expect: f.tickets.find((t) => t.rel === d.rel)?.status ?? '' }),
    key: () => ({ file: f.home, key: d.key, value: d.value ?? val('edit-text') }),
    answer: () => ({ file: f.questions[+d.q].file, line: f.questions[+d.q].line, answer: val('answer-text') }),
    decision: () => ({ file: f.home, text: val('dec-text'), why: val('dec-why') }),
    // This form always adds [DEV]; a key the person typed in front of the words is used instead: the rule of `KEY` in
    // src/markers.mjs, so `[DEV]foo` stays a word.
    addTask: () => { const k = val('task-text').trim().match(new RegExp(`^\\[(DEV|FIX|${settings.ticketKey})\\](?=\\s|$)\\s*([^]*)$`, 'u')); return { file: f.home, text: k ? k[2] : val('task-text'), key: k ? k[1] : 'DEV', owner: val('task-owner'), doneWhen: val('task-done'), repo: f.repo }; },
  }[d.act]();
  if (d.act === 'key' && d.key === 'Rechecked') {
    const details = prompt('Only after rerunning all failed checks successfully. What passed? This records the result without running tests.');
    if (!details?.trim()) return;
    body.value = current.checksAsOf + ' pass ' + details.trim();
  }
  try { await post('/api/act', { action: d.act, ...body }); } catch (e) { toast(e.message, true); return; }
  Object.assign(current, { answering: null, addingDecision: false, addingTask: false, editing: null, stageOpen: null, confirmDelete: null, text: null });
  drawer.hidden = true;
  docCache.clear();
  await load(false);
  toast('Saved to the note');
  if (d.act === 'addTask' && d.then === 'start') {
    // The new task is the last line that carries these words.
    const i = current.data.tasks.findLastIndex((t) => t.text.includes(body.text.trim().replace(/\s+/g, ' ')));
    if (i >= 0) openStart('task', { i });
  }
}

// "Start ›" on a Tasks page row: the server builds the item (prompt, folder, research phase) and runs the model pick
// now; the same form as on the feature page opens when it is ready.
async function openBoardStart(row, btn) {
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = 'Reading the task…';
  try {
    const out = await post('/api/task-start', { file: row.file, line: row.line });
    const i = out.item, research = i.phase === 'research', taskContext = out.taskContext;
    // A research session leaves the task line open: the build takes it later.
    const claim = taskContext.state === 'todo' && !research ? { file: taskContext.file, line: taskContext.line } : null;
    startForm({ key: out.key, title: out.title, startDirs: out.startDirs, runDefault: out.runDefault, home_: out.home_ },
      { kind: 'task', item: `${research ? 'Research: ' : ''}${i.label}`, claim, taskContext, run: i.run, prompt: i.prompt, estimateId: i.estimateId, estimateRevision: i.estimateRevision, estimate: i.estimate });
  } catch (e) { toast(e.message, true); }
  btn.disabled = false;
  btn.textContent = 'Start ›';
}

// The step of the server's list (`f.steps`) that a start button opens: each step names its form kind.
const startStep = (f, kind, d) => (f.steps || []).find((s) => s.kind === kind && (kind === 'ticket' ? s.id === d.rel : kind === 'task' ? s.task === +d.i : true)) || null;

// The form before a session starts: you see the folder and the full prompt, and can change both. Item, prompt, claim,
// model pick and the folders come from the step list of the server; the page only draws them.
async function openStart(kind, d) {
  const f = current.data;
  const s = startStep(f, kind, d);
  if (!s?.offered) { toast(`${s?.label?.replace(/ ›$/, '') || 'This step'} is not offered now${s?.why ? `: ${s.why}` : ''}. Reload the page.`, true); return; }
  let { prompt, rules = null } = s, note = '', startFrom = f;
  if (kind === 'monitor') note = profileWarnings(f.monitor.profile);
  if (kind === 'cleanup') { note = profileWarnings(f.cleanup.profile); startFrom = { ...f, startDirs: s.folders }; }
  if (kind === 'plan') {
    // The server builds the resume brief from the notes and session logs.
    const res = await fetch(`/api/brief?key=${enc(f.key)}`);
    if (!res.ok) { toast('Could not build the resume brief.', true); return; }
    const out = await res.json();
    prompt = out.prompt;
    rules = out.rules;
    if (out.dir) note = `<p class="meta">The repo rules in the prompt (profile file, worktree rule) are filled for <code>${esc(out.dir)}</code>. When you change the folder, the profile file changes with it.</p>`;
  }
  startForm(startFrom, { kind, item: s.item, claim: s.claim, taskContext: s.taskContext, run: s.run, prompt, deliver: kind === 'deliver' ? f.deliver : null, note, bases: s.bases || null, rules, items: s.items || null, estimateId: s.estimateId, estimateRevision: s.estimateRevision, estimate: s.estimate });
}

const estimating = new Set();
function estimatePreview(f) {
  const steps = (f.steps || []).filter((s) => s.estimateId);
  const pending = estimating.has(f.key);
  showDrawer('Estimate with Codex', `<span>${esc(f.title)}</span>`, `<div class="form" id="estimate-preview">
    <p class="meta">Review the suggested model and effort for each item. Stage inputs include open tasks and ticket requirements, including completed tickets. Running the estimate uses Codex and may incur usage charges.</p>
    <div class="card">${steps.map((s) => `<div class="row"><div class="txt"><b>${esc(s.item || s.label)}</b>
      ${s.estimate ? `<div>${esc(s.estimate.model)} · ${esc(s.estimate.effort)}${s.estimate.complexity ? ` · ${esc(s.estimate.complexity)}` : ''}</div><div class="meta">${esc(s.estimate.why || '')}</div>` : '<div class="meta">Not estimated yet</div>'}</div></div>`).join('') || '<p class="empty">No estimable items.</p>'}</div>
    <div class="bar"><button type="button" class="btn primary" data-estimate="batch"${steps.length && !pending ? '' : ' disabled'}>${pending ? 'Estimating…' : 'Run batch estimate'}</button><button type="button" class="btn" id="drawer-close2">Close</button></div></div>`);
}

async function batchEstimate(btn) {
  if (btn.disabled) return;
  const f = current.data;
  if (estimating.has(f.key)) return;
  estimating.add(f.key);
  btn.disabled = true;
  btn.textContent = 'Estimating…';
  try {
    await post('/api/estimate', { key: f.key });
    if (current.data?.key === f.key) {
      current.text = null;
      await load(false);
    }
    toast('Estimates updated');
  } catch (e) {
    toast(e.message, true);
  } finally {
    estimating.delete(f.key);
    if (!drawer.hidden && document.getElementById('estimate-preview') && current.data?.key === f.key) estimatePreview(current.data);
  }
}

// The start form itself. `f` needs key, title, startDirs, runDefault, home_; the feature page and the Tasks page both give them.
// `note`: HTML shown above the buttons (the profile's warnings of the monitor step).
function startForm(f, options, drafts = new Map(), selected = null) {
  const { kind, item, claim, taskContext, prompt, deliver, note = '', bases = null, rules = null, items = null } = options;
  const run = options.run;
  // An empty model or effort inherits the provider's settings (`startRun`: one rule with the server's step list).
  const { provider, model, effort } = startRun(kind, run, f.runDefault, selected, options.estimate);
  const codex = provider === 'codex';
  // The agents this install offers (`providerChoices` of src/executors.mjs): Claude, Codex and the user's own
  // external executors. Claude alone has the usage meters, the skills list and the stage recommendations.
  const agents = f.runDefault?.providers || [{ id: 'claude', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }];
  const agent = agents.find((a) => a.id === provider) || null;
  const claude = provider === 'claude';
  // `bases`: `{ <folder>: base }`, the review's base per worktree folder; a change of folder swaps it in the prompt.
  // `rules`: `{ <folder>: { profile, worktree } }`, swapped the same way (`swapRules`: the profile file and the worktree bullet).
  current.start = { key: f.key, item, items, claim, taskContext, provider, agent, deliver, bases, base: bases?.[f.startDirs[0]] || null, rules, rule: rules?.[f.startDirs[0]] || null };
  const rd = f.runDefault || {};
  const opts = (list, v) => [['', 'your setting'], ...[...new Set([...list, v].filter(Boolean))].map((x) => [x, x])]
    .map(([val, label]) => `<option value="${esc(val)}"${val === v ? ' selected' : ''}>${esc(label)}</option>`).join('');
  const runHow = codex && options.estimate ? 'Codex estimate available. You can change the settings for this session.'
    : claude && rd.stages?.[kind] ? 'Claude stage recommendation. Change the model or effort for this session, or choose your setting.'
    : kind === 'plan' ? 'A planning session is a talk with you, so it keeps your own model and effort.'
    : selected && selected !== (run?.provider || 'claude') ? 'Using the selected agent’s defaults for this session.'
    : run ? `Chosen: ${run.how || 'set in the note'}.` : 'The default from workflow.json: this item is not an agent task.';
  // The model and effort lists: Claude's own, or the lists the executor's own entry names (empty = "your setting").
  const models = claude ? rd.models || [] : agent?.models || [];
  const efforts = claude ? rd.efforts || [] : agent?.efforts || [];
  showDrawer(claude ? 'Start a session' : `Start a ${agent?.label || provider} session`, `<span>${esc(f.title)} · ${esc(item)}</span>`, `${claude ? usageWarn() : ''}<div class="form">
    ${agent && agents.length > 1 ? `<div><label class="label" for="start-provider">Agent for this session</label>
      <select id="start-provider">${agents.map((a) => `<option value="${esc(a.id)}"${a.id === provider ? ' selected' : ''}>${esc(a.label)}</option>`).join('')}</select>
      <p class="meta">Switching keeps separate drafts for each agent.</p></div>` : ''}
    <div><div class="label">Folder it runs in</div><select id="start-dir">${f.startDirs.map((p) => `<option value="${esc(p)}">${esc(homeShort(p, f.home_))}</option>`).join('')}</select></div>
    <div><div class="label">Name</div><input type="text" id="start-name" value="${esc(`${f.title}: ${item}`.slice(0, 70))}" autocomplete="off"></div>
    <div class="bar"><div><div class="label">Model</div><select id="start-model">${opts(models, model)}</select></div>
      <div><div class="label">Effort</div><select id="start-effort">${opts(efforts, effort)}</select></div></div>
    <p class="meta" style="margin-top:-6px">${esc(runHow)}</p>
    ${codex ? `<p class="meta" id="start-model-status">Loading Codex models…</p>${options.estimateId ? `<div class="card pad"><div id="start-estimate-reason">${estimateReason(options.estimate)}</div><div class="bar"><button type="button" class="btn small" id="start-estimate-save" disabled>Save choice</button><button type="button" class="btn small" id="start-estimate-reset" disabled>Reset choice</button></div></div>` : ''}` : ''}
    <div><div class="label">Prompt</div><textarea id="start-prompt" rows="${kind === 'plan' ? 18 : 9}">${esc(promptFor(provider, prompt))}</textarea></div>
    <div><div class="label">Add to the prompt (optional)</div>
      <textarea id="start-extra" rows="3" placeholder="For example: Use the /code-review skill. Look hardest at src/queue.mjs.">${esc(lastExtra(f.key, kind, provider))}</textarea>
      ${claude ? '<div class="chips" id="start-skills" style="margin-top:6px"><span class="meta">Loading skills…</span></div>' : ''}
      <p class="meta" style="margin:4px 0 0">This text goes at the end of the prompt. The tool remembers it for the next ${kind === 'stage' ? 'session of this stage' : 'session of this kind'} on this feature.</p></div>
    ${deliver ? deliverBox(deliver) : ''}
    ${note}
    ${kind === 'plan' ? `<p class="meta">The prompt holds a resume brief built just now: summary, state, decisions and open questions. The same text comes from <code>npm run -s brief -- ${esc(f.key)}</code> in the Lynceus folder.</p>` : ''}
    <div class="bar"><button type="button" class="btn primary" data-go="start">▶ Start in the background</button><button type="button" class="btn" data-copy="1">Copy as a terminal command</button><button type="button" class="btn" data-copy="prompt">Copy prompt</button><button type="button" class="btn" id="drawer-close2">Cancel</button></div>
    ${claude ? '<p class="meta"><b>Start in the background</b> runs <code>claude --bg</code> in that folder with your normal Claude Code settings. You talk to it with <code>claude attach</code> or <code>claude agents</code>. It appears here under Sessions after a few seconds.</p>'
      : codex ? '<p class="meta">Lynceus starts the turn with your local Codex settings. Follow it under Sessions.</p>'
      : `<p class="meta">Lynceus runs <code>${esc(agent?.command || provider)}</code> in that folder and saves the session it reports. It has no screen, no answer and no stop here: follow and stop it in ${esc(agent?.label || provider)} itself.</p>`}
    <p class="meta"><b>Copy as a terminal command</b> is better when you want to talk right away (planning): paste it in a terminal and the session opens there. <b>Copy prompt</b> copies only the text the session would get: paste it in a session that is already open.</p></div>`);
  current.start.kind = kind;
  const chooser = document.getElementById('start-provider');
  const field = (id) => document.getElementById('start-' + id);
  if (chooser) {
    const draft = drafts.get(provider);
    if (draft) {
      for (const id of ['dir', 'name', 'prompt', 'extra']) field(id).value = draft[id];
      for (const id of ['model', 'effort']) field(id).innerHTML = opts(id === 'model' ? models : efforts, draft[id]);
      current.start.rule = rules?.[draft.dir] || null;
      current.start.base = bases?.[draft.dir] || null;
      if (items?.[draft.dir]) current.start.item = items[draft.dir];
      if (field('merge') && !field('merge').disabled) field('merge').checked = draft.merge;
    }
    chooser.onchange = () => {
      const next = chooser.value;
      drafts.set(provider, { ...Object.fromEntries(['dir', 'name', 'model', 'effort', 'prompt', 'extra'].map((id) => [id, field(id).value])), merge: field('merge')?.checked });
      const dir = field('dir').value, name = field('name').value;
      startForm(f, options, drafts, next);
      if (!drafts.has(next)) {
        field('name').value = name;
        field('dir').value = dir;
        field('dir').dispatchEvent(new Event('change', { bubbles: true }));
      }
      field('provider').focus();
    };
  }
  if (codex) loadCodexChoices(f, options, opts);
  else if (claude) loadSkills();
}

function estimateReason(estimate) {
  return estimate ? `<p><b>Codex estimate</b> ${esc(estimate.model)} · ${esc(estimate.effort)}${estimate.complexity ? ` · ${esc(estimate.complexity)}` : ''}</p><p class="meta">${esc(estimate.why || '')}</p>` : '<p class="meta">No estimate saved yet. Run Estimate with Codex from the feature header.</p>';
}

async function loadCodexChoices(f, options, opts) {
  const field = (id) => document.getElementById('start-' + id);
  const model = field('model'), effort = field('effort'), status = field('model-status');
  const save = field('estimate-save'), reset = field('estimate-reset');
  const launch = document.querySelector('[data-go=start]'), copy = document.querySelector('[data-copy="1"]');
  const lock = (on) => { for (const el of [model, effort, launch, copy, save, reset].filter(Boolean)) el.disabled = on; };
  lock(true);
  let models;
  try {
    const res = await fetch('/api/codex-models');
    if (!res.ok) throw new Error('Could not load Codex models.');
    models = await res.json();
    if (!Array.isArray(models) || !models.length) throw new Error('No Codex models available.');
  } catch (e) {
    if (!status.isConnected) return;
    lock(false);
    if (save) save.disabled = true;
    if (reset) reset.disabled = true;
    status.textContent = `${e.message} You can use the current settings or switch agents to retry.`;
    return;
  }
  if (!status.isConnected) return;
  const refresh = (m, e) => {
    const choice = codexChoice(models, m, e);
    model.innerHTML = opts(models.map((x) => x.model), choice.model);
    effort.innerHTML = opts(choice.efforts, choice.effort);
    status.textContent = (m !== choice.model || e !== choice.effort) ? 'Settings adjusted to match the available Codex models and efforts.' : '';
    return choice;
  };
  refresh(model.value, effort.value);
  model.onchange = () => refresh(model.value, effort.value);
  lock(false);
  if (!save) return;
  const persist = async (choice) => {
    const chooser = field('provider');
    lock(true);
    chooser.disabled = true;
    status.textContent = 'Saving…';
    try {
      await post('/api/estimate', { key: f.key, id: options.estimateId, revision: options.estimateRevision, choice });
      let updated;
      if (current.data?.key === f.key) {
        current.text = null;
        await load(false);
        if (current.data?.key === f.key) updated = current.data;
      } else {
        const res = await fetch(`/api/feature?key=${enc(f.key)}`);
        if (res.ok) updated = await res.json();
      }
      if (!status.isConnected) return;
      const step = updated?.steps?.find((s) => s.estimateId === options.estimateId);
      if (!step) throw new Error('Saved, but could not reload the estimate.');
      options.estimate = step.estimate;
      options.run = step.run;
      const next = startRun(options.kind, step.run, f.runDefault, 'codex', step.estimate);
      refresh(next.model, next.effort);
      field('estimate-reason').innerHTML = estimateReason(step.estimate);
      status.textContent = choice ? 'Choice saved.' : 'Choice reset.';
    } catch (e) { toast(e.message, true); status.textContent = e.message; }
    finally { lock(false); chooser.disabled = false; }
  };
  save.onclick = () => {
    const choice = codexChoice(models, model.value, effort.value);
    if (!choice.model || !choice.effort) {
      status.textContent = 'Select both a model and an effort to save an override.';
      return;
    }
    persist({ model: choice.model, effort: choice.effort });
  };
  reset.onclick = () => persist(null);
}

// Deliver form: the box "Agent may merge" swaps the merge rule in the prompt. With `[deliver] merge = agent` it is ticked and fixed.
function deliverBox(d) {
  const byProfile = d.merge === 'agent';
  return `${profileWarnings(d.profile)}<div class="card pad${byProfile ? '' : ' amber'}"><label><input type="checkbox" id="start-merge"${byProfile ? ' checked disabled' : ''}> <b>Agent may merge</b></label>
    <p class="meta" style="margin:4px 0 0">${byProfile ? 'The profile says <code>[deliver] merge = agent</code>, so the agent merges.' : 'Not ticked: the agent stops with the PR (or branch) ready and says what is left for you.'} Lynceus itself never merges.</p></div>`;
}
function swapMerge(on) {
  const d = current.start?.deliver, box = document.getElementById('start-prompt');
  if (!d || !box) return;
  const [from, to] = on ? [d.rules.stop, d.rules.merge] : [d.rules.merge, d.rules.stop];
  box.value = box.value.includes(from) ? box.value.replace(from, to) : box.value;
}

// The extra text is kept in this browser per feature and kind of session.
const extraKey = (key, kind, provider) => `lynceus:extra:${key}:${kind}${provider && provider !== 'claude' ? ':' + provider : ''}`;
function lastExtra(key, kind, provider) { try { return localStorage.getItem(extraKey(key, kind, provider)) || ''; } catch { return ''; } }
function keepExtra(key, kind, provider, text) { try { text ? localStorage.setItem(extraKey(key, kind, provider), text) : localStorage.removeItem(extraKey(key, kind, provider)); } catch { /* not kept */ } }

// One button per skill the session will see; a click adds "Use the /<skill> skill." to the extra text.
async function loadSkills() {
  const box = document.getElementById('start-skills');
  const dir = document.getElementById('start-dir')?.value;
  if (!box) return;
  const list = await fetch(`/api/skills?dir=${enc(dir || '')}`).then((r) => r.json()).catch(() => []);
  if (!document.body.contains(box)) return;
  box.innerHTML = list.length ? `<span class="meta">Skills:</span>${list.map((k) => `<button type="button" class="btn small" data-skill="${esc(k.name)}" title="${esc(k.about)} (${esc(k.where)})">/${esc(k.name)}</button>`).join('')}` : '<span class="meta">No skills found.</span>';
}

// The prompt that is sent: the prompt field, then the extra text.
function fullPrompt() {
  return launchPrompt(document.getElementById('start-prompt').value, document.getElementById('start-extra')?.value);
}

// Save the comments as the next round note. "Open the fix queue" then goes to the queue page.
async function saveRound(go) {
  const f = current.data;
  const comments = document.getElementById('round-text').value.split('\n');
  try { await post('/api/act', { action: 'round', folder: f.review.folder, title: f.title, comments, expect: f.review.nextRound }); } catch (e) { toast(e.message, true); return; }
  current.addingRound = false;
  current.text = null;
  if (go) { location.hash = `#/queue?scope=${enc('fixall:' + f.key)}`; toast('Round saved'); return; }
  await load(false);
  toast('Round saved');
}

async function goStart() {
  const val = (id) => document.getElementById(id).value;
  const btn = document.querySelector('[data-go=start]');
  if (!btn || btn.disabled) return;
  // `claude --bg` needs a few seconds: without this a second click started a second session.
  btn.disabled = true;
  btn.textContent = 'Starting… (a few seconds)';
  keepExtra(current.start.key, current.start.kind, current.start.provider, (document.getElementById('start-extra')?.value || '').trim());
  // `agent` is the chosen agent's own entry, for the form and the command preview only: the server reads the
  // provider's id, which travels in `provider`.
  const { deliver: _deliver, agent: _agent, ...started } = current.start;
  const body = { ...started, cwd: val('start-dir'), name: val('start-name'), prompt: fullPrompt(), model: val('start-model'), effort: val('start-effort') };
  let out;
  try { out = await post('/api/start', body); } catch (e) { toast(e.message, true); btn.disabled = false; btn.textContent = '▶ Start in the background'; return; }
  document.getElementById('drawer-body').innerHTML = `<div class="card pad blue"><div class="label">Started</div>
    <p>The session runs in the background in <code>${esc(out.cwd)}</code>, on ${out.model ? `<b>${esc(out.model)}</b>` : 'your model setting'}, effort ${out.effort ? `<b>${esc(out.effort)}</b>` : 'from your setting'}.</p>
    ${isClaude(out.sessionId) ? `<p>To talk to it, in a terminal: <code>claude attach ${esc(out.sessionId)}</code> or <code>claude agents</code>.</p>`
      : isCodex(out.sessionId) ? '<p>Open the session to follow its turn and answer requests.</p>'
      : `<p>Its session is <code>${esc(out.sessionId)}</code>. Follow and stop it in ${esc(current.start.agent?.label || out.provider)} itself: this tool keeps no log of it.</p><a class="btn primary" href="#/s/${esc(out.sessionId)}">View launch ›</a>`}
    ${isClaude(out.sessionId) || isCodex(out.sessionId) ? `<div class="bar"><a class="btn primary" href="#/s/${out.sessionId}">Open its page ›</a>${herdrButton(out.sessionId)}</div>
    <p class="meta">Its page works once the session has written its first lines (a few seconds). This page refreshes by itself.</p>` : ''}</div>`;
  toast('Session started');
  setTimeout(() => { current.text = null; load(false).catch(() => {}); }, 4000);
}

document.addEventListener('click', (e) => {
  const menu = app.querySelector('.feature-toolbar details[open]');
  if (menu && !menu.querySelector('summary').contains(e.target)) {
    menu.open = false;
    opened.delete(menu.dataset.k);
  }
  const hit = (sel) => e.target.closest(sel);
  if (hit('a[href="#"]')) e.preventDefault();
  let el;
  // A label inside a board row must not open the row.
  if ((el = hit('[data-agents]'))) { e.preventDefault(); e.stopPropagation(); openAgents(el.dataset.agents, el.dataset.state); }
  else if ((el = hit('[data-what]'))) { e.preventDefault(); whatAsk(el.dataset.what); }
  else if ((el = hit('[data-agent-ask]'))) { agents.confirm = el.dataset.agentAsk; agents.confirmTurn = agents.data.rows.find((row) => row.id === agents.confirm)?.turnId; agentsPaint(); }
  else if (hit('[data-agent-cancel]')) { agents.confirm = null; agentsPaint(); }
  else if ((el = hit('[data-agent-stop]'))) agentStop(el.dataset.agentStop);
  else if ((el = hit('[data-sec]'))) goSection(el.dataset.sec);
  else if ((el = hit('[data-summary]'))) {
    post('/api/summary', { doc: current.data.summary.doc }).then(() => { current.text = null; return load(false); }).catch((err) => toast(err.message, true));
  } else if ((el = hit('[data-setcomment]'))) {
    post('/api/act', { action: 'task', file: el.dataset.file, line: el.dataset.line, to: el.dataset.setcomment })
      .then(() => { drawer.hidden = true; current.text = null; return load(false); }).then(() => toast('Saved to the round note'), (err) => toast(err.message, true));
  } else if ((el = hit('[data-pr-read]'))) {
    if (!el.disabled) readPr(el);
  } else if ((el = hit('[data-drop]'))) {
    post('/api/act', { action: 'task', file: el.dataset.drop, line: el.dataset.line, to: 'cancelled' })
      .then(() => { current.text = null; return load(false); }).then(() => toast('Comment dropped'), (err) => toast(err.message, true));
  } else if ((el = hit('[data-research]'))) {
    const d = el.dataset;
    post('/api/act', { action: 'research', file: d.file, line: d.line || undefined, to: d.research })
      .then(() => { current.text = null; return load(false); })
      .then(() => { reopenPanel(d.panel); toast(d.research === 'first' ? 'Marked: research first' : 'Mark removed'); }, (err) => toast(err.message, true));
  } else if ((el = hit('[data-nt]'))) ntClick(el);
  else if ((el = hit('[data-nt-note]'))) { ntNote = el.dataset.ntNote; ntShowNote(); document.getElementById('nt-find').value = ''; document.getElementById('nt-list').hidden = true; }
  else if ((el = hit('[data-tp-note]'))) {
    tpTarget = el.dataset.tpNote;
    document.getElementById('tp-move-label').textContent = tpNotes().find((n) => n.file === tpTarget)?.label || tpTarget;
    document.getElementById('tp-find').value = ''; document.getElementById('tp-list').hidden = true;
  } else if ((el = hit('[data-tp]'))) boardTaskAct(el);
  else if ((el = hit('[data-ai]'))) aiClick(el);
  else if ((el = hit('[data-ranswer]'))) {
    const d = el.dataset, text = document.getElementById(`ra-${d.ranswer}`)?.value.trim();
    if (!text) { toast('Type an answer first.', true); return; }
    post('/api/act', { action: 'researchAnswer', file: d.file, line: d.line || undefined, question: d.q, answer: text })
      .then(() => { current.text = null; return load(false); })
      .then(() => { reopenPanel(d.panel); toast('Answer saved to the note'); }, (err) => toast(err.message, true));
  } else if ((el = hit('[data-close]'))) { el.dataset.act = 'close'; el.dataset.how = el.dataset.close; doAct(el); }
  else if ((el = hit('[data-del]'))) {
    current.confirmDelete = el.dataset.del === '' ? null : +el.dataset.del;
    if (current.confirmDelete == null) drawer.hidden = true; else openTask(current.confirmDelete);
  } else if ((el = hit('[data-worktree]'))) {
    const f = current.data, repo = el.dataset.worktree;
    if (el.disabled) return;
    el.disabled = true;
    el.textContent = 'Making… (git, then setup)';
    post('/api/worktree', { op: 'make', key: f.key, repo })
      .then((out) => { current.wtResult = { key: f.key, ...out }; if (current.wtFailed?.key === f.key) current.wtFailed = null; current.text = null; return load(false); })
      .then(() => toast('Worktree made'), (err) => { el.disabled = false; el.textContent = `Make worktree in ${repo}`; toast(err.message, true); });
  } else if ((el = hit('[data-wt-remove]'))) {
    const f = current.data, repo = el.dataset.wtRemove;
    if (el.disabled) return;
    if (!el.dataset.sure) { el.dataset.sure = '1'; el.textContent = 'Really remove?'; return; }
    el.disabled = true;
    el.textContent = 'Removing… (git)';
    post('/api/worktree', { op: 'remove', key: f.key, repo })
      .then((out) => { current.wtRemoved = { key: f.key, ...out }; current.wtRemoveFailed = null; current.wtResult = null; current.text = null; return load(false); })
      .then(() => toast('Worktree removed'), (err) => {
        current.wtRemoved = null; current.wtRemoveFailed = { key: f.key, message: err.message };
        current.text = null; load(false).then(() => toast('Worktree not removed', true));
      });
  } else if ((el = hit('[data-newfeature]'))) {
    const v = (id) => document.getElementById(id)?.value || '';
    if (el.disabled) return;
    el.disabled = true;
    if (current.data.gitRepos?.includes(nfRepo())) el.textContent = 'Making the note and the worktree… (git, then setup)';
    post('/api/newfeature', { repo: nfRepo(), title: v('nf-title'), problem: v('nf-problem'), goal: v('nf-goal') })
      .then((out) => {
        current.addingFeature = false;
        current.wtFailed = out.worktreeError ? { key: out.key, message: out.worktreeError } : null;
        current.wtResult = out.worktree ? { key: out.key, ...out.worktree } : null;
        current.openWorktree = !!(out.worktree || out.worktreeError);
        toast(out.worktreeError ? 'Feature created, worktree failed' : out.worktree ? 'Feature and worktree created' : 'Feature created', !!out.worktreeError);
        location.hash = `#/f/${enc(out.key)}`;
      }, (err) => { el.disabled = false; el.textContent = 'Create the feature'; toast(err.message, true); });
  } else if ((el = hit('[data-first]'))) {
    const it = current.data.items[+el.dataset.i];
    post('/api/act', { action: 'priority', file: it.doc, line: it.line, to: el.dataset.first })
      .then(() => { current.text = null; return load(false); }).then(() => toast(el.dataset.first === 'high' ? 'This task now goes first' : 'Mark removed'), (err) => toast(err.message, true));
  } else if ((el = hit('[data-round]'))) saveRound(el.dataset.round === 'start');
  else if ((el = hit('[data-skill]'))) {
    const box = document.getElementById('start-extra'), line = `Use the /${el.dataset.skill} skill.`;
    if (box && !box.value.includes(line)) box.value = box.value.trim() ? `${box.value.trim()}\n${line}` : line;
    box?.focus();
  } else if ((el = hit('[data-answer]'))) openAnswer(el.dataset.answer);
  else if ((el = hit('[data-answer-refresh]'))) answerLoad();
  else if ((el = hit('[data-codex-decision]'))) codexAnswer(el.dataset.codexDecision);
  // `data-press`, not `data-key`: the note buttons (`data-act="key"`) carry `data-key` too.
  else if ((el = hit('[data-press]'))) answerSend([el.dataset.press], '');
  else if ((el = hit('[data-send-text]'))) {
    const text = document.getElementById('answer-text').value.trim();
    if (!text) { toast('Type an answer first.', true); return; }
    answerSend(el.dataset.sendText ? [el.dataset.sendText] : [], text);
  } else if ((el = hit('[data-herdr]'))) {
    post('/api/herdr', { id: el.dataset.herdr }).then((out) => toast(out.text), (err) => toast(err.message, true));
  } else if ((el = hit('[data-usage]'))) usagePanel();
  else if ((el = hit('[data-merge]'))) {
    el.disabled = true;
    post('/api/queue', { op: 'merge', branch: el.dataset.merge, scope: current.data.scope })
      .then(() => { current.text = null; return load(false); }).catch((err) => { el.disabled = false; toast(err.message, true); });
  } else if ((el = hit('[data-queue]'))) {
    post('/api/queue', { op: el.dataset.queue, count: el.dataset.count, scope: current.data.scope })
      .then(() => { current.text = null; return load(false); }).catch((err) => toast(err.message, true));
  } else if ((el = hit('[data-copy]'))) {
    if (el.dataset.copy === 'prompt') {
      const label = el.textContent;
      navigator.clipboard.writeText(fullPrompt()).then(() => {
        el.textContent = 'Copied';
        setTimeout(() => { el.textContent = label; }, 1500);
        toast('Prompt copied.');
      }, () => toast('Could not copy.', true));
      return;
    }
    const dir = document.getElementById('start-dir').value, prompt = fullPrompt();
    const model = document.getElementById('start-model').value, effort = document.getElementById('start-effort').value;
    const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
    const codex = current.start.provider === 'codex';
    const x = current.start.agent;
    // An external agent's command line comes from its own entry, filled by the same `buildArgs` the launch uses.
    const command = x?.command
      ? [x.command, ...buildArgs(x, { prompt, cwd: dir, name: document.getElementById('start-name').value, item: current.start.item || '', key: current.start.key || '', model, effort })].map(q).join(' ')
      : [codex ? 'codex' : 'claude', model && `--model ${q(model)}`,
        effort && (codex ? '-c ' + q(`model_reasoning_effort="${effort}"`) : '--effort ' + q(effort)), '--', q(prompt)].filter(Boolean).join(' ');
    navigator.clipboard.writeText(`cd ${q(dir)} && ${command}`).then(() => toast('Command copied. Paste it in a terminal.'), () => toast('Could not copy.', true));
  } else if ((el = hit('[data-act]'))) doAct(el);
  else if ((el = hit('[data-estimate]'))) {
    if (el.dataset.estimate === 'preview') estimatePreview(current.data);
    else if (el.dataset.estimate === 'batch') batchEstimate(el);
  }
  else if ((el = hit('[data-go]'))) goStart();
  else if ((el = hit('[data-start]'))) openStart(el.dataset.start, el.dataset);
  else if ((el = hit('[data-open]'))) post('/api/open', { path: el.dataset.open, how: el.dataset.how }).then(() => toast(el.dataset.how === 'reveal' ? 'Shown in the file manager' : `Opened in ${editorName()}`), (err) => toast(err.message, true));
  else if ((el = hit('[data-form]'))) {
    current.addingDecision = el.dataset.form === 'decision';
    current.addingTask = el.dataset.form === 'task';
    current.addingFeature = el.dataset.form === 'feature';
    current.addingRound = el.dataset.form === 'round';
    current.answering = el.dataset.form === 'answer' ? +el.dataset.q : null;
    if (current.addingTask && current.tab !== 'work') setTab('work'); else paint(true);
    document.getElementById(current.addingDecision ? 'dec-text' : current.addingTask ? 'task-text' : current.addingFeature ? 'nf-title' : current.addingRound ? 'round-text' : 'answer-text')?.focus();
  } else if ((el = hit('[data-edit]'))) { current.editing = el.dataset.edit || null; paint(true); document.getElementById('edit-text')?.focus(); }
  else if ((el = hit('[data-stage]'))) {
    const s = current.data.stages.find((x) => x.id === el.dataset.stage);
    if (!s) { const id = el.dataset.stage; current.stageOpen = current.stageOpen === id ? null : id; paint(true); }
    else if (s.tab) { if (s.view) current.workView = s.view; setTab(s.tab); }
    else if (s.files.length === 1 && current.stageOpen !== s.id) openDoc(s.files[0]);
    else { current.stageOpen = current.stageOpen === s.id ? null : s.id; paint(true); }
  } else if ((el = hit('[data-tab]'))) setTab(el.dataset.tab);
  else if (hit('[data-reset-board]')) {
    current.chip = 'all';
    document.getElementById('filter').value = '';
    paint(true);
    document.getElementById('filter').focus();
  }
  else if ((el = hit('[data-chip]'))) { current.chip = el.dataset.chip; paint(true); app.querySelector('[data-chip].on')?.focus({ preventScroll: true }); }
  else if ((el = hit('[data-view]'))) { current.workView = el.dataset.view; paint(true); }
  else if ((el = hit('[data-plandoc]'))) { current.planDoc = el.dataset.plandoc; paint(true); }
  else if ((el = hit('[data-jump]'))) document.getElementById(el.dataset.jump)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  else if ((el = hit('[data-all]'))) {
    for (const d of app.querySelectorAll('details.stp')) {
      d.open = el.dataset.all === 'open';
      d.open ? opened.add(d.dataset.k) : opened.delete(d.dataset.k);
    }
  } else if ((el = hit('[data-task]'))) openTask(Number(el.dataset.task));
  else if ((el = hit('[data-sel]'))) {
    const rowEl = el.closest('[data-tfile]');
    const k = selKey(rowEl.dataset.tfile, rowEl.dataset.tline);
    if (el.checked) bulkSel.set(k, { file: rowEl.dataset.tfile, line: rowEl.dataset.tline }); else bulkSel.delete(k);
    bulkErr = null;
    paint(true);
  } else if ((el = hit('[data-bulk]'))) bulkWrite(el.dataset.bulk, el.dataset.to);
  else if (hit('[data-bulk-clear]')) { bulkSel.clear(); bulkErr = null; paint(true); }
  else if ((el = hit('[data-bstart]'))) {
    const rowEl = el.closest('[data-tfile]');
    const row = findTaskRow(current.data, rowEl.dataset.tfile, rowEl.dataset.tline);
    if (row) openBoardStart(row, el);
  } else if (hit('[data-qlink]')) { /* a link to the Queue page: it must not open the task panel */ }
  else if ((el = hit('[data-addme], [data-addai]'))) {
    const rowEl = el.closest('[data-tfile]');
    const row = findTaskRow(current.data, rowEl.dataset.tfile, rowEl.dataset.tline);
    if (!row) return;
    if (el.hasAttribute('data-addai')) openBoardTask(row, { agentForm: true });
    else post('/api/act', { action: 'owner', to: 'me', file: row.file, line: row.line }).then(() => { current.text = null; return load(false); }).then(() => toast('Saved to the note')).catch((err) => toast(err.message, true));
  } else if ((el = hit('[data-tfile]'))) {
    const row = findTaskRow(current.data, el.dataset.tfile, el.dataset.tline);
    if (row) openBoardTask(row);
  }
  else if ((el = hit('[data-comment]')) && !hit('a, button')) openComment(el.dataset.comment);
  else if ((el = hit('[data-bt]'))) { boardTab = el.dataset.bt; paint(true); }
  else if ((el = hit('[data-plugin-mark]'))) pluginMark(el.dataset.line, el.dataset.pluginMark);
  else if (hit('[data-plugin-run]')) pluginRun();
  else if (hit('[data-notify-on]')) Notification.requestPermission().then(() => paint(true), () => {});
  else if (hit('[data-plugin-open]')) pluginOpen();
  else if ((el = hit('[data-pm-confirm]'))) { pm.confirm = el.dataset.pmConfirm; pm.trustAck = false; paint(true); }
  else if (hit('[data-pm-cancel]')) { pm.confirm = null; pm.trustAck = false; paint(true); }
  else if ((el = hit('[data-pm-do]')) && !el.disabled) {
    const name = el.dataset.pmName, action = el.dataset.pmDo;
    pmAction(action, name, action === 'install' ? { signature: el.dataset.pmSig } : action === 'enable' ? { trustAck: pm.trustAck, signature: el.dataset.pmSig } : {});
  }
  else if ((el = hit('[data-doc]'))) openDoc(el.dataset.doc);
  else if (e.target.id === 'drawer-close' || e.target.id === 'drawer-close2') dismissDrawer();
  else if (!drawer.hidden && !hit('#drawer') && document.contains(e.target)) drawer.hidden = true;
});
document.addEventListener('toggle', (e) => {
  const k = e.target.dataset?.k;
  if (k && !searchOpened.has(k)) e.target.open ? opened.add(k) : opened.delete(k);
}, true);
document.addEventListener('change', (e) => {
  if (e.target.matches('[data-pm-trust]')) { pm.trustAck = e.target.checked; paint(true); }
  if (e.target.id === 'nf-repo') { document.getElementById('nf-repo-other').hidden = e.target.value !== ''; nfRefresh(); }
  if (e.target.id === 'start-dir') {
    loadSkills();
    const st = current.start, box = document.getElementById('start-prompt');
    if (st && box) {
      const next = swapFolder({ prompt: box.value, base: st.base, rule: st.rule, item: st.item }, e.target.value, st);
      box.value = next.prompt;
      st.base = next.base; st.rule = next.rule; st.item = next.item;
    }
  }
  if (e.target.id === 'start-merge') swapMerge(e.target.checked);
  if (e.target.id === 'nt-owner') {
    const key = document.getElementById('nt-key');
    document.getElementById('nt-agent').hidden = e.target.value !== 'ai';
    if (!key.dataset.touched) key.value = e.target.value === 'ai' ? 'DEV' : 'none';
  }
  if (e.target.id === 'nt-key') { e.target.dataset.touched = '1'; document.getElementById('nt-askey').hidden = e.target.value !== 'ticket'; }
});
document.addEventListener('focusin', (e) => { if (e.target.id === 'nt-find') ntList(); if (e.target.id === 'tp-find') tpList(); });
document.addEventListener('input', (e) => {
  if (e.target.id === 'nf-title' || e.target.id === 'nf-repo-other') nfRefresh();
  if (e.target.id === 'nt-find') ntList();
  if (e.target.id === 'tp-find') tpList();
  if (['filter', 'only-unlinked', 'show-empty'].includes(e.target.id)) applyFilter();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.id === 'answer-text') { e.preventDefault(); document.querySelector('[data-send-text]')?.click(); return; }
  if (e.key === 'Escape') {
    const menu = app.querySelector('.feature-toolbar details[open]');
    if (drawer.hidden && menu) { menu.open = false; menu.querySelector('summary').focus(); }
    else dismissDrawer();
  }
  if ((e.key === 'Enter' || e.key === ' ') && e.target.dataset?.agents) { e.preventDefault(); e.target.click(); }
  // "/" jumps to the filter box, as on GitHub, unless you are typing.
  const inField = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
  if (drawer.hidden && e.key === '/' && !inField && !e.metaKey && !e.ctrlKey && document.getElementById('filter')) { e.preventDefault(); document.getElementById('filter').focus(); }
});
// A reload can interrupt a pending fetch. A failed navigation must never leave
// controls from the previous route under the newly selected tab.
async function navigate() {
  drawer.hidden = true;
  pm.confirm = null; pm.trustAck = false;
  const route = location.hash;
  app.setAttribute('aria-busy', 'true');
  app.innerHTML = '<p class="empty" role="status">Loading…</p>';
  try {
    await load(true);
  } catch (error) {
    if (location.hash !== route || current.data) return;
    app.innerHTML = '<div class="card pad amber" role="alert">Could not load this page. <button class="btn small" id="retry-page">Retry</button></div>';
    document.getElementById('retry-page').onclick = navigate;
  } finally {
    if (location.hash === route) app.removeAttribute('aria-busy');
  }
}
window.addEventListener('hashchange', navigate);
navigate();
// ---- Claude usage limits -----------------------------------------------------

let usage = null;
let usageError = '', usageRefreshing = false;
const resetText = (m) => !m.resetsAt ? '' : m.key === 'session' ? clock(m.resetsAt) : `${new Date(m.resetsAt).toLocaleDateString('en-GB', { weekday: 'short' })} ${clock(m.resetsAt)}`;
const meterExpired = (m) => m.stale || (m.resetsAt != null && m.resetsAt <= Date.now());
const meterOld = (m) => m.aged || Date.now() - m.at > 30 * 60_000;
const meterLevel = (m) => (m.none || meterExpired(m) || meterOld(m) ? 'dim' : m.pct >= 95 ? 'red' : m.pct >= 80 ? 'amber' : '');
const usageProviders = ['claude', 'codex'];
const usageProviderName = (key) => key === 'claude' ? 'Claude' : 'Codex';
const providerUsage = (key) => usage?.providers?.[key] || (key === 'claude' ? usage : null);
const usageAge = (at) => {
  if (!at) return 'no data';
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
};
const shortSource = (source) => ({ 'status line file': 'status file', 'claude -p "/usage"': '/usage', 'Codex rollout log': 'rollout log', 'Codex account': 'account API' })[source] || source || 'no source';
const remainingText = (m) => m.none ? 'No data' : meterExpired(m) ? 'Expired' : `${meterOld(m) ? 'Last ' : ''}${m.remainingPct ?? Math.max(0, 100 - m.pct)}%`;

function meterHtml(m, label) {
  const available = Number(m.remainingPct ?? 100 - m.pct);
  const width = m.none || meterExpired(m) || !Number.isFinite(available) ? 0 : Math.min(100, Math.max(0, available));
  return `<span class="usage-window ${meterLevel(m)}" style="--left:${width}%"><span class="usage-window-main"><span>${esc(label)}</span> <b>${esc(remainingText(m))}</b></span>
    <small>${m.resetsAt ? `Reset ${esc(resetText(m))}` : 'Reset unknown'}</small>
    <small>${m.none ? 'No source' : `${esc(shortSource(m.source))} · ${esc(usageAge(m.at))}`}</small></span>`;
}

function showUsage() {
  const box = document.getElementById('usage');
  const buttons = [...box.querySelectorAll('[data-usage]')];
  const opener = buttons.indexOf(drawerOpener);
  const focused = buttons.indexOf(document.activeElement);
  box.innerHTML = usageProviders.map((key) => {
    const u = providerUsage(key);
    const find = (name) => u?.meters?.find((m) => m.key === name) || { none: true };
    return `<button type="button" class="ulim" data-usage="open" aria-label="${usageProviderName(key)} remaining, 5h ${esc(remainingText(find('session')))}, 7d ${esc(remainingText(find('week')))}. Open details" title="${usageProviderName(key)} account limits. Click for details."><span class="usage-provider-name">${usageProviderName(key)} <small>remaining</small></span>
      <span class="usage-windows">${meterHtml(find('session'), '5h')}${meterHtml(find('week'), '7d')}</span></button>`;
  }).join('');
  const updated = box.querySelectorAll('[data-usage]');
  if (opener >= 0) drawerOpener = updated[opener];
  if (focused >= 0) updated[focused]?.focus({ preventScroll: true });
  if (usageError) box.title = usageError;
  else box.removeAttribute('title');
}

// A box on the start form and the queue page: a spent Claude limit does not stop anything, it only costs money.
function usageWarn() {
  const full = usage?.full || [];
  if (!full.length) return '';
  const when = usage.meters.filter((m) => full.includes(m.label)).map((m) => `${m.label.toLowerCase()} resets ${resetText(m)}`).join(', ');
  return `<div class="card pad amber usage-warn"><span class="badge b-needs-me">! limit used up</span> <b>${esc(full.join(' and '))} at 100%.</b> New sessions now use paid usage credits (${esc(when)}). Nothing is blocked; check <button type="button" class="btn small" data-usage="open">the usage panel</button> first.</div>`;
}

function acceptUsage(next) {
  const changed = JSON.stringify(next?.meters.map(({ ageMs, aged, ...m }) => m)) !== JSON.stringify(usage?.meters.map(({ ageMs, aged, ...m }) => m));
  usage = next;
  usageError = '';
  showUsage();
  renderUsageDrawer();
  if (changed && current.render === queueView && !typing()) paint(true);
}

async function loadUsage() {
  try {
    const res = await fetch('/api/usage');
    if (!res.ok) throw new Error('Could not read usage data.');
    acceptUsage(await res.json());
  } catch {
    usageError = 'Could not load usage data. Showing the last available result.';
    showUsage();
    renderUsageDrawer();
  }
}

const usageNumber = (n) => n == null ? 'Unavailable' : n.toLocaleString('en-US');
function usageStats(stats, key) {
  if (!stats) return '<p class="meta">Local indexed session statistics are unavailable.</p>';
  const labels = [['input', 'Input'], ['output', 'Output'], ['cacheRead', 'Cache read'], ['cacheCreate', 'Cache write']];
  const tokenCell = (token, count) => `<td><span class="num">${usageNumber(token?.total)}</span><small class="meta">${usageNumber(token?.sessions ?? 0)} / ${usageNumber(count)}</small></td>`;
  return `<h3>Observed local sessions</h3>
    <p class="meta">Session index · ${esc(usageAge(stats.at))}. Counts in the last 5 hours and 7 days are based on session activity.</p>
    <div class="usage-counts"><span><b>${usageNumber(stats.sessions)}</b> indexed</span><span><b>${usageNumber(stats.recentSession)}</b> last 5h</span><span><b>${usageNumber(stats.recentWeek)}</b> last 7d</span></div>
    <table class="ptable usage-tokens"><thead><tr><th>Indexed tokens</th><th>Last 5h</th><th>Last 7d</th><th>All</th></tr></thead><tbody>${labels.map(([field, label]) => `<tr><td>${label}</td>${tokenCell(stats.recentTokens?.session[field], stats.recentSession)}${tokenCell(stats.recentTokens?.week[field], stats.recentWeek)}${tokenCell(stats.tokens[field], stats.sessions)}</tr>`).join('')}</tbody></table>
    <p class="meta">Whole-session totals for sessions active in each period, including usage outside it. Each cell shows the number of sessions reporting that metric. ${key === 'codex' ? 'Cache reads may be included in input tokens.' : 'Cache tokens are reported separately from input.'}</p>`;
}

function usageProviderDetails(key) {
  const u = providerUsage(key);
  const meters = u?.meters || [{ key: 'session', label: 'Session', none: true }, { key: 'week', label: 'Week', none: true }];
  return `<section class="usage-details"><h2>${usageProviderName(key)}</h2>
    <div class="usage-detail-limits">${meters.map((m) => `<div class="usage-detail-limit ${meterLevel(m)}"><div><b>${esc(m.label)}</b> <strong>${esc(remainingText(m))}${m.none || meterExpired(m) ? '' : ' remaining'}</strong></div>
      <span class="meta">${m.resetsAt ? `Resets ${esc(new Date(m.resetsAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}` : 'Reset time unavailable'}</span>
      <span class="meta">${m.none ? 'No data yet' : `${esc(m.source)} · ${esc(usageAge(m.at))}${meterExpired(m) ? ' · awaiting new snapshot' : meterOld(m) ? ' · older snapshot' : ''}`}</span>
      <span class="meta">Estimated remaining tokens: ${usageNumber(m.estimatedTokensRemaining)}</span></div>`).join('')}</div>
    ${u?.sources?.map((x) => `<p class="meta"><b>${esc(x.name)}.</b> ${esc(x.note)} ${x.at ? `Last data ${esc(usageAge(x.at))}.` : 'No data yet.'}${x.error ? ` <span class="usage-error">${esc(x.error)}</span>` : ''}</p>`).join('') || ''}
    ${usageStats(u?.stats, key)}
    <p class="meta">${esc(u?.estimateNote || 'Token quota estimates are unavailable.')}</p>
    ${key === 'claude' ? '<p class="meta">Usage credits (money spent) are not shown here. Run <code>/usage</code> in Claude Code to see them. At 100% used, new Claude sessions use paid usage credits.</p>' : ''}
  </section>`;
}

let healthReport = null;
let healthRunning = false;
function healthHtml() {
  if (healthRunning) return '<p role="status">Checking dependencies…</p>';
  if (!healthReport) return '';
  if (healthReport.error) return '<p role="alert" class="usage-error">Diagnostics failed. Try again or run npm run health.</p>';
  const labels = {pass:'Passed', warn:'Warning', fail:'Failed', skip:'Skipped'};
  const rank = {fail:0, warn:1, skip:2, pass:3};
  const rows = [...healthReport.checks].sort((a,b) => rank[a.status] - rank[b.status]).map(c =>
    `<li><b class="${c.status === 'fail' ? 'usage-error' : ''}">${esc(labels[c.status] || c.status)}</b>
      <div><strong>${esc(c.name)}</strong><div class="meta">${esc(c.message || '')}</div>
      ${c.fix ? `<div>${esc(c.fix)}</div>` : ''}</div></li>`).join('');
  return `<section class="health-report" aria-label="Dependency checks"><h2>Dependency checks</h2>
    <p class="meta" role="status">${healthReport.checks.filter(c => c.status === 'pass').length} of ${healthReport.checks.length} passed · ${esc(new Date(healthReport.at).toLocaleTimeString())}</p>
    <ul>${rows}</ul></section>`;
}
async function checkDependencies() {
  if (healthRunning) return;
  healthRunning = true;
  document.getElementById('drawer-body').scrollTop = 0;
  renderUsageDrawer();
  try { healthReport = await post('/api/health', {}); }
  catch { healthReport = { error: true }; }
  finally { healthRunning = false; renderUsageDrawer(); }
}

function renderUsageDrawer() {
  if (drawer.hidden || document.getElementById('drawer-title').textContent !== 'Provider usage limits') return;
  const refreshing = usageRefreshing || usage?.refreshing || usage?.index?.refreshing;
  const check = document.getElementById('usage-health');
  if (check) check.disabled = healthRunning;
  const button = document.getElementById('usage-refresh');
  button.disabled = !!refreshing;
  button.textContent = refreshing ? 'Refreshing…' : 'Refresh';
  document.getElementById('drawer-body').innerHTML = `${usageError ? `<p class="usage-error" role="status">${esc(usageError)}</p>` : ''}${healthHtml()}${usageWarn()}${usageProviders.map(usageProviderDetails).join('')}`;
}

async function refreshUsagePanel() {
  if (usageRefreshing) return;
  usageRefreshing = true;
  renderUsageDrawer();
  try { acceptUsage(await post('/api/usage', { refresh: true })); }
  catch { usageError = 'Usage refresh failed. Showing the last available result.'; }
  finally { usageRefreshing = false; showUsage(); renderUsageDrawer(); }
}

function usagePanel() {
  healthReport = null;
  showDrawer('Provider usage limits', '<span>Account usage remaining</span><button type="button" class="btn small" id="usage-refresh">Refresh</button><button type="button" class="btn small" id="usage-health">Check dependencies</button>', '');
  document.getElementById('usage-health').addEventListener('click', checkDependencies);
  document.getElementById('usage-refresh').addEventListener('click', refreshUsagePanel);
  renderUsageDrawer();
  // Opening the panel requests fresh numbers, using the same throttled cache as Refresh.
  refreshUsagePanel();
}

// ---- live updates ------------------------------------------------------------

// The server pushes a message when a session log or a note changes. The page then reloads
// its data: at most once every 3 seconds, and never while you type in a form or read a panel.
const typing = () => (!drawer.hidden && !current.taskPanel) || current.answering != null || current.addingDecision || current.addingTask || current.addingFeature || current.addingRound || current.editing || current.stageOpen;
const refresh = () => { if (!document.hidden && !typing() && (current.live || current.render === featureView)) load(false).catch(() => {}); };
// A panel of the Tasks page does not stop the live repaints. When it closes, the page catches up at once.
new MutationObserver(() => { if (drawer.hidden && current.taskPanel) { current.taskPanel = null; refresh(); } }).observe(drawer, { attributes: true, attributeFilter: ['hidden'] });
let pushOn = false, lastRefresh = 0, waiting = null, lastLoaded = Date.now();
function showStatus() {
  lastLoaded = Date.now();
  document.getElementById('status').innerHTML = `${pushOn ? '<span class="badge b-live">live</span>' : '<span class="badge b-blocked" title="No connection to the tool. The page refreshes every minute.">not live</span>'} updated ${clock(lastLoaded)}`;
}
function onPush() {
  loadUsage();
  loadPluginsNav();
  if (waiting) return;
  waiting = setTimeout(() => { waiting = null; lastRefresh = Date.now(); if (typing()) stepsRefresh(); refresh(); }, Math.max(0, 3000 - (Date.now() - lastRefresh)));
}
const stream = new EventSource('/api/events');
stream.onmessage = onPush;
stream.onopen = () => { pushOn = true; showStatus(); };
stream.onerror = () => { pushOn = false; showStatus(); };
// The steps change in place, so they stay live even when a panel blocks the reload of the page.
async function stepsRefresh() {
  if (document.hidden || !document.querySelector('[data-step]')) return;
  try {
    const all = await (await fetch('/api/steps')).json();
    for (const el of document.querySelectorAll('[data-step]')) {
      const d = all[el.dataset.step];
      if (!d) continue;
      el.dataset.ts = d.ts || '';
      el.title = d.text;
      el.querySelector('.stxt').textContent = d.text;
    }
  } catch { /* the next push tries again */ }
  stepsAge();
}
const stepsAge = () => { for (const el of document.querySelectorAll('[data-step]')) { const a = el.querySelector('.sago'); if (a && el.dataset.ts) a.textContent = agoSec(el.dataset.ts); } };
setInterval(stepsAge, 2000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
setInterval(refresh, 60000); // safety net when the connection is down
loadUsage();
loadPluginsNav();
setInterval(loadUsage, 60000);
