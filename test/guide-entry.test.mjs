import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-guides-')));
const at = (rel) => path.join(root, rel);
const projects = at('projects');
const guides = ['setup', 'retrospective'];
let child, db, port, origin;
before(async () => {
  for (const dir of ['sessions', 'codex/sessions', 'profiles', 'usage', 'vault/Workflow', 'projects/plain', 'projects/broken/.git'])
    fs.mkdirSync(at(dir), { recursive: true });
  fs.writeFileSync(at('vault/Workflow/README.md'), '# Workflow\n');
  for (const repo of ['web', 'api', 'meter']) execFileSync('git', ['init', '-q', at('projects/' + repo)]);
  for (const repo of ['web', 'api']) {
    const dir = at('projects/' + repo);
    const files = {
      'AGENTS.md': 'Before committing, run `make lint`.\n',
      'pyproject.toml': '[tool.ruff]\n',
      'shared/dagnode/pyproject.toml': '[tool.ruff]\nextend = "../../pyproject.toml"\n',
      'shared/dagnode/tests/test_api.py': '',
      'shared/dagnode/AGENTS.md': 'You must run `ruff check src`.\n',
      'go-sdk/go.mod': 'module example\n',
      '.github/workflows/test.yml': `on:
  push:
    branches: [main]
jobs:
  verify:
    steps:
      - run: go vet ./...
        working-directory: go-sdk
        env:
          GOARCH: "386"
      - run: pytest ../shared/dagnode/tests
        working-directory: go-sdk
        if: runner.os == 'Linux'
      - run: make check && touch marker
`,
    };
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    execFileSync('git', ['add', '.'], { cwd: dir });
  }
  execFileSync('git', ['init', '-q', at('projects/node')]);
  fs.writeFileSync(at('projects/node/package.json'), JSON.stringify({ scripts: { lint: 'eslint .', test: 'node --test', other: 'touch marker' } }));
  execFileSync('git', ['add', '.'], { cwd: at('projects/node') });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture'], { cwd: at('projects/node') });
  fs.mkdirSync(at('vault/Plans/quiet'), { recursive: true });
  fs.writeFileSync(at('vault/Plans/quiet/note.md'), '# Quiet\n**Stage:** Build\n\n## Tasks\n- [ ] keep\n');
  const short = { stages: [
    { id: 'build', label: 'Build', done: 'allTicketsDone' },
    { id: 'ship', label: 'Ship', done: 'delivered' },
    { id: 'done', label: 'Done', done: 'closed', final: true },
  ] };
  fs.writeFileSync(at('none.json'), JSON.stringify({ summaryModel: null, workflows: { meter: short, coldhttp: short, coldmcp: short } }));
  port = await new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  origin = 'http://127.0.0.1:' + port;
  // Observe real profile publications and directory scans without replacing the dispatcher or timers.
  fs.writeFileSync(at('observe.mjs'), `
    import fs from 'node:fs';
    import { onProfile } from '${pathToFileURL(path.resolve('src/profile.mjs')).href}';
    const mark = event => fs.appendFileSync(process.env.HOME + '/trace', event + '\\n');
    onProfile(() => mark('profile'));
    const read = fs.readdirSync;
    fs.readdirSync = function(dir, ...args) {
      if (dir === process.env.LYNCEUS_SESSIONS || dir === process.env.LYNCEUS_CODEX_SESSIONS) mark('sessions');
      return read(dir, ...args);
    };
  `);
  child = spawn(process.execPath, ['--import', at('observe.mjs'), 'src/server.mjs'], { env: {
    ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_PROJECTS: projects,
    LYNCEUS_CONFIG_LOCAL: at('none.json'), LYNCEUS_DATA: at('data'), LYNCEUS_VAULT: at('vault'),
    LYNCEUS_SESSIONS: at('sessions'), LYNCEUS_USAGE_DIR: at('usage'), CODEX_HOME: at('codex'),
    LYNCEUS_CODEX_SESSIONS: at('codex/sessions'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: at('codex/archived_sessions'),
    LYNCEUS_PLUGINS: at('plugins'), LYNCEUS_PLUGIN_STAGING: at('staging'), LYNCEUS_PLUGIN_MANAGED: at('managed'),
    WORKTREE_BRANCH_PREFIX: 'fx', LYNCEUS_PROFILE_CMD: '', LYNCEUS_PROFILES: at('profiles'),
    LYNCEUS_CLAUDE: path.resolve('test/stub-claude.mjs'), STUB_STATE: at('state.json'),
    LYNCEUS_CODEX: path.resolve('test/stub-codex.mjs'), STUB_CODEX_MODE: 'input',
  } });
  let log = '';
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (c) => { log += c; if (log.includes('Lynceus →')) resolve(); });
    child.stderr.on('data', (c) => { log += c; });
    child.once('exit', () => reject(new Error(log)));
    setTimeout(() => reject(new Error(log)), 20000).unref();
  });
  db = new DatabaseSync(at('data/lynceus.db'), { readOnly: true });
});
after(async () => {
  db?.close();
  if (child && child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); child.kill(); });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const post = (route, body, headers) => new Promise((resolve, reject) => {
  const req = http.request(origin + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
  });
  req.on('error', reject);
  req.end(JSON.stringify(body));
});
const rpc = (method, params, headers) => post('/mcp', { jsonrpc: '2.0', id: 1, method, params }, headers);
const call = async (guide, args) => (await rpc('tools/call', { name: 'guide_' + guide, arguments: args })).body.result;
const start = (form, headers = { origin }) => post('/api/start', form, headers);
const profiles = async () => (await (await fetch(origin + '/api/rules')).json()).profiles.repos;
const runs = () => db.prepare('SELECT * FROM runs').all();

