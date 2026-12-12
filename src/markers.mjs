// One list of the marker tokens of a task line (Workflow F1–F10, Tasks plugin), used by the
// parser (`src/vault.mjs`) and by every write (`src/write.mjs`). The parser strips them to get
// the words a person reads; a write adds, removes or replaces them. Every other token stays as
// written: `#5658`, a URL with `#heading=`, the `— ctx: … — [source](link)` part.

import { config } from './config.mjs';

export const TASK = /^(\s*[-*] \[)(.)(\] )(.+)$/;

// An emoji may carry the variation selector U+FE0F after it.
const V = '\\uFE0F?';
// A tag counts only as a whole word after a space or the line start: `#5658` and `…#heading=` are not tags.
const tag = (names) => `(?<=^|\\s)#(?:${names})(?![\\w/-])`;
export const OWNER_TAG = tag('me|ai');
export const WEEK_TAG = tag('now|next');
export const PRIORITY = { '🔺': 'high', '⏫': 'high', '🔼': 'medium', '🔽': 'low', '⏬': 'lowest' };
const PRIORITY_RE = `[🔺⏫🔼🔽⏬]${V}`;
const DATED = ['📅', '🛫', '⏳', '➕', '✅', '❌'];
const dated = (marks) => `(?:${marks.join('|')})${V} ?\\d{4}-\\d{2}-\\d{2}`;
const EMOJI = '📅🛫⏳➕✅❌🔺⏫🔼🔽⏬🆔⛔🔁';
// 🔁 holds a rule of words ("every week when done"): up to the next marker, tag, ` — ` part or the line end.
const OTHER = `🔁${V}[^${EMOJI}#—]*|🆔${V} ?[\\w-]+|⛔${V} ?[\\w,-]+`;
const MARK = `(?:${OWNER_TAG}|${WEEK_TAG}|${PRIORITY_RE}|${dated(DATED)}|${OTHER})`;
const MARKERS = new RegExp(MARK, 'gu');

// The key comes first in the words: `[ABC-123]`, `[DEV]`, `[FIX]`, then a space, the end or a marker (`[DEV]📅 2026-12-10`
// is a key; `[DEV]foo` is a word). Only these keys (the values of `checkKey`): `[WIP]` or `[TODO]` are words. A tracker key
// is what `config.ticketKey` matches. One rule, `parts()`, for `wordsOf` (the label), `leadingKey`, `setKey` and
// `setWords`; `checkWords` refuses the same key. The patterns are built per call of the setting, so a test can change it.
const keyRes = (() => {
  let at = null, res = null;
  return () => {
    if (at !== config.ticketKey) {
      const name = `(?:DEV|FIX|${config.ticketKey})`;
      const key = `\\[${name}\\](?=\\s|$|${MARK})`;
      res = { name, leading: new RegExp(`^\\s*${key}`, 'u'), at: new RegExp(`^${key}`, 'u'), only: new RegExp(`^${name}$`, 'u') };
      at = config.ticketKey;
    }
    return res;
  };
})();

// True for a tracker key (not DEV or FIX) of the settings.
export const isTicketKey = (s) => new RegExp(`^(?:${config.ticketKey})$`, 'u').test(String(s));

// The tracker keys in a text (the cleanup list): once each, in note order; not a part of a longer word (`xABC-1`, `ABC-12x`).
export const trackerKeys = (text) => [...new Set(String(text || '').match(new RegExp(`(?<![\\p{L}\\p{N}_-])(?:${config.ticketKey})(?![\\p{L}\\p{N}_-])`, 'gu')) || [])];

// Remove the tokens that `re` matches, with the space before each one. The words keep their own spaces.
const drop = (text, re) => text.replace(new RegExp(`\\s*(?:${re})`, 'gu'), '').replace(/^\s+/, '').trimEnd();

// The words of a task text (after `[ ] `): every marker and the leading key removed. The key is the one `parts()` finds,
// so the label and every write agree on it.
export function wordsOf(text) {
  const s = String(text);
  const { key } = parts(s);
  return (key ? `${s.slice(0, key.start)} ${s.slice(key.end)}` : s).replace(MARKERS, ' ').replace(/\s+/g, ' ').trim();
}

