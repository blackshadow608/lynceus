#!/usr/bin/env node
// The trusted shim of a wasm-sandboxed plugin (`"sandbox": "wasm"`, docs/plugins.md "Sandboxed plugins"). It is the
// only code in this sandbox with filesystem access, and it reads and writes exactly the two paths it is given on
// its own command line: nothing else, no shell, no other argument. `src/plugins.mjs` spawns it with a sanitized
// env (`{}`), its own process group and `timeoutMs` as an external, OS-level wall-clock limit (the same kill path
// as every other plugin run): a module whose `run` never returns is stopped from outside, because nothing inside
// a synchronous WebAssembly call can be interrupted by a timer in the same process.
//
// The wasm module itself gets one import, `env.memory`, a fixed-size `WebAssembly.Memory` this script owns and
// sizes — `initial === maximum`, so `memory.grow` always fails and the module can never ask for more — and no
// function of any kind. Asking for any other import (a file, a socket, a process, anything) makes
// `WebAssembly.instantiate` throw before `run` is ever reached: there is no general import to withhold selectively,
// there is nothing to withhold because nothing else is offered. A module must export a function `run(len: i32):
// i32`: the host writes `len` input bytes at offset 0 of that memory before calling it, and reads the returned
// count of output bytes back from offset 0 afterwards (the ABI is a single in-place buffer, not two). Any trouble
// — a bad argument, an oversized input, a module that fails to compile or instantiate, a missing or misbehaving
// `run`, an output past the sandbox's own cap — exits 1 with one line on stderr and writes nothing: a failed
// plugin run, same contract as a legacy plugin script that exits non-zero.
//
// A good run writes `outPath` last, by temp file and rename, exactly like every other plugin script (docs/plugins.md
// "The run contract"): `src/plugins.mjs` treats that file the same way whichever kind of plugin produced it,
// including the recovery of a run that outlives a restart of the server.
import fs from 'node:fs';

const [wasmPath, pagesArg, maxOutArg, inPath, outPath] = process.argv.slice(2);
const pages = Number(pagesArg), maxOut = Number(maxOutArg);

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

if (!wasmPath || !Number.isInteger(pages) || pages <= 0 || !Number.isInteger(maxOut) || maxOut <= 0 || !inPath || !outPath) {
  fail('usage: plugin-wasm-runner.mjs <wasm-file> <memory-pages> <max-output-bytes> <in-file> <out-file>');
}

let input;
try { input = fs.existsSync(inPath) ? fs.readFileSync(inPath) : Buffer.alloc(0); }
catch (e) { fail(`could not read the sandbox input: ${e.message}`); }

const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
const capacity = memory.buffer.byteLength;
if (input.length > capacity) fail(`the input is too large for this sandbox: ${input.length} bytes, the sandbox holds ${capacity}`);

let instance;
try {
  const wasmBytes = fs.readFileSync(wasmPath);
  const compiled = await WebAssembly.compile(wasmBytes);
  instance = await WebAssembly.instantiate(compiled, { env: { memory } });
} catch (e) {
  fail(`the wasm module could not be loaded in this sandbox (no import beyond a bounded memory is allowed): ${e.message}`);
}

if (typeof instance.exports.run !== 'function') fail('the wasm module has no exported "run" function');

new Uint8Array(memory.buffer, 0, input.length).set(input);

let outLen;
try { outLen = instance.exports.run(input.length); }
catch (e) { fail(`the wasm module trapped: ${e.message}`); }

if (!Number.isInteger(outLen) || outLen < 0 || outLen > capacity || outLen > maxOut) fail(`the wasm module returned a bad output length: ${outLen}`);

const output = Buffer.from(memory.buffer, 0, outLen);
fs.writeFileSync(`${outPath}.tmp`, output);
fs.renameSync(`${outPath}.tmp`, outPath);