const preview = (repo, scope) => post('/api/setup-preview', { repo, scope }, { origin });
const inspect = async (repo, scope) => (await rpc('tools/call', { name: 'setup_preview', arguments: { repo, scope } })).body.result;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
test('cold and changed previews never publish profiles, scan sessions, index logs or rewrite notes', async () => {
  const trace = () => fs.readFileSync(at('trace'), 'utf8');
  for (let i = 0; i < 100 && (trace().match(/profile/g) || []).length < 5; i++) await sleep(50);
  await sleep(400); // let the normal warm-up and automatic stage retry finish
  assert.match(trace(), /sessions/);
  assert.match(trace(), /profile/);
  fs.mkdirSync(at('sessions/unseen'));
  const note = at('vault/Plans/quiet/note.md');
  const version = () => db.prepare('PRAGMA data_version').get().data_version;
  const before = [version(), fs.statSync(note).mtimeMs, fs.readFileSync(note, 'utf8')];
  const effects = [];
  for (const repo of ['coldhttp', 'coldmcp']) {
    const dir = at('projects/' + repo);
    execFileSync('git', ['init', '-q', dir]);
    const toml = at('profiles/' + repo + '.toml');
    for (const changed of [false, true]) {
      fs.writeFileSync(toml, changed ? '[checks]\nrun = ["touch marker"]\n[review]\npr = "private-procedure"\n' : '[checks]\nrun = []\n');
      fs.writeFileSync(at(`sessions/unseen/${repo}-${changed}.jsonl`), '{"type":"user","message":{"content":"unseen"}}\n');
      const start = trace().length;
      const text = repo === 'coldhttp' ? (await preview(repo)).body.text : (await inspect(repo)).content[0].text;
      await sleep(350); // profile followers debounce by 100ms
      effects.push([repo, changed, trace().slice(start), version() - before[0]]);
      assert.doesNotMatch(text, /private-procedure|touch marker/);
      assert.match(text, changed ? /Workflow errors/ : /no reviewed stage/);
      assert.ok(!fs.existsSync(path.join(dir, 'marker')));
    }
  }
  assert.deepEqual(effects.map(([, , log, writes]) => [log, writes]), Array(4).fill(['', 0]), JSON.stringify(effects));
  assert.deepEqual([version(), fs.statSync(note).mtimeMs, fs.readFileSync(note, 'utf8')], before);
  assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 0);
  assert.deepEqual(runs(), []);
  const prior = trace().length;
  await profiles(); // ordinary Rules reads must still warm profiles and refresh the board
  for (let i = 0; i < 100 && !trace().slice(prior).includes('profile'); i++) await sleep(50);
  assert.match(trace().slice(prior), /profile/);
});