// The `— ctx: … — [source](link)` part is a quote of where the task came from: no marker in it counts or is rewritten.
const CTX = /\s+—\s+ctx:\s+/;
const split = (text) => {
  const at = text.search(CTX);
  return at < 0 ? { head: text, tail: '' } : { head: text.slice(0, at), tail: text.slice(at) };
};

export const ownerOf = (text) => split(String(text)).head.match(new RegExp(OWNER_TAG, 'u'))?.[0].slice(1) || null;
export const weekOf = (text) => split(String(text)).head.match(new RegExp(WEEK_TAG, 'u'))?.[0].slice(1) || null;
export const priorityOf = (text) => PRIORITY[String(text).match(new RegExp(PRIORITY_RE, 'u'))?.[0].replace('️', '')] || null;
export const dateOf = (text, mark) => String(text).match(new RegExp(`${mark}${V} ?(\\d{4}-\\d{2}-\\d{2})`, 'u'))?.[1] || null;

// The priority marks replaced by one: high ⏫, medium 🔼, or none. 🔺 🔽 ⏬ go too.
const PRIORITY_MARK = { high: '⏫', medium: '🔼', none: '' };
export function checkPriority(to) {
  if (!Object.hasOwn(PRIORITY_MARK, to)) throw new Error('Priority must be high, medium or none.');
}
export function setPriority(text, to) {
  checkPriority(to);
  const mark = PRIORITY_MARK[to];
  const body = drop(text, PRIORITY_RE);
  return mark ? `${body} ${mark}` : body;
}

// The week tag: #now, #next, or none. It goes right after the owner tag (`#me #now …`, as the
// notes have it); a line with no owner tag gets it at the end.
export const WEEKS = ['now', 'next', 'none'];
export function checkWeek(to) {
  if (!WEEKS.includes(to)) throw new Error('Week must be now, next or none.');
}
export function setWeek(text, to) {
  checkWeek(to);
  const { head, tail } = split(text);
  const body = drop(head, WEEK_TAG);
  if (to === 'none') return body + tail;
  const owner = body.match(new RegExp(OWNER_TAG, 'u'));
  if (!owner) return `${body} #${to}${tail}`;
  const at = owner.index + owner[0].length;
  return `${body.slice(0, at)} #${to}${body.slice(at)}${tail}`;
}

// The due date: 📅 <date>, or none. The date must be a real day.
export function checkDue(to) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(to) ? new Date(`${to}T00:00:00Z`) : null;
  const ok = to === '' || (day && !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === to);
  if (!ok) throw new Error('The due date is a day: YYYY-MM-DD, or empty to clear it.');
}
export function setDue(text, to) {
  checkDue(to);
  const body = drop(text, dated(['📅']));
  return to ? `${body} 📅 ${to}` : body;
}

// The parts of the text after `[ ] `: where the words are, so a write can change them and leave every marker, the key
// and the `— ctx: …` part as written. `start..end` is the span from the first word to the last (after the leading key);
// a marker inside the span is kept and moves behind the new words. `#5658` and URLs are words: the task panel shows
// them in its text box (`label`), so new words replace them (keeping them would write them twice).
function parts(text) {
  const { head, tail } = split(text);
  const isMark = new Array(head.length).fill(false);
  const inner = [];
  for (const m of head.matchAll(MARKERS)) for (let n = m.index; n < m.index + m[0].length; n++) isMark[n] = true;
  const word = (n) => !isMark[n] && !/\s/.test(head[n]);
  let first = -1, last = -1;
  for (let n = 0; n < head.length; n++) if (word(n)) { if (first < 0) first = n; last = n; }
  let key = null;
  if (first >= 0) {
    const k = head.slice(first).match(keyRes().at);
    if (k) {
      key = { start: first, end: first + k[0].length };
      first = -1;
      for (let n = key.end; n < head.length; n++) if (word(n)) { first = n; break; }
      if (first < 0) last = -1;
    }
  }
  if (first >= 0) for (const m of head.slice(first, last + 1).matchAll(MARKERS)) inner.push(m[0]);
  return { head, tail, start: first, end: last + 1, key, inner };
}

// The new words must hold no marker and no key: those have their own buttons.
export function checkWords(words) {
  const w = String(words).replace(/\s+/g, ' ').trim();
  if (!w) throw new Error('The task text is empty.');
  if (w.length > 500) throw new Error('The text is too long: 500 characters at most.');
  if (new RegExp(MARKERS.source, 'u').test(w) || keyRes().leading.test(w) || /\s—\s+ctx:/.test(w)) {
    throw new Error('The text holds a marker (#me, #ai, #now, #next, a date, a priority) or a key like [DEV]. Use the other buttons for those.');
  }
  return w;
}

