// The model and effort the start form shows first: a Codex item keeps its own (empty = Codex settings), a planning
// session keeps the user's own, every other start takes the item's pick, else the run default (`runDefault`).
// One rule for the page's form and the server's step list (`src/steps.mjs`).
export function startRun(kind, run, rd, selected = null) {
  if (kind === 'ticket' && selected && selected !== (run?.provider || 'claude')) run = { provider: selected };
  const provider = run?.provider || 'claude';
  if (provider === 'codex') return { provider, model: run.model || '', effort: run.effort || '' };
  if (kind === 'plan') return { provider, model: '', effort: '' };
  return { provider, model: run?.model || rd?.model || '', effort: run?.effort || rd?.effort || '' };
}

// Used by both the launch form and the queue so that previews match submitted prompts.
export function promptFor(provider, text) {
  if (provider !== 'codex') return text;
  return text.replace(/^\/implement [^\n]+(?:\n|$)/, 'Read the ticket below and implement its acceptance criteria. Follow the repository instructions. Commit on a work branch and leave the default branch alone. Do not push. After verifying the result, update the exact ticket file below with the outcome and set its Status to done. If blocked, record the reason and leave it open.\n');
}