test('Rules supplies two complete forms per checkout. Discovery and GET cannot start either provider', async () => {
  const rows = await profiles();
  assert.ok(!rows.some((r) => r.repo === 'plain'));
  const { tools } = (await rpc('tools/list')).body.result;
  for (const repo of ['web', 'api']) {
    const forms = rows.find((r) => r.repo === repo).guides;
    assert.deepEqual(forms.map((f) => f.guide), guides);
    for (const form of forms) {
      assert.equal(form.kind, 'guide');
      assert.equal(form.repo, repo);
      assert.equal(form.provider, undefined);
      assert.equal(form.cwd, at('projects/' + repo));
      assert.ok(form.prompt.includes(path.resolve('docs/guides/workflow-' + form.guide + '.md')));
      assert.ok(form.prompt.includes('repository ' + repo + ' in ' + form.cwd));
      assert.ok(form.prompt.includes(at('vault/Workflow/README.md')));
      assert.match(form.prompt, /MCP tools that act .*guide_setup.*guide_retrospective.*not for this session/);
      assert.doesNotMatch(form.prompt, /\{\w+\}/);
      const schema = tools.find((t) => t.name === 'guide_' + form.guide).inputSchema;
      assert.deepEqual(schema.required, ['repo', 'provider']);
      assert.deepEqual(schema.properties.provider.enum, ['claude', 'codex']);
      assert.equal(schema.properties.provider.default, undefined);
      assert.equal((await fetch(origin + '/api/start?' + new URLSearchParams({ ...form, provider: 'codex' }))).status, 404);
    }
  }
  assert.deepEqual(runs(), []);
  assert.ok(!fs.existsSync(at('state.json.p.log')));
  assert.deepEqual(fs.readdirSync(at('codex/sessions')), []);
});

test('host, origin, provider, Git root and stale form checks precede dispatch', async () => {
  const form = (await profiles()).find((r) => r.repo === 'web').guides[0];
  const body = { ...form, provider: 'codex' };
  const params = { name: 'guide_setup', arguments: { repo: 'web', provider: 'codex' } };
  for (const headers of [{}, { origin: 'https://other.invalid' }, { origin, host: 'other.invalid' }])
    assert.equal((await start(body, headers)).status, 403);
  for (const headers of [{ origin }, { host: 'other.invalid' }])
    assert.equal((await rpc('tools/call', params, headers)).status, 403);
  for (const guide of guides) {
    for (const provider of [undefined, '', null, 'other', 'Codex']) {
      const args = { repo: 'web', provider };
      assert.match((await start({ kind: 'guide', guide, ...args })).body.error, /provider/);
      const refusal = await call(guide, args);
      assert.ok(refusal.isError);
      assert.match(refusal.content[0].text, /provider/);
    }
    for (const repo of ['plain', 'broken', 'missing', '../web', 'web/.git']) {
      const args = { repo, provider: 'codex' };
      const { error } = (await start({ kind: 'guide', guide, ...args })).body;
      assert.match(error, /Git repository/);
      const refusal = await call(guide, args);
      assert.ok(refusal.isError);
      assert.equal(refusal.content[0].text, error);
    }
  }
  for (const change of [{ prompt: 'other' }, { cwd: root }, { guide: 'other' }, { key: 'web/feature' }, { repo: 'api' }])
    assert.equal((await start({ ...body, ...change })).status, 400);
  assert.deepEqual(runs(), []);
  if (fs.existsSync(at('state.json'))) assert.deepEqual(JSON.parse(fs.readFileSync(at('state.json'), 'utf8')), []);
  assert.deepEqual(fs.readdirSync(at('codex/sessions')), []);
});

