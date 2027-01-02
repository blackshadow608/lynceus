import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guide-workflows-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const scratch = name => path.join(root, name);
const settings = scratch('config.local.json');
const stub = name => path.join(import.meta.dirname, `stub-${name}.mjs`);
Object.assign(process.env, {
  HOME: root, LYNCEUS_CONFIG_LOCAL: settings, LYNCEUS_PROJECTS: scratch('projects'),
  LYNCEUS_PROFILES: scratch('profiles'), LYNCEUS_PROFILE_CMD: stub('profile'),
  LYNCEUS_VAULT: scratch('vault'), LYNCEUS_DATA: scratch('data'), LYNCEUS_USAGE_DIR: scratch('usage'),
  LYNCEUS_SESSIONS: scratch('sessions'), CODEX_HOME: scratch('codex'),
  LYNCEUS_CODEX_SESSIONS: scratch('codex/sessions'), LYNCEUS_CODEX_ARCHIVED_SESSIONS: scratch('codex/archived_sessions'),
  LYNCEUS_PLUGINS: scratch('plugins'), LYNCEUS_PLUGIN_STAGING: scratch('staging'), LYNCEUS_PLUGIN_MANAGED: scratch('managed'),
  STUB_STATE: scratch('state.json'), LYNCEUS_CLAUDE: stub('claude'), LYNCEUS_CODEX: stub('codex'), LYNCEUS_GH: stub('gh'),
});

