import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('async function ntAdd()'), source.indexOf('\nfunction ntClick('));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
function form(options = {}) {
  const request = deferred(), refresh = deferred();
  const button = { disabled: false }, msg = { hidden: true }, body = {};
  const elements = { 'nt-msg': msg, 'nt-note-label': { textContent: 'Inbox' } };
  const fields = { 'nt-owner': 'me', 'nt-key': 'none', 'nt-text': 'A task', 'nt-week': 'none', ...options.fields };
  const calls = [], notices = [];
  let focused = null, loads = 0;
  const row = { dataset: { tfile: 'Tasks/Inbox.md', tline: '- [ ] A task #me' }, focus() { focused = this; } };
  const context = {
    drawer: { hidden: false, querySelector: () => button, contains: (el) => el === button },
    document: { body, activeElement: button, getElementById: (id) => elements[id] },
    app: { querySelectorAll: () => [row], querySelector: () => null },
    ntNote: 'Tasks/Inbox.md', ntVal: (id) => fields[id] || '',
    keyOf: (v) => v, keyRe: () => /^[A-Z]+-\d+$/, keyHint: () => 'Invalid key',
    current: { url: '/api/board-tasks', text: 'cached' }, boardTasksView() {},
    boardTab: options.tab || 'week', opened: new Set(), aiCheck: { gen: 1 },
    post: (url, payload) => { calls.push({ url, payload }); return request.promise; },
    load: () => { loads++; return options.delayedRefresh ? refresh.promise : Promise.resolve(); },
    toast: (text) => notices.push(text),
  };
  context.current.render = context.boardTasksView;
  const submit = runInNewContext(`(${code})`, context);
  return { context, submit, request, refresh, button, msg, fields, elements, row, calls, notices,
    get focused() { return focused; }, get loads() { return loads; },
    succeed() { request.resolve({ file: row.dataset.tfile, line: row.dataset.tline }); } };
}

test('double submission sends one POST and reveals and focuses the new Backlog task', async () => {
  const f = form();
  const first = f.submit();
  assert.equal(f.button.disabled, true);
  await f.submit();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, '/api/act');
  assert.equal(f.calls[0].payload.text, 'A task');
  f.succeed();
  await first;
  assert.equal(f.context.drawer.hidden, true);
  assert.equal(f.context.opened.has('bt-backlog'), true);
  assert.equal(f.focused, f.row);
  assert.equal(f.row.tabIndex, -1);
  assert.deepEqual(f.notices, ['Added to Inbox']);
});

test('failure restores Add task and permits retry with the draft intact', async () => {
  const f = form();
  const first = f.submit();
  f.request.reject(new Error('Please retry'));
  await first;
  assert.equal(f.button.disabled, false);
  assert.equal(f.msg.textContent, 'Please retry');
  assert.equal(f.msg.hidden, false);
  assert.equal(f.context.drawer.hidden, false);
  assert.equal(f.fields['nt-text'], 'A task');
  await f.submit();
  assert.equal(f.calls.length, 2);
});

test('invalid input sends no POST and keeps the button available', async () => {
  for (const fields of [ { 'nt-text': '' }, { 'nt-owner': '' }, { 'nt-key': 'ticket' }, { 'nt-owner': 'ai' } ]) {
    const f = form({ fields });
    await f.submit();
    assert.equal(f.calls.length, 0);
    assert.equal(f.button.disabled, false);
    assert.equal(f.msg.hidden, false);
  }
});

test('a late success or failure leaves a newer drawer and its focus untouched', async () => {
  for (const failure of [false, true]) {
    const f = form(), pending = f.submit();
    const newer = { hidden: true }, focus = {};
    f.elements['nt-msg'] = newer;
    f.context.aiCheck.gen++;
    f.context.document.activeElement = focus;
    if (failure) f.request.reject(new Error('Old failure')); else f.succeed();
    await pending;
    assert.equal(f.context.drawer.hidden, false);
    assert.equal(newer.hidden, true);
    assert.equal(f.context.document.activeElement, focus);
    assert.equal(f.loads, 0);
    assert.equal(f.focused, null);
    assert.equal(f.notices.length, 0);
  }
});

test('cancelled drawer and changed route are safe when the save finishes', async () => {
  for (const change of [(f) => { f.context.drawer.hidden = true; }, (f) => { f.context.current.url = '/api/board'; }]) {
    const f = form(), pending = f.submit();
    change(f);
    f.succeed();
    await pending;
    assert.equal(f.loads, 0);
    assert.equal(f.focused, null);
  }
});

test('focus outside the submitting drawer is preserved', async () => {
  const f = form(), pending = f.submit(), focus = {};
  f.context.document.activeElement = focus;
  f.succeed();
  await pending;
  assert.equal(f.focused, null);
  assert.equal(f.context.document.activeElement, focus);
});

test('focus changes and newer drawers during refresh survive completion', async () => {
  for (const newerDrawer of [false, true]) {
    const f = form({ delayedRefresh: true }), pending = f.submit();
    f.succeed();
    await new Promise(setImmediate);
    const focus = {};
    f.context.document.activeElement = focus;
    if (newerDrawer) { f.context.aiCheck.gen++; f.context.drawer.hidden = false; }
    f.refresh.resolve();
    await pending;
    assert.equal(f.focused, null);
    assert.equal(f.context.document.activeElement, focus);
    assert.equal(f.context.drawer.hidden, !newerDrawer);
  }
});

test('Backlog stays collapsed for week tasks, other views, and failed saves', async () => {
  for (const options of [{ fields: { 'nt-week': 'now' } }, { fields: { 'nt-week': 'next' } }, { tab: 'state' }, { tab: 'feature' }]) {
    const f = form(options), pending = f.submit();
    f.succeed();
    await pending;
    assert.equal(f.context.opened.has('bt-backlog'), false);
  }
  const f = form(), pending = f.submit();
  f.request.reject(new Error('Refused'));
  await pending;
  assert.equal(f.context.opened.has('bt-backlog'), false);
});

test('refresh failure after saving does not turn a successful write into a retry', async () => {
  const f = form({ delayedRefresh: true }), pending = f.submit();
  f.succeed();
  await new Promise(setImmediate);
  f.refresh.reject(new Error('Offline'));
  await pending;
  assert.equal(f.calls.length, 1);
  assert.equal(f.context.drawer.hidden, true);
  assert.deepEqual(f.notices, ['Added to Inbox']);
});
