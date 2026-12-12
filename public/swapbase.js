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
