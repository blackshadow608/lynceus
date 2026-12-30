import { fileURLToPath } from 'node:url';
import { feature, featureItems } from './model.mjs';
import { scanVault } from './vault.mjs';
import { ingest } from './store.mjs';
import { prCacheOnly } from './stagegit.mjs';
import { workflowProfileDirs } from './workflow-config.mjs';
import { profileNow, profileReading } from './profile.mjs';

// `npm run -s tickets -- <repo>/<slug>`: the queue items of a feature as the queue and the Queue page read them
// (`featureItems`, build: false: no model pick, no `claude -p`, no `gh`). Read-only: writes nothing to the vault.
// The end of a key is enough when only one feature has it.

const SOURCE = { note: 'set in the note', picked: 'picked', picking: 'picked when started', default: 'picked when started' };
const runWords = (run) => `${run.model || '-'} / ${run.effort || '-'} (${SOURCE[run.source] || run.source})`;

// The fields of F13 (Workflow 02 Task format) the parser did not find in a ticket.
function missingOf(t) {
  const out = [];
  if (!t.status) out.push('**Status:**');
  if (!t.hasBlockedBy) out.push('**Blocked by:**');
  if (!t.repo) out.push('**Repo:**');
  if (!t.note.model) out.push('**Model:**');
  if (!t.note.effort) out.push('**Effort:**');
  if (!t.total) out.push('## Done when boxes');
  return out;
}

// The last line of an item. "Cannot start" is for what is wrong and needs a fix; a normal wait is no error:
// `starts when 02 is done` (the Queue page's words) and `waits: <why>` (needs you, in progress, answers, closed feature).
function stateLine(i, t, byRel, byNum) {
  if (i.done) return 'done';
  // The queue ignores a number that names no ticket, but the ticket file is wrong: fix it.
  const unknown = t ? t.blockedBy.filter((n) => !byNum[n]) : [];
  if (unknown.length) return `Cannot start: blocked by ${unknown.join(', ')}, no such ticket`;
  if (i.ready) return 'ready';
  if (t) {
    const noFolder = /folder|worktree/.test(i.why || '');
    if (noFolder || !i.dir) return `Cannot start: ${noFolder ? i.why : 'no folder or worktree'}`;
    if (i.after?.length) {
      const nums = i.after.map((r) => byRel[r]?.num || r);
      return `starts when ${nums.join(', ')} ${nums.length > 1 ? 'are' : 'is'} done`;
    }
    if (/^Unknown provider/.test(i.why)) return `Cannot start: ${i.why}`;
    return `waits: ${i.why}`;
  }
  return /^(blocked:|already in progress|the feature is closed)/.test(i.why) ? `waits: ${i.why}` : `Cannot start: ${i.why}`;
}

// The key `arg` names, or the end of one when only one key has it: { key } or { why, keys } (the keys that fit, or all).
export function resolveKey(arg, keys = scanVault().features.map((f) => f.key)) {
  const hits = keys.includes(arg) ? [arg] : keys.filter((k) => arg && k.endsWith('/' + arg));
  if (hits.length === 1) return { key: hits[0] };
  return { why: arg ? (hits.length ? `"${arg}" fits more than one feature.` : `No feature "${arg}".`) : 'Name a feature.', keys: hits.length ? hits : keys };
}

// Returns { text, code }: code 1 for no key or an unknown key (the text lists the feature keys).
export function ticketsText(arg) {
  return renderTickets(resolveKey(arg));
}

function renderTickets(r) {
  if (!r.key) return { code: 1, text: `${r.why} Usage: npm run -s tickets -- <repo>/<slug>\nKeys:\n  ${r.keys.join('\n  ')}` };
  // `feature` and `featureItems` read the vault with its sessions (`load`), as the pages do.
  const f = feature(r.key, { visit: false });
  const { items } = featureItems(f.key);
  const byRel = Object.fromEntries(f.tickets.map((t) => [t.rel, t]));
  const byNum = Object.fromEntries(f.tickets.map((t) => [t.num, t]));
  const lines = [`feature: ${f.title}`, `stage: ${f.stage}`, `Stages: ${f.stages.map(s => s.label).join(' → ')}`, `folders: ${f.startDirs.join(', ') || '(none)'}`];
  if (!items.length) lines.push('', 'No tickets and no #ai tasks.');
  for (const i of items) {
    const t = byRel[i.id];
    lines.push('', `${t ? 'ticket' : 'task'}: ${i.label}`, `  file: ${i.doc}`);
    if (t) lines.push(`  status: ${t.status || '(none)'} -> ${t.state}`, `  blocked by: ${t.blockedBy.join(', ') || 'none'}`);
    else lines.push(`  status: ${i.done ? 'done' : 'open'}`);
    lines.push(
      `  repo: ${i.repo || '-'}`,
      `  model / effort: ${runWords(i.run)}`,
      `  research: ${i.research ? `${i.research.mark || 'none'} (phase ${i.phase || 'none'})` : 'none'}`,
      `  ${stateLine(i, t, byRel, byNum)}`,
    );
    if (t) { const m = missingOf(t); if (m.length) lines.push(`  missing: ${m.join(', ')}`); }
  }
  return { code: 0, text: lines.join('\n') };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Only the command line stays off `gh`: the running server imports this module and must keep its PR polling.
  prCacheOnly();
  await ingest();
  const arg = process.argv[2] || '';
  const { features, links } = scanVault({ withSessions: true });
  const resolved = resolveKey(arg, features.map(f => f.key));
  const selected = features.find(f => f.key === resolved.key);
  if (selected) {
    const dirs = workflowProfileDirs(selected.repo, selected.worktrees, () => links.forFeature(selected));
    await Promise.all(dirs.filter(profileReading).map(profileNow));
  }
  const { text, code } = renderTickets(resolved);
  // model.mjs starts timers on import; exit after stdout is flushed.
  (code ? process.stderr : process.stdout).write(text + '\n', () => process.exit(code));
}
