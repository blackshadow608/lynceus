import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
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
  port = await new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  origin = 'http://127.0.0.1:' + port;
  child = spawn(process.execPath, ['src/server.mjs'], { env: {
    ...process.env, HOME: root, LYNCEUS_PORT: String(port), LYNCEUS_PROJECTS: projects,
    LYNCEUS_CONFIG_LOCAL: at('none.json'), LYNCEUS_DATA: at('data'), LYNCEUS_VAULT: at('vault'),
    LYNCEUS_SESSIONS: at('sessions'), LYNCEUS_USAGE_DIR: at('usage'), CODEX_HOME: at('codex'),
    LYNCEUS_CODEX_SESSIONS: at('codex/sessions'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: at('codex/archived_sessions'),
    LYNCEUS_PLUGINS: at('plugins'), LYNCEUS_PLUGIN_STAGING: at('staging'), LYNCEUS_PLUGIN_MANAGED: at('managed'),
    LYNCEUS_PROFILE_CMD: path.resolve('test/stub-profile.mjs'), LYNCEUS_PROFILES: at('profiles'),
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

test('page and MCP launch the displayed guide with the selected adapter and a repo-scoped run', async () => {
  for (const repo of ['web', 'api']) {
    const forms = (await profiles()).find((r) => r.repo === repo).guides;
    for (const form of forms) {
      const provider = (repo === 'web') === (form.guide === 'setup') ? 'codex' : 'claude';
      const page = repo === 'web';
      let id;
      if (page) {
        const response = await start({ ...form, provider });
        assert.equal(response.status, 200, response.body.error);
        id = response.body.sessionId;
      } else {
        const answer = await call(form.guide, { repo, provider });
        const text = answer.content[0].text;
        assert.ok(!answer.isError, text);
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