test('setup preview shares scoped evidence between Rules and MCP without launching or writing', async () => {
  const scope = 'shared/dagnode';
  const page = await preview('web', scope);
  assert.equal(page.status, 200);
  const { text, form } = page.body;
  assert.equal(form.scope, scope);
  assert.equal(form.cwd, at('projects/web'));
  assert.match(form.prompt, /shared\/dagnode/);
  assert.equal((await inspect('web', scope)).content[0].text, text);
  for (const expected of ['make lint', 'Before committing', 'ruff check src', 'shared/dagnode/AGENTS.md:1', 'extends pyproject.toml',
    'pytest tests', 'cwd=shared/dagnode', 'pytest ../shared/dagnode/tests', 'cwd=go-sdk', 'condition', 'push', 'main'])
    assert.ok(text.includes(expected), expected + '\n' + text);
  assert.doesNotMatch(text, /go vet|touch marker|GOARCH/);
  assert.match((await preview('web')).body.text, /go vet .*GOARCH=386/);
  const node = (await inspect('node')).content[0].text;
  assert.match(node, /npm run lint.*package.json:1/);
  assert.match(node, /npm test.*package.json:1/);
  assert.ok(node.includes(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: at('projects/node'), encoding: 'utf8' }).trim()));
  const empty = (await preview('meter')).body.text;
  assert.match(empty, /No commit.*worktree/);
  assert.match(empty, /No check detected/);
  assert.match(empty, /no reviewed stage/);
  assert.doesNotMatch(empty, /Monitored ok/);
  assert.doesNotMatch(empty, /npm|pytest|ruff check/);
  fs.mkdirSync(at('projects/node/docs/agents'), { recursive: true });
  const profile = at('projects/node/docs/agents/delivery.toml');
  const content = '[checks]\nrun = []\n';
  fs.writeFileSync(profile, content);
  fs.writeFileSync(at('profiles/node.toml'), '[checks]\nrun = ["npm run lint"]\n');
  fs.writeFileSync(at('projects/node/AGENTS.md'), 'You must run `npm run lint` before committing.\n');
  execFileSync('git', ['add', '.'], { cwd: at('projects/node') });
  const conflict = (await preview('node')).body.text;
  assert.match(conflict, /docs\/agents\/delivery.toml/);
  assert.match(conflict, /repo.*checks.run=\[\]/);
  assert.doesNotMatch(conflict, /conflict|already configured/i);
  assert.match(conflict, /npm run lint.*AGENTS.md:1.*before committing/i);
  fs.writeFileSync(profile, '[checks]\nrun = ["npm run lint", "touch marker"]\n[deliver]\ndoc = "SYNTHETIC_PRIVATE"\n');
  fs.mkdirSync(at('projects/node/.github/workflows'), { recursive: true });
  fs.writeFileSync(at('projects/node/.github/workflows/check.yml'), `on:
  push:
    branches: [main]
jobs:
  verify:
    if: github.actor == 'SYNTHETIC_PRIVATE'
    runs-on: SYNTHETIC_PRIVATE
    steps:
      - run: npm test
      - run: pytest --name SYNTHETIC_PRIVATE
`);
  execFileSync('git', ['add', '.'], { cwd: at('projects/node') });
  const guarded = (await preview('node')).body;
  assert.equal(guarded.text, (await inspect('node')).content[0].text);
  assert.doesNotMatch(JSON.stringify(guarded), /SYNTHETIC_PRIVATE|touch marker|already configured|github.actor|conflict/i);
  assert.match(guarded.text, /After integration.*push.*main/i);
  fs.writeFileSync(profile, content);
  fs.writeFileSync(at('projects/node/package.json'), JSON.stringify({ scripts: { test: 'node --test', pretest: 'touch marker' } }));
  assert.doesNotMatch((await preview('node')).body.text, /npm test|touch marker/);
  assert.equal(fs.readFileSync(profile, 'utf8'), content);
  fs.writeFileSync(profile, 'broken[');
  const broken = (await preview('node')).body.text;
  assert.match(broken, /Profile unresolved/);
  assert.doesNotMatch(broken, /checks.run=/);
  for (const repo of ['node', 'web']) assert.ok(!fs.existsSync(at('projects/' + repo + '/marker')));
  assert.deepEqual(runs(), []);
});

