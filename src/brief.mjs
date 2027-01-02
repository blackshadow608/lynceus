import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { feature, planRules, fillTpl, withReview } from './model.mjs';
import { readDoc, handoffsOf, scanVault } from './vault.mjs';
import { ingest } from './store.mjs';
import { config, workflow } from './config.mjs';

// The resume brief: what a new planning session must know so it does not ask about
// things already decided. Built on demand from the notes and the session logs; never stored.

const WORDS = { 'needs-me': 'For me', doing: 'In progress', review: 'In review', blocked: 'Blocked', ready: 'Ready', todo: 'To do' };
const OPEN = Object.keys(WORDS);
const MAX = { open: 25, done: 8, sessions: 5, docs: 10, handoffs: 3 };

const day = (ts) => (ts ? new Date(ts).toLocaleDateString('en-CA') : '');
const stamp = () => new Date().toLocaleString('sv-SE').slice(0, 16);
const more = (n, where) => (n > 0 ? [`- … ${n} more in ${where}`] : []);

function openWork(f) {
  const local = (rel) => (f.folder && rel.startsWith(f.folder + '/') ? rel.slice(f.folder.length + 1) : rel);
  const items = [
    ...f.tickets.map((t) => ({ state: t.state, text: `Ticket ${t.num} ${t.title} (\`${local(t.rel)}\`)${t.state === 'blocked' ? ` — waits for ${t.blockedBy.join(', ')}` : ''}` })),
    ...f.tasks.map((t) => ({
      state: t.owner === 'me' && (t.state === 'todo' || t.state === 'doing') ? 'needs-me' : t.state,
      text: `${t.label}${t.blockedWhy ? ` — blocked: ${t.blockedWhy}` : ''}${t.ctx ? ` — ctx: ${t.ctx}` : ''}`,
    })),
  ].filter((i) => OPEN.includes(i.state)).sort((a, b) => OPEN.indexOf(a.state) - OPEN.indexOf(b.state));
  return [...items.slice(0, MAX.open).map((i) => `- ${WORDS[i.state]}: ${i.text}`), ...more(items.length - MAX.open, 'the home note')];
}

function doneWork(f) {
  const tasks = f.tasks.filter((t) => t.state === 'done').sort((a, b) => (b.doneDate || '').localeCompare(a.doneDate || ''));
  const result = (t) => t.sub.find((s) => s.key === 'result')?.value;
  const lines = tasks.slice(0, MAX.done).map((t) => `- ${t.doneDate ? t.doneDate + ' ' : ''}${t.label}${result(t) ? ` — result: ${result(t)}` : ''}`);
  const tickets = f.tickets.filter((t) => t.state === 'done').map((t) => `${t.num} ${t.title}`);
  if (tickets.length) lines.unshift(`- Tickets done: ${tickets.join(' · ')}`);
  return [...lines, ...more(tasks.length - MAX.done, 'the home note')];
}

