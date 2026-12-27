// Rendering for the "Provider usage limits" drawer: the small header meters and the full
// drawer body (limits, local stats, dependency checks). Plain module: the page imports it, and
// the tests import it too. Every function here is pure HTML from its arguments; the page keeps
// the live state (`usage`, `healthReport`, …), the DOM writes and the fetches.

const defaults = { claude: 'Claude', codex: 'Codex' };
const providerKeys = usage => Object.keys(usage?.providers ?? defaults);
const providerName = (key, u) => u?.label || defaults[key] || key;
const providerUsage = (usage, key) => usage?.providers?.[key] || (key === 'claude' ? usage : null);
const meterExpired = (m) => m.stale || (m.resetsAt != null && m.resetsAt <= Date.now());
const meterOld = (m) => m.aged || Date.now() - m.at > 30 * 60_000;
const meterLevel = (m) => (m.none || meterExpired(m) || meterOld(m) ? 'dim' : m.pct >= 95 ? 'red' : m.pct >= 80 ? 'amber' : '');
const remainingText = (m) => (m.none ? 'No data' : meterExpired(m) ? 'Expired' : `${meterOld(m) ? 'Last ' : ''}${m.remainingPct ?? Math.max(0, 100 - m.pct)}%`);
const usageAge = (at) => {
  if (!at) return 'no data';
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
};
const resetText = (m, clock) => (!m.resetsAt ? '' : m.key === 'session' ? clock(m.resetsAt) : `${new Date(m.resetsAt).toLocaleDateString('en-GB', { weekday: 'short' })} ${clock(m.resetsAt)}`);
const usageNumber = (n) => (n == null ? 'Unavailable' : n.toLocaleString('en-US'));

const windowName = m => m.short || ({ session: '5h', week: '7d' })[m.key] || m.label;
const stateNames = { 'signed-out': 'Sign in', missing: 'Not installed', loading: 'Loading…', unavailable: 'Unavailable', ready: 'Not reported' };

// Stable order breaks ties. Never substitute a stale reading for an available fresh one.
export function usageSummary(provider, offline = false) {
  const available = (provider?.meters || []).filter(m => !m.none && !meterExpired(m) && Number.isFinite(m.remainingPct));
  const live = available.filter(m => !meterOld(m));
  const best = (live.length ? live : available).sort((a, b) => a.remainingPct - b.remainingPct)[0];
  if (!best) {
    const expired = provider?.meters?.some(m => !m.none && meterExpired(m));
    return { level: 'dim', window: '', value: offline ? 'Offline' : expired ? 'Expired' : stateNames[provider?.state] || 'No data' };
  }
  const old = offline || meterOld(best) || ['unavailable', 'missing', 'signed-out'].includes(provider.state);
  return { level: old ? 'dim' : meterLevel(best), window: windowName(best),
    value: (old ? 'Last ' : '') + best.remainingPct + '%' };
}

export function usageHeaderHtml(usage, { esc }, offline = false) {
  const rows = providerKeys(usage).map(key => {
    const u = providerUsage(usage, key);
    const name = providerName(key, u);
    const { level, window, value } = usageSummary(u, offline);
    const description = [name, window, value, window ? 'remaining.' : '', 'Open usage details'].filter(Boolean).join(' ');
    return `<button type="button" class="ulim ${level}" data-usage="open" data-provider="${esc(key)}" aria-controls="drawer" aria-label="${esc(description)}">
      <span class="usage-name">${esc(name)}</span><span class="usage-period" title="${esc(window)}">${esc(window)}</span><b>${esc(value)}</b><span aria-hidden="true">›</span></button>`;
  });
  return '<span class="usage-caption">Remaining</span>' + rows.join('');
}


// A box on the start form and the queue page: a spent Claude limit does not stop anything, it only costs money.
export function usageWarnHtml(usage, { esc, clock }) {
  const full = usage?.full || [];
  if (!full.length) return '';
  const when = usage.meters.filter((m) => full.includes(m.label)).map((m) => `${m.label.toLowerCase()} resets ${resetText(m, clock)}`).join(', ');
  return `<div class="card pad amber usage-warn"><span class="badge b-needs-me">! limit used up</span> <b>${esc(full.join(' and '))} at 100%.</b> New sessions now use paid usage credits (${esc(when)}). Nothing is blocked; check <button type="button" class="btn small" data-usage="open">the usage panel</button> first.</div>`;
}

export function usageStatsHtml(stats, key, { esc }) {
  if (!stats) return '<p class="meta">Local indexed session statistics are unavailable.</p>';
  if (!stats.sessions) return '<p class="meta">No local sessions indexed yet.</p>';
  const labels = [['input', 'Input'], ['output', 'Output'], ['cacheRead', 'Cache read'], ['cacheCreate', 'Cache write']];
  const tokenCell = (token, count) => token?.total == null
    ? '<td><span aria-label="Unavailable">—</span></td>'
    : `<td><span class="num">${usageNumber(token?.total)}</span><small class="meta">${usageNumber(token?.sessions ?? 0)} / ${usageNumber(count)}</small></td>`;
  return `<h3>Observed local sessions</h3>
    <p class="meta">Session index · ${esc(usageAge(stats.at))}. Counts in the last 5 hours and 7 days are based on session activity.</p>
    <div class="usage-counts"><span><b>${usageNumber(stats.sessions)}</b> indexed</span><span><b>${usageNumber(stats.recentSession)}</b> last 5h</span><span><b>${usageNumber(stats.recentWeek)}</b> last 7d</span></div>
    <table class="ptable usage-tokens"><thead><tr><th>Indexed tokens</th><th>Last 5h</th><th>Last 7d</th><th>All</th></tr></thead><tbody>${labels.map(([field, label]) => `<tr><td>${label}</td>${tokenCell(stats.recentTokens?.session[field], stats.recentSession)}${tokenCell(stats.recentTokens?.week[field], stats.recentWeek)}${tokenCell(stats.tokens[field], stats.sessions)}</tr>`).join('')}</tbody></table>
    <p class="meta">Whole-session totals for sessions active in each period, including usage outside it. Each cell shows the number of sessions reporting that metric. ${key === 'codex' ? 'Cache reads may be included in input tokens.' : 'Cache tokens are reported separately from input.'}</p>`;
}

