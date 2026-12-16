#!/usr/bin/env node
// Node-side bench + map check for the PURE terrain generator (no browser, no smoke slot needed).
// Bundles src/terrain/smoke/geobench-entry.ts with rolldown (already a vite dependency) and runs it.
//   node src/terrain/smoke/geobench.mjs [map|bench|tile|all] [--seed 1337] [--size 140] [--step 1000] [--cx 0] [--cz 4000]
import { rolldown } from 'rolldown';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(tmpdir(), `gca-geobench-${process.pid}.mjs`);
const bundle = await rolldown({ input: resolve(here, 'geobench-entry.ts'), platform: 'node', logLevel: 'silent' });
await bundle.write({ file: out, format: 'esm' });
await bundle.close();
const mod = await import(pathToFileURL(out).href);
await mod.main(process.argv.slice(2));
