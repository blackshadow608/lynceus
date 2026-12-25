import { execFile } from 'node:child_process';
import os from 'node:os';

// Initialization only. Never send a user message or persist a conversation.
export function readClaudeCatalog(file) {
  const request = { type: 'control_request', request_id: 'catalog', request: { subtype: 'initialize' } };
  return new Promise(resolve => {
    const child = execFile(file, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--safe-mode', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--tools', ''],
    { cwd: os.tmpdir(), timeout: 6000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }, (err, output) => {
      if (!err) for (const line of output.split('\n')) {
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const reply = msg?.response;
        const models = reply?.response?.models;
        if (msg?.type === 'control_response' && reply?.request_id === request.request_id &&
            reply.subtype === 'success' && Array.isArray(models) && models.length) return resolve(models);
      }
      resolve(null);
    });
    child.stdin.on('error', () => resolve(null));
    child.stdin.end(JSON.stringify(request) + '\n');
  });
}

// Compare the configured aliases and actual stage defaults, without guessing
// support from a CLI flag or treating absent metadata as authorization.
export function checkClaudeCatalog(models, aliases, choices) {
  if (!models) return { models: 'unknown', effort: 'unknown' };
  const byAlias = new Map(models.filter(m => typeof m?.value === 'string').map(m => [m.value, m]));
  const complete = aliases.every(alias => byAlias.has(alias));
  let effort = 'pass';
  for (const choice of choices) {
    if (!choice?.effort) continue;
    const model = byAlias.get(choice.model);
    if (!model || !Array.isArray(model.supportedEffortLevels)) {
      if (model?.supportsEffort === false) return { models: complete ? 'pass' : 'fail', effort: 'fail' };
      effort = 'unknown';
    } else if (!model.supportedEffortLevels.includes(choice.effort)) {
      return { models: complete ? 'pass' : 'fail', effort: 'fail' };
    }
  }
  return { models: complete ? 'pass' : 'fail', effort };
}