function detailMeter(m, state, esc) {
  const title = esc(({ session: '5 hours', week: '7 days' })[m.key] || m.label);
  if (m.none) return `<div class="usage-detail-limit dim"><b>${title}</b><strong>${esc(stateNames[state] || 'No data')}</strong></div>`;
  const expired = meterExpired(m);
  const old = meterOld(m) || ['unavailable', 'missing', 'signed-out'].includes(state);
  const reset = m.resetsAt ? 'Resets ' + new Date(m.resetsAt).toLocaleString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  }) : 'Reset time unavailable';
  const value = expired ? 'Expired' : remainingText({ ...m, aged: old }) + ' remaining';
  return `<div class="usage-detail-limit ${old ? 'dim' : meterLevel(m)}">
    <b>${title}</b><strong>${esc(value)}</strong>
    <span class="meta">${expired ? 'Awaiting new data' : esc(reset)}</span>
    <span class="meta">${esc(m.source)} · ${esc(usageAge(m.at))}</span>
    ${m.estimatedTokensRemaining == null ? '' : `<span class="meta">Estimated remaining tokens: ${usageNumber(m.estimatedTokensRemaining)}</span>`}
  </div>`;
}

export function usageProviderDetailsHtml(key, usage, { esc }, offline = false) {
  const u = providerUsage(usage, key);
  const meters = u?.meters?.filter(m => !(m.none && m.key === 'model')) || [{ key: 'session', label: 'Session', none: true }, { key: 'week', label: 'Week', none: true }];
  return `<section class="usage-details"><h2>${esc(providerName(key, u))}</h2>
    ${meters.length ? `<div class="usage-detail-limits">${meters.map(m => detailMeter(m, offline ? 'unavailable' : u?.state, esc)).join('')}</div>`
      : `<p class="meta">${esc(stateNames[u?.state] || 'No data')}</p>`}
    ${u?.sources?.filter(x => x.error).map((x) => `<p class="meta"><b>${esc(x.name)}.</b> ${esc(x.note)} ${x.at ? `Last data ${esc(usageAge(x.at))}.` : 'No data yet.'}${x.error ? ` <span class="usage-error">${esc(x.error)}</span>` : ''}</p>`).join('') || ''}
    ${u?.stats ? usageStatsHtml(u.stats, key, { esc }) : ''}
    ${u?.stats?.sessions && u.estimateNote ? `<p class="meta">${esc(u.estimateNote)}</p>` : ''}
    ${key === 'claude' ? '<p class="meta">Usage credits (money spent) are not shown here. Run <code>/usage</code> in Claude Code to see them. At 100% used, new Claude sessions use paid usage credits.</p>' : ''}
  </section>`;
}

export function healthReportHtml(healthReport, healthRunning, { esc }) {
  if (healthRunning) return '<p role="status">Checking dependencies…</p>';
  if (!healthReport) return '';
  if (healthReport.error) return '<p role="alert" class="usage-error">Diagnostics failed. Try again or run npm run health.</p>';
  const labels = { pass: 'Passed', warn: 'Warning', fail: 'Failed', skip: 'Skipped' };
  const rank = { fail: 0, warn: 1, skip: 2, pass: 3 };
  const rows = [...healthReport.checks].sort((a, b) => rank[a.status] - rank[b.status]).map((c) =>
    `<li><b class="${c.status === 'fail' ? 'usage-error' : ''}">${esc(labels[c.status] || c.status)}</b>
      <div><strong>${esc(c.name)}</strong><div class="meta">${esc(c.message || '')}</div>
      ${c.fix ? `<div>${esc(c.fix)}</div>` : ''}</div></li>`).join('');
  return `<section class="health-report" aria-label="Dependency checks"><h2>Dependency checks</h2>
    <p class="meta" role="status">${healthReport.checks.filter((c) => c.status === 'pass').length} of ${healthReport.checks.length} passed · ${esc(new Date(healthReport.at).toLocaleTimeString())}</p>
    <ul>${rows}</ul></section>`;
}

// The full drawer body: an error line, the dependency report, the spent-limit warning, then each provider's detail.
export function usageDrawerBodyHtml(usage, usageError, healthReport, healthRunning, fmt, selected) {
  const warning = providerKeys(usage).filter(key => !selected || key === selected).map(key => {
    const u = providerUsage(usage, key);
    const spent = u?.meters?.filter(m => !m.none && !meterExpired(m) && m.pct === 100) || [];
    if (!spent.length) return '';
    return `<p class="usage-warn" role="status"><b>${fmt.esc(providerName(key, u))} limit used up</b> · ${fmt.esc(spent.map(m => m.label).join(', '))}</p>`;
  }).join('');
  return `${usageError ? `<p class="usage-error" role="status">${fmt.esc(usageError)}</p>` : ''}${healthReportHtml(healthReport, healthRunning, fmt)}${warning}${providerKeys(usage).filter(key => !selected || selected === key).map((key) => usageProviderDetailsHtml(key, usage, fmt, !!usageError)).join('')}`;
}
