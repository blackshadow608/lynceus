import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.mjs';
import { ingest } from './store.mjs';
import { takeStale } from './events.mjs';
import { withReview } from './model.mjs';
import { TOOLS, INSTRUCTIONS, Refusal, fit } from './mcp-tools.mjs';

// The MCP endpoint `POST /mcp`: JSON-RPC by hand, stateless (one `application/json` answer per POST, no session id, no SSE).
// Docs: docs/mcp.md (protocol and rules).

const PROTOCOL = '2025-11-25';
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const MAX_BODY = 200_000;

const err = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const ok = (id, result) => ({ jsonrpc: '2.0', id, result });

// A tool that writes a note sets its own `annotations`; the others only read.
const listed = () => TOOLS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations: annotations || { readOnlyHint: true } }));

// A wrong or missing argument is a refusal the agent can read and fix, not a protocol error.
function argsError(tool, args) {
  const props = tool.inputSchema.properties || {};
  for (const name of tool.inputSchema.required || []) {
    if (typeof args[name] !== 'string' || !args[name].trim()) return `Argument "${name}" is required: ${props[name]?.description || 'a string'}`;
  }
  for (const [name, v] of Object.entries(args)) if (props[name]?.type === 'string' && v != null && typeof v !== 'string') return `Argument "${name}" must be a string.`;
  return null;
}

async function callTool(id, params, ctx = {}) {
  const tool = TOOLS.find((t) => t.name === params?.name);
  if (!tool) return err(id, -32602, `Unknown tool: ${params?.name}. Tools: ${TOOLS.map((t) => t.name).join(', ')}`);
  const args = params.arguments ?? {};
  if (typeof args !== 'object' || Array.isArray(args)) return err(id, -32602, 'arguments must be an object');
  const result = (text, isError) => ok(id, { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });
  const bad = argsError(tool, args);
  if (bad) return result(bad, true);
  try {
    // The logs are read as a GET route reads them: again at once after a file change, else at most every 5 s.
    // Evidence only needs stored runs. Setup preview needs no sessions. Leave the log index and its stale flag untouched.
    if (!tool.skipIngest) await ingest({ maxAgeMs: takeStale() ? 0 : 5000 });
    const run = () => tool.handler(args, ctx);
    if (tool.name === 'note_act' && args.action === 'round') return result(await withReview(args.args?.folder, run));
    if (['feature', 'features', 'next', 'do'].includes(tool.name)) return result(await withReview(args.key, run));
    return result(await run());
  } catch (e) {
    if (e instanceof Refusal) return result(fit(e.message.split('\n'), 'ask again with a narrower argument'), true);
    console.error(e);
    return result(`The tool failed: ${e.message}`, true);
  }
}

// One JSON-RPC message → `{ status, body }`; a notification (no `id`) → 202 with no body.
// `ctx.signal` aborts when the client closes the connection (a held `wait`).
export async function handleMessage(msg, ctx = {}) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { status: 400, body: err(null, -32600, 'Send one JSON-RPC message per POST, as an object.') };
  const { id, method, params } = msg;
  if (typeof method !== 'string') {
    // A response to a request of the server: the server sends none.
    return 'result' in msg || 'error' in msg ? { status: 202 } : { status: 400, body: err(id, -32600, 'Invalid request: no "method".') };
  }
  if (id === undefined || id === null) return { status: 202 };
  switch (method) {
    case 'initialize':
      return { status: 200, body: ok(id, { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'lynceus', version: VERSION }, instructions: INSTRUCTIONS }) };
    case 'ping': return { status: 200, body: ok(id, {}) };
    case 'tools/list': return { status: 200, body: ok(id, { tools: listed() }) };
    case 'tools/call': return { status: 200, body: await callTool(id, params, ctx) };
    default: return { status: 200, body: err(id, -32601, `Method not found: ${method}`) };
  }
}

async function readBody(req) {
  let text = '';
  // Decode as a stream: a multibyte character may be split between two chunks.
  req.setEncoding('utf8');
  for await (const chunk of req) {
    text += chunk;
    if (text.length > MAX_BODY) throw new Error('too large');
  }
  return text;
}

// The route. The Host check of every route ran before. Claude Code sends no `Origin` header and a web page always does,
// so a request with one is refused: no site can reach the tools. The page's own routes and their check do not change.
export async function serveMcp(req, res) {
  const send = (status, body, headers = {}) => {
    res.writeHead(status, { 'cache-control': 'no-store', ...(body ? { 'content-type': 'application/json' } : {}), ...headers });
    res.end(body ? JSON.stringify(body) : undefined);
  };
  if (req.method !== 'POST') return send(405, { error: 'POST only' }, { allow: 'POST' });
  if (req.headers.origin !== undefined || !/^application\/json\s*(;|$)/i.test(req.headers['content-type'] || '')) return send(403, { error: 'forbidden' });
  let msg;
  try {
    msg = JSON.parse(await readBody(req));
  } catch (e) {
    return send(400, err(null, -32700, e.message === 'too large' ? 'Request too large.' : 'Parse error: the body is not JSON.'));
  }
  // A client that goes away before the answer: a held `wait` frees its listener.
  const gone = new AbortController();
  res.on('close', () => { if (!res.writableFinished) gone.abort(); });
  const { status, body } = await handleMessage(msg, { signal: gone.signal });
  if (gone.signal.aborted) return;
  return send(status, body);
}
