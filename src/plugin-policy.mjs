import fs from 'node:fs';
import path from 'node:path';

// Restricted modules share only the host-provided memory. A module-defined memory
// or table would allocate outside that allowance. Read section headers only after
// the engine has validated the binary, including all unsigned LEB128 lengths.
export function checkedModule(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('Expected a regular module up to 1 MiB.');
  const bytes = fs.readFileSync(file);
  const module = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(module);
  if (imports.length !== 1 || imports[0].module !== 'env' || imports[0].name !== 'memory' || imports[0].kind !== 'memory')
    throw Error('The wasm module may import only "env.memory".');
  for (let i = 8; i < bytes.length;) {
    const kind = bytes[i++];
    if (kind === 4 || kind === 5) throw Error('Private tables and memories are not supported.');
    let size = 0, shift = 0, part;
    do {
      part = bytes[i++];
      size += (part & 127) * 2 ** shift;
      shift += 7;
    } while (part & 128);
    i += size;
  }
  if (!WebAssembly.Module.exports(module).some(e => e.name === 'run' && e.kind === 'function'))
    throw Error('The wasm module must export a function "run".');
  return module;
}

// A package can request only its own canonical note, never nominate another
// vault file. Check existing ancestors even if the leaf has not been created.
export function restrictedNoteProblem(vault, name, note) {
  if (!vault || note !== `Tasks/plugins/${name}.md`) return 'Expected the plugin’s own note: Tasks/plugins/' + name + '.md';
  let at = vault;
  for (const component of note.split('/')) {
    at = path.join(at, component);
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink() || (at.endsWith('.md') ? !st.isFile() || st.nlink !== 1 : !st.isDirectory()))
      return 'Unsafe plugin note path: expected real folders and a single regular file.';
  }
  return null;
}
