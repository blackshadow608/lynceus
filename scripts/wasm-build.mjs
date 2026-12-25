// A tiny WebAssembly byte assembler, just enough to hand-build the fixed-shape modules this repo ships or tests
// with: one imported memory (`env.memory`), nothing else, and one exported `run(len) -> len` function. No external
// tool (no wat2wasm, no binaryen) is installed in CI or on a clean clone, so the modules are assembled here from
// LEB128 and the handful of opcodes each one needs; `scripts/build-wasm-example.mjs` and `test/plugin-wasm.test.mjs`
// both run the result through `WebAssembly.compile` to prove the bytes are valid, not only that this file ran.

const u = (n) => { const out = []; let v = n >>> 0; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; out.push(b); } while (v); return out; };
const s = (n) => {
  const out = []; let v = n | 0, more = true;
  while (more) {
    let b = v & 0x7f; v >>= 7;
    if ((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40))) more = false; else b |= 0x80;
    out.push(b);
  }
  return out;
};
const bytes = (...xs) => xs.flatMap((x) => (Array.isArray(x) ? x : [x]));
const vec = (items) => bytes(u(items.length), items.flat());
const str = (text) => bytes(u(text.length), [...Buffer.from(text, 'utf8')]);
const section = (id, body) => bytes(id, u(body.length), body);

const I32 = 0x7f, VOID = 0x40;
const op = {
  block: 0x02, loop: 0x03, if: 0x04, end: 0x0b, br: 0x0c, brIf: 0x0d,
  localGet: 0x20, localSet: 0x21, i32Const: 0x41,
  i32LoadU8: 0x2d, i32StoreU8: 0x3a, i32Add: 0x6a, i32Sub: 0x6b, i32And: 0x71, i32GeS: 0x4e, i32LeS: 0x4c,
};
const memarg = (align = 0, offset = 0) => bytes(u(align), u(offset));

// A module that imports exactly one thing, `env.memory`, and exports `run`. `importExtra`, when given, is a second
// import (a function of no params and no result) so a test can show that any import beyond the bounded memory makes
// `WebAssembly.instantiate` refuse the module (plugin-wasm.test.mjs "denied filesystem / network / process").
// `locals`: extra i32 locals after the one parameter. `code`: the instruction bytes of the function body, not
// including its final `end`.
function module({ minPages, maxPages, importExtra, locals = 0, code, exportRun = true }) {
  const typeSection = section(1, vec([
    bytes(0x60, vec([I32]), vec([I32])), // type 0: (i32) -> i32, the shape of `run`
    ...(importExtra ? [bytes(0x60, vec([]), vec([]))] : []), // type 1: () -> (), only when a second import is asked for
  ]));
  const importEntries = [bytes(str('env'), str('memory'), 0x02, 0x01, u(minPages), u(maxPages))];
  if (importExtra) importEntries.push(bytes(str('env'), str(importExtra), 0x00, u(1)));
  const importSection = section(2, vec(importEntries));
  const functionSection = section(3, vec([u(0)])); // our one defined function, of type 0
  const exportSection = section(7, vec(exportRun ? [bytes(str('run'), 0x00, u(importExtra ? 1 : 0))] : []));
  const localDecls = locals ? vec([bytes(u(locals), I32)]) : vec([]);
  const body = bytes(localDecls, code, op.end);
  const codeSection = section(10, vec([bytes(u(body.length), body)]));
  return Buffer.from(bytes(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, typeSection, importSection, functionSection, exportSection, codeSection));
}

// Uppercases ASCII a-z over the input bytes in place and returns the same length: the shipped example
// (`examples/plugins/wasm-shout`). Locals: $i (1), $c (2); the parameter $len is local 0.
export function buildShout({ pages = HOST_PAGES } = {}) {
  const code = bytes(
    op.block, VOID,
    op.loop, VOID,
    op.localGet, u(1), op.localGet, u(0), op.i32GeS, op.brIf, u(1),
    op.localGet, u(1), op.i32LoadU8, memarg(), op.localSet, u(2),
    op.localGet, u(2), op.i32Const, s(97), op.i32GeS,
    op.localGet, u(2), op.i32Const, s(122), op.i32LeS,
    op.i32And,
    op.if, VOID,
    op.localGet, u(1), op.localGet, u(2), op.i32Const, s(32), op.i32Sub, op.i32StoreU8, memarg(),
    op.end,
    op.localGet, u(1), op.i32Const, s(1), op.i32Add, op.localSet, u(1),
    op.br, u(0),
    op.end,
    op.end,
    op.localGet, u(0),
  );
  return module({ minPages: pages, maxPages: pages, locals: 2, code });
}

// The host (`src/plugins.mjs`) always offers a fixed-size memory of `WASM_MEMORY_PAGES` (16) pages, whatever a
// module's own import declares; a module whose declared max is below that is refused at instantiation (the host's
// memory would then exceed what the module said it could ever need), so every fixture here defaults to the same
// 16 to actually instantiate against the real host, the way `buildShout` (the shipped example) already does.
const HOST_PAGES = 16;

// `run` never returns: an unconditional branch back to the top of its own loop. Used to test that the host's
// wall-clock limit (`timeoutMs`), not anything inside the sandbox, is what stops a run that never ends. The
// `i32.const 0` after the loop is dead code (the loop only exits by trap or kill, never by falling through) kept
// only so the function's declared result type still validates.
export function buildHang({ pages = HOST_PAGES } = {}) {
  const code = bytes(op.loop, VOID, op.br, u(0), op.end, op.i32Const, s(0));
  return module({ minPages: pages, maxPages: pages, locals: 0, code });
}

// Asks for one import beyond the bounded memory (a function named `name`, never called): instantiation must fail
// before `run` could do anything, whatever the name claims to be ("fs_open", "net_connect", "proc_spawn", …).
export function buildExtraImport(name, { pages = HOST_PAGES } = {}) {
  const code = bytes(op.localGet, u(0));
  return module({ minPages: pages, maxPages: pages, importExtra: name, locals: 0, code });
}

// Valid memory-only module with no exported `run`: the runner must refuse it (no function to call), not crash.
export function buildNoRun({ pages = HOST_PAGES } = {}) {
  return module({ minPages: pages, maxPages: pages, locals: 0, code: bytes(op.localGet, u(0)), exportRun: false });
}
