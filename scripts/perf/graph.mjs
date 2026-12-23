#!/usr/bin/env node
/**
 * Z12 · what the first load pulls in, from the source alone (no build, no browser, a few seconds).
 *
 *   node scripts/perf/graph.mjs [--top 25] [--why src/features/hero/HeroSystem.ts]
 *
 * Walks the static imports from src/main.ts (feature index.ts files through loadFeatures' glob) and lists the on-demand
 * modules (`import('…')`): "lazy" = only behind that import, "LEAK" = also imported statically somewhere, so the split
 * saves nothing: `--why <file>` prints the import chain. Source bytes per folder, first load vs on demand (minified and
 * gzipped numbers: scripts/perf/bundle.mjs). Type-only imports do not count. Exit 1 when something leaks.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const opt = (n, d) => (args.indexOf('--' + n) >= 0 ? args[args.indexOf('--' + n) + 1] : d);
const rel = (f) => relative(root, f).replace(/\\/g, '/');

function resolveFile(from, spec) {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(from), spec.replace(/\?.*$/, ''));
  for (const c of [base, base + '.ts', join(base, 'index.ts')]) if (existsSync(c) && statSync(c).isFile()) return c;
  return null;
}
/** `{ type A, type B }` only: the compiler drops the import. */
const typeOnly = (clause) => {
  const m = /^\s*\{([^}]*)\}\s*$/.exec(clause);
  return !!m && m[1].split(',').map((s) => s.trim()).filter(Boolean).every((s) => s.startsWith('type '));
};
const cache = new Map();
function importsOf(file) {
  let r = cache.get(file);
  if (r) return r;
  r = { stat: new Set(), dyn: new Set(), bytes: 0 };
  cache.set(file, r);
  const raw = readFileSync(file, 'utf8');
  r.bytes = Buffer.byteLength(raw);
  if (!file.endsWith('.ts')) return r;
  // line comments first: they may hold a glob like features/*/index.ts
  const code = raw.replace(/(^|\s)\/\/.*$/gm, '').replace(/^\s*\/\*[\s\S]*?\*\//gm, '');
  for (const m of code.matchAll(/^\s*(?:import|export)\s+(?!type\b)([\w*{}\s,$]*?)\s*from\s*['"]([^'"]+)['"]/gm)) {
    const f = typeOnly(m[1]) ? null : resolveFile(file, m[2]);
    if (f) r.stat.add(f);
  }
  for (const m of code.matchAll(/^\s*import\s*['"]([^'"]+)['"]/gm)) {
    const f = resolveFile(file, m[1]);
    if (f) r.stat.add(f);
  }
  for (const m of code.matchAll(/(?:await\s+|=>\s*|void\s+|\[\s*|,\s*|return\s+|^\s*)import\(\s*['"]([^'"]+)['"]\s*\)(?!\s*[.[]\s*['"A-Z])/gm)) {
    const f = resolveFile(file, m[1]);
    if (f) r.dyn.add(f);
  }
  return r;
}
function walk(starts) {
  const from = new Map(starts.map((s) => [s, null]));
  const queue = [...starts];
  while (queue.length) {
    const f = queue.shift();
    for (const g of importsOf(f).stat)
      if (!from.has(g)) {
        from.set(g, f);
        queue.push(g);
      }
  }
  return from;
}

const features = join(root, 'src', 'features');
const starts = [join(root, 'src', 'main.ts'), ...readdirSync(features).filter((d) => !d.startsWith('_')).map((d) => join(features, d, 'index.ts')).filter(existsSync)];
const first = walk(starts);
const targets = new Set();
for (const f of first.keys()) for (const d of importsOf(f).dyn) targets.add(d);
const later = walk([...targets]);

const why = opt('why', '');
if (why) {
  let f = resolve(root, why);
  if (!first.has(f)) console.log(`${why} is not part of the first load`);
  else for (; f; f = first.get(f)) console.log('  ' + rel(f));
  process.exit(0);
}
const dirOf = (f) => {
  const p = rel(f).split('/');
  return p.slice(0, ['features', 'ui', 'world', 'terrain', 'plane'].includes(p[1]) && p.length > 3 ? 3 : 2).join('/');
};
const dirs = new Map();
let a = 0, b = 0;
for (const f of new Set([...first.keys(), ...later.keys()])) {
  const n = importsOf(f).bytes;
  const e = dirs.get(dirOf(f)) ?? { first: 0, later: 0 };
  if (first.has(f)) (e.first += n), (a += n);
  else (e.later += n), (b += n);
  dirs.set(dirOf(f), e);
}
const kB = (n) => (n / 1024).toFixed(0).padStart(6) + ' kB';
console.log(`source: first load ${kB(a)} (${first.size} files) · on demand ${kB(b)}`);
console.log('\non-demand modules:');
let leaks = 0;
for (const t of [...targets].sort()) {
  const leak = first.has(t);
  if (leak) leaks++;
  console.log(`  ${leak ? 'LEAK' : 'lazy'}  ${rel(t)}${leak ? '  ← ' + rel(first.get(t) ?? t) : ''}`);
}
console.log('\nfolders with on-demand code (first load · on demand):');
for (const [d, e] of [...dirs].filter(([, e]) => e.later).sort((x, y) => y[1].later - x[1].later)) console.log(`  ${kB(e.first)} ${kB(e.later)}  ${d}`);
console.log(`\ntop ${opt('top', 25)} folders of the first load:`);
for (const [d, e] of [...dirs].sort((x, y) => y[1].first - x[1].first).slice(0, Number(opt('top', 25)))) console.log(`  ${kB(e.first)}  ${d}`);
process.exit(leaks ? 1 : 0);
