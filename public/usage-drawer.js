// Rendering for the "Provider usage limits" drawer: the small header meters and the full
// drawer body (limits, local stats, dependency checks). Plain module: the page imports it, and
// the tests import it too. Every function here is pure HTML from its arguments; the page keeps
// the live state (`usage`, `healthReport`, …), the DOM writes and the fetches.

export const USAGE_PROVIDERS = ['claude', 'codex'];

const usageProviderName = (key) => (key === 'claude' ? 'Claude' : 'Codex');
const providerUsage = (usage, key) => usage?.providers?.[key] || (key === 'claude' ? usage : null);
const meterExpired = (m) => m.stale || (m.resetsAt != null && m.resetsAt <= Date.now());
const meterOld = (m) => m.aged || Date.now() - m.at > 30 * 60_000;
const meterLevel = (m) => (m.none || meterExpired(m) || meterOld(m) ? 'dim' : m.pct >= 95 ? 'red' : m.pct >= 80 ? 'amber' : '');
const remainingText = (m) => (m.none ? 'No data' : meterExpired(m) ? 'Expired' : `${meterOld(m) ? 'Last ' : ''}${m.remainingPct ?? Math.max(0, 100 - m.pct)}%`);
const shortSource = (source) => ({ 'status line file': 'status file', 'claude -p "/usage"': '/usage', 'Codex rollout log': 'rollout log', 'Codex account': 'account API' })[source] || source || 'no source';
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

export function meterHtml(m, label, { esc, clock }) {
  const available = Number(m.remainingPct ?? 100 - m.pct);
  const width = m.none || meterExpired(m) || !Number.isFinite(available) ? 0 : Math.min(100, Math.max(0, available));
  return `<span class="usage-window ${meterLevel(m)}" style="--left:${width}%"><span class="usage-window-main"><span>${esc(label)}</span> <b>${esc(remainingText(m))}</b></span>
    <small>${m.resetsAt ? `Reset ${esc(resetText(m, clock))}` : 'Reset unknown'}</small>
    <small>${m.none ? 'No source' : `${esc(shortSource(m.source))} · ${esc(usageAge(m.at))}`}</small></span>`;
}

// The small header shown on the start form and queue page: each provider's two meters as one button
// that opens the drawer. `usage` may be null (no data loaded yet).
export function usageHeaderHtml(usage, { esc, clock }) {
  return USAGE_PROVIDERS.map((key) => {
    const u = providerUsage(usage, key);
    const find = (name) => u?.meters?.find((m) => m.key === name) || { none: true };
    return `<button type="button" class="ulim" data-usage="open" aria-label="${usageProviderName(key)} remaining, 5h ${esc(remainingText(find('session')))}, 7d ${esc(remainingText(find('week')))}. Open details" title="${usageProviderName(key)} account limits. Click for details."><span class="usage-provider-name">${usageProviderName(key)} <small>remaining</small></span>
      <span class="usage-windows">${meterHtml(find('session'), '5h', { esc, clock })}${meterHtml(find('week'), '7d', { esc, clock })}</span></button>`;
  }).join('');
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
  const labels = [['input', 'Input'], ['output', 'Output'], ['cacheRead', 'Cache read'], ['cacheCreate', 'Cache write']];
  const tokenCell = (token, count) => `<td><span class="num">${usageNumber(token?.total)}</span><small class="meta">${usageNumber(token?.sessions ?? 0)} / ${usageNumber(count)}</small></td>`;
  return `<h3>Observed local sessions</h3>
    <p class="meta">Session index · ${esc(usageAge(stats.at))}. Counts in the last 5 hours and 7 days are based on session activity.</p>
    <div class="usage-counts"><span><b>${usageNumber(stats.sessions)}</b> indexed</span><span><b>${usageNumber(stats.recentSession)}</b> last 5h</span><span><b>${usageNumber(stats.recentWeek)}</b> last 7d</span></div>
    <table class="ptable usage-tokens"><thead><tr><th>Indexed tokens</th><th>Last 5h</th><th>Last 7d</th><th>All</th></tr></thead><tbody>${labels.map(([field, label]) => `<tr><td>${label}</td>${tokenCell(stats.recentTokens?.session[field], stats.recentSession)}${tokenCell(stats.recentTokens?.week[field], stats.recentWeek)}${tokenCell(stats.tokens[field], stats.sessions)}</tr>`).join('')}</tbody></table>
    <p class="meta">Whole-session totals for sessions active in each period, including usage outside it. Each cell shows the number of sessions reporting that metric. ${key === 'codex' ? 'Cache reads may be included in input tokens.' : 'Cache tokens are reported separately from input.'}</p>`;
}

export function usageProviderDetailsHtml(key, usage, { esc, clock }) {
  const u = providerUsage(usage, key);
  const meters = u?.meters || [{ key: 'session', label: 'Session', none: true }, { key: 'week', label: 'Week', none: true }];
  return `<section class="usage-details"><h2>${usageProviderName(key)}</h2>
    <div class="usage-detail-limits">${meters.map((m) => `<div class="usage-detail-limit ${meterLevel(m)}"><div><b>${esc(m.label)}</b> <strong>${esc(remainingText(m))}${m.none || meterExpired(m) ? '' : ' remaining'}</strong></div>
      <span class="meta">${m.resetsAt ? `Resets ${esc(new Date(m.resetsAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}` : 'Reset time unavailable'}</span>
      <span class="meta">${m.none ? 'No data yet' : `${esc(m.source)} · ${esc(usageAge(m.at))}${meterExpired(m) ? ' · awaiting new snapshot' : meterOld(m) ? ' · older snapshot' : ''}`}</span>
      <span class="meta">Estimated remaining tokens: ${usageNumber(m.estimatedTokensRemaining)}</span></div>`).join('')}</div>
    ${u?.sources?.map((x) => `<p class="meta"><b>${esc(x.name)}.</b> ${esc(x.note)} ${x.at ? `Last data ${esc(usageAge(x.at))}.` : 'No data yet.'}${x.error ? ` <span class="usage-error">${esc(x.error)}</span>` : ''}</p>`).join('') || ''}
    ${usageStatsHtml(u?.stats, key, { esc })}
    <p class="meta">${esc(u?.estimateNote || 'Token quota estimates are unavailable.')}</p>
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
export function usageDrawerBodyHtml(usage, usageError, healthReport, healthRunning, fmt) {
  return `${usageError ? `<p class="usage-error" role="status">${fmt.esc(usageError)}</p>` : ''}${healthReportHtml(healthReport, healthRunning, fmt)}${usageWarnHtml(usage, fmt)}${USAGE_PROVIDERS.map((key) => usageProviderDetailsHtml(key, usage, fmt)).join('')}`;
}
