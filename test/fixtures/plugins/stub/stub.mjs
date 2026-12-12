#!/usr/bin/env node
// Stands in for a plugin script in tests: `--note <note> --out <out>`.
// STUB_PLUGIN_MODE: ok (default) writes the base note to {out}; fail writes {out} too, then a stderr line and exit 1; hang never ends;
// no-out exits 0 and writes nothing; change adds the task line `- [ ] Added by change ^stub-3`, or removes it when the note has it;
// same writes the note as it is (the base note when there is none).
// STUB_PLUGIN_DELAY: ms to wait first. STUB_PLUGIN_ARGS: a file that gets the arguments, one per line.
// STUB_PLUGIN_STDERR: a line written to stderr after the delay.
// A good run writes {out} by temp file and rename (the run contract, docs/plugins.md); fail breaks the contract on purpose.
import fs from 'node:fs';

const args = process.argv.slice(2);
if (process.env.STUB_PLUGIN_ARGS) fs.writeFileSync(process.env.STUB_PLUGIN_ARGS, [process.cwd(), ...args].join('\n'));
const at = (flag) => args[args.indexOf(flag) + 1];
const note = at('--note'), out = at('--out');
const mode = process.env.STUB_PLUGIN_MODE || 'ok';
const BASE = ['# Stub plugin', '', '- [ ] First task #me ^stub-1', '- [x] Second task ✅ 2026-12-01 ^stub-2', ''].join('\n');
const ADDED = '- [ ] Added by change #me ^stub-3';
await new Promise((r) => setTimeout(r, Number(process.env.STUB_PLUGIN_DELAY) || 0));
if (mode === 'hang') await new Promise(() => setInterval(() => {}, 1000));
if (process.env.STUB_PLUGIN_STDERR) fs.writeSync(2, `${process.env.STUB_PLUGIN_STDERR}\n`);
const current = fs.existsSync(note) ? fs.readFileSync(note, 'utf8') : null;
if (mode === 'no-out') process.exit(0);
if (mode === 'fail') { fs.writeFileSync(out, 'half a note\n'); console.error('stub: the plugin failed'); process.exit(1); }
const write = (text) => { fs.writeFileSync(`${out}.tmp`, text); fs.renameSync(`${out}.tmp`, out); };
if (mode === 'change') {
  const text = current ?? BASE;
  write(text.includes(ADDED) ? text.split('\n').filter((l) => l !== ADDED).join('\n') : text.replace(/\n*$/, `\n${ADDED}\n`));
} else write(mode === 'same' ? current ?? BASE : BASE);
