import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const board = new URL(process.env.BOARD_URL || 'http://127.0.0.1:4778/');
if (board.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(board.hostname) ||
    !board.port || board.port === '4777' || board.pathname !== '/' || board.search || board.hash || board.username || board.password) {
  throw new Error('Use a local scratch board origin with an explicit port.');
}
const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href : 'playwright');
const engine = process.env.BROWSER_ENGINE || "chromium";
if (!["chromium", "webkit"].includes(engine)) throw new Error("Expected chromium or webkit.");
const browser = engine === "webkit" ? await webkit.launch() : await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
const failures = [];
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const activate = async (target) => {
    if (engine === 'chromium') return target.click();
    await target.focus();
    await target.press('Enter');
  };
  page.on('pageerror', (e) => failures.push(e.message));
  let injectingFailure = false;
  page.on('console', (m) => {
    if (injectingFailure && m.location().url.endsWith('/api/rules') && m.text().includes('503')) return;
    if (m.type() === 'error') failures.push('console: ' + m.text());
  });
  page.on('response', (r) => {
    const path = new URL(r.url()).pathname;
    if (injectingFailure && path === '/api/rules' && r.status() === 503) return;
    if (r.status() >= 400 && path !== '/favicon.ico') failures.push(r.status() + ' ' + path);
  });
  // Keep the scratch server read-only. Add a crowded group to its Queue response in this browser only.
  let populated = false;
  await page.route('**/api/tasks', async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    let group = data.groups.find((g) => g.tasks?.length);
    if (!group) {
      group = { kind: 'repo', key: 'repo:fixture', title: 'Fixture', repo: 'fixture', ready: 1,
        tasks: [{ label: 'Fixture', file: 'Tasks/Inbox.md', ready: true }] };
      data.groups.push(group);
    }
    if (group) {
      populated = true;
      group.title = 'Queue group with a long name and UnbrokenProjectNameThatMustWrapAtNarrowWidths';
      group.tasks = Array.from({ length: 12 }, (_, i) => ({ ...group.tasks[i % group.tasks.length], label: `Task ${i + 1}: ${group.tasks[i % group.tasks.length].label}` }));
    }
    await route.fulfill({ response, json: data });
  });
  await page.goto(board.href);
  // Browsers may skip favicon requests in headless mode. Decode it at tab size.
  const icon = await page.locator('link[rel~="icon"]').first().evaluate(async (link) => {
    const url = new URL(link.href);
    if (url.origin !== location.origin) return 'Expected a local favicon';
    const response = await fetch(url);
    if (!response.ok || !response.headers.get('content-type')?.startsWith('image/svg+xml')) return 'Expected SVG favicon';
    const image = new Image();
    image.src = url.href;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 16;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0, 16, 16);
    const pixels = new Uint32Array(context.getImageData(0, 0, 16, 16).data.buffer);
    return new Set(pixels).size > 1 ? '' : 'Blank favicon at 16px';
  });
  if (icon) failures.push(icon);
  // Opening the drawer normally requests a provider refresh. Replay the cached GET instead.
  await page.route('**/api/usage', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await page.request.get(new URL('/api/usage', board).href);
    await route.fulfill({ response });
  });
  const usage = page.locator('#usage [data-usage]:visible').first();
  await usage.focus();
  await page.keyboard.press('Enter');
  await page.locator('#usage-refresh').waitFor();
  await page.keyboard.press('/');
  if (!await page.locator('#drawer :focus').count()) failures.push('Usage drawer lost focus');
  await page.keyboard.press('Escape');
  if (!await usage.evaluate((el) => document.activeElement === el)) failures.push('Usage did not regain focus');
  // The account only reports a week. Keep this visible even on the smallest header.
  const weeklyOnly = async route => {
    const data = await (await page.request.get(new URL('/api/usage', board).href)).json();
    data.providers.codex = { label: 'Codex', state: 'ready', meters: [
      { key: 'session', label: 'Session', none: true },
      { key: 'week', label: 'Week', at: Date.now(), pct: 17, remainingPct: 83, source: 'fixture' },
    ] };
    await route.fulfill({ json: data });
  };
  await page.route('**/api/usage', weeklyOnly);
  const original = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 750 });
  await page.reload();
  const codex = page.locator('#usage [data-provider="codex"]');
  await codex.getByText('83%', { exact: true }).waitFor();
  await codex.getByText('7d', { exact: true }).waitFor();
  await codex.press('Space');
  await page.locator('.usage-details h2').filter({ hasText: /^Codex$/ }).waitFor();
  await page.locator('.usage-details').getByText('Not reported', { exact: true }).waitFor();
  if (!await page.locator('#drawer[aria-modal="true"]').count() || !await page.locator('.shell').evaluate(el => el.inert))
    failures.push('Usage dialog did not isolate the background');
  await page.keyboard.press('Shift+Tab');
  if (!await page.locator('#usage-health:focus').count()) failures.push('Usage focus left the panel');
  await activate(page.locator('#drawer-close'));
  if (!await codex.evaluate(el => document.activeElement === el)) failures.push('Wrong provider regained focus');
  if (await page.locator('.shell').evaluate(el => el.inert)) failures.push('Usage left navigation inert');
  // Hold a simulated comment write while usage replaces an already open task drawer.
  await page.locator('[data-nav="tasks"]').click();
  await page.locator('[data-nt="open"]').first().click();
  let releaseSave;
  const pending = new Promise(resolve => { releaseSave = resolve; });
  const delayedSave = async route => { await pending; await route.fulfill({ json: { ok: true } }); };
  await page.route('**/api/act', delayedSave);
  await page.locator('#drawer-body').evaluate(body => {
    const button = document.createElement('button');
    button.dataset.setcomment = 'done';
    button.id = 'fixture-comment';
    button.textContent = 'Save fixture';
    body.prepend(button);
  });
  const saving = page.waitForRequest('**/api/act');
  await page.locator('#fixture-comment').click();
  await saving;
  await codex.press('Enter');
  if (!await page.locator('#drawer-close:focus').count()) failures.push('Replacing a panel did not focus Close');
  const saved = page.waitForResponse('**/api/act');
  releaseSave();
  await saved;
  await page.getByText('Saved to the round note', { exact: true }).waitFor();
  if (!await page.locator('#drawer[aria-modal="true"]:visible').count()) failures.push('Late save hid usage');
  await page.keyboard.press('Escape');
  if (!await codex.evaluate(el => document.activeElement === el) || await page.locator('.shell').evaluate(el => el.inert))
    failures.push('Replacing a drawer broke usage dismissal');
  await page.unroute('**/api/act', delayedSave);
  await page.locator('[data-nav="board"]').click();
  await page.unroute('**/api/usage', weeklyOnly);
  await page.setViewportSize(original);
  await page.reload();
  const nav = page.getByRole('link', { name: 'Queue', exact: true });
  await nav.focus();
  const queueResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/tasks');
  await page.keyboard.press('Enter');
  await queueResponse;
  await page.locator('[data-nav="queue"].on').waitFor();
  if (populated) await page.getByRole('heading', { name: /Queue group with a long name/ }).waitFor();
  if (!populated) failures.push('Queue fixture has no populated group');
  for (const width of [1440, 1024, 800, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const tab of ['board', 'tasks', 'queue', 'plugins', 'rules', 'sessions']) {
      const selector = '[data-nav="' + tab + '"]';
      await activate(page.locator(selector));
      await page.locator(selector + '.on').waitFor();
      await page.reload();
      await page.locator(selector + '.on').waitFor();
      await page.waitForFunction(() => document.querySelector('#app').innerText.trim().length > 20);
      await page.evaluate(() => document.fonts.ready);
      const check = async (label) => {
        const issues = await page.evaluate(() => {
          const app = document.querySelector('#app');
          const result = [];
          if (document.documentElement.scrollWidth > innerWidth + 1) result.push('horizontal overflow');
          if (/\bundefined\b|\bNaN\b|\[object Object\]/.test(app.innerText)) result.push('unrendered value');
          if (document.querySelectorAll('[data-nav].on').length !== 1) result.push('active tab count');
          for (const row of app.querySelectorAll('.frow')) {
            if (!row.getClientRects().length) continue;
            const stage = row.querySelector('.stage-word');
            if (stage && !stage.getClientRects().length) result.push('hidden stage');
            const cells = [...row.children].map((cell) => cell.getBoundingClientRect()).filter((box) => box.width && box.height);
            for (const [index, a] of cells.entries()) for (const b of cells.slice(index + 1)) {
              const dx = Math.min(a.right, b.right) - Math.max(a.left, b.left);
              const dy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
              if (dx > 1 && dy > 1) result.push('overlapping feature columns');
            }
          }
          for (const status of app.querySelectorAll('.stage-word, .badge')) {
            if (!status.getClientRects().length) continue;
            if (!status.textContent.trim() || getComputedStyle(status).visibility !== 'visible') result.push('hidden status');
          }
          for (const head of app.querySelectorAll('.sec-head')) for (const item of head.children) {
            const box = item.getBoundingClientRect();
            if (box.width && (box.left < -1 || box.right > innerWidth + 1)) result.push('group header clipped');
          }
          return [...new Set(result)];
        });
        console.log(width, label, issues.join(', ') || 'OK');
        failures.push(...issues.map((s) => width + ' ' + label + ': ' + s));
      };
      await check(tab);
      if (tab === 'queue') {
        const head = page.locator('.sec-head').filter({ hasText: 'Queue group with a long name' });
        if (!await head.count()) failures.push(width + ' queue: populated group missing');
        else if (await head.locator('.count').innerText() !== '12') failures.push(width + ' queue: populated count missing');
      }
      if (tab === 'tasks') for (const view of ['week', 'state', 'feature']) {
        await activate(page.locator(`[data-bt="${view}"]`));
        await page.locator(`[data-bt="${view}"].on`).waitFor();
        await check('tasks ' + view);
      }
    }
  }
  // The old action must disappear immediately, even when the new route fails.
  await activate(page.locator('[data-nav="queue"]'));
  await page.locator('.sec-head').first().waitFor();
  let release;
  const delayed = new Promise((resolve) => { release = resolve; });
  await page.route('**/api/rules', async (route) => {
    await delayed;
    injectingFailure = true;
    await route.fulfill({ status: 503, body: 'Test failure' });
  }, { times: 1 });
  try {
    await activate(page.locator('[data-nav="rules"]'));
    await page.locator('#app[aria-busy="true"]').waitFor();
    if (await page.locator('#app a[href^="#/queue?"]').count()) failures.push('stale Queue links during navigation');
  } finally { release(); }
  await page.locator('#retry-page').waitFor();
  injectingFailure = false;
  await activate(page.locator('#retry-page'));
  await page.locator('#app h2').first().waitFor();
} finally { await browser.close(); }
if (failures.length) throw new Error(failures.join('\n'));
