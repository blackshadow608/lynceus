// Optional custom page. Use "page": "builtin:tasks" to omit this file entirely.
export function render({ tasks }, { esc }) {
  if (!tasks.length) return '<p class="empty">No tasks yet. Press Run again.</p>';
  return `<div class="card example-tasks">${tasks.map(({ line, box, words }) => {
    const [label, to] = { ' ': ['To do', 'doing'], '/': ['In progress', 'done'], x: ['Done', 'todo'] }[box] || ['Closed', 'todo'];
    return `<div class="row example-task"><span class="txt one">${esc(words)}</span><span class="meta">${label}</span>`
      + `<button type="button" class="btn small" data-plugin-mark="${to}" data-line="${esc(line)}">Mark ${to}</button></div>`;
  }).join('')}</div>`;
}
