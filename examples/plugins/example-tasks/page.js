// The page of the example plugin: `render(data, ui)` returns HTML. The core wires the clicks on the data attributes.
const TASK = /^- \[(.)\] (.*)$/;
const NEXT = { ' ': 'doing', '/': 'done', x: 'todo' };
const WORD = { ' ': 'To do', '/': 'In progress', x: 'Done' };

export function render(data, ui) {
  const tasks = data.text.split('\n').filter((l) => TASK.test(l));
  if (!tasks.length) return '<p class="empty">No tasks yet. Press Run again.</p>';
  return `<div class="card example-tasks">${tasks.map((line) => {
    const [, box, text] = TASK.exec(line);
    const to = NEXT[box] || 'todo';
    const label = text.replace(/\s*✅ \S+/, '').replace(/\s*\^[\w-]+$/, '');
    return `<div class="row example-task"><span class="txt one">${ui.esc(label)}</span><span class="meta">${WORD[box] || box}</span>`
      + `<button type="button" class="btn small" data-plugin-mark="${to}" data-line="${ui.esc(line)}">Mark ${to}</button></div>`;
  }).join('')}</div>`;
}
