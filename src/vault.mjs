import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { stableMonitor } from './stable-monitor.mjs';
import path from 'node:path';
import { config, today as todayNow } from './config.mjs';
import { FACTS, factProse, workflowError, workflowFor } from './workflow-config.mjs';
import { reviewStatus, committedReviewHead } from './review-state.mjs';
import { activeWork } from './work-state.mjs';
import { worktreesOf } from './links.mjs';
import { featureBranch, profileOf, treeSettings } from './profile.mjs';
import { PR_URL, mainOf, isGitMain, hasRemote, branchDelivered, verifiedRelease, prFacts, prApproved, prMerged } from './stagegit.mjs';
import { TASK, fenced, subLines, wordsOf, ownerOf, weekOf, priorityOf, dateOf, leadingKey, isTicketKey } from './markers.mjs';

const readText = (rel) => {
  try { return fs.readFileSync(path.join(config.vault, rel), 'utf8'); } catch { return ''; }
};
const mtimeOf = (rel) => {
  try { return fs.statSync(path.join(config.vault, rel)).mtime.toISOString(); } catch { return null; }
};
const listDir = (rel) => {
  try { return fs.readdirSync(path.join(config.vault, rel), { withFileTypes: true }).filter((e) => !e.name.startsWith('.')); } catch { return []; }
};

