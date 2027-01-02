#!/usr/bin/env node
// Stands in for `gh` in tests (LYNCEUS_GH). STUB_GH_STATE = a JSON file; every call is appended to "<file>.calls".
// `gh pr view <url> --json state,reviewDecision`: the answer is `{ "<url>": { state, reviewDecision } }` of the file,
// or `{ "<url>": { "error": "text" } }`: the call fails with that text (a failed ask).
// `gh api graphql -f query=… -f owner=O -f name=R -F number=N` (src/prcomments.mjs): the answer is
// `{ "graphql": { "https://github.com/O/R/pull/N": <pullRequest> } }` of the file, or `{ "error": "text" }` there.
import fs from 'node:fs';

const args = process.argv.slice(2);
const file = process.env.STUB_GH_STATE;
const state = () => JSON.parse(fs.readFileSync(file, 'utf8'));
if (args[0] === 'api' && args[1] === 'graphql') {
  const arg = (k) => args.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1);
  const url = `https://github.com/${arg('owner')}/${arg('name')}/pull/${arg('number')}`;
  fs.appendFileSync(`${file}.calls`, `graphql ${url}\n`);
  const pr = state().graphql?.[url];
  if (!pr) { console.error(`gh: Could not resolve to a PullRequest with the number of ${arg('number')}.`); process.exit(1); }
  if (pr.error) { console.error(pr.error); process.exit(1); }
  console.log(JSON.stringify({ data: { repository: { pullRequest: pr } } }));
  process.exit(0);
}
const [cmd, sub, url] = args;
fs.appendFileSync(`${file}.calls`, `${url}\n`);
const row = cmd === 'pr' && sub === 'view' ? state()[url] : null;
if (row?.error) { console.error(row.error); process.exit(1); }
if (!row) { console.error('no pull requests found'); process.exit(1); }
console.log(JSON.stringify({ state: row.state, headRefOid: args.at(-1)?.includes('headRefOid') ? row.headRefOid : undefined, reviewDecision: row.reviewDecision ?? '' }));