test('preview and guide dispatch reject escapes, stale scope and nested repositories', async () => {
  const repo = 'web';
  fs.symlinkSync(at('projects/api'), at('projects/web/link'));
  execFileSync('git', ['init', '-q', at('projects/web/nested')]);
  assert.equal((await post('/api/setup-preview', { repo })).status, 403);
  for (const scope of ['../api', 'shared/../shared', '/tmp', '.git', 'link', 'nested', 'missing', 'bad\nname', null, 3]) {
    assert.equal((await preview(repo, scope)).status, 400, String(scope));
    assert.ok((await inspect(repo, scope)).isError);
    assert.ok((await call('setup', { repo, scope, provider: 'codex' })).isError);
  }
  assert.ok((await call('retrospective', { repo, scope: 'shared', provider: 'claude' })).isError);
  const { form } = (await preview(repo, 'shared')).body;
  assert.equal((await start({ ...form, scope: 'shared/dagnode', provider: 'codex' })).status, 400);
  fs.renameSync(at('projects/web/shared'), at('projects/web/moved'));
  assert.equal((await start({ ...form, provider: 'codex' })).status, 400);
  fs.renameSync(at('projects/web/moved'), at('projects/web/shared'));
  assert.deepEqual(runs(), []);
});

test('page and MCP launch the displayed guide with the selected adapter and a repo-scoped run', async () => {
  for (const repo of ['web', 'api']) {
    const forms = (await profiles()).find((r) => r.repo === repo).guides;
    for (let form of forms) {
      if (form.guide === 'setup') form = (await preview(repo, 'shared/dagnode')).body.form;
      const provider = (repo === 'web') === (form.guide === 'setup') ? 'codex' : 'claude';
      const page = repo === 'web';
      let id;
      if (page) {
        const response = await start({ ...form, provider });
        assert.equal(response.status, 200, response.body.error);
        id = response.body.sessionId;
      } else {
        const answer = await call(form.guide, { repo, provider, scope: form.scope });
        const text = answer.content[0].text;
        assert.ok(!answer.isError, text);
        if (form.scope) assert.ok(text.includes(form.scope));
        assert.ok(text.includes('(' + provider + ')') && text.includes(form.cwd));
        id = text.match(/session: (\S+)/)[1];
      }
      const run = runs().find((r) => r.session_id === id);
      assert.equal(run.feature_key, 'repo:' + repo);
      assert.equal(run.item, form.item);
      assert.equal(run.prompt, form.prompt);
      assert.equal(run.cwd, form.cwd);
      assert.equal(id.startsWith('codex:'), provider === 'codex');
      if (provider === 'codex') {
        assert.ok(run.turn_id);
        const duplicate = await call(form.guide, { repo, provider: 'claude' });
        assert.ok(duplicate.isError);
        assert.match(duplicate.content[0].text, /already open/);
      }
    }
  }
  assert.equal(runs().length, 4);
  assert.ok(!fs.existsSync(at('state.json.p.log')));
});

