// The model and effort the start form shows first: a Codex item keeps its own (empty = Codex settings), Claude stages use
// local recommendations where configured, other starts use the item pick or run default (`runDefault`).
// One rule for the page's form and the server's step list (`src/steps.mjs`).
export function startRun(kind, run, rd, selected = null, estimate = null) {
  if (selected && selected !== (run?.provider || 'claude')) run = { provider: selected };
  const provider = run?.provider || 'claude';
  // Claude is the only provider with stage recommendations and a run default. Codex and an external executor
  // (src/external.mjs) keep what the item itself says; a Codex estimate fills the rest for Codex only.
  if (provider !== 'claude') {
    const guess = provider === 'codex' ? estimate : null;
    return { provider, model: run.model || guess?.model || '', effort: run.effort || guess?.effort || '' };
  }
  const stage = rd?.stages?.[kind];
  if (stage) return { provider, model: run?.model || stage.model, effort: run?.effort || stage.effort };
  if (kind === 'plan') return { provider, model: '', effort: '' };
  return { provider, model: run?.model || rd?.model || '', effort: run?.effort ?? rd?.effort ?? '' };
}

// Empty values inherit the local Codex settings. An explicit effort must be supported by the selected model.
export function codexChoice(models, model, effort) {
  const chosen = models.find((m) => m.model === model);
  const fallback = models.find((m) => m.isDefault) || models[0];
  const active = chosen || fallback;
  const efforts = active?.efforts || [];
  const defaultEffort = efforts.includes(active?.defaultEffort) ? active.defaultEffort : efforts[0] || '';
  return {
    model: chosen ? model : '',
    effort: effort && !efforts.includes(effort) ? defaultEffort : effort,
    efforts,
    defaultModel: fallback?.model || '',
    defaultEffort,
  };
}

// Used by both the launch form and the queue so that previews match submitted prompts.
export function promptFor(provider, text) {
  if (provider !== 'codex') return text;
  return text.replace(/^\/implement [^\n]+(?:\n|$)/, 'Read the ticket below and implement its acceptance criteria. Follow the repository instructions. Commit on a work branch and leave the default branch alone. Do not push. After verifying the result, update the exact ticket file below with the outcome and set its Status to done. If blocked, record the reason and leave it open.\n');
}

// ---- external executors ---------------------------------------------------------
//
// The placeholders of an executor's argument lists (`docs/executors.md`). Shared, so the page's "Copy as a terminal
// command" shows exactly the arguments `execFile` gets at the start (`startExternal` in src/external.mjs).
export const ARG_TOKEN = /\{([a-zA-Z]+)\}/g;

// One start's arguments, with the placeholders filled. `modelArgs` and `effortArgs` are left out when the start has
// no model or no effort: an argument list cannot drop one of its own entries, so `--model ""` would otherwise go to
// the command. A value is put in whole, with no quoting, because there is no shell between here and the program.
export function buildArgs(x, vars) {
  const fill = (list) => (list || []).map((arg) => arg.replace(ARG_TOKEN, (_, name) => String(vars[name] ?? '')));
  return [
    ...fill(x.args),
    ...(vars.model && x.modelArgs ? fill(x.modelArgs) : []),
    ...(vars.effort && x.effortArgs ? fill(x.effortArgs) : []),
  ];
}
