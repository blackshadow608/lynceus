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
// provider with no `screen` / `reply` / `stop` entry, or no entry in the registry at all (an unknown id prefix),
// is refused, not guessed. `mcpReply` and `mcpScreen` are extra booleans only the MCP tools read (`src/mcp-tools.mjs`,
// `src/mcp-supervise.mjs`): the MCP `agent_reply` and `agents` schemas are narrower than the page's, so a provider can
// support the page's reply/screen and still decline the MCP ones. `canMcpScreen` / `canMcpReply` are true only when
// the registry entry both sets the flag and has the matching function: a flag with no function behind it (a broken
// entry) is never taken as support, so the MCP tools' guidance comes from what a provider can actually do.
//
// `createDispatcher(registry)` is the dispatcher itself, built from a registry (a `Map` of provider name → entry).
// Production code below builds the real registry and keeps the one dispatcher built on it; `cloneRegistry` hands a
// test a copy of the real entries (Claude, Codex) to add a third, test-only adapter to and build its own dispatcher
// from, with `createDispatcher` — never by mutating the registry this module runs on.
export function createDispatcher(registry) {
  function capabilityFor(id, name, label) {
    const { provider } = sessionIdentity(String(id || ''));
    const fn = registry.get(provider)?.[name];
    if (!fn) throw new Error(`This session's provider ("${provider}") does not support ${label}.`);
    return fn;
  }
  const hasCapability = (id, name) => typeof registry.get(sessionIdentity(String(id || '')).provider)?.[name] === 'function';

  // `async`, so an unknown provider or a missing capability is a rejection like any other refusal, never a sync throw.
  const screenFor = async (args, opts) => capabilityFor(args.id, 'screen', 'a screen')(args, opts);
  const replyFor = async (args) => capabilityFor(args.id, 'reply', 'a reply')(args);
  const stopFor = async (args) => capabilityFor(args.id, 'stop', 'stop')(args);

  // Whether the session's provider has the capability at all (on the page, through `screenFor` / `replyFor`),
  // regardless of the MCP flag: the guidance for a provider with none of these must not point at the page either.
  const canScreen = (id) => hasCapability(id, 'screen');
  const canReply = (id) => hasCapability(id, 'reply');

  // For the MCP tools, who ask before trying: true only with both the flag and the function it promises.
  const canMcpScreen = (id) => canScreen(id) && !!registry.get(sessionIdentity(String(id || '')).provider)?.mcpScreen;
  const canMcpReply = (id) => canReply(id) && !!registry.get(sessionIdentity(String(id || '')).provider)?.mcpReply;

  // `agent_reply`'s refusal when the provider does not take it through MCP; null when the provider does. A provider
  // with its own `reply` (version 1: Codex, which needs a `turnId`, `requestId` and `token` the MCP schema does not
  // carry) is pointed at the page; a provider with none at all has no page reply either, so the message says so
  // instead of pointing somewhere that does not help.
  function mcpReplyRefusal(id) {
    if (canMcpReply(id)) return null;
    const { provider } = sessionIdentity(String(id || ''));
    if (!canReply(id)) return `A ${provider} session has no reply control in this version: it cannot be answered through MCP or on the page.`;
    return `A ${provider} session is not answered through MCP in version 1: answer it on the page ("Answer the agent").`;
  }

  function queueRestriction(provider) {
    const executor = registry.get(provider || 'claude');
    if (!executor) return { why: `Unknown provider "${provider}" in the note` };
    if (executor.queue) return null;
    return { manualStart: true, why: executor.manual || 'Start this ticket from its ticket panel' };
  }

  function executorFor(provider, fromQueue) {
    const executor = registry.get(provider);
    if (!executor) throw new Error('Choose Claude or Codex.');
    const restriction = fromQueue && queueRestriction(provider);
    if (restriction) throw new Error(restriction.why + '.');
    return executor.start;
  }

  return { screenFor, replyFor, stopFor, canScreen, canReply, canMcpScreen, canMcpReply, mcpReplyRefusal, queueRestriction, executorFor };
}

const executors = new Map([
  ['claude', { start: startClaude, queue: true, screen: claudeScreen, reply: claudeReply, stop: stopClaudeSession, mcpScreen: true, mcpReply: true }],
  ['codex', { start: startCodexTurn, manual: 'Start this Codex ticket from its ticket panel',
    screen: codexRequest, reply: codexRespond, stop: codexStop, mcpScreen: false, mcpReply: false }],
]);

// Test-only: a copy of the real registry (Claude, Codex) a test can add a third adapter to and build its own,
// isolated dispatcher from (`createDispatcher`). Never mutates the registry this module runs on.
export const cloneRegistry = () => new Map(executors);

export const { screenFor, replyFor, stopFor, canScreen, canReply, canMcpScreen, canMcpReply, mcpReplyRefusal, queueRestriction, executorFor } = createDispatcher(executors);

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