const examples = ['setup', 'retrospective'].map(topic => {
  const guide = fs.readFileSync(new URL(`../docs/guides/workflow-${topic}.md`, import.meta.url), 'utf8');
  test(`${topic} gates a separate local workflow proposal before consent and checks the result`, () => {
    const [before, after] = guide.split('**Preview transitions before consent.**');
    assert.match(before, /running version.*workflowFor.*validateWorkflow.*canMove.*older or unverified versions, propose no JSON edit/);
    assert.match(before, /TOML never shadows JSON.*projectsDir.*workflows\[<repo>\].*Refuse a folder named `default`.*Never change `workflows.default`/);
    assert.match(before, /workflowFor.*repository entry.*workflows.default.*built-in.*Stop the JSON edit on errors/);
    assert.match(before, /validateWorkflow\(entry, \{ pr, monitor \}\).*empty `errors`/);
    assert.match(after, /canMove.*blockedBy.*allowed.*why/);
    assert.match(after, /separate unified diff.*workflows\[<repo>\].*inverse diff.*TOML approval alone never authorizes JSON/);
    assert.match(after, /approval in words[\s\S]*If anything changed, write nothing[\s\S]*workflowSource.*Board.*MCP `next/);
    assert.match(after, /Rollback.*explicit approval again.*previous entry.*remove the new one.*Board and MCP/);
  });
  const block = lang => guide.split('```' + lang + '\n')[1].split('```')[0];
  return { json: block('json'), diff: block('diff') };
});

const { json, diff } = examples[0];
const { app } = JSON.parse(json).workflows;
const previous = structuredClone(app);
delete previous[0].next;
const fallback = [app[1], { id: 'release', label: 'Release', done: 'delivered' }, app.at(-1)];
const before = { workflows: { app: previous, default: fallback, other: { stages: fallback } }, summaryModel: null, editor: 'demo' };
// Keep the guide's indentation and include unrelated settings outside the hunk.
const original = json.replace(', "next": ["ship"]', '').replace('    ]\n  }\n}', `    ],
    "default": ${JSON.stringify(fallback)},
    "other": ${JSON.stringify(before.workflows.other)}
  },
  "summaryModel": null, "editor": "demo"
}`);
const patch = (...args) => execFileSync('git', ['apply', '--no-index', '--unidiff-zero', ...args], { cwd: root, input: diff });
const read = () => fs.readFileSync(settings, 'utf8');

test('both examples change only the app route and roll back byte for byte', () => {
  assert.deepEqual(examples[1], examples[0]);
  assert.deepEqual(JSON.parse(json), { workflows: { app } });
  assert.deepEqual(app.map(s => [s.id, s.done]), [
    ['plan', 'hasPlan'], ['build', 'reviewed'], ['ship', 'delivered'], ['monitor', 'monitored'], ['done', 'closed'],
  ]);
  assert.deepEqual(app[0].next, ['ship']);
  assert.equal(app.at(-1).final, true);
  assert.deepEqual(JSON.parse(original), before);
  fs.writeFileSync(settings, original);
  patch();
  assert.deepEqual(JSON.parse(read()), { ...before, workflows: { ...before.workflows, app } });
  patch('--reverse');
  assert.equal(read(), original);
});

// Use this checkout by default. An explicit trusted source root can exercise the
// same examples against the engine before it ships, without a sibling dependency.
const source = path.resolve(process.env.LYNCEUS_TEST_WORKFLOW_ROOT || path.join(import.meta.dirname, '..'), 'src');
const moduleOf = name => import(pathToFileURL(path.join(source, name + '.mjs')));
const supported = fs.existsSync(path.join(source, 'workflow-config.mjs'));

test(supported ? 'workflow engine checks paths, proof, fallback and Board/MCP parity' : 'older Board ignores even a well-formed workflows key', async () => {
  for (const dir of ['projects/app', 'profiles', 'vault/Plans/app/demo/reviews']) fs.mkdirSync(scratch(dir), { recursive: true });
  fs.writeFileSync(scratch('profiles/app.json'), JSON.stringify({ config: { review: { pr: 'fixture' } } }));
  fs.writeFileSync(scratch('vault/Plans/app/demo.md'), '# Demo\n\n**Kind:** feature\n**Stage:** Plan\n\n## Tasks\n\n- [x] Finished\n');
  fs.writeFileSync(settings, original);
  const { board } = await moduleOf('model');
  const { profileNow } = await moduleOf('profile');
  await profileNow(scratch('projects/app'));
  const feature = () => board().features.find(f => f.key === 'app/demo');
  if (!supported) {
    patch();
    const { workflow } = await moduleOf('config');
    assert.deepEqual(feature().stages.map(s => s.label), workflow().stages.map(s => s.label));
    return;
  }

  const { validateWorkflow, canMove, workflowFor } = await moduleOf('workflow-config');
  const policy = { pr: true, monitor: true };
  const { stages, errors } = validateWorkflow(app, policy);
  assert.deepEqual(errors, []);
  for (const fact of ['reviewed', 'delivered', 'monitored', 'closed']) {
    assert.ok(validateWorkflow(app.filter(s => s.done !== fact), policy).errors.length, fact);
  }
  assert.equal(canMove(previous, 'plan', 'ship').ok, false);
  assert.equal(canMove(stages, 'plan', 'ship').ok, true);
  assert.equal(canMove(stages, 'plan', 'build').ok, true);
  assert.equal(canMove(stages, 'ship', 'plan').ok, true);
  assert.equal(canMove(stages, 'plan', 'monitor').ok, false);
  patch();
  assert.deepEqual(workflowFor('app', { monitor: true }), { source: 'repo', stages: app, errors: [] });
  const blocked = feature();
  assert.equal(blocked.workflowSource, 'repo');
  assert.deepEqual(blocked.workflowErrors, []);
  assert.equal(blocked.stage, 'Plan');
  const ship = f => f.stages.find(s => s.id === 'ship');
  assert.equal(ship(blocked).allowed, false);
  assert.match(ship(blocked).why, /reviewed/);
  const { TOOLS } = await moduleOf('mcp-tools');
  const next = await TOOLS.find(t => t.name === 'next').handler({ key: blocked.key });
  assert.ok(next.includes('stage ' + blocked.stage));
  assert.ok(next.includes('Stages: ' + blocked.stages.map(s => s.label).join(' → ')));
  fs.writeFileSync(scratch('vault/Plans/app/demo/reviews/round-1.md'), '# Clean code review\n**Review:** No findings\n');
  assert.equal(ship(feature()).allowed, true);
  patch('--reverse');
  assert.equal(ship(feature()).allowed, false);
  fs.writeFileSync(settings, JSON.stringify({ workflows: { default: fallback, app: [] } }));
  assert.equal(workflowFor('app').source, 'default');
  assert.ok(workflowFor('app').errors.length);
  assert.equal(workflowFor('default').source, 'default');
  assert.match(workflowFor('default').errors.join(' '), /fallback/);
});