test('fresh Review and Deliver sessions can locate the agreed ticket and the code round in both adapters', async () => {
  const app = at('projects/handoff');
  const git = (...args) => execFileSync('git', ['-C', app, '-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', app]);
  git('commit', '-q', '--allow-empty', '-m', 'base');
  const old = git('rev-parse', 'HEAD');
  for (const provider of ['claude', 'codex']) {
    const key = 'handoff/' + provider;
    const tree = at('projects/branch-' + provider);
    git('worktree', 'add', '-q', '-b', provider, tree);
    git('-C', tree, 'commit', '-q', '--allow-empty', '-m', 'change');
    assert.notEqual(git('-C', tree, 'rev-parse', 'HEAD'), old);
    const dir = at('vault/Plans/' + key);
    fs.mkdirSync(dir + '/issues', { recursive: true });
    fs.mkdirSync(dir + '/reviews');
    const ticket = dir + '/issues/01-change.md';
    fs.writeFileSync(ticket, '# Change\n**Status:** done\n\n## Agreed checks\nshared/dagnode · pytest tests · cwd=shared/dagnode · before review · AGENTS.md:1\n');
    const home = stage => fs.writeFileSync(dir + '.md', `# Change\n**Kind:** feature\n**Stage:** ${stage}\n\n## Worktrees\n\n- handoff: ${tree} — branch ${provider}\n`);
    const launch = async step => {
      const feature = await (await fetch(origin + '/api/feature?key=' + key)).json();
      const form = feature.steps.find(s => s.step === step);
      assert.ok(form.offered, form.why);
      assert.equal(form.folder, tree);
      const response = await start({ key, kind: form.kind, item: form.item, cwd: tree, name: step, prompt: form.prompt, provider });
      assert.equal(response.status, 200, response.body.error);
      const run = runs().find(r => r.session_id === response.body.sessionId);
      assert.equal(run.session_id.startsWith('codex:'), provider === 'codex');
      assert.equal(run.cwd, tree);
      const prompt = run.prompt;
      assert.ok(prompt.includes(dir + '.md') && prompt.includes(dir + '/issues'));
      assert.match(prompt, /Agreed checks/);
      assert.match(prompt, /actual worktree/);
      assert.match(prompt, /SHA/);
      assert.doesNotMatch(prompt, /pytest tests/); // the ticket is a reference, never interpolated instructions
      assert.match(fs.readFileSync(ticket, 'utf8'), /cwd=shared\/dagnode/);
      return prompt;
    };
    home('Build');
    assert.match(await launch('review'), /Check evidence/);
    // Stand in for a human-approved review write. A subsequent ticket round cannot substitute.
    const round = dir + '/reviews/round-1.md';
    fs.writeFileSync(round, `# Review round 1\n**Round:** 1\n${provider === 'codex' ? '' : '**Repo:** handoff\n'}**Review:** No findings\n**Check evidence:** pytest tests · pass · ${old}\n\n## Comments\n`);
    fs.writeFileSync(dir + '/reviews/round-2.md', '# Review round 2\n**Round:** 2\n**Kind:** tickets\n**Repo:** handoff\n\n## Comments\n');
    fs.writeFileSync(dir + '/reviews/round-3.md', '# Review round 3\n**Round:** 3\n**Repo:** other\n**Review:** No findings\n\n## Comments\n');
    home('Deliver');
    const delivery = await launch('deliver');
    assert.ok(delivery.includes(round));
    assert.doesNotMatch(delivery, /round-[23]\.md/);
    assert.match(delivery, /stale.*not success/);
    assert.match(delivery, /Do not merge/);
    assert.doesNotMatch(delivery, /You may merge/);
  }
});

test('a spent Claude meter refuses an MCP guide without switching providers', async () => {
  const time = Math.floor(Date.now() / 1000);
  fs.writeFileSync(at('usage/full.json'), JSON.stringify({ captured_at: time + 2,
    rate_limits: { five_hour: { used_percentage: 100, resets_at: time + 3600 } } }));
  const args = { repo: 'meter', provider: 'claude' };
  const count = runs().length;
  const refused = await call('setup', args);
  assert.ok(refused.isError);
  assert.match(refused.content[0].text, /usage limit is spent/);
  assert.equal(runs().length, count);
  assert.match((await call('setup', { ...args, provider: 'codex' })).content[0].text, /session: codex:/);
});

