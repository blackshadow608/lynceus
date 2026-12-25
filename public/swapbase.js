// The review prompt names its base in three places. When the folder changes to another repo's worktree,
// the page swaps the old base for the new one in exactly these phrases (the rest of the prompt may be edited).
// Plain module: the page imports it, and the tests import it too.
export function swapBase(prompt, from, to) {
  if (!from || !to || from === to) return prompt;
  const q = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return String(prompt)
    .replace(new RegExp(`${q(from)}(\\.\\.\\.?HEAD)`, 'g'), (_, tail) => `${to}${tail}`)
    .replace(new RegExp(`with ${q(from)} as its fixed point`, 'g'), `with ${to} as its fixed point`);
}

// The same for the repo's profile file named in `its profile <file>.` (a profile differs per repo).
export function swapProfile(prompt, from, to) {
  if (!from || !to || from === to) return prompt;
  return String(prompt).split(`its profile ${from}.`).join(`its profile ${to}.`);
}

// The folder changes: swap the profile file, and add, drop or change the worktree bullet (`{ profile, worktree }` of
// `rulesVars`). Every worktree folder of a feature has the same worktree rule, so mostly only the profile changes.
export function swapRules(prompt, from, to) {
  if (!from || !to) return prompt;
  let out = swapProfile(prompt, from.profile, to.profile);
  const a = from.worktree || '', b = to.worktree || '';
  if (a === b) return out;
  if (a && out.includes(`- ${a}\n`)) return out.replace(`- ${a}\n`, () => (b ? `- ${b}\n` : ''));
  const at = /^- Follow this repo's rules:[^\n]*\n/m.exec(out);
  return !a && b && at ? out.slice(0, at.index) + `- ${b}\n` + out.slice(at.index) : out;
}

// Fill `{name}` in a prompt template. A bullet that stays empty (`- {worktree}` outside a feature worktree) is dropped.
// One rule for the server (`fillTpl` in src/model.mjs) and the page, so a prompt reads the same in both.
export function fillPrompt(tpl, vars) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? '').replace(/^[ \t]*-[ \t]*(\n|$)/gm, '');
}

// A folder change on the start form: swap the base and the repo rules last put into `draft.prompt`, and take the
// folder's own item when the step names one. `maps` (`{ bases, rules, items }`) names each folder's own base, rules
// and item; a folder with nothing to swap leaves the prompt as the person edited it. One rule for the page (the
// `start-dir` change handler of public/app.js) and `do`'s start form (`formFor` in src/mcp-act.mjs), so a folder
// change composes the same prompt and item in both, and a manual edit survives a folder change and back.
export function swapFolder(draft, folder, maps) {
  let { prompt, base, rule, item } = draft;
  const to = maps?.bases?.[folder];
  if (to && base) { prompt = swapBase(prompt, base, to); base = to; }
  const rl = maps?.rules?.[folder];
  if (rl && rule) { prompt = swapRules(prompt, rule, rl); rule = rl; }
  if (maps?.items?.[folder]) item = maps.items[folder];
  return { prompt, base, rule, item };
}

// The page preview, clipboard and MCP start all append instructions in the same format.
export function launchPrompt(prompt, extra) {
  const base = prompt.trimEnd();
  const note = String(extra || '').trim();
  return note ? `${base}\n\nAlso:\n${note}` : base;
}
