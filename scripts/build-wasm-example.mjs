#!/usr/bin/env node
// Regenerates the committed binary of the example wasm plugin from `scripts/wasm-build.mjs`. Run by hand after a
// change to the module it builds (`buildShout`); `npm test` only compiles the committed file, it does not run this.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildShout } from './wasm-build.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(root, '..', 'examples', 'plugins', 'wasm-shout', 'plugin.wasm');
fs.writeFileSync(out, buildShout());
console.log(`wrote ${out} (${buildShout().length} bytes)`);
