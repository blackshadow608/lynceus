import os from 'node:os';
import { spawn } from 'node:child_process';
import { config } from './config.mjs';

// One queue for every caller (summaries, model picks, "What is it doing?", "Check with AI"): one `claude -p` runs at a time.
// A call waits for the ones before it; its timeout starts when it runs, and a failed call does not stop the queue.
let tail = Promise.resolve();
let pending = 0;

export function askJson(prompt, opts) {
  pending++;
  const result = tail.then(() => run(prompt, opts)).finally(() => { pending--; });
  tail = result.catch(() => {});
  return result;
}

// The calls in the queue now, the running one included: the page shows "waiting for N calls".
export const pendingCalls = () => pending;

// One `claude -p` call that reads text and returns JSON in the given schema.
// No tools, no CLAUDE.md, hooks or MCP servers (--safe-mode), no session log: it reads the text and answers.
function run(prompt, { model, schema, system, budgetUsd = 0.5, timeoutMs = 180_000 }) {
  const args = ['-p', '--model', model, '--safe-mode', '--tools', '', '--no-session-persistence', '--max-budget-usd', String(budgetUsd),
    '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--system-prompt', system];
  return new Promise((resolve, reject) => {
    const child = spawn(config.claudeBin, args, { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Claude gave no answer in ${Math.round(timeoutMs / 1000)} s.`)); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? `The command "${config.claudeBin}" was not found.` : e.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let res;
      try { res = JSON.parse(out); } catch { return reject(new Error((err || out || `claude stopped with code ${code}`).trim().slice(0, 300))); }
      if (res.is_error || !res.structured_output) return reject(new Error(String(res.result || res.subtype || 'Claude gave no answer.').slice(0, 300)));
      resolve(res.structured_output);
    });
    child.stdin.end(prompt);
  });
}