function sessionsOf(f) {
  const real = f.sessionList.filter((s) => s.prompts > 0 && s.reasons.some((r) => r !== 'read'));
  return real.slice(0, MAX.sessions).map((s) => `- ${day(s.endTs || s.startTs)} ${s.title}${s.branch ? ` · branch \`${s.branch}\`` : ''} · ${s.prompts} prompt${s.prompts === 1 ? '' : 's'}${s.active ? ' · running now' : ''}`);
}

export function briefText(f) {
  const abs = (rel) => path.join(config.vault, rel);
  const homeText = f.home ? readDoc(f.home) || '' : '';
  const headings = [...homeText.matchAll(/^## +(.+)$/gm)].map((m) => m[1].trim());
  const about = f.kv.filter((k) => !/^(stage|now|next)$/i.test(k.key));
  const p = f.progress;
  const openQ = f.questions.filter((q) => !q.answered);
  const answered = f.questions.filter((q) => q.answered);
  const docs = f.planDocs.filter((d) => d !== f.home);
  const handoffs = handoffsOf(f).slice(0, MAX.handoffs);
  const next = f.next || (f.nextStep ? `${f.nextStep.text} (first open item, not written in the note)` : '');

  const out = [
    `# Resume brief: ${f.title}`, '',
    `Built ${stamp()} from the notes and the session logs. Home note: ${f.home ? `\`${abs(f.home)}\`` : 'none'}`, '',
    '## Summary', '',
    ...(about.length ? about.map((k) => `- **${k.key}:** ${k.value}`) : f.intro ? [f.intro] : ['The home note has no summary lines.']),
    ...(headings.length ? ['', `Sections of the home note: ${headings.join(' · ')}`] : []),
    '', '## State', '',
    `- Stage: ${f.kind === 'doc' ? 'single plan file, no stages' : `${f.stage} (${f.stageSource === 'note' ? 'set in the note' : 'guessed from the files'})`}`,
    ...(f.reviewState ? [`- Code review: ${f.reviewState}. ${f.reviewBlock || f.prBlock || f.manualPr || ''}`] : []),
    ...(p.total ? [`- Progress: ${p.done} of ${p.total} ${p.unit} done`] : []),
    ...(f.now ? [`- Now: ${f.now}`] : []),
    ...(next ? [`- Next: ${next}`] : []),
    ...(f.lastActivity ? [`- Last activity: ${day(f.lastActivity)}`] : []),
  ];
  const block = (title, lines) => (lines.length ? out.push('', `### ${title}`, '', ...lines) : 0);
  block('Open work', openWork(f));
  block('Done lately', doneWork(f));
  block('Latest sessions', sessionsOf(f));

  out.push('', `## Decisions (${f.decisions.length}) — settled`, '');
  out.push(...(f.decisions.length ? f.decisions.map((d) => `- ${d.date ? d.date + ' ' : ''}${d.text}${d.why ? ` — why: ${d.why}` : ''}`) : ['None written yet.']));
  // A `## Decision …` section is prose, not a list: point to it instead of guessing what it settles.
  const prose = headings.filter((h) => /^decision\b/i.test(h));
  if (prose.length) out.push('', `The home note also has decision text in these sections. Read them before you ask; they may still be open: ${prose.map((h) => `"${h}"`).join(', ')}.`);
  out.push('', `## Open questions (${openQ.length})`, '');
  out.push(...(openQ.length ? openQ.map((q, i) => `${i + 1}. ${q.text}`) : ['None.']));
  if (answered.length) out.push('', `## Answered questions (${answered.length}) — settled`, '', ...answered.map((q) => `- ${q.text}`));

  out.push('', '## Files', '');
  if (f.home) out.push(`- Home note: \`${abs(f.home)}\``);
  if (docs.length) out.push(`- Plan and spec files: ${docs.slice(0, MAX.docs).map((d) => `\`${abs(d)}\``).join(', ')}${docs.length > MAX.docs ? ` and ${docs.length - MAX.docs} more` : ''}`);
  if (f.tickets.length) out.push(`- Tickets: \`${abs(f.folder)}/issues/\` (${f.tickets.length} files)`);
  for (const n of f.workNotes) out.push(`- Work note of branch \`${n.branch}\`: \`${abs(n.rel)}\``);
  for (const h of handoffs) out.push(`- Handoff: \`${abs(h)}\``);
  return out.join('\n');
}

// The whole prompt for a new planning session: the `plan` template of workflow.json around the brief.
export function planPrompt(key) {
  const f = feature(key, { visit: false });
  if (!f) return null;
  const rules = planRules(key);
  // The brief goes in last: a line of it must never be taken for an empty bullet or a placeholder.
  const prompt = fillTpl(workflow().prompts?.plan || '{brief}', { ...rules?.vars, key: f.key, title: f.title, path: f.home ? path.join(config.vault, f.home) : '', brief: '{brief}' })
    .replace('{brief}', () => briefText(f));
  return { key: f.key, title: f.title, prompt, dir: rules?.dir || null, rules: rules?.rules || {} };
}

// `npm run brief -- <feature key>` prints the prompt, e.g. `claude "$(npm run -s brief -- webshop/checkout)"`.
// The end of a key is enough when only one feature has it: `client-analytics-reports`.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = process.argv[2] || '';
  const keys = scanVault().features.map((f) => f.key);
  const hits = keys.includes(arg) ? [arg] : keys.filter((k) => arg && k.endsWith('/' + arg));
  if (hits.length !== 1) {
    console.error(`${arg ? (hits.length ? `"${arg}" fits more than one feature.` : `No feature "${arg}".`) : 'Name a feature.'} Usage: npm run -s brief -- <key>\nKeys:\n  ${(hits.length ? hits : keys).join('\n  ')}`);
    process.exit(1);
  }
  await ingest();
  // model.mjs starts file watchers and a timer on import; exit after stdout is flushed.
  process.stdout.write(await withReview(hits[0], () => planPrompt(hits[0]).prompt) + '\n', () => process.exit(0));
}
