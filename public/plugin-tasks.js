// Display words can lose formatting. Every edit still submits the untouched Markdown line.
export function pluginTasks({ name, tasks, runningSince }, { esc, plain, more }) {
  if (!tasks.length) return '<p class="empty">No tasks yet.</p>';
  const open = [], closed = [];
  for (const task of tasks) (['x', '-'].includes(task.box) ? closed : open).push(task);

  function row({ box, line, words }) {
    const button = (to, label) => `<button type="button" class="btn small" data-plugin-mark="${to}"
      data-line="${esc(line)}"${runningSince ? ' disabled' : ''}>${label}</button>`;
    const [state, label] = {
      ' ': ['todo', 'To do'], '/': ['doing', 'In progress'], x: ['done', 'Done'], '-': ['cancelled', 'Cancelled'],
    }[box] || ['unknown', 'Other'];
    const actions = box === ' ' ? button('doing', 'Start') + button('done', 'Mark done')
      : box === '/' ? button('todo', 'Reset') + button('done', 'Mark done')
      : box === 'x' || box === '-' ? button('todo', 'Reopen') : '';
    const title = esc(plain(words) || 'Untitled task');
    return `<div class="row"><span class="badge b-${state}">${label}</span>
      <span class="txt one" title="${title}">${title}</span><span class="task-actions">${actions}</span></div>`;
  }
  const card = items => `<div class="card plugin-tasks">${items.map(row).join('')}</div>`;
  return (open.length ? card(open) : '<p class="empty">No open tasks.</p>')
    + (closed.length ? more(`plugin-closed-${name}`, `Closed (${closed.length}) ›`, card(closed)) : '');
}
