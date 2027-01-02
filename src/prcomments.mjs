// "Read PR comments ›" on the Review tab: the open review comments of the feature's PRs become a new review round
// (`reviews/round-N.md`, with a `**PR:** <url>` line), so "Fix all" fixes them like any round, and its fix sessions
// push to the PR. Read with `gh api graphql`: only unresolved, not outdated review threads (one line per thread: its
// first comment's words, `file:line`, its link) and review bodies with text (state COMMENTED or CHANGES_REQUESTED).
// No conversation comments: they are CI and bot noise. A comment whose link is in any earlier round of the feature is
// skipped, so a second read after a new review takes only the new comments.
import { execFile } from 'node:child_process';
import { reviewFolder, scanVault, readDoc, prStepOf } from './vault.mjs';
import { ghBin, PR_URL } from './stagegit.mjs';
import { act } from './write.mjs';

const QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100) { nodes { isResolved isOutdated path line originalLine comments(first: 1) { nodes { body url } } } }
    reviews(first: 100) { nodes { state body url } }
  } }
}`;

const MAX_WORDS = 300;
const MAX_LINES = 50; // what one round holds (`round` in src/write.mjs)
// A link to one comment of a PR: `…/pull/12#discussion_r34`, `…/pull/12#pullrequestreview-56`.
const LINK_RE = new RegExp(`${PR_URL.source}#[\\w-]+`, 'g');

const words = (s) => {
  const w = String(s || '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/\s+/g, ' ').trim();
  return w.length > MAX_WORDS ? `${w.slice(0, MAX_WORDS - 1)}…` : w;
};

// The round lines of one PR (`pullRequest` of the GraphQL answer), without the links in `seen`. Pure.
export function prLines(pr, seen = new Set()) {
  const out = [];
  for (const t of pr?.reviewThreads?.nodes || []) {
    const c = t?.comments?.nodes?.[0];
    const w = words(c?.body);
    if (t.isResolved || t.isOutdated || !c?.url || !w || seen.has(c.url)) continue;
    const line = t.line ?? t.originalLine;
    const at = t.path ? ` (${t.path}${line ? `:${line}` : ''})` : '';
    out.push({ url: c.url, line: `${w}${at} — ${c.url}` });
  }
  for (const r of pr?.reviews?.nodes || []) {
    const w = words(r?.body);
    if (!['COMMENTED', 'CHANGES_REQUESTED'].includes(r?.state) || !r.url || !w || seen.has(r.url)) continue;
    out.push({ url: r.url, line: `${w} (review${r.state === 'CHANGES_REQUESTED' ? ': changes requested' : ''}) — ${r.url}` });
  }
  return out;
}

// The links already in the round files of a feature.
export const seenLinks = (f) => new Set(f.rounds.flatMap((r) => (readDoc(r.rel) || '').match(LINK_RE) || []));

// The `pullRequest` of one PR URL, from `gh api graphql`.
export function fetchPr(url) {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)$/.exec(url);
  if (!m) return Promise.reject(new Error(`Not a GitHub PR link: ${url}`));
  const args = ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `owner=${m[1]}`, '-f', `name=${m[2]}`, '-F', `number=${m[3]}`];
  return new Promise((resolve, reject) => execFile(ghBin(), args, { timeout: 30_000, maxBuffer: 8e6 }, (err, out, errOut) => {
    const fail = (why) => reject(new Error(`Could not read the comments of ${url}: ${String(why).trim().split('\n').pop().slice(0, 300)}`));
    if (err) return fail(errOut || err.message);
    let j;
    try { j = JSON.parse(out); } catch { return fail('gh printed no JSON'); }
    if (j.errors?.length) return fail(j.errors[0].message || 'GraphQL error');
    const pr = j.data?.repository?.pullRequest;
    return pr ? resolve(pr) : fail('no such pull request');
  }));
}

// The click: read every PR of the `**PR:**` lines, write the new comments as the next round. `expect` = the round number
// the page showed (a round saved meanwhile is a conflict, as for my own round).
export async function readPrComments({ key, expect } = {}) {
  const f = scanVault().features.find((x) => x.key === key);
  if (!f) throw new Error('No such feature.');
  const folder = reviewFolder(f);
  if (!folder) throw new Error('This feature has no folder for review rounds.');
  const { urls } = prStepOf(f);
  if (!urls.length) throw new Error('The home note has no **PR:** line with a GitHub PR link.');
  const seen = seenLinks(f);
  const found = [];
  for (const url of urls) for (const x of prLines(await fetchPr(url), seen)) found.push({ ...x, pr: url });
  if (!found.length) return { count: 0, text: 'No new PR comments.' };
  const take = found.slice(0, MAX_LINES);
  const n = Math.max(0, ...f.rounds.map((r) => r.n)) + 1;
  act({ action: 'round', folder, title: f.title, comments: take.map((x) => x.line), expect: expect ?? n, pr: [...new Set(take.map((x) => x.pr))] });
  const more = found.length - take.length;
  return { count: take.length, round: n, more, text: `Round ${n}: ${take.length} PR comment${take.length === 1 ? '' : 's'}.${more ? ` ${more} more: read again when these are fixed.` : ''}` };
}
