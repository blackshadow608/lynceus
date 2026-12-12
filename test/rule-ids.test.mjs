import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Every rule ID (P7, F13, W8, S2 …) and every `Workflow/` file name that the prompts, the code, the MCP instructions or
// the docs name must exist in the starter vault `vault-template/Workflow/`, so the starter rules never fall behind the
// tool. No skip list: a name that the template cannot hold is changed where it is named.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const template = path.join(root, 'vault-template');
process.env.LYNCEUS_CONFIG_LOCAL = path.join(os.tmpdir(), 'rule-ids-no-local.json');
process.env.LYNCEUS_VAULT = template;
const { ruleFiles, ruleLookup } = await import('../src/rules.mjs');

// The places that name rules: the prompts (`workflow.json`), the code and the page (the MCP instructions and tool
// descriptions are in `src/mcp-tools.mjs`), the docs, and every Markdown file at the top (`CLAUDE.md`, a README).
const SOURCES = ['workflow.json', 'config.default.json', 'src', 'public', 'docs', 'profile-loader', 'examples',
  ...fs.readdirSync(root).filter((n) => n.endsWith('.md'))];
const SKIP_DIRS = new Set(['__pycache__', '.pytest_cache', 'node_modules']);

// A source that is gone fails here, so a typo in SOURCES cannot shrink the scan.
function walk(rel, out = []) {
  const full = path.join(root, rel);
  if (fs.statSync(full).isFile()) { out.push(rel); return out; }
  for (const e of fs.readdirSync(full, { withFileTypes: true })) if (!SKIP_DIRS.has(e.name)) walk(path.join(rel, e.name), out);
  return out;
}

// A rule ID: a letter that the template's README uses for IDs (P, F, R, W, A, S, G) and one or two digits, a whole word.
const idPattern = (readme) => {
  const letters = [...new Set([...readme.matchAll(/(?<![\w.-])([A-Z])\d+/g)].map((m) => m[1]))].join('');
  return new RegExp(`(?<![\\w.-])([${letters}]\\d{1,2})(?![\\w-])`, 'g');
};
// A `Workflow/` file by name: `01 Places`, `02 Task format` …, or README after `Workflow/`.
const FILE_RE = /(?<![\w.-])0\d [A-Z]/g;
const README_RE = /Workflow\/README\b/g;

// Each ID with the first `file:line` that names it; each file name mention with its line and the text from the name on.
function namedIn(files, read, idRe) {
  const ids = new Map(), names = [];
  for (const file of files) {
    const text = read(file);
    if (text === null || text.includes('\0')) continue;
    text.split('\n').forEach((line, i) => {
      const at = `${file}:${i + 1}`;
      for (const m of line.matchAll(idRe)) if (!ids.has(m[1])) ids.set(m[1], at);
      for (const m of line.matchAll(FILE_RE)) names.push({ at, rest: line.slice(m.index) });
      for (const m of line.matchAll(README_RE)) names.push({ at, rest: 'README' + line.slice(m.index + m[0].length) });
    });
  }
  return { ids, names };
}

// The IDs and file names the template lacks, as `<ID> (named in <file:line>)` or `file "<NN Word>…" (named in …)`.
function missingIn(files, named) {
  const fileNames = files.map((f) => f.name);
  const ids = [...named.ids].filter(([id]) => !ruleLookup(id, files)).map(([id, at]) => `${id} (named in ${at})`);
  const names = named.names.filter((n) => !fileNames.some((f) => n.rest.startsWith(f)))
    .map((n) => `file "${n.rest.match(/^(0\d [A-Za-z]+|README)/)[1]}…" (named in ${n.at})`);
  return [...ids, ...names];
}

const read = (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } };
const sources = () => SOURCES.flatMap((s) => walk(s));
const readmeOf = (files) => files.find((f) => f.name === 'README').text;

test('the template has README and the files 01–07 with the names the tool reads', () => {
  assert.deepEqual(ruleFiles().map((f) => f.name), [
    'README', '01 Places', '02 Task format', '03 Rules', '04 Flows', '05 Automation and setup', '06 Changelog', '07 Gaps',
  ]);
});

test('every rule ID and Workflow file named by the prompts, the code, the MCP instructions and the docs is in the template', () => {
  const files = ruleFiles();
  const named = namedIn(sources(), read, idPattern(readmeOf(files)));
  // The scan finds the names the tool is known to use, so an empty scan cannot pass.
  for (const id of ['P8', 'F13', 'W8', 'S2', 'S20', 'P21']) assert.ok(named.ids.has(id), `${id} is named somewhere`);
  assert.ok(named.names.some((n) => n.rest.startsWith('02 Task format')));
  assert.deepEqual(missingIn(files, named), []);
});

test('a name the template lacks is reported with the place that names it', () => {
  const files = [{ rel: 'Workflow/01 Places.md', name: '01 Places', text: '| ID | Thing |\n| --- | --- |\n| P7 | plans |\n| ~~P9~~ | gone |\n' }];
  const src = { 'a.mjs': '// place P7, place P9, rule W8 (02 Task format)\n// see Workflow/README.md and 01 Places\n// not IDs: P100 x.P7 P7-1 SP7, F13 (no F in the README)' };
  const named = namedIn(Object.keys(src), (f) => src[f], idPattern('| [[01 Places]] | P1… |\n| [[04 Flows]] | W1… |'));
  assert.deepEqual([...named.ids.keys()], ['P7', 'P9', 'W8']);
  assert.deepEqual(missingIn(files, named), ['P9 (named in a.mjs:1)', 'W8 (named in a.mjs:1)', 'file "02 Task…" (named in a.mjs:1)', 'file "README…" (named in a.mjs:2)']);
});
