import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// `npm run doctor` as a child process: a scratch HOME, a PATH that holds only stub commands, the stub `claude`
// of the tests (never the real one). Each case starts from a machine where every check is ok and breaks one thing.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stubClaude = path.join(repo, 'test/stub-claude.mjs');
const skillNames = Object.keys(JSON.parse(fs.readFileSync(path.join(repo, 'skills.json'), 'utf8')).skills);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-doctor-'));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

let n = 0;
const put = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };

// A machine: `opts.omit` leaves a thing out, `opts.env` adds variables.
function machine(opts = {}) {
  const dir = path.join(root, `m${n++}`);
  const home = path.join(dir, 'home'); const bin = path.join(dir, 'bin'); const vault = path.join(dir, 'vault'); const projects = path.join(dir, 'projects');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const sh = (name, body) => put(path.join(bin, name), `#!/bin/sh\n${body}\n`, 0o755);
  const omit = opts.omit || [];
  if (!omit.includes('git')) sh('git', 'exit 0');
  if (!omit.includes('gh')) sh('gh', 'exit 0');
  if (!omit.includes('python')) sh('python3', `echo ${opts.python || '3 12'}`);
  if (!omit.includes('codex')) sh('codex', 'exit 0');
  if (!omit.includes('claude')) fs.symlinkSync(stubClaude, path.join(bin, 'claude'));
  if (!omit.includes('settings')) put(path.join(dir, 'config.local.json'), JSON.stringify({ vault, projectsDir: projects, port: 4999 }));
  if (!omit.includes('vaultdir')) fs.mkdirSync(vault, { recursive: true });
  if (!omit.includes('vault') && !omit.includes('vaultdir')) { put(path.join(vault, 'Workflow/README.md'), '# Workflow\n'); put(path.join(vault, 'Tasks/Inbox.md'), '# Inbox\n'); }
  if (!omit.includes('projects')) fs.mkdirSync(projects, { recursive: true });
  if (!omit.includes('skills')) for (const s of skillNames) put(path.join(home, '.claude/skills', s, 'SKILL.md'), '# s\n');
  put(path.join(home, '.claude/CLAUDE.md'), omit.includes('pointer') ? '# mine\n' : '- All workflow rules: /v/Workflow/README.md\n');
  if (!omit.includes('mcp')) put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'lynceus': { type: 'http', url: 'http://localhost:4999/mcp' } } }));
  const env = { HOME: home, PATH: bin, LYNCEUS_CONFIG_LOCAL: path.join(dir, 'config.local.json'), ...(opts.env || {}) };
  return { dir, home, bin, env };
}

function doctor(m) {
  const before = fs.readdirSync(m.dir, { recursive: true }).sort().join('\n');
  const r = spawnSync(process.execPath, [path.join(repo, 'src/doctor.mjs')], { cwd: repo, env: m.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(fs.readdirSync(m.dir, { recursive: true }).sort().join('\n'), before, 'doctor writes nothing');
  return { code: r.status, out: r.stdout, err: r.stderr, line: (re) => r.stdout.split('\n').find((l) => re.test(l)) };
}

test('a good machine: every line ok, exit 0', () => {
  const r = doctor(machine());
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out.split('\n').filter((l) => /^(missing|warning)/.test(l)).length, 0, r.out);
  assert.match(r.line(/claude command/), /^ok .*claude command .*\/claude \(from PATH\)/);
  for (const c of ['claude --bg', 'claude agents --json', 'claude stop', 'claude logs', 'claude attach']) assert.match(r.line(new RegExp(`${c}:`)), /^ok /);
  assert.match(r.line(/codex/), /^info /);
  assert.match(r.out, /0 missing, 0 warnings/);
});

// [what is broken, machine options, line to look for, expected status, exit code]
const CASES = [
  ['git missing', { omit: ['git'] }, /^\S+\s+git not found/, 'missing', 1],
  ['gh missing', { omit: ['gh'] }, /gh not found/, 'warning', 0],
  ['python missing', { omit: ['python'] }, /Python not found/, 'warning', 0],
  ['python too old', { python: '3 9' }, /Python 3\.9 is too old/, 'warning', 0],
  ['settings missing', { omit: ['settings'] }, /config\.local\.json not found/, 'missing', 1],
  ['vault README missing', { omit: ['vault'] }, /Workflow\/README\.md not in/, 'missing', 1],
  ['notes folder missing', { omit: ['vaultdir'] }, /notes folder .* not found/, 'missing', 1],
  ['projects folder missing', { omit: ['projects'] }, /projects folder/, 'missing', 1],
  ['skills missing', { omit: ['skills'] }, /skills not in/, 'warning', 0],
  ['pointer missing', { omit: ['pointer'] }, /CLAUDE\.md/, 'warning', 0],
  ['MCP not registered', { omit: ['mcp'] }, /MCP server lynceus is not registered/, 'warning', 0],
  ['codex missing', { omit: ['codex'] }, /codex not found/, 'info', 0],
  ['claude missing', { omit: ['claude'] }, /claude command "claude" .* not found/, 'missing', 1],
  ['claude attach missing', { env: { STUB_NO_HELP: 'attach' } }, /claude attach:/, 'missing', 1],
  ['claude agents has no --json', { env: { STUB_HELP_BARE_AGENTS: '1' } }, /claude agents --json:/, 'missing', 1],
];
for (const [name, opts, re, status, code] of CASES) {
  test(`${name}: ${status}, exit ${code}`, () => {
    const r = doctor(machine(opts));
    const line = r.line(re);
    assert.ok(line, r.out);
    assert.match(line, new RegExp(`^${status} `), r.out);
    assert.equal(r.code, code, r.out);
    if (status !== 'info') assert.match(line, / — \S/, 'the line has a fix');
  });
}

test('MCP registration is read from the settings file too, and a broken file is a warning', () => {
  const m = machine({ omit: ['mcp'] });
  put(path.join(m.home, '.claude/settings.json'), JSON.stringify({ mcpServers: { 'lynceus': { url: 'http://localhost:4999/mcp' } } }));
  assert.match(doctor(m).line(/MCP server/), /^ok .*settings\.json/);
  const b = machine({ omit: ['mcp'] });
  put(path.join(b.home, '.claude.json'), '{ nope');
  assert.match(doctor(b).line(/MCP/), /^warning .*not valid JSON/);
});

test('an invalid settings file is missing, and the other lines still print', () => {
  const m = machine();
  put(m.env.LYNCEUS_CONFIG_LOCAL, '{ nope');
  const r = doctor(m);
  assert.match(r.line(/not valid JSON/), /^missing .*not valid JSON/);
  assert.equal(r.code, 1);
  assert.match(r.line(/^ok\s+git/), /git/);
});

test('LYNCEUS_CLAUDE set to the stub and no claude on the PATH: ok, names the stub', () => {
  const m = machine({ omit: ['claude'] });
  m.env.LYNCEUS_CLAUDE = stubClaude;
  const r = doctor(m);
  assert.match(r.line(/claude command/), new RegExp(`^ok .*${stubClaude.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(from LYNCEUS_CLAUDE\\)`));
  assert.equal(r.code, 0, r.out);
});

test('LYNCEUS_CLAUDE set to a missing file with a claude on the PATH: missing', () => {
  const m = machine();
  m.env.LYNCEUS_CLAUDE = path.join(m.dir, 'no-such-claude');
  const r = doctor(m);
  assert.match(r.line(/claude command/), /^missing .*no-such-claude.*LYNCEUS_CLAUDE/);
  assert.equal(r.code, 1);
});
