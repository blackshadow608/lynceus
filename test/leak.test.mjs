import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The leak test: a tracked file (or a new file git does not ignore) must hold no company name, no personal name, no
// company ticket prefix, no home folder path, no path into a private notes vault, no real tracker key and no old name
// of the tool (only its cut-over note names it). A hit fails the build. The words are put together from parts, so this
// file holds none of them itself.
// A word that must stay goes into ALLOW, with the reason. An entry that matches nothing fails too: a stale entry is a
// hole for the next leak.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const part = (...p) => p.join('');
const LEAKS = [
  ['company', new RegExp(part('trip', 'ledot'), 'i')],
  ['author', new RegExp(`${part('evg', 'eny')}|${part('cher', 'nyak')}`, 'i')],
  ['prefix', new RegExp(part('tds', '-'), 'i')],
  ['home path', new RegExp(part('/Us', 'ers/'))],
  ['private vault', new RegExp(part('Obsidian', ' Vault'), 'i')],
  ['company key', new RegExp(`(?<![A-Za-z0-9])${part('A', 'S')}-\\d+`)],
  ['old name', new RegExp(part('agent', '[-_ ]?', 'ui'), 'i')],
];

// { file, kind, line (a regex the whole trimmed line must match), reason }
const ALLOW = [
  { file: 'LICENSE', kind: 'author', line: new RegExp(`^Copyright \\(c\\) \\d{4} ${part('Evg', 'eny')} ${part('Cher', 'nyak')}$`), reason: 'copyright holder' },
  { file: 'docs/moving.md', kind: 'old name', line: /^/, reason: 'the cut-over steps from the old name' },
];

function leaksOf(files, read) {
  const out = [];
  for (const file of files) {
    const text = read(file);
    if (text === null || text.includes('\0')) continue;
    text.split('\n').forEach((line, i) => {
      const kinds = LEAKS.filter(([, re]) => re.test(line)).map(([k]) => k);
      if (kinds.length) out.push({ file, line: i + 1, kinds, text: line.trim() });
    });
  }
  return out;
}

// Drops the hits an ALLOW entry covers (every kind of the line must be covered); reports the entries that covered nothing.
function applyAllow(hits, allow = ALLOW) {
  const used = new Set();
  const left = hits.filter((h) => {
    const covered = h.kinds.every((k) => {
      const e = allow.find((a) => a.file === h.file && a.kind === k && a.line.test(h.text));
      if (e) used.add(e);
      return Boolean(e);
    });
    return !covered;
  });
  return { left, stale: allow.filter((a) => !used.has(a)) };
}

const files = () => execFileSync('git', ['ls-files', '-z', '-c', '-o', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  .split('\0').filter(Boolean).filter((f) => fs.existsSync(path.join(root, f)));
const readFile = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('leaks: a line with a company, author, prefix, home path, private vault, key of the company or old name is found by kind', () => {
  const fx = { 'a.txt': 'fine\nsee /Us' + 'ers/me/x\n', 'b.bin': 'x\0y', 'c.md': 'A' + 'S-12 and ' + 'Trip' + 'ledot\nBA' + 'S-1 is not one', 'd.md': 'in ~/Documents/Obsidian' + ' Vault/x', 'e.md': 'the Agent' + '-UI page\nAgent' + 'ur is fine' };
  const hits = leaksOf(Object.keys(fx), (f) => fx[f]);
  assert.deepEqual(hits.map((h) => [h.file, h.line, h.kinds]), [['a.txt', 2, ['home path']], ['c.md', 1, ['company', 'company key']], ['d.md', 1, ['private vault']], ['e.md', 1, ['old name']]]);
});

test('allow list: covers only its file, its kind and its line; a stale entry is reported', () => {
  const holder = `Copyright (c) 2026 ${part('Evg', 'eny')} ${part('Cher', 'nyak')}`;
  const hits = leaksOf(['LICENSE', 'README.md', 'other.md'], (f) => (f === 'other.md' ? `${holder} and more` : holder));
  const { left, stale } = applyAllow(hits);
  assert.deepEqual(left.map((h) => h.file), ['README.md', 'other.md']);
  assert.deepEqual(stale, ALLOW.filter((a) => a.file !== 'LICENSE'));
  const moving = leaksOf(['docs/moving.md', 'README.md'], () => 'the old name: ' + 'agent' + '-ui');
  assert.deepEqual(applyAllow(moving).left.map((h) => h.file), ['README.md']);
  assert.equal(applyAllow([], ALLOW).stale.length, ALLOW.length);
});

test('the tree holds no company or personal part (a hit fails the build)', () => {
  const { left, stale } = applyAllow(leaksOf(files(), readFile));
  const lines = left.map((h) => `  ${h.file}:${h.line} [${h.kinds.join(', ')}] ${h.text.slice(0, 140)}`);
  assert.deepEqual(lines, [], `leak test: ${left.length} line(s) hold a company or personal part:\n${lines.join('\n')}`);
  assert.deepEqual(stale.map((a) => `${a.file} (${a.reason})`), [], 'an ALLOW entry matches no line: remove it');
});

test('docs and CLAUDE.md name no file under a home folder of a person', () => {
  const docs = files().filter((f) => f === 'CLAUDE.md' || f === 'README.md' || f.startsWith('docs/'));
  assert.ok(docs.length > 10);
  const bad = [];
  for (const f of docs) readFile(f).split('\n').forEach((l, i) => { if (/~\/Documents\//.test(l)) bad.push(`${f}:${i + 1}`); });
  assert.deepEqual(bad, []);
});
