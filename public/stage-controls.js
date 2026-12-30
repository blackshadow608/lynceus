// Feature destinations are shared with the workflow validator.
export const TABS = [['overview', 'Overview'], ['plan', 'Plan'], ['work', 'Work'], ['review', 'Review'], ['decisions', 'Decisions'], ['questions', 'Questions'], ['sessions', 'Sessions'], ['activity', 'Activity'], ['files', 'Files']];

// The server chooses an existing session step and applies the stage label.
// The same kind opens the same form as the ordinary step button.
export function stageStartButton(f, esc) {
  const step = f.steps?.find(s => s.stage && s.offered);
  if (!step) return '';
  return `<button type="button" class="btn small primary" data-start="${esc(step.kind)}">▶ ${esc(step.label)}</button>`;
}
