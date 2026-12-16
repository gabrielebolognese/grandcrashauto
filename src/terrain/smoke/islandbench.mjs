#!/usr/bin/env node
// Node-side bench + map check for the PURE terrain generator (no browser, no smoke slot needed).
// Bundles src/terrain/smoke/islandbench-entry.ts with rolldown (already a vite dependency) and runs it.
//   node src/terrain/smoke/geobench.mjs [map|bench|tile|all] [--seed 1337] [--size 140] [--step 1000] [--cx 0] [--cz 4000]
import { rolldown } from 'rolldown';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// Vite's eager import.meta.glob (the biome registry) → static imports (same plugin as fieldbench.mjs)
const globPlugin = {
  name: 'eager-glob',
  transform(code, id) {
    if (!code.includes('import.meta.glob')) return null;
    const re = /import\.meta\.glob(?:<[^>]*>)?\(\s*'([^']+)'\s*,\s*\{\s*eager:\s*true\s*\}\s*\)/g;
    const imports = [];
    const out = code.replace(re, (_m, pattern) => {
      const dir = resolve(dirname(id), dirname(pattern));
      const ext = pattern.slice(pattern.lastIndexOf('*') + 1);
      const files = readdirSync(dir).filter((f) => f.endsWith(ext)).sort();
      const entries = files.map((f) => {
        const name = `__g${imports.length}`;
        imports.push(`import * as ${name} from ${JSON.stringify(join(dir, f).replace(/\\/g, '/'))};`);
        return `${JSON.stringify(`./${dirname(pattern).replace(/^\.\//, '')}/${f}`)}: ${name}`;
      });
      return `({ ${entries.join(', ')} })`;
    });
    return imports.join('\n') + '\n' + out;
  },
};
const out = join(tmpdir(), `gca-islandbench-${process.pid}.mjs`);
const bundle = await rolldown({ input: resolve(here, 'islandbench-entry.ts'), platform: 'node', logLevel: 'silent', plugins: [globPlugin] });
await bundle.write({ file: out, format: 'esm' });
await bundle.close();
const mod = await import(pathToFileURL(out).href);
await mod.main(process.argv.slice(2));
