import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
const themes = [...css.matchAll(/:root\s*\{([^}]+)\}/g)].map(([, block]) =>
  Object.fromEntries([...block.matchAll(/--([\w-]+):\s*#([\da-f]{6});/gi)].map(([, key, hex]) =>
    [key, hex.match(/../g).map((channel) => parseInt(channel, 16) / 255)])));

function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test('normal text and status labels retain 4.5:1 contrast in both themes', () => {
  assert.equal(themes.length, 2);
  for (const colors of themes) {
    // .b-failed uses a 14% sRGB tint on the surface.
    colors.failed = colors.red.map((v, i) => 0.14 * v + 0.86 * colors.surface[i]);
    for (const [fg, bg] of [['ink', 'page'], ['meta', 'surface'], ['meta', 'page'], ['link', 'surface'],
      ['link', 'blue-bg'], ['on-blue', 'blue'], ['on-amber', 'amber'], ['good', 'good-bg'], ['red', 'failed']]) {
      const [dark, light] = [colors[fg], colors[bg]].map(luminance).sort((a, b) => a - b);
      const ratio = (light + 0.05) / (dark + 0.05);
      assert.ok(ratio >= 4.5, fg + ' on ' + bg + ' has contrast ' + ratio.toFixed(2));
    }
  }
});
