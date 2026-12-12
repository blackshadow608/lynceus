import path from 'node:path';
import { execFile } from 'node:child_process';
import { config, ROOT } from './config.mjs';
import { liveNow } from './live.mjs';
import { renderScreen } from './screen.mjs';

// Answer a background session that waits for you, from the page.
//   screen  `claude logs <id>` is the terminal output of the session; `renderScreen` replays it.
//   reply   `claude attach <id>` inside a pty (src/pty-keys.py) gets the key presses, then closes.
// Only a session that Claude's own list shows as waiting takes keys, and only when the question
// on its screen is still the one the page showed.

const HELPER = path.join(ROOT, 'src', 'pty-keys.py');
const KEYS = { enter: '\r', esc: '\x1b', up: '\x1b[A', down: '\x1b[B', tab: '\t' };
const busy = new Set();

const run = (bin, args, { input, timeout = 15_000 } = {}) => new Promise((resolve, reject) => {
  const child = execFile(bin, args, { timeout, maxBuffer: 8e6, encoding: 'utf8' }, (err, out, errOut) => {
    if (err) return reject(new Error(err.code === 'ENOENT' ? `${bin} is not installed.` : (errOut || err.message).trim().slice(0, 300)));
    resolve(out);
  });
  if (input !== undefined) child.stdin.end(input);
});

// The numbered choices at the bottom of a screen: "1. Yes", "2. No". The last list wins.
export function choices(screen) {
  const lines = screen.split('\n').slice(-25);
  let from = -1;
  lines.forEach((l, i) => { if (/^\s*(?:❯\s*)?1\.\s+\S/.test(l)) from = i; });
  const out = [];
  for (let i = from; from >= 0 && i < lines.length; i++) {
    const m = lines[i].match(/^\s*(?:❯\s*)?(\d)\.\s+(.+?)\s*$/);
    if (m && +m[1] === out.length + 1) out.push({ key: m[1], label: m[2] });
    else if (/^\s*(?:❯\s*)?\d\./.test(lines[i])) break;
  }
  return out;
}

// What identifies the question: the choices and the line above them. A footer that ticks
// (cost, context) does not count.
export const fingerprint = (screen) => {
  const list = choices(screen);
  const lines = screen.split('\n');
  const i = lines.findLastIndex((l) => /^\s*(?:❯\s*)?1\.\s+\S/.test(l));
  return JSON.stringify([i > 0 ? lines[i - 1].trim() : '', list]);
};

async function snapshot(live) {
  const screen = renderScreen(await run(config.claudeBin, ['logs', live.shortId]));
  return { id: live.sessionId, agent: live.agent, screen, choices: choices(screen), canType: !choices(screen).length || choices(screen).some((c) => /^type something/i.test(c.label)) };
}

// `lookup`: a function of `liveLookup` (one read of the list for several sessions); without it the list is read now.
async function target(id, lookup) {
  const live = lookup ? lookup(String(id || '')) : await liveNow(String(id || ''));
  if (live === undefined) throw new Error('Claude did not give its list of sessions. Try again.');
  if (!live) throw new Error('No agent holds this session now.');
  if (live.kind !== 'background') throw new Error('This session is open in a terminal, not in the background. Answer it there.');
  return live;
}

export async function screenOf({ id }, { lookup } = {}) {
  return snapshot(await target(id, lookup));
}

export async function reply({ id, keys = [], text = '', screen, fingerprint: asked }) {
  const live = await target(id);
  if (live.agent !== 'waiting') throw new Error('The agent does not wait for you any more.');
  if (!Array.isArray(keys) || keys.some((k) => !/^[1-9]$/.test(k) && !KEYS[k])) throw new Error('Unknown key.');
  text = String(text || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  if (text.length > 2000) throw new Error('The answer is too long.');
  if (!keys.length && !text) throw new Error('Nothing to send.');
  if (busy.has(live.sessionId)) throw new Error('Another key press for this session is still running.');
  busy.add(live.sessionId);
  try {
    const before = await snapshot(live);
    // The page sends the screen it showed; the MCP tool has no screen and sends the fingerprint `agents` showed.
    const shown = fingerprint(before.screen);
    if ((screen !== undefined && shown !== fingerprint(String(screen))) || (asked !== undefined && shown !== String(asked))) throw new Error('The question changed. Look at the new screen first.');
    const steps = [...keys.map((k) => KEYS[k] || k), ...(text ? [text, '\r'] : [])];
    await run('python3', ['-I', HELPER, config.claudeBin, live.shortId], { input: JSON.stringify(steps), timeout: 45_000 });
    // Claude needs a moment to move from "waits" to "works".
    let now;
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const l = await liveNow(live.sessionId);
      if (!l) return { id: live.sessionId, agent: null, screen: before.screen, choices: [], canType: false, sent: true };
      now = await snapshot(l);
      if (l.agent !== 'waiting' || fingerprint(now.screen) !== fingerprint(before.screen)) break;
    }
    return { ...now, sent: true };
  } finally {
    busy.delete(live.sessionId);
  }
}
