import { execFile } from 'node:child_process';
import { config } from './config.mjs';
import { startCodex, codexModels } from './codex-runtime.mjs';
import { addRun, updateRunTurn, removeRun } from './store.mjs';
import { EFFORTS } from './pick.mjs';

// Queue admission is opt-in. The queue currently observes only Claude background sessions.
const executors = new Map([
  ['claude', { start: startClaude, queue: true }],
  ['codex', { start: startCodexTurn, manual: 'Start this Codex ticket from its ticket panel' }],
]);

export function queueRestriction(provider) {
  const executor = executors.get(provider || 'claude');
  if (!executor) return { why: `Unknown provider "${provider}" in the note` };
  if (executor.queue) return null;
  return { manualStart: true, why: executor.manual || 'Start this ticket from its ticket panel' };
}

export function executorFor(provider, fromQueue) {
  const executor = executors.get(provider);
  if (!executor) throw new Error('Choose Claude or Codex.');
  const restriction = fromQueue && queueRestriction(provider);
  if (restriction) throw new Error(restriction.why + '.');
  return executor.start;
}

const MODEL_RE = /^[a-z][\w.[\]-]{1,60}$/i;

async function startClaude({ key, item, dir, text, name, model, effort, dryRun }) {
  if (model && !MODEL_RE.test(model)) throw new Error(`"${model}" is not a model name.`);
  if (effort && !EFFORTS.includes(effort)) throw new Error(`Effort must be one of: ${EFFORTS.join(', ')}.`);
  const args = ['--bg', '--name', String(name || 'lynceus').slice(0, 80), ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), '--', text];
  if (dryRun) return { dryRun: true, cwd: dir, command: 'claude', args };
  return new Promise((resolve, reject) => execFile(config.claudeBin, args, { cwd: dir, timeout: 60_000 }, (err, stdout, stderr) => {
    if (err) return reject(new Error((stderr || err.message).trim().slice(0, 500)));
    // Claude picks the session id and prints its first 8 characters: "backgrounded · 9336bb1b · name".
    // That short id is what `claude attach` takes, and the full session id starts with it.
    const sessionId = stdout.match(/backgrounded · ([0-9a-f]{6,})/)?.[1];
    if (!sessionId) return reject(new Error(`Claude started, but printed no session id: ${stdout.trim().slice(0, 200)}`));
    addRun({ sessionId, featureKey: key, item, prompt: text, cwd: dir, output: stdout.trim(), model, effort });
    resolve({ sessionId, output: stdout.trim(), cwd: dir, model, effort });
  }));
}

async function startCodexTurn({ key, item, dir, text, model, effort, dryRun, validateTask, callbacks }) {
  if (model || effort) {
    const models = await codexModels();
    const selected = model ? models.find((m) => m.model === model) : models.find((m) => m.isDefault);
    if (!selected || (effort && !selected.efforts.includes(effort))) throw new Error('Choose a model and effort supported by your installed Codex.');
    validateTask();
  }
  const args = [...(model ? ['--model', model] : []), ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []), '--', text];
  if (dryRun) return { dryRun: true, cwd: dir, command: 'codex', args };
  let savedId;
  try {
    const result = await startCodex({ cwd: dir, prompt: text, model, effort,
      onThread: async (thread) => {
        // Thread setup awaits the provider. Recheck just before it dispatches the turn.
        validateTask();
        addRun({ sessionId: thread.id, featureKey: key, item, prompt: text, cwd: dir, model, effort });
        savedId = thread.id;
        if (callbacks.onThread) {
          await callbacks.onThread(thread);
          validateTask();
        }
      },
      onTurn: async (turn) => {
        updateRunTurn(turn.id, turn.turnId);
        await callbacks.onTurn?.(turn);
      },
    });
    return { sessionId: result.id, turnId: result.turnId, provider: 'codex', cwd: dir, model, effort };
  } catch (e) {
    if (savedId && !e.uncertain) removeRun(savedId);
    throw e;
  }
}