// Replace the words. No words yet (a line of markers only): the new words go to the end.
export function setWords(text, words) {
  const w = checkWords(words);
  const { head, tail, start, end, inner } = parts(text);
  if (start < 0) return `${head.trimEnd()} ${w}${tail}`;
  return `${head.slice(0, start)}${w}${inner.map((m) => ` ${m}`).join('')}${head.slice(end)}${tail}`;
}

// The leading key of a task text (after `[ ] `), F4 "key first": the first token that is not a marker, when it is
// `[DEV]`, `[FIX]` or `[ABC-123]`; else null. A bracketed key further on is part of the words. One rule for the parser
// (`tasksOf`), the `taskKey` write (`setKey`) and the task panel (`detail.lead`).
export function leadingKey(text) {
  const { head, key } = parts(String(text));
  return key ? head.slice(key.start + 1, key.end - 1) : null;
}

// The leading key `[DEV]`, `[FIX]`, `[ABC-123]`: `none`, `DEV`, `FIX` or a key that `config.ticketKey` matches.
export function checkKey(to) {
  if (to !== 'none' && !keyRes().only.test(to)) throw new Error(`The key is none, DEV, FIX or a ticket like ${config.ticketKeyExample}.`);
}
export function setKey(text, to) {
  checkKey(to);
  const { head, tail, start, key } = parts(text);
  if (key) return to === 'none' ? `${head.slice(0, key.start)}${head.slice(key.end).replace(/^\s+/, '')}${tail}` : `${head.slice(0, key.start)}[${to}]${head.slice(key.end)}${tail}`;
  if (to === 'none') return text;
  if (start < 0) return `${head.trimEnd()} [${to}]${tail}`;
  return `${head.slice(0, start)}[${to}] ${head.slice(start)}${tail}`;
}

// The owner tag `#me` / `#ai`: replaced where it stands, or put first when the line has none.
export function setOwner(text, to) {
  if (to !== 'me' && to !== 'ai') throw new Error('The owner is me or ai.');
  const { head, tail } = split(text);
  const re = new RegExp(OWNER_TAG, 'u');
  return (re.test(head) ? head.replace(re, `#${to}`) : `#${to} ${head}`) + tail;
}

// A trailing Obsidian block id (` ^crash-169`) must stay the last token of the line, or the id breaks.
const BLOCK_ID = /\s+\^[A-Za-z0-9-]+\s*$/;

// The done date: ✅ <date> on a done line, none on any other. A ❌ date stays only on a cancelled line. The date goes
// before a trailing block id, as the Obsidian Tasks plugin puts it.
export function setDoneDate(text, to, date) {
  const id = text.match(BLOCK_ID)?.[0].trimEnd() || '';
  let body = drop(id ? text.slice(0, text.lastIndexOf(id)) : text, dated(['✅']));
  if (to !== 'cancelled') body = drop(body, dated(['❌']));
  return `${to === 'done' ? `${body} ✅ ${date}` : body}${id}`;
}

// For each line: is it inside a fenced code block (the fence lines too)? Lines there are not tasks.
export function fenced(lines) {
  const out = new Array(lines.length).fill(false);
  let open = null;
  lines.forEach((l, n) => {
    const m = l.match(/^\s*(`{3,}|~{3,})/);
    if (open) {
      out[n] = true;
      if (m && m[1][0] === open[0] && m[1].length >= open.length && !l.trim().slice(m[1].length).trim()) open = null;
    } else if (m) { out[n] = true; open = m[1]; }
  });
  return out;
}

const indent = (l) => l.match(/^\s*/)[0].replace(/\t/g, '    ').length;

// The line numbers of the sub-lines of the task at line i: the lines right after it that are
// indented deeper. They end at a blank line, at a line no deeper than the task, and at the first
// nested task line, so an edit of a parent never touches its child tasks.
export function subLines(lines, i) {
  const out = [];
  for (let n = i + 1; n < lines.length; n++) {
    const l = lines[n];
    if (!l.trim() || indent(l) <= indent(lines[i]) || TASK.test(l)) break;
    out.push(n);
  }
  return out;
}
