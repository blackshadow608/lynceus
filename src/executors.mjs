import { execFile } from 'node:child_process';
import { config } from './config.mjs';
import { startCodex, codexModels, codexRequest, codexRespond, codexStop } from './codex-runtime.mjs';
import { addRun, updateRunTurn, removeRun } from './store.mjs';
import { EFFORTS } from './pick.mjs';
import { sessionIdentity } from './session-id.mjs';
import { screenOf as claudeScreen, reply as claudeReply } from './reply.mjs';
import { stopClaudeSession } from './live.mjs';
import { externalExecutors, startExternal } from './external.mjs';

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
// Production code below builds the real registry and keeps the one dispatcher built on it. A test builds its own
// registry, with only its own test adapters (never a copy of this module's Map: its entry objects are shared by
// reference, so a shallow copy still lets a test mutate a production entry), and its own dispatcher from it with
// `createDispatcher`; it exercises real Claude and Codex through this module's own exports instead.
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
    if (!executor) throw new Error(`No agent "${provider}" is registered. Choose one of: ${[...registry.keys()].join(', ')}.`);
    const restriction = fromQueue && queueRestriction(provider);
    if (restriction) throw new Error(restriction.why + '.');
    return executor.start;
  }

  return { screenFor, replyFor, stopFor, canScreen, canReply, canMcpScreen, canMcpReply, mcpReplyRefusal, queueRestriction, executorFor };
}

const executors = new Map([
  ['claude', { start: startClaude, queue: true, screen: claudeScreen, reply: claudeReply, stop: stopClaudeSession, mcpScreen: true, mcpReply: true }],
  // Codex gets a queue seat because it already has the full lifecycle a queue item needs: a status the queue can
  // poll (`codexLive`, through `agentByPrefix` of src/live.mjs, read by src/queue.mjs), and a stop (`codexStop`).
  // An external executor of config.local.json has none of that (no screen, no reply, no stop: src/external.mjs),
  // so it keeps no `queue` entry and stays manual-start only, whatever its model and effort lists say.
  ['codex', { start: startCodexTurn, queue: true, screen: codexRequest, reply: codexRespond, stop: codexStop, mcpScreen: false, mcpReply: false }],
]);

// The user's own executors (`config.local.json`, `docs/executors.md`), registered beside Claude and Codex: a launch
// adapter and nothing else. No screen, no reply, no stop (the dispatcher above refuses each one by name) and no
// queue, so the queue still runs Claude only. Reading the settings starts no command.
const { list: external, problems: executorProblems } = externalExecutors();
for (const x of external) {
  executors.set(x.id, { start: startExternal(x), label: x.label, external: x,
    manual: `Start this ${x.label} ticket from its ticket panel`, mcpScreen: false, mcpReply: false });
}
for (const why of executorProblems) console.warn(`config.local.json: ${why}. It is not registered.`);

// The agents the start form and MCP may choose: the id, the name on screen, and the model and effort lists of an
// external one (empty = "your setting" only). Pure: the page gets this from the settings, never from a probe.
export const providerChoices = () => [...executors.entries()].map(([id, x]) => ({
  id, label: x.label || (id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex' : id),
  models: x.external?.models || [], efforts: x.external?.efforts || [],
  // The command line of an external agent, for the form's "Copy as a terminal command" (`buildArgs` fills it there
  // with the same function the launch uses). Null for Claude and Codex, whose command the page already knows.
  command: x.external?.command || null, args: x.external?.args || null,
  modelArgs: x.external?.modelArgs || null, effortArgs: x.external?.effortArgs || null,
}));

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