function walkMd(rel, out = []) {
  for (const e of listDir(rel)) {
    const p = `${rel}/${e.name}`;
    if (e.isDirectory()) walkMd(p, out);
    else if (e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

// ---- markdown readers ------------------------------------------------------

const titleOf = (md, fallback) => md.match(/^# +(.+)$/m)?.[1].trim() || fallback;

function headOf(md) {
  const lines = md.replace(/^# .*$/m, '').split('\n');
  const code = fenced(lines);
  const i = lines.findIndex((line, n) => !code[n] && /^## /.test(line));
  return (i < 0 ? lines : lines.slice(0, i)).join('\n');
}

// Both the reader and the writer must distinguish Stage from Stage history.
export function headerField(line) {
  const m = line.replace(/\r$/, '').match(/^\*\*([^*]+?):?\*\*:?(?:\s+(.+))?$/);
  return m && { key: m[1].trim(), value: m[2]?.trim() };
}

// `**Key:** value` lines above the first section: Goal, Status, Stage, ...
function keyValues(md) {
  const out = [];
  const lines = headOf(md).split('\n');
  const code = fenced(lines);
  for (const [i, line] of lines.entries()) {
    if (code[i]) continue;
    const field = headerField(line);
    if (field?.value !== undefined) out.push(field);
  }
  return out;
}

function introOf(md) {
  const paras = headOf(md).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const p = paras.find((x) => !/^(\*\*[^*]+:?\*\*|[|>#-])/.test(x));
  return p ? p.replace(/\s+/g, ' ').slice(0, 500) : '';
}

function sections(md) {
  const out = [];
  let cur = null;
  for (const line of md.split('\n')) {
    const m = line.match(/^##+ +(.+)$/);
    if (m) { cur = { heading: m[1].trim(), lines: [] }; out.push(cur); } else if (cur) cur.lines.push(line);
  }
  return out;
}

// Top-level list items; indented lines are folded into their item.
// `line` is the item's own raw line, kept so an edit can find it again.
function listItems(lines) {
  const items = [];
  for (const line of lines) {
    const m = line.match(/^(?:[-*]|\d+\.) +(.+)$/);
    if (m) items.push({ line, text: m[1].trim() });
    else if (items.length && /^\s+\S/.test(line)) items[items.length - 1].text += ' ' + line.trim();
  }
  return items;
}

// Research before building. An item marked `research: first` (a sub-line; a ticket: `**Research:** first`)
// gets a research session first. That session writes `finding:` and `question:` lines under the item and
// turns the mark into `research: done`; I write an `answer:` line under each question.
//   phase  research: the research session is next · answers: questions wait for me · build: build it now
// `lines` are { key, value } in note order; an `answer` belongs to the question before it.
export function researchOf(mark, lines) {
  if (!mark) return null;
  const findings = [], questions = [];
  for (const { key, value } of lines) {
    if (/^findings?$/.test(key)) findings.push(value);
    else if (key === 'question') questions.push({ text: value, answer: null });
    else if (key === 'answer' && questions.length && !questions.at(-1).answer) questions.at(-1).answer = value;
  }
  const open = questions.filter((q) => !q.answer).length;
  const done = /^done\b/i.test(mark.trim());
  return { mark: mark.trim(), findings, questions, open, phase: !done ? 'research' : open ? 'answers' : 'build' };
}

// The research lines of a ticket: list lines in its `## Research` section.
function ticketResearch(md) {
  const mark = md.match(/^\*\*Research:\*\*\s*(.+)$/mi)?.[1] || '';
  const sec = sections(md).find((s) => /^research$/i.test(s.heading));
  const lines = (sec?.lines || []).map((l) => l.match(/^\s*[-*] ([a-z]+): (.+)$/)).filter(Boolean).map((m) => ({ key: m[1], value: m[2].trim() }));
  return researchOf(mark, lines);
}

// Task lines of a note, outside fenced code blocks. `line` is the full raw line: a write finds
// the line by it (`src/write.mjs`). `sub` are the `key: value` sub-lines (`subLines`).
export function tasksOf(md, file) {
  const out = [];
  let section = '';
  const lines = md.split('\n');
  const code = fenced(lines);
  lines.forEach((line, n) => {
    if (code[n]) return;
    const h = line.match(/^##+ +(.+)$/);
    if (h) { section = h[1].trim(); return; }
    const m = line.match(TASK);
    if (!m) return;
    const text = m[4].trim();
    // Split the markers off the words a person reads.
    const [main, ctx] = wordsOf(text).split(/\s+—\s+ctx:\s+/);
    const lead = leadingKey(text);
    const sub = subLines(lines, n).map((k) => lines[k].match(/^\s+[-*] ([a-z][a-z ]*): (.+)$/)).filter(Boolean).map((x) => ({ key: x[1], value: x[2].trim() }));
    out.push({
      state: { x: 'done', X: 'done', '/': 'doing', '-': 'cancelled' }[m[2]] || 'todo',
      line, text, label: main, file, section, sub, blockedWhy: null,
      ctx: ctx?.replace(/\s+—\s+\[.*$/, '').trim() || null,
      // `lead`: the leading key (DEV, FIX, ABC-123), `key`: that key when it is a ticket.
      lead, key: lead && isTicketKey(lead) ? lead : null,
      owner: ownerOf(text), week: weekOf(text), priority: priorityOf(text),
      due: dateOf(text, '📅'), doneDate: dateOf(text, '✅'),
    });
  });
  // A `blocked:` sub-line holds an open task until someone removes the line.
  for (const t of out) {
    t.research = researchOf(t.sub.find((s) => s.key === 'research')?.value, t.sub);
    t.blockedWhy = t.sub.find((s) => s.key === 'blocked')?.value || null;
    if (t.blockedWhy && (t.state === 'todo' || t.state === 'doing')) t.state = 'blocked';
  }
  return out;
}

function decisionsOf(md) {
  const out = [];
  for (const s of sections(md)) {
    // "Decisions needed from …" lists questions, not decisions.
    if (!/^decisions/i.test(s.heading) || /needed/i.test(s.heading)) continue;
    for (const { text: item } of listItems(s.lines)) {
      const m = item.match(/^(\d{4}-\d{2}-\d{2})[\s·:—-]*(.+)$/);
      const text = m ? m[2] : item;
      const why = text.match(/^(.*?)\s+—\s+why:\s+(.+)$/i);
      out.push({ date: m?.[1] || null, text: why ? why[1] : text, why: why?.[2] || null });
    }
  }
  return out;
}

function questionsOf(md, file) {
  const out = [];
  for (const s of sections(md)) {
    if (!/question|decisions? needed|open decisions?/i.test(s.heading)) continue;
    for (const item of listItems(s.lines)) {
      const text = item.text.replace(/^\[.\] /, '');
      out.push({
        text: text.replace(/~~/g, ''), answered: text.startsWith('~~') || /^\[[xX]\] /.test(item.text),
        line: item.line, file,
      });
    }
  }
  return out;
}

function ticketOf(rel) {
  const md = readText(rel);
  const name = path.basename(rel, '.md');
  const num = name.match(/^(\d+)/)?.[1] || name;
  const field = (k) => md.match(new RegExp(`^\\*\\*${k}:\\*\\*\\s*(.+)$`, 'mi'))?.[1].trim() || '';
  const status = field('Status');
  const blocked = field('Blocked by');
  const boxes = tasksOf(md, rel);
  const live = boxes.filter((b) => b.state !== 'cancelled');
  return {
    num, rel,
    title: titleOf(md, name).replace(/^\d+\s*[—–-]\s*/, '').replace(/`/g, ''),
    status,
    hasBlockedBy: !!blocked,
    blockedBy: /^none/i.test(blocked) ? [] : (blocked.match(/^\d+(?:\s*,\s*\d+)*/)?.[0].split(/\s*,\s*/) || []),
    owner: md.match(/owner #(me|ai)\b/)?.[1] || null,
    // Model and effort for the session that does it; empty = the tool picks (src/pick.mjs).
    note: { provider: field('Provider').toLowerCase(), model: field('Model'), effort: field('Effort') },
    // `**Repo:** <repo>`: the ticket runs in the feature's worktree of that repo, like a task's `repo:` line.
    repo: field('Repo').replace(/`/g, '').split(/\s+/)[0] || null,
    research: ticketResearch(md),
    done: live.filter((b) => b.state === 'done').length,
    total: live.length,
    doing: boxes.some((b) => b.state === 'doing'),
    mtime: mtimeOf(rel),
  };
}

const explicitDone = /^(done|merged|closed|delivered)/i;
export const awaitsOwner = status => /^(needs[- ]human|blocked on me)\b/i.test(status);

// done · review · needs-me · doing · blocked · ready · todo
function ticketStates(tickets) {
  const first = (t) => {
    const s = t.status.toLowerCase();
    if (/^(cancel|dropped|won.t do)/.test(s)) return 'cancelled';
    if (explicitDone.test(s)) return 'done';
    if (awaitsOwner(s)) return 'needs-me';
    if (t.total > 0 && t.done === t.total) return 'done';
    if (/^(implemented|in review|review|pr )/.test(s)) return 'review';
    if (/needs-human|needs human|blocked on me/.test(s)) return 'needs-me';
    if (t.doing || t.done > 0 || /in.progress/.test(s)) return 'doing';
    return /ready/.test(s) ? 'ready' : 'todo';
  };
  for (const t of tickets) t.state = first(t);
  // Propagate an explicit human hold even through a chain of tickets.
  // Normal dependency readiness and the manual-start rules remain separate.
  const dependents = new Map(), pending = [];
  for (const t of tickets) {
    if (t.state === 'needs-me') {
      t.humanHold = `Ticket ${t.num} needs you: ${t.status}`;
      pending.push(t);
    }
    for (const n of t.blockedBy) {
      if (!dependents.has(n)) dependents.set(n, []);
      dependents.get(n).push(t);
    }
  }
  for (const parent of pending) {
    for (const t of dependents.get(parent.num) || []) {
      if (t.humanHold || t.state === 'cancelled' || explicitDone.test(t.status)) continue;
      t.humanHold = parent.humanHold;
      t.state = 'blocked';
      pending.push(t);
    }
  }
  const byNum = Object.fromEntries(tickets.map((t) => [t.num, t]));
  for (const t of tickets) {
    if ((t.state === 'ready' || t.state === 'todo') && t.blockedBy.some((n) => byNum[n] && byNum[n].state !== 'done')) t.state = 'blocked';
  }
}

// ---- stages ----------------------------------------------------------------

const globRe = (g) => new RegExp('^' + g.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*') + '$', 'i');

const kvAll = (f, key) => f.kv.filter((k) => k.key.toLowerCase() === key).map((k) => k.value);

// What the git and PR rules read, built once per feature and only when a rule asks.
// `trees`: one entry per `## Worktrees` line (repo, main checkout, branch, remote). With no such line the feature's own
// repo is the one tree (branch: `featureBranch` in src/profile.mjs, as "Make worktree" names it): an old feature planted in the main checkout, or one whose worktree was
// removed, still needs its PR and its merge. A repo with no git folder has no tree; a feature already monitored ok or
// closed was delivered, so a removed worktree line does not send it back. `prs`: the `**PR:**` lines.
function deliveryOf(f, { delivered = false, guarded = false } = {}) {
  const one = (repo, branch) => {
    const main = mainOf(repo);
    if (!branch && f.slug) {
      if (guarded) {
        const tree = treeSettings({ repo, slug: f.slug });
        branch = tree.profile.reading ? null : tree.branch;
      } else branch = featureBranch(profileOf(main), f.slug);
    }
    return { repo, main, branch, remote: hasRemote(main) };
  };
  const trees = f.worktrees.length
    ? f.worktrees.map((w) => one(w.repo, w.branch))
    : f.repo && !delivered && isGitMain(mainOf(f.repo)) ? [one(f.repo)] : [];
  const prs = kvAll(f, 'pr').map((text) => ({ text, url: text.match(PR_URL)?.[0] || null }));
  // A closed feature asks nobody: no `gh` call for it.
  const closed = kvAll(f, 'closed').some(Boolean);
  const facts = (p) => (closed ? null : prFacts(p.url));
  return { trees, prs, facts, remote: prs.length > 0 || trees.some((t) => t.remote) };
}

// Shared by the stage rules, direct releases and the PR step. A tickets round is never a code review.
export function reviewFacts(f, source) {
  const { items } = activeWork(f, source);
  const last = f.rounds.find((r) => r.kind === 'code');
  return { items, built: items.length > 0 && items.every((t) => t.state === 'done'),
    clean: !!last && ['fixed', 'clean'].includes(last.status) && f.rounds.every(r => r.kind === 'tickets' || r.done === r.total) };
}

function singleRepo(f) {
  const own = (repo) => !repo || repo === f.repo;
  return kvAll(f, 'repo').every((repo) => own(repo.replace(/`/g, '')))
    && f.worktrees.every((w) => own(w.repo)) && f.rounds.every((r) => own(r.repo))
    && f.tickets.every((t) => own(t.repo)) && f.tasks.map(taskRepo).every((repo) => own(repo) || repo === 'none');
}

// Direct, single-repo installations only. A task-only feature may have no
// review folder. Never bypass an existing review, PR or monitoring policy.
export function cleanupEligible(f) {
  if (f.kind !== 'feature' || !singleRepo(f) || f.worktrees.length > 1 ||
      ['pr', 'delivery', 'monitoring'].some(key => kvAll(f, key).length)) return false;
  const { built, clean } = reviewFacts(f);
  return built && (clean || (!f.tickets.length && !f.rounds.length)) &&
    f.tasks.every(t => ['done', 'cancelled'].includes(t.state)) &&
    f.rounds.every(r => r.comments.every(c => c.state === 'done'));
}

// The PR step of the Review tab, from the notes and git only (no `gh`):
// `remote` = the feature's repo (or one of its worktrees) has a remote, or the note has a `**PR:**` line,
// `urls` = the PR links of the `**PR:**` lines.
export function prStepOf(f) {
  const { built, clean } = reviewFacts(f);
  const lines = kvAll(f, 'pr');
  const urls = [...new Set(lines.flatMap((t) => t.match(new RegExp(PR_URL.source, 'g')) || []))];
  const remote = lines.length > 0 || [f.repo, ...f.worktrees.map((w) => w.repo)].some((r) => r && hasRemote(mainOf(r)));
  return { built, clean, remote, urls };
}

// A configured path can skip planning steps, but cannot supply evidence for these facts.
const requiresProof = (fact) => ['allTicketsDone', 'reviewed', 'delivered', 'monitored'].includes(fact)
  || /^(checks|file):/.test(fact);

// Each stage's done fact reads the notes and git.
function stagesOf(f, sessionsFor) {
  const local = f.docs.map((d) => (f.folder ? d.rel.slice(f.folder.length + 1) : path.basename(d.rel)));
  // Only a feature has a worktree and a PR; a project or a plan file has none.
  const isFeature = f.kind === 'feature';
  const closedNote = kvAll(f, 'closed').some(Boolean);
  const monitoredOk = /^\d{4}-\d{2}-\d{2}\s+ok\b/i.test(kvAll(f, 'monitored').at(-1) || '');
  const evidence = kvAll(f, 'delivery');
  const direct = isFeature && !kvAll(f, 'pr').length && evidence.some((line) => /^direct\b/i.test(line));
  const policies = direct ? kvAll(f, 'monitoring').filter(v => /^github-stable\b/.test(v)) : [];
  const { stages: defs, source: workflowSource, errors: workflowErrors } = workflowFor(f.repo, {
    monitor: !!policies.length, worktrees: f.worktrees, sessionsFor,
  });
  const { items, built, clean } = reviewFacts(f, workflowSource);
  const invalid = workflowError(workflowErrors);
  const guarded = workflowSource !== 'builtin' || !!invalid;
  const pin = kvAll(f, 'stage')[0];
  const said = pin?.toLowerCase();
  // Only legacy built-in pins can have text after the stage name.
  const names = (s) => [s.id, s.label, ...(Array.isArray(s.aliases) ? s.aliases : [])]
    .filter((w) => typeof w === 'string' && w).map((w) => w.toLowerCase());
  const explicit = said ? defs.findIndex(s => names(s).some(w => guarded ? said === w : said.startsWith(w))) : -1;
  const stalePin = pin && explicit < 0 ? { word: pin, labels: defs.map((s) => s.label) } : null;
  const pinned = defs[explicit];
  const pinnedFinal = pinned?.final && pinned.done === 'closed';
  const checkDirect = direct && built && clean && (((guarded || explicit < 0) && !closedNote) ||
    (policies.length && (closedNote || pinned?.done === 'monitored' || pinnedFinal)));
  const release = checkDirect && evidence.length === 1 && singleRepo(f)
    ? verifiedRelease(mainOf(f.repo), evidence[0], f.worktrees.map((w) => w.branch).filter(Boolean)) : null;
  const reviewState = isFeature && !closedNote && !release && defs.some(s => s.done === 'reviewed')
    ? reviewStatus(f) : null;
  const stamped = f.rounds.find(r => r.kind === 'code')?.codeState != null;
  const monitoring = stableMonitor(config.dataDir, f.key, policies, release, closedNote);
  let delivery = null;
  // An old monitor result must not hide a withdrawn release when the worktree is gone.
  const dl = () => (delivery ||= deliveryOf(f, { guarded, delivered: (!guarded && monitoredOk && !direct) || closedNote }));
  // A short sequence may have no build or review stage. Its delivery action
  // and its delivery fact still need all outstanding work resolved.
  let deliveryBlock = null;
  if (guarded && (isFeature || f.kind === 'project') && !closedNote) {
    if (!built) {
      deliveryBlock = 'Finish the tickets and tasks before delivery.';
    } else if (f.rounds.some(r => r.done < r.total)) {
      deliveryBlock = 'Resolve the open review comments before delivery.';
    }
  }
  // A local review never approves a different open PR head. Historical
  // merges and direct releases have independent delivery evidence.
  const approvalGap = () => {
    if (reviewState !== 'current') return null;
    for (const p of dl().prs) {
      const facts = dl().facts(p);
      if (!prApproved(facts) || prMerged(facts)) continue;
      if (facts.error || !facts.headRefOid) return 'PR head unverified. Check the linked PR and its approval before delivery.';
      if (!committedReviewHead(f)) return 'Local edits are outside the approved PR. Check the linked PR before delivery.';
      if (facts.headRefOid !== committedReviewHead(f)) return 'PR head differs from the reviewed HEAD. Check the linked PR and approval for this revision.';
    }
    return null;
  };
  const test = (rule) => {
    // A closed feature asks no PR and no git: what it needed is held, so its stage can reach Done.
    if (closedNote && isFeature && (rule === 'reviewed' || rule === 'delivered')) return true;
    // Plant: a `## Worktrees` line, or a repo that has no git folder (its feature keeps only its note). A feature that
    // is monitored or closed was planted: "Remove worktree" takes its line out and must not send it back to Plant.
    // A feature that already has work (tickets, tasks, or a file besides its home note: a spec, a plan) was planted
    // in the main checkout, before "Make worktree" existed: it starts sessions as before and keeps its stage.
    if (rule === 'planted') return !isFeature || f.worktrees.length > 0 || monitoredOk || closedNote || items.length > 0 || f.docs.some((d) => d.rel !== f.home) || !isGitMain(mainOf(f.repo));
    // A feature has a plan when it has work, its home note is itself a spec or plan file inside its folder, it has a file
    // besides its home note (not a review round), an `**Approach:**` line with text, or a decision. A new note has none.
    // A project or a plan file keeps the old rule: a home note is a plan.
    if (rule === 'hasPlan') {
      if (!isFeature) return !!f.home || items.length > 0;
      return items.length > 0 || (!!f.home && !!f.folder && f.home.startsWith(`${f.folder}/`))
        || f.docs.some((d) => d.rel !== f.home && !(f.folder && d.rel.startsWith(`${f.folder}/reviews/`) && ROUND_RE.test(path.basename(d.rel))))
        || kvAll(f, 'approach').some(Boolean) || f.decisions.length > 0;
    }
    if (rule === 'hasTickets') return items.length > 0;
    if (rule === 'allTicketsDone') return built;
    // Build and review: every ticket done, the last review round has no open comment, and a PR (a repo with a
    // remote, or any `**PR:**` line) is written down and approved. A tickets round is no code review.
    if (rule === 'reviewed') {
      if (!built || !clean) return false;
      if (!isFeature || release) return true;
      // Preserve historical deliveries, including merged PRs. A newer snapshot
      // cannot take an unfinished feature past a stale review.
      const d = dl();
      if (stamped && reviewState !== 'current' && !(monitoredOk && !guarded && !direct) &&
          (!(d.trees.length || d.prs.length) || !test('delivered'))) return false;
      return !d.remote || (d.prs.length > 0 && d.prs.every((p) => prApproved(d.facts(p))) && !approvalGap());
    }
    // Deliver: a local repo, the feature branch is in the branch of the main checkout; a repo with a remote, every PR is merged.
    if (rule === 'delivered') {
      if (deliveryBlock) return false;
      if (!isFeature || release) return true;
      const d = dl();
      if (direct && !d.trees.length) return false;
      if (d.remote && !(d.prs.length > 0 && d.prs.every((p) => prMerged(d.facts(p))))) return false;
      return d.trees.filter((t) => !t.remote).every((t) => t.branch && isGitMain(t.main) && branchDelivered(t.main, t.branch));
    }
    // Monitor: the last `**Monitored:** YYYY-MM-DD ok …` line.
    if (rule === 'monitored') return monitoring ? monitoring.status === 'passed' : monitoredOk;
    if (rule === 'closed') return closedNote;
    if (rule.startsWith('file:')) return rule.slice(5).split('|').some((g) => local.some((p) => globRe(g).test(p)));
    // `checks:<file>`: the file exists, has checkbox lines, and every one that is not cancelled is ticked.
    if (rule.startsWith('checks:')) {
      const boxes = f.docs.filter((d, j) => rule.slice(7).split('|').some((g) => globRe(g).test(local[j])))
        .flatMap((d) => tasksOf(readText(d.rel), d.rel)).filter((t) => t.state !== 'cancelled');
      return boxes.length > 0 && boxes.every((t) => t.state === 'done');
    }
    return false; // `end`: the last stage has nothing after it
  };
  // Keep the built-in pin path lazy. Overrides need the same proof for computed
  // progress, manual jumps, auto moves and pins already present on disk.
  const done = guarded || explicit < 0 ? defs.map(s => test(s.done)) : null;
  const gate = guarded ? defs.findIndex((s, i) => requiresProof(s.done) && !done[i]) : -1;
  const missing = gate < 0 ? null : (defs[gate].done === 'delivered' && deliveryBlock) || `Complete ${defs[gate].label} first (${defs[gate].done}).`;
  const blockedPin = gate >= 0 && explicit > gate ? `Cannot use the stage "${pin}". ${missing}` : null;
  const workflowBlock = invalid || (stalePin && `Remove the unknown stage "${stalePin.word}" first.`);
  const closeBlock = workflowBlock || missing;
  let ahead = [];
  let moved = null;
  let at = explicit;
  if (blockedPin) {
    at = gate;
  } else if (explicit >= 0) {
    if (monitoring && monitoring.status !== 'passed' && pinnedFinal) {
      const monitor = defs.findIndex(s => s.done === 'monitored');
      if (monitor >= 0) at = monitor;
    }
    if (!workflowBlock) {
      while (at < defs.length - 1 && defs[at].auto === true && (done?.[at] ?? test(defs[at].done))) at++;
    }
    if (at > explicit) moved = { from: defs[explicit].label, to: defs[at].label };
  } else {
    at = done.indexOf(false);
    // Plant and Deliver can hold with nothing to show (no git folder).
    ahead = defs.filter((s, i) => at >= 0 && i > at && done[i] && !['planted', 'delivered'].includes(s.done)).map(s => s.label);
  }
  const stages = defs.map((s, i) => ({
    id: s.id, label: s.label, state: at < 0 || i < at ? 'done' : i === at ? 'current' : 'todo',
    ...(missing && i > gate ? { blockedBy: missing } : {}),
  }));
  const RULES = { ...FACTS };
  if (!isFeature) RULES.hasPlan = 'a home note or an active ticket or task exists';
  if (workflowSource === 'builtin' && f.tickets.length && f.tasks.length) {
    RULES.allTicketsDone = 'every active ticket is done (tasks outside tickets are separate)';
    RULES.reviewed = FACTS.reviewed.replace('every ticket and task is done', RULES.allTicketsDone);
  }
  if (monitoring) RULES.monitored = monitoring.reason;
  if (release) {
    RULES.reviewed = 'work is complete and the last code review has no open comments';
    RULES.delivered = `Git confirms direct release ${release.tag} at ${release.commit} on main`;
  }
  stages.forEach((s, i) => {
    const rule = defs[i].done;
    const globs = /^(file|checks):/.test(rule) ? rule.slice(rule.indexOf(':') + 1).split('|') : [];
    s.done = rule;
    s.rule = RULES[rule] || factProse(rule);
    if (defs[i].next) s.next = defs[i].next;
    if (Array.isArray(defs[i].aliases)) s.aliases = defs[i].aliases;
    s.final = !!defs[i].final;
    s.auto = !!defs[i].auto;
    // Build and review: while a ticket is open the work is the open work (Work tab); when every ticket is done the
    // work is the review (Review tab, where the round files are), and only then is a review session offered.
    const inBuild = rule === 'reviewed' && !built;
    const work = inBuild || rule === 'hasTickets' || rule === 'allTicketsDone';
    s.tab = defs[i].tab || (defs[i].view || work ? 'work' : rule === 'hasPlan' ? 'plan' : rule === 'reviewed' ? 'review' : null);
    // A stage can name the session that does its work: a prompt in workflow.json and a button label.
    s.start = inBuild && defs[i].start === 'review' ? null : defs[i].start || null;
    s.startLabel = s.start ? defs[i].startLabel || null : null;
    // Tickets shows the whole list; Build shows what is still open.
    s.view = s.tab === 'work' ? defs[i].view || (rule === 'hasTickets' ? 'all' : 'open') : null;
    s.files = rule === 'reviewed' ? f.rounds.map((r) => r.rel).reverse() : f.docs.filter((d, j) => globs.some((g) => globRe(g).test(local[j]))).map((d) => d.rel);
  });
  const now = stages.find((s) => s.state === 'current');
  const unverified = checkDirect && !release && (now?.done === 'reviewed' || now?.done === 'delivered');
  const pending = ['reviewed', 'delivered'].includes(now?.done);
  const prBlock = pending && built && clean ? approvalGap() : null;
  const reviewBlock = pending && built && clean && reviewState && reviewState !== 'current'
    ? (reviewState === 'stale' ? 'Code changed since review.' : 'Reviewed code state is unknown.') : null;
  return { stages, ahead, moved, release, monitoring, unverified, reviewState, reviewBlock, prBlock, stamped, workflowSource, workflowErrors, stalePin,
    workflowBlock, deliveryBlock, closeBlock, blockedPin, source: explicit >= 0 && !blockedPin ? 'note' : 'files',
    current: now?.label || defs.at(-1).label, finished: !closeBlock && (!now || now.final) };
}

// ---- review rounds -----------------------------------------------------------

// `<folder>/reviews/round-N.md`: my comments on a feature, one `- [ ]` line each. A fix session
// ticks its line and adds a `result:` sub-line, as an #ai task does, so the task reader serves both.
export const roundFile = (folder, n) => `${folder}/reviews/round-${n}.md`;
export const ROUND_RE = /^round-(\d+)\.md$/;

// A loose home stays in place. Its sibling becomes a feature directory on first save.
export function reviewFolder(f) {
  if (!f.folder && (f.kind !== 'feature' || f.home !== 'Plans/' + f.key + '.md')) return null;
  const rel = f.folder || 'Plans/' + f.key;
  if (!rel || !/^Plans\/[^/]+(?:\/[^/]+)?$/.test(rel) || (!f.folder && ['issues', 'reviews'].includes(f.slug))) return null;
  let dir = config.vault;
  for (const part of [...rel.split('/'), 'reviews']) {
    if (part === '.' || part === '..') return null;
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) return null;
  }
  if (!f.folder && !fs.lstatSync(path.join(config.vault, f.home), { throwIfNoEntry: false })?.isFile()) return null;
  return rel;
}

function roundsOf(f) {
  if (!f.folder) return [];
  const dir = `${f.folder}/reviews/`;
  return f.docs.filter((d) => d.rel.startsWith(dir) && ROUND_RE.test(d.rel.slice(dir.length)))
    .map((d) => {
      const n = Number(d.rel.slice(dir.length).match(ROUND_RE)[1]);
      const md = readText(d.rel);
      const all = tasksOf(md, d.rel).map((t) => ({ ...t, round: n, result: t.sub.find((x) => x.key === 'result')?.value || null }));
      // `comments` are the live ones: counts, fixes and queues use them. `dropped` are only listed.
      const comments = all.filter((t) => t.state !== 'cancelled'), dropped = all.filter((t) => t.state === 'cancelled');
      const done = comments.filter((c) => c.state === 'done').length;
      const date = md.match(/^\*\*Date:\*\*\s*(\S+)/m)?.[1] || null;
      // A round read from a PR ("Read PR comments") names it: `**PR:** <url> …`. Its fix sessions push to that PR.
      const prs = md.match(/^\*\*PR:\*\*(.*)$/m)?.[1].match(new RegExp(PR_URL.source, 'g')) || [];
      // `**Repo:** <repo>`: the repo the round reviewed (a feature with worktrees in two repos); none = the feature's own.
      const repo = md.match(/^\*\*Repo:\*\*\s*`?([\w.-]+)`?/m)?.[1] || null;
      // `**Kind:** tickets`: a review of the tickets before the build (its fix changes notes, not code); no line = a code round.
      const kind = /^\*\*Kind:\*\*\s*tickets\b/im.test(md) ? 'tickets' : 'code';
      // Existing agent rounds use the F14 heading and an empty Comments section.
      const explicit = keyValues(md).some(k => k.key === 'Review' && k.value === 'No findings');
      const legacy = md.match(/^# Review round (\d+)\b/i)?.[1] === String(n) && /^## Comments\s*$/m.test(md)
        && /^## Comments\s*(?:Nothing found\.?|No findings\.?)?\s*$/i.test(md.slice(md.indexOf('## Comments')));
      const clean = !all.length && (explicit || legacy);
      const stamps = [...md.matchAll(/^\*\*Code state:\*\*[ \t]*(.*)$/gim)];
      const unique = stamps.length === 1 && !/^## /m.test(md.slice(0, stamps[0].index)) &&
        (md.match(/^\*\*Repo:\*\*/gim) || []).length === Number(!!repo);
      const codeState = unique ? stamps[0][1] : stamps.length ? 'unknown' : null;
      return { n, rel: d.rel, date, repo, kind, codeState, prs, mtime: d.mtime, comments, dropped, done, total: comments.length,
        status: clean ? 'clean' : all.length && done === comments.length ? 'fixed' : comments.some((c) => c.state !== 'todo') ? 'fixing' : 'open' };
    }).sort((a, b) => b.n - a.n);
}

export const planningNext = 'Start a planning session: agree on the problem and the approach, then write the spec and the tickets.';
export const planningNow = date => `Created ${date}. Not planned yet.`;
// The mark on a loose feature in addition to the older Stage line.
export const KIND_LINE = /^\*\*Kind:\*\*\s*feature\b/im;
export const isFeatureNote = (md) => /^\*\*Stage:\*\*/m.test(md) || KIND_LINE.test(md);

// ---- features --------------------------------------------------------------

function build(base) {
  const f = { tickets: [], tasks: [], decisions: [], questions: [], kv: [], intro: '', workNotes: [], ...base };
  const md = f.home ? readText(f.home) : '';
  // No heading in the file: make the folder name readable.
  const fallback = (f.slug || f.repo).replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
  f.title = titleOf(md, fallback).replace(/\s+[—–-]\s+(project|plan|spec|design|pipeline design|investigation index)$/i, '');
  f.kv = keyValues(md);
  f.intro = introOf(md);
  f.decisions = decisionsOf(md);
  f.questions = questionsOf(md, f.home);
  f.tasks = f.home ? tasksOf(md, f.home) : [];
  f.worktrees = worktreesOf(md);
  const sections = md.split(/^##+\s+Worktrees[ \t]*$/im).slice(1);
  f.unclearTree = sections.length > 1 || sections.some(s =>
    s.split(/^##+ /m, 1)[0].split('\n').filter(line => line.trim()).length !== f.worktrees.length);
  f.docs = f.docRels.map((rel) => ({ rel, mtime: mtimeOf(rel) }));
  delete f.docRels;
  // A project's document list includes its features. Only its own issues are project tickets.
  const issuesDir = f.folder ? path.join(f.folder, 'issues') : null;
  f.tickets = f.docs.filter((d) => path.dirname(d.rel) === issuesDir)
    .map((d) => ticketOf(d.rel)).sort((a, b) => a.num.localeCompare(b.num));
  ticketStates(f.tickets);
  f.rounds = roundsOf(f);
  return f;
}

function workNotesOf(repo) {
  return listDir(`Work/${repo}`).filter((e) => e.name.endsWith('.md')).map((e) => {
    const rel = `Work/${repo}/${e.name}`;
    const md = readText(rel);
    return { branch: e.name.slice(0, -3), rel, mtime: mtimeOf(rel), md, tasks: tasksOf(md, rel) };
  });
}

// Tasks, queue scope and stage evidence share one owner. A feature or plan
// file wins over the project, whose document list includes its children.
export function noteOwnerOf(vault) {
  const owners = new Map();
  for (const f of vault.features) {
    for (const { rel } of f.docs) {
      if (!owners.has(rel) || owners.get(rel).kind === 'project') owners.set(rel, f);
    }
  }
  return file => owners.get(file) ?? null;
}

// Home and work notes already contribute to f.tasks. Keep other task rows
// separate so they can count toward progress without entering the queue.
function otherTasks(f, owner) {
  return f.docs.map(d => d.rel)
    .filter(rel => rel !== f.home && !f.workNotes.some(w => w.rel === rel) && !SKIP_QUEUE.test(rel) && owner(rel) === f)
    .sort().flatMap(taskLinesIn);
}

// Plain note scans must not open SQLite or start session watchers. Load the
// index only for the full model or when a configured workflow needs a folder.
const require = createRequire(import.meta.url);
export function scanVault({ withSessions = false } = {}) {
  const repos = new Set([...listDir('Plans'), ...listDir('Work')].filter((e) => e.isDirectory()).map((e) => e.name));
  const features = [];
  for (const repo of [...repos].sort()) {
    const entries = listDir(`Plans/${repo}`);
    // `reviews/` and `issues/` right under a project repo belong to the project, they are not features.
    const dirs = entries.filter((e) => e.isDirectory() && !['reviews', 'issues'].includes(e.name)).map((e) => e.name);
    const loose = entries.filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => e.name.slice(0, -3));
    const notes = workNotesOf(repo);
    const hasProject = loose.includes('project');
    const mine = [];

    if (hasProject) {
      mine.push(build({
        key: repo, repo, slug: null, kind: 'project', home: `Plans/${repo}/project.md`, folder: `Plans/${repo}`,
        docRels: walkMd(`Plans/${repo}`), prefixes: [`Plans/${repo}/`, `Work/${repo}/`],
      }));
    }
    for (const slug of dirs) {
      const folder = `Plans/${repo}/${slug}`;
      const docRels = walkMd(folder);
      const sibling = loose.includes(slug) ? `Plans/${repo}/${slug}.md` : null;
      if (sibling) docRels.unshift(sibling);
      const home = sibling || docRels.find((r) => r === `${folder}/spec.md`)
        || docRels.find((r) => /plan/i.test(path.basename(r)) && !r.includes('/issues/'))
        || docRels.find((r) => !r.includes('/issues/')) || null;
      mine.push(build({
        key: `${repo}/${slug}`, repo, slug, kind: 'feature', home, folder, docRels,
        prefixes: [`${folder}/`], exact: sibling ? [sibling] : [],
      }));
    }
    for (const slug of loose) {
      if (dirs.includes(slug) || slug === 'project') continue;
      const rel = `Plans/${repo}/${slug}.md`;
      // A plan file that names its stage or says `**Kind:** feature` is a feature of its own (the "New feature" button writes the Kind line).
      const staged = isFeatureNote(readText(rel));
      if (hasProject && !staged) continue;
      mine.push(build({ key: `${repo}/${slug}`, repo, slug, kind: staged ? 'feature' : 'doc', home: rel, folder: null, docRels: [rel], prefixes: [], exact: [rel] }));
    }

    // A work note belongs to a feature when it links to it or its branch carries the slug.
    for (const n of notes) {
      const owner = mine.find((f) => f.kind !== 'project' && (n.md.includes(`Plans/${repo}/${f.slug}`) || n.branch.includes(f.slug)))
        || mine.find((f) => f.kind === 'project');
      if (!owner) continue;
      owner.workNotes.push({ branch: n.branch, rel: n.rel, mtime: n.mtime });
      owner.tasks.push(...n.tasks);
      owner.docs.push({ rel: n.rel, mtime: n.mtime });
      (owner.exact ||= []).push(n.rel);
    }
    features.push(...mine);
  }
  const vault = { repos: [...repos].sort(), features };
  const owner = noteOwnerOf(vault);
  let links;
  const index = () => links ??= require('./session-links.mjs').sessionLinks(vault);
  if (withSessions) vault.links = index();
  for (const f of features) {
    if (withSessions || f.kind === 'project') f.noteTasks = otherTasks(f, owner);
    const sessionsFor = () => {
      if (!links && !fs.existsSync(path.join(config.dataDir, 'lynceus.db'))) return [];
      return index().forFeature(f);
    };
    Object.assign(f, stagesOf(f, sessionsFor));
  }
  return vault;
}

export function readDoc(rel) {
  const full = path.resolve(config.vault, rel);
  if (!full.startsWith(config.vault + path.sep) || !full.endsWith('.md')) return null;
  try { return fs.readFileSync(full, 'utf8'); } catch { return null; }
}

// Handoffs (`Handoffs/<repo>/<date>-<slug>.md`) about one feature, newest first.
// A project home note owns every handoff of its repo; a feature owns the ones that name it.
export function handoffsOf(f) {
  const dir = `Handoffs/${f.repo}`;
  return listDir(dir).filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => `${dir}/${e.name}`)
    .filter((rel) => f.kind === 'project' || (f.slug && rel.includes(f.slug)) || [f.folder, f.home?.replace(/\.md$/, '')].some((p) => p && readText(rel).includes(p)))
    .sort().reverse();
}

// ---- the #ai queue -----------------------------------------------------------

// Notes the tool never writes: scripts and Obsidian views make them, or they hold the workflow rules.
export const NO_WRITE = /^(Tasks\/generated\/|Workflow\/|Tasks\/(Dashboard|Backlog|Done|Activity log)\.md$)/i;

// Also every note `src/write.mjs` refuses to write (the queue could not claim a task there), and the plugin notes. `Tasks/plugins/` holds the notes of
// plugins (`src/plugins.mjs`): a script owns their lines, a page shows their tasks, the queue and the Tasks page do not.
export const SKIP_QUEUE = /^(Tasks\/(Dashboard|Backlog|Done|README|Activity log)\.md|Tasks\/generated\/|Tasks\/plugins\/|Workflow\/)|archive|\/reviews\/round-\d+\.md$/i;

function allNotes(dir = '', out = []) {
  for (const e of listDir(dir)) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) allNotes(rel, out);
    else if (e.name.endsWith('.md') && !SKIP_QUEUE.test(rel)) out.push(rel);
  }
  return out;
}

// The only note whose untagged task lines the Tasks page shows (as "No owner").
export const INBOX = 'Tasks/Inbox.md';

// Task lines of the Tasks page: those with an owner tag in every note the queue scan reads
// (same skip list), and the untagged ones of the Inbox only.
function taskLinesIn(rel) {
  const md = readText(rel);
  if (rel !== INBOX && !md.includes('#me') && !md.includes('#ai')) return [];
  return tasksOf(md, rel).filter(t => t.owner || rel === INBOX);
}

export function scanTaskLines() {
  return allNotes().sort().flatMap(taskLinesIn);
}

// The order of tasks in a queue: #now, #next, high priority, medium priority, then the order of the lines.
// 🔺 counts as high.
export const rankOf = (text) => ({ now: 0, next: 1 }[weekOf(text)] ?? { high: 2, medium: 3 }[priorityOf(text)] ?? 4);

// What the model picker reads for a task, and the model and effort its sub-lines set.
const NOT_FOR_PICK = ['repo', 'result', 'blocked', 'model', 'effort', 'research'];
export function taskRunInput(t) {
  const sub = Object.fromEntries(t.sub.map((s) => [s.key, s.value]));
  const lines = [`Task: ${t.label}`, ...t.sub.filter((s) => !NOT_FOR_PICK.includes(s.key)).map((s) => `${s.key}: ${s.value}`), t.ctx && `context: ${t.ctx}`];
  return { text: lines.filter(Boolean).join('\n'), note: { model: sub.model || '', effort: sub.effort || '' } };
}

// The `repo:` sub-line of a task, read one way for the Queue page (`scanQueue`, and `featureItems` for the queue of a
// feature), the Tasks page (`taskRow`, `cannotStart`) and the start from the Tasks page (`startLookup`): the last such line, backticks off, the whole value
// (an old `a, b` stays as written). `none` as its first word (`none`, `none (vault only)`) gives 'none': no code repo.
// null = no `repo:` line.
export function taskRepo(t) {
  const v = t.sub.findLast((s) => s.key === 'repo')?.value.replace(/`/g, '').trim() || '';
  return !v ? null : /^none\b/i.test(v) ? 'none' : v;
}

// Open `#ai` tasks of the whole vault. Order: #now, #next, high, medium, then file order.
// A task can run by itself only when it names a repo and says when it is done.
export function scanQueue() {
  const today = todayNow();
  const out = [];
  for (const rel of allNotes().sort()) {
    const md = readText(rel);
    if (!md.includes('#ai')) continue;
    for (const t of tasksOf(md, rel)) {
      if (t.owner !== 'ai' || !['todo', 'doing', 'blocked'].includes(t.state)) continue;
      const sub = Object.fromEntries(t.sub.map((s) => [s.key, s.value]));
      const starts = dateOf(t.text, '🛫');
      const rank = rankOf(t.text);
      const repo = taskRepo(t), code = repo === 'none' ? null : repo;
      const dir = code ? path.join(config.projectsDir, code) : null;
      const why = t.state === 'blocked' ? `blocked: ${t.blockedWhy}` : t.state === 'doing' ? 'already in progress' : !repo ? 'no "repo:" line' : !code ? 'repo: none, not work in a code repo'
        : !sub['done when'] ? 'no "done when:" line' : !fs.existsSync(dir) ? `folder ${code} not found` : starts && starts > today ? `starts ${starts}` : t.research?.phase === 'answers' ? waitsWhy(t.research) : null;
      out.push({ file: rel, line: t.line, text: t.text, label: t.label, state: t.state, rank, week: ['now', 'next'][rank] || null, research: t.research,
        repo: code, doneWhen: sub['done when'] || null, dir, ready: !why, why, runInput: taskRunInput(t) });
    }
  }
  return out.sort((a, b) => a.rank - b.rank);
}

export const waitsWhy = (r) => `waits for your answers (${r.open} question${r.open === 1 ? '' : 's'})`;

// The state of one task line now, found by its note and its words.
export function taskState(file, label) {
  const t = tasksOf(readText(file), file).find((x) => x.label === label);
  return t ? { state: t.state, blockedWhy: t.blockedWhy, research: t.research } : { state: null, blockedWhy: null, research: null };
}

// The research of a ticket now, read from its file.
export const ticketResearchNow = (rel) => ticketResearch(readText(rel));
