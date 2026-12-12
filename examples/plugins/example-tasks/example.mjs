#!/usr/bin/env node
// Example plugin script: `--note <note> --out <out>` (the run contract, docs/plugins.md).
// It writes a note with two task lines. A line keeps the state box the user set (`[ ]`, `[/]`, `[x]`, and
// the `✅ date` that the "task" write adds) because the lines are matched by their block id (`^example-1`).
import fs from 'node:fs';

const args = process.argv.slice(2);
const at = (flag) => args[args.indexOf(flag) + 1];
const note = at('--note'), out = at('--out');

const TASKS = [
  { id: 'example-1', text: 'Read docs/plugins.md' },
  { id: 'example-2', text: 'Change this script and press Run again' },
];

// Read the note just before the write: the user may have clicked a box while this script was working.
const old = fs.existsSync(note) ? fs.readFileSync(note, 'utf8') : '';
const kept = new Map();
for (const line of old.split('\n')) {
  const m = /^- \[(.)\] .*\^([\w-]+)\s*$/.exec(line);
  if (m) kept.set(m[2], { box: m[1], done: /✅ (\d{4}-\d{2}-\d{2})/.exec(line)?.[1] });
}

const lines = TASKS.map(({ id, text }) => {
  const k = kept.get(id);
  const box = k?.box ?? ' ';
  return `- [${box}] ${text}${k?.done ? ` ✅ ${k.done}` : ''} ^${id}`;
});
const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
const text = ['# Example plugin', '', `Written by the example plugin at ${stamp}. Change only the state box.`, '', ...lines, ''].join('\n');

// {out} is written last, by temp file and rename.
fs.writeFileSync(`${out}.tmp`, text);
fs.renameSync(`${out}.tmp`, out);
