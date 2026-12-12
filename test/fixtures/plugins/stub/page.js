// The page of the stub plugin, and the example in docs/plugins.md: `render(data, ui)` returns HTML.
// The buttons carry data attributes; the core wires the clicks (functions cannot live in HTML).
const TASK = /^- \[(.)\] (.*)$/;
const NEXT = { ' ': 'doing', '/': 'done', x: 'todo' };
const WORD = { ' ': 'To do', '/': 'In progress', x: 'Done' };

export function render(data, ui) {
  const tasks = data.text.split('\n').filter((l) => TASK.test(l));
  if (!tasks.length) return '<p class="empty">No tasks yet. Press Run again.</p>';
  return `<div class="card stub-tasks">${tasks.map((line) => {
    const [, box, text] = TASK.exec(line);
    const to = NEXT[box] || 'todo';
    return `<div class="row stub-task"><span class="txt one">${ui.esc(text)}</span><span class="meta">${WORD[box] || box}</span>`
      + `<button type="button" class="btn small" data-plugin-mark="${to}" data-line="${ui.esc(line)}">Mark ${to}</button></div>`;
  }).join('')}</div>`;
}
