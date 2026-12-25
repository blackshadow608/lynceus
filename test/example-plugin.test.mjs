import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The example plugin (`examples/plugins/example-tasks`), copied to a scratch plugins folder and run through the runner twice.
const here = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE = path.join(here, '..', 'examples', 'plugins', 'example-tasks');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lynceus-example-plugin-'));
const vault = path.join(root, 'vault'), plugins = path.join(root, 'plugins'), data = path.join(root, 'data');
fs.mkdirSync(path.join(vault, 'Tasks'), { recursive: true });
fs.cpSync(EXAMPLE, path.join(plugins, 'example-tasks'), { recursive: true });
Object.assign(process.env, { LYNCEUS_VAULT: vault, LYNCEUS_DATA: data, LYNCEUS_PLUGINS: plugins, LYNCEUS_PROJECTS: path.join(root, 'projects') });
const { getPlugin, runPlugin, pluginView } = await import('../src/plugins.mjs');
const { act } = await import('../src/write.mjs');

const NOTE = path.join(vault, 'Tasks/plugins/example-tasks.md');
const taskLines = () => fs.readFileSync(NOTE, 'utf8').split('\n').filter((l) => l.startsWith('- ['));

test('the example plugin is ok, runs twice, and the second run keeps a state box set between the runs', async () => {
  assert.equal(getPlugin('example-tasks').state, 'ok');
  await runPlugin('example-tasks', { by: 'click' }).done;
  const first = taskLines();
  assert.equal(first.length, 2);
  assert.match(first[0], /^- \[ \] .* \^example-1$/);
  assert.match(first[1], /^- \[ \] .* \^example-2$/);

  act({ action: 'task', file: 'Tasks/plugins/example-tasks.md', line: first[0], to: 'done' });
  const marked = taskLines();
  assert.match(marked[0], /^- \[x\] .* ✅ \d{4}-\d{2}-\d{2} \^example-1$/);

  await runPlugin('example-tasks', { by: 'click' }).done;
  assert.deepEqual(taskLines(), marked, 'the done mark and its date survive the second run');
});

test('the page of the example plugin draws the two lines with a mark button each', async () => {
  const { render } = await import(path.join(EXAMPLE, 'page.js'));
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const html = render(pluginView('example-tasks'), { esc });
  assert.equal(html.match(/data-plugin-mark=/g).length, 2);
  assert.match(html, /Done/);
  assert.match(render({ tasks: [] }, { esc }), /No tasks yet/);
});
