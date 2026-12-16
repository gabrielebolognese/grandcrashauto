#!/usr/bin/env node
// W02 field checks in Node (no browser): bundles fieldbench-entry.ts with rolldown. Vite's eager import.meta.glob is
// rewritten into static imports by a tiny plugin (the biome registry globs ./defs/*.ts).
//   node src/terrain/smoke/fieldbench.mjs [lip|probe|line|uniform|det|time|map|all]
import { rolldown } from 'rolldown';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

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

const out = join(tmpdir(), `gca-fieldbench-${process.pid}.mjs`);
const bundle = await rolldown({ input: resolve(here, 'fieldbench-entry.ts'), platform: 'node', logLevel: 'silent', plugins: [globPlugin] });
await bundle.write({ file: out, format: 'esm' });
await bundle.close();
const mod = await import(pathToFileURL(out).href);
await mod.main(process.argv.slice(2));
