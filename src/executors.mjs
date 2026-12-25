import { execFile } from 'node:child_process';
import { config } from './config.mjs';
import { startCodex, codexModels, codexRequest, codexRespond, codexStop } from './codex-runtime.mjs';
import { addRun, updateRunTurn, removeRun } from './store.mjs';
import { EFFORTS } from './pick.mjs';
import { sessionIdentity } from './session-id.mjs';
import { screenOf as claudeScreen, reply as claudeReply } from './reply.mjs';
import { stopClaudeSession } from './live.mjs';

// Queue admission is opt-in. The queue currently observes only Claude background sessions.
//
// Session controls (screen, reply, stop) dispatch the same way: `screenFor` / `replyFor` / `stopFor` below read the
// provider from the session id (`sessionIdentity`) and call that provider's own capability function, or refuse
// when the provider is unknown or does not have the capability. No call falls through to Claude by default: a
// provider with no `screen` / `reply` / `stop` entry, or no entry in `executors` at all (an unknown id prefix),
// is refused, not guessed. `mcpReply` and `mcpScreen` are extra booleans only the MCP tools read (`src/mcp-tools.mjs`,
// `src/mcp-supervise.mjs`): the MCP `agent_reply` and `agents` schemas are narrower than the page's, so a provider can
// support the page's reply/screen and still decline the MCP ones.
const executors = new Map([
  ['claude', { start: startClaude, queue: true, screen: claudeScreen, reply: claudeReply, stop: stopClaudeSession, mcpScreen: true, mcpReply: true }],
  ['codex', { start: startCodexTurn, manual: 'Start this Codex ticket from its ticket panel',
    screen: codexRequest, reply: codexRespond, stop: codexStop, mcpScreen: false, mcpReply: false }],
]);

// Test-only: lets a test register another provider to exercise the dispatcher (an unknown-to-production adapter),
// without adding a real one. Never called from production code.
export function registerExecutorForTest(name, def) {
  executors.set(name, def);
}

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

// The single dispatcher for session controls: provider of `id` → that provider's capability, or a closed refusal.
function capabilityFor(id, name, label) {
  const { provider } = sessionIdentity(String(id || ''));
  const fn = executors.get(provider)?.[name];
  if (!fn) throw new Error(`This session's provider ("${provider}") does not support ${label}.`);
  return fn;
}

// `async`, so an unknown provider or a missing capability is a rejection like any other refusal, never a sync throw.
export const screenFor = async (args, opts) => capabilityFor(args.id, 'screen', 'a screen')(args, opts);
export const replyFor = async (args) => capabilityFor(args.id, 'reply', 'a reply')(args);
export const stopFor = async (args) => capabilityFor(args.id, 'stop', 'stop')(args);

// For the MCP tools, who ask before trying: a provider that is unknown, or that has not set the flag, answers false.
export const canMcpScreen = (id) => !!executors.get(sessionIdentity(String(id || '')).provider)?.mcpScreen;
export const canMcpReply = (id) => !!executors.get(sessionIdentity(String(id || '')).provider)?.mcpReply;

// `agent_reply`'s refusal when the provider does not take it through MCP (version 1: Codex needs a `turnId`,
// `requestId` and `token` the MCP schema does not carry); null when the provider does.
export function mcpReplyRefusal(id) {
  if (canMcpReply(id)) return null;
  const { provider } = sessionIdentity(String(id || ''));
  return `A ${provider} session is not answered through MCP in version 1: answer it on the page ("Answer the agent").`;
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