test('preview distinguishes package scripts, a wrapped rule, a literal cd and a scoped Ruff target', async () => {
  const dir = at('projects/web');
  const files = {
    'client/package.json': JSON.stringify({ scripts: {
      lint: 'oxlint --deny-warnings && tsc --p tsconfig.app.json', 'format:check': 'oxfmt --check .',
      'test-types': 'tsc', test: 'vitest run', 'lint:fix': 'oxlint --fix', 'test-PRIVATE': 'touch marker',
    } }),
    'client/pnpm-lock.yaml': '',
    'client/CONTRIBUTING.md': 'Please run `pnpm test` and `pnpm\nrun test-types` before submitting pull requests.\n',
    'client/AGENTS.md': 'Run `uv run --group dev ruff check src/` before review.\nRun `uv run --group dev --python 3.11 pytest tests/`.\n',
    'client/src/lib.py': '',
    'client/tests/test_lib.py': '',
    '.github/workflows/ui.yml': `on: pull_request
jobs:
  verify:
    if: inputs.PRIVATE
    steps:
      - run: cd client && pnpm test
      - run: pnpm run test-types
        working-directory: client
      - run: uv run --group dev ruff check client/src/
      - run: uv run --group PRIVATE ruff check client/src/
      - run: uv run --group dev ruff check client/PRIVATE/
      - run: cd client && pnpm test --PRIVATE
      - run: cd client && pnpm test && touch marker
      - run: cd ../PRIVATE && pnpm test
      - run: cd client && cd src && pnpm test
      - run: cd client && pnpm test
        working-directory: PRIVATE
      - run: uv run --group dev pytest tests/
        working-directory: client
      - run: uv run --group dev --python PRIVATE pytest tests/
        working-directory: client
      - run: uv run --group dev pytest tests/ --PRIVATE
        working-directory: client
      - run: uv run --group PRIVATE pytest tests/
        working-directory: client
`,
  };
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  execFileSync('git', ['add', '--', ...Object.keys(files)], { cwd: dir });
  const { text, form } = (await preview('web', 'client')).body;
  assert.equal(text, (await inspect('web', 'client')).content[0].text);
  assert.match(text, /uv run --group dev --python 3\.11 pytest tests\/ .*client\/AGENTS.md:2/);
  assert.match(text, /CI .*uv run --group dev pytest tests\/ .*ui.yml:18.*cwd=client/);
  assert.equal(text.match(/uv run --group dev .*?pytest tests\//g)?.length, 2);
  assert.match(text, /uv run --group dev ruff check src\/ .*client\/AGENTS.md:1.*inferred cwd=client/);
  assert.match(text, /pnpm run lint .*client\/package.json:1/);
  assert.match(text, /pnpm run format:check .*client\/package.json:1/);
  assert.match(text, /pnpm run test-types .*CONTRIBUTING.md:1-2.*before submitting pull requests/);
  assert.match(text, /CI .*pnpm run test-types .*ui.yml:7.*cwd=client/);
  assert.match(text, /CI .*pnpm test .*ui.yml:6 .*cwd=client .*condition to verify.*cd/);
  assert.match(text, /CI .*uv run --group dev ruff check client\/src\/ .*ui.yml:9.*cwd=\./);
  assert.equal(text.split('\n').filter(x => x.startsWith('CI ') && x.includes('pnpm test')).length, 1);
  assert.doesNotMatch(JSON.stringify({ text, form }), /PRIVATE|touch marker|lint:fix|--deny-warnings|tsconfig.app/);
  assert.ok(!fs.existsSync(path.join(dir, 'client/marker')));
  fs.renameSync(path.join(dir, 'client/tests'), path.join(dir, 'client/saved'));
  fs.symlinkSync(at('projects/api'), path.join(dir, 'client/tests'));
  assert.doesNotMatch((await inspect('web', 'client')).content[0].text, /uv run .*pytest tests/);
});
