import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// `npm run setup` as a child process: a scratch HOME (with its own ~/.claude and ~/.codex files, which must stay as
// they are), a scratch settings file (`LYNCEUS_CONFIG_LOCAL`) and scratch vault folders. Then a scratch server on
// the settings file it wrote. Never the real ~/.claude, ~/.codex or vault, never the network.
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const template = path.join(repo, 'vault-template');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-setup-'));
const home = path.join(root, 'home');
for (const [rel, text] of [['.claude/CLAUDE.md', '# mine\n'], ['.claude/settings.json', '{}\n'], ['.codex/config.toml', '# mine\n']]) {
  fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
  fs.writeFileSync(path.join(home, rel), text);
}
const children = [];
after(async () => {
  for (const c of children) if (c.exitCode === null) await new Promise((r) => { c.once('exit', r); c.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const files = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile())
  .map((d) => path.relative(dir, path.join(d.parentPath, d.name))).sort();
// Every file under the scratch HOME with its text and its change time.
const snapshot = () => Object.fromEntries(files(home).map((f) => [f, [fs.readFileSync(path.join(home, f), 'utf8'), fs.statSync(path.join(home, f)).mtimeMs]]));
const templateFiles = files(template);

function setup(settings, args, input = '') {
  // Setup installs skills with no flag: these tests are about the rest, so a run says `--skills no` (and the source is a
  // missing local path, so no run can reach the network). The skills are tested in test/skills.test.mjs.
  const env = { ...process.env, HOME: home, LYNCEUS_CONFIG_LOCAL: settings, LYNCEUS_SKILLS_SOURCE: path.join(root, 'no-skills-source') };
  delete env.INIT_CWD;
  // Avoid a Node startup warning when the invoking agent exports both color flags.
  delete env.FORCE_COLOR;
  const full = args.includes('--skills') || args.includes('--help') ? args : [...args, '--skills', 'no'];
  const r = spawnSync(process.execPath, [path.join(repo, 'src/setup.mjs'), ...full], { cwd: repo, env, input, encoding: 'utf8', timeout: 20_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const readSettings = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
// The lines of a section of the summary ("Made:", "Skipped:") up to the next empty line.
const section = (out, name) => {
  const lines = out.split('\n');
  const start = lines.indexOf(name);
  const end = lines.indexOf('', start);
  return lines.slice(start + 1, end).map((l) => l.trim()).filter((l) => l !== 'nothing');
};

const first = { settings: path.join(root, 'first.json'), vault: path.join(root, 'vault'), projects: path.join(root, 'projects') };
let port;

test('a fresh run with flags writes the settings and every template file, and shows the steps by hand', async () => {
  port = await freePort();
  fs.mkdirSync(first.projects);
  const before = snapshot();
  const r = setup(first.settings, ['--vault', first.vault, '--projects', first.projects, '--branch-prefix', 'me', '--editor', 'code', '--port', String(port), '--yes']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, '');
  assert.deepEqual(readSettings(first.settings), { vault: first.vault, projectsDir: first.projects, branchPrefix: 'me', editor: 'code', port });
  assert.deepEqual(files(first.vault), templateFiles);
  for (const f of templateFiles) assert.equal(fs.readFileSync(path.join(first.vault, f), 'utf8'), fs.readFileSync(path.join(template, f), 'utf8'), f);
  assert.equal(section(r.out, 'Made:').length, templateFiles.length + 2, 'the settings, the folder and each file');
  assert.deepEqual(section(r.out, 'Skipped:'), []);

  assert.ok(r.out.includes(`claude mcp add --transport http -s user lynceus http://127.0.0.1:${port}/mcp`), r.out);
  assert.ok(r.out.includes(`[mcp_servers.lynceus]\n   url = "http://127.0.0.1:${port}/mcp"\n   tool_timeout_sec = 300`), r.out);
  assert.match(r.out, /"mcp__lynceus__evidence"/);
  assert.ok(r.out.split('\n').some((l) => l.includes(`${first.vault}/Workflow/README.md`)), 'the pointer names the rules index');
  assert.match(r.out, /npm run skills:link -- codex.*npm run skills:link -- claude/);
  assert.match(r.out, /npm run board:check/);
  assert.match(r.out, /Leave global instructions unchanged/);
  assert.ok(r.out.indexOf('npm run board:check') < r.out.indexOf('claude mcp add'));
  assert.match(r.out, /Plans\/<repo>\/<feature>\/spec\.md/);
  assert.match(r.out, /Handoffs\/<repo>\//);
  // The pointer text answers what the skills ask for (the tracker, `.scratch/`):.
  assert.match(r.out, /Plans\/<repo>\/<feature>\/spec\.md/);
  assert.match(r.out, /Plans\/<repo>\/<feature>\/issues\/<NN>-<slug>\.md, in place of \.scratch\//);
  assert.match(r.out, /local markdown in the vault/);
  assert.match(r.out, /no need to run \/setup-matt-pocock-skills/);
  assert.deepEqual(section(r.out, 'Left to do by hand (the steps above):'),
    ['1. MCP registration for Claude Code', '2. Codex settings (optional)', '3. Allow rules (optional)', '4. Pointer in ~/.claude/CLAUDE.md', '5. Skills missing']);
  assert.match(r.out, /\n\nNext: npm run doctor, then npm run board:start \(background\) or npm start \(foreground\)\n$/);
  assert.deepEqual(snapshot(), before, 'no file under HOME was made or changed');
});

test('a second run keeps the answers; a changed answer changes only that key', () => {
  const text = fs.readFileSync(first.settings, 'utf8');
  const again = setup(first.settings, ['--yes']);
  assert.equal(again.code, 0, again.err);
  assert.equal(fs.readFileSync(first.settings, 'utf8'), text);
  assert.deepEqual(section(again.out, 'Made:'), []);
  assert.equal(section(again.out, 'Skipped:').length, templateFiles.length);

  // Enter on each question keeps the value shown in brackets.
  const enter = setup(first.settings, [], '\n'.repeat(5));
  assert.equal(enter.code, 0, enter.err);
  assert.ok(enter.out.includes(`Port of the page [${port}]: `), enter.out);
  assert.ok(enter.out.includes('Branch prefix (a feature branch is <prefix>-<name>; "none" = no prefix) [me]: '), enter.out);
  assert.equal(fs.readFileSync(first.settings, 'utf8'), text);

  // A key setup does not ask about stays; the changed answer is the one change.
  const own = { ...readSettings(first.settings), rulesEntries: [{ name: 'Mine', file: '~/mine.md' }] };
  fs.writeFileSync(first.settings, JSON.stringify(own));
  const changed = setup(first.settings, ['--port', String(port + 1), '--yes']);
  assert.equal(changed.code, 0, changed.err);
  assert.deepEqual(readSettings(first.settings), { ...own, port: port + 1 });

  // A wrong answer is asked again; "none" clears the prefix, and a value equal to the default leaves the file.
  const asked = setup(first.settings, [], `\n\nnone\n\nabc\n4777\n`);
  assert.equal(asked.code, 0, asked.err);
  assert.match(asked.out, /The port must be a whole number from 1 to 65535, and "abc" is not\. Try again\./);
  const { branchPrefix, port: p, ...rest } = own;
  assert.deepEqual(readSettings(first.settings), rest);
  fs.writeFileSync(first.settings, text);
});

test('a vault that has Tasks/Inbox.md with other text keeps it and lists it as skipped', () => {
  const vault = path.join(root, 'own-vault');
  fs.mkdirSync(path.join(vault, 'Tasks'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'Tasks/Inbox.md'), '# My inbox\n\n- [ ] my own task\n');
  const r = setup(path.join(root, 'own.json'), ['--vault', vault, '--yes']);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.readFileSync(path.join(vault, 'Tasks/Inbox.md'), 'utf8'), '# My inbox\n\n- [ ] my own task\n');
  assert.deepEqual(section(r.out, 'Skipped:'), [`${vault}/Tasks/Inbox.md (already there)`]);
  assert.ok(section(r.out, 'Made:').includes(`${vault}/Workflow/README.md`));
  assert.deepEqual(files(vault), templateFiles);
  assert.deepEqual(readSettings(path.join(root, 'own.json')), { vault });
});

test('a missing vault folder is made only after a yes; a no asks for the folder again', () => {
  const no = path.join(root, 'not-this'); const yes = path.join(root, 'this-one');
  const r = setup(path.join(root, 'ask.json'), [], `${no}\nn\n${yes}\ny\n\n\n\n\n`);
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.existsSync(no), false);
  assert.deepEqual(files(yes), templateFiles);
  assert.deepEqual(readSettings(path.join(root, 'ask.json')), { vault: yes });
});

test('a wrong flag value ends with exit code 1 and one plain sentence, and writes nothing', () => {
  const settings = path.join(root, 'wrong.json');
  const vault = path.join(root, 'wrong-vault');
  const aFile = path.join(root, 'a-file');
  fs.writeFileSync(aFile, 'x');
  for (const [args, said] of [
    [['--vault', vault, '--port', 'abc', '--yes'], 'The port must be a whole number from 1 to 65535, and "abc" is not.'],
    [['--vault', aFile, '--yes'], `The notes folder ${aFile} is a file, not a folder.`],
    [['--vault', vault, '--branch-prefix=-x', '--yes'], 'The branch prefix "-x" must start with a letter or digit and have only letters, digits, ".", "_", "/" and "-" (no "..").'],
    [['--vault', vault, '--branch-prefix', '-x'], 'A value that starts with "-" goes after "=": --branch-prefix=<value>.'],
    [['--yes'], 'No notes folder is set: give one with --vault <folder>.'],
    [['--vault', vault, '--colour', 'red'], 'There is no flag --colour: see npm run setup -- --help.'],
    [['--vault', vault], 'The input ended before every question had an answer: give the answers as flags (see npm run setup -- --help).'],
  ]) {
    const r = setup(settings, args);
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.err, `${said}\n`);
    assert.equal(fs.existsSync(settings), false);
    assert.equal(fs.existsSync(vault), false);
  }
});

test('a scratch server on the written settings file shows setup state ok and the example feature', async () => {
  const s = path.join(root, 'server');
  const env = {
    ...process.env, HOME: home, LYNCEUS_CONFIG_LOCAL: first.settings, LYNCEUS_DATA: path.join(s, 'data'), LYNCEUS_PLUGINS: path.join(s, 'no-plugins'),
    LYNCEUS_SESSIONS: path.join(s, 'sessions'), LYNCEUS_CODEX_SESSIONS: path.join(s, 'codex'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: path.join(s, 'codex-archived'),
    LYNCEUS_USAGE_DIR: path.join(s, 'usage'), LYNCEUS_POLL: '1000', LYNCEUS_CLAUDE: path.join(here, 'stub-claude.mjs'), STUB_STATE: path.join(s, 'state.json'),
    LYNCEUS_PROFILE_CMD: path.join(here, 'stub-profile.mjs'), LYNCEUS_PROFILES: path.join(s, 'profiles'),
  };
  // The vault, the port and the projects folder come from the settings file only.
  for (const k of ['LYNCEUS_VAULT', 'LYNCEUS_PORT', 'LYNCEUS_PROJECTS']) delete env[k];
  const child = spawn(process.execPath, [path.join(repo, 'src/server.mjs')], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let log = '';
  child.stderr.on('data', (c) => { log += c; });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.on('exit', (code) => reject(new Error(`server exited (${code}): ${log}`)));
    setTimeout(() => reject(new Error(`server did not start: ${log}`)), 20_000).unref();
  });
  child.removeAllListeners('exit');
  assert.ok(log.includes(`Lynceus → http://localhost:${port}`), log);
  const request = (method, pathname, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { 'content-type': 'application/json' } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve(JSON.parse(text)));
    });
    req.on('error', reject);
    req.end(body === undefined ? null : JSON.stringify(body));
  });
  const board = await request('GET', '/api/board');
  assert.equal(board.setup.state, 'ok');
  assert.ok(board.features.some((f) => f.key === 'example/hello-page'), board.features.map((f) => f.key).join(', '));

  // The allow rules setup shows are every MCP tool of the server except actions, wait and the on-demand inspection of repository files.
  const listed = (await request('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools.map((t) => t.name);
  const acts = ['do', 'feature_new', 'job', 'guide_setup', 'guide_retrospective', 'queue_op', 'agent_reply', 'agent_stop'];
  const out = setup(first.settings, ['--yes']).out;
  const shown = [...out.matchAll(/"mcp__lynceus__(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(shown.sort(), listed.filter((n) => ![...acts, 'wait', 'setup_preview'].includes(n)).sort());
  assert.ok(out.includes(`(${acts.join(', ')}) and wait are left out`));
});
