// Board and session lists share row visibility. Only Board search opens groups.
export function filterList(app, { q, only, empties, chip, board, opened, searchOpened, empty }) {
  for (const el of app.querySelectorAll('[data-text]')) {
    const filteredOut = chip !== 'all' && el.dataset[chip] === '0';
    el.hidden = (q && !el.dataset.text.includes(q)) || (only && el.dataset.linked === '1') || (el.dataset.empty === '1' && !empties) || filteredOut;
  }
  // Search temporarily opens matching Board groups. Preserve their state across
  // refreshes and restore it when the search is cleared.
  for (const group of app.querySelectorAll('details[data-k]')) {
    const k = group.dataset.k;
    if (searchOpened.has(k)) group.open = searchOpened.get(k);
    if (!board || !q || !group.querySelector('[data-text]:not([hidden])')) continue;
    if (!searchOpened.has(k)) searchOpened.set(k, opened.has(k));
    group.open = true;
  }
  if (!q || !board) searchOpened.clear();
  if (empty) empty.hidden = !app.querySelectorAll('[data-text]').length || !!app.querySelectorAll('[data-text]:not([hidden])').length;
  // A group with no visible row is noise.
  for (const w of app.querySelectorAll('[data-wrap]')) {
    const rows = [...w.querySelectorAll('[data-text]')];
    w.hidden = rows.length > 0 && rows.every((r) => r.hidden);
  }
}
