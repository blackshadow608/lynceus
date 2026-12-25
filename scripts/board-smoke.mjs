import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href : 'playwright');
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || undefined });
const failures = [];
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => failures.push(e.message));
  page.on('response', (r) => {
    const path = new URL(r.url()).pathname;
    if (r.status() >= 400 && path !== '/favicon.ico') failures.push(r.status() + ' ' + path);
  });
  await page.goto('http://127.0.0.1:4778/');
  for (const width of [1440, 1024, 800, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const tab of ['board', 'tasks', 'queue', 'rules', 'sessions']) {
      const selector = '[data-nav="' + tab + '"]';
      await page.locator(selector).click();
      await page.locator(selector + '.on').waitFor();
      await page.reload();
      await page.locator(selector + '.on').waitFor();
      await page.waitForFunction(() => document.querySelector('#app').innerText.trim().length > 20);
      await page.evaluate(() => document.fonts.ready);
      const issues = await page.evaluate(() => {
        const app = document.querySelector('#app');
        const result = [];
        if (document.documentElement.scrollWidth > innerWidth + 1) result.push('horizontal overflow');
        if (/\bundefined\b|\bNaN\b|\[object Object\]/.test(app.innerText)) result.push('unrendered value');
        if (document.querySelectorAll('[data-nav].on').length !== 1) result.push('active tab count');
        for (const status of app.querySelectorAll('.stage-word')) {
          if (status.closest('.frow').getClientRects().length && !status.getClientRects().length) result.push('hidden stage');
        }
        return [...new Set(result)];
      });
      console.log(width, tab, issues.join(', ') || 'OK');
      failures.push(...issues.map((s) => width + ' ' + tab + ': ' + s));
    }
  }
} finally { await browser.close(); }
if (failures.length) throw new Error(failures.join('\n'));
