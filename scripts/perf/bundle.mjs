#!/usr/bin/env node
/**
 * Z12 · bundle sizes by chunk and by source directory (no browser, no dependency; one vite build through the
 * machine-wide heavy slot).
 *
 *   node scripts/perf/bundle.mjs [--no-build] [--top 20] [--json]
 *
 * Builds with GCA_SOURCEMAP=hidden into .smoke/bundle (maps on disk, no sourceMappingURL in the JS), gzips every asset
 * with zlib (level 9 ≈ what Netlify serves) and attributes the minified bytes of each JS chunk to its source files
 * through the source map segments (approximate: the bytes from one mapped segment to the next belong to its source).
 * Directories: src/<module> (src/features/<name>, src/ui/<part>, src/world/<part>), node_modules/<package>.
 * Writes perf/bundle.json and appends a "bundle" line to perf/history.jsonl. Initial = what index.html loads
 * (entry + modulepreload + css), with the change since the last recorded build; which on-demand modules leak back into
 * the first load: scripts/perf/graph.mjs (no build); lazy = chunks only fetched on demand.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join, resolve, dirname, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decode } from './sourcemap.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const has = (n) => args.includes('--' + n);
const opt = (n, d) => (args.indexOf('--' + n) >= 0 ? args[args.indexOf('--' + n) + 1] : d);
const out = join(root, '.smoke', 'bundle');
const TOP = Number(opt('top', 20));

if (!has('no-build') || !existsSync(join(out, 'index.html'))) {
  mkdirSync(out, { recursive: true });
  const t0 = Date.now();
  console.error('[bundle] vite build with hidden source maps (waits for a heavy slot)…');
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'lanes', 'slot.mjs'), 'node', 'node_modules/vite/bin/vite.js', 'build', '--logLevel', 'error'], {
    cwd: root,
    env: { ...process.env, OUT_DIR: out, GCA_SOURCEMAP: 'hidden' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.status !== 0) {
    console.error((r.stdout + r.stderr).slice(-3000));
    process.exit(1);
  }
  console.error(`[bundle] build ok in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
const files = walk(out).filter((f) => !f.endsWith('.map'));
const rel = (f) => relative(out, f).replace(/\\/g, '/');

// what index.html loads up front (entry script, modulepreloads, stylesheets) + their static imports
const html = readFileSync(join(out, 'index.html'), 'utf8');
const initial = new Set();
for (const m of html.matchAll(/(?:src|href)="\.?\/?([^"]+\.(?:js|css))"/g)) initial.add(m[1].replace(/^\.\//, ''));
const queue = [...initial].filter((f) => f.endsWith('.js'));
while (queue.length) {
  const f = queue.pop();
  let code = '';
  try {
    code = readFileSync(join(out, f), 'utf8');
  } catch {
    continue;
  }
  // static imports of a chunk: import ... from "./x.js" / import "./x.js" (dynamic import() is lazy)
  for (const m of code.matchAll(/(?:^|[;}\n])\s*import\s*(?:[\w${},*\s]+from\s*)?["']\.\/([^"']+\.js)["']/g)) {
    const dep = join(dirname(f), m[1]).replace(/\\/g, '/');
    if (!initial.has(dep)) {
      initial.add(dep);
      queue.push(dep);
    }
  }
}

const dirOf = (src) => {
  const s = src.replace(/\\/g, '/').replace(/^(\.\.\/)+/, '').replace(/^\/?/, '');
  const nm = s.lastIndexOf('node_modules/');
  if (nm >= 0) {
    const p = s.slice(nm + 13).split('/');
    return 'node_modules/' + (p[0].startsWith('@') ? p[0] + '/' + p[1] : p[0]);
  }
  const p = s.split('/');
  const i = p.indexOf('src');
  if (i < 0) return p.slice(0, 2).join('/') || s;
  const q = p.slice(i);
  if (q.length <= 2) return q.join('/');
  if (['features', 'ui', 'world', 'game', 'plane', 'terrain', 'vehicle'].includes(q[1]) && q.length > 3) return q.slice(0, 3).join('/');
  return q.slice(0, 2).join('/');
};

const chunks = [];
const dirs = new Map();
let total = 0, totalGz = 0, initBytes = 0, initGz = 0;
for (const f of files) {
  const buf = readFileSync(f);
  const gz = gzipSync(buf, { level: 9 }).length;
  const name = rel(f);
  const isInit = initial.has(name) || name === 'index.html';
  total += buf.length;
  totalGz += gz;
  if (isInit) {
    initBytes += buf.length;
    initGz += gz;
  }
  const c = { file: name, kind: extname(f).slice(1), bytes: buf.length, gzip: gz, initial: isInit, top: [] };
  chunks.push(c);
  if (!f.endsWith('.js') || !existsSync(f + '.map')) continue;
  const map = JSON.parse(readFileSync(f + '.map', 'utf8'));
  const lines = decode(map.mappings);
  const code = buf.toString('utf8').split('\n');
  const per = new Map();
  for (let li = 0; li < lines.length && li < code.length; li++) {
    const segs = lines[li];
    const len = code[li].length;
    for (let s = 0; s < segs.length; s++) {
      const end = s + 1 < segs.length ? segs[s + 1][0] : len;
      const n = Math.max(0, end - segs[s][0]);
      if (!n) continue;
      const d = dirOf(map.sources[segs[s][1]] ?? '?');
      per.set(d, (per.get(d) ?? 0) + n);
    }
  }
  for (const [d, n] of per) {
    const e = dirs.get(d) ?? { dir: d, bytes: 0, initial: 0 };
    e.bytes += n;
    if (isInit) e.initial += n;
    dirs.set(d, e);
  }
  c.top = [...per].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([dir, bytes]) => ({ dir, bytes }));
}
chunks.sort((a, b) => b.bytes - a.bytes);
const dirList = [...dirs.values()].sort((a, b) => b.bytes - a.bytes);

let commit = '';
try {
  commit = spawnSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
} catch {}
const MB = (n) => (n / 1048576).toFixed(2) + ' MB';
const KB = (n) => (n / 1024).toFixed(0).padStart(6) + ' kB';
const report = {
  date: new Date().toISOString(),
  commit,
  total: { bytes: total, gzip: totalGz },
  initial: { bytes: initBytes, gzip: initGz, files: [...initial].length },
  lazy: { bytes: total - initBytes, gzip: totalGz - initGz },
  chunks: chunks.slice(0, 40),
  dirs: dirList.slice(0, 120),
};
let before = null;
try {
  before = JSON.parse(readFileSync(join(root, 'perf', 'bundle.json'), 'utf8')); // the last recorded build: deltas below
} catch {}
mkdirSync(join(root, 'perf'), { recursive: true });
writeFileSync(join(root, 'perf', 'bundle.json'), JSON.stringify(report, null, 1));
appendFileSync(
  join(root, 'perf', 'history.jsonl'),
  JSON.stringify({ date: report.date, commit, scenario: 'bundle', metrics: { totalMB: +(total / 1048576).toFixed(2), gzipMB: +(totalGz / 1048576).toFixed(2), initialGzMB: +(initGz / 1048576).toFixed(2), lazyGzMB: +((totalGz - initGz) / 1048576).toFixed(2), chunks: chunks.length } }) + '\n',
);

if (has('json')) {
  console.log(JSON.stringify(report));
  process.exit(0);
}
console.log(`bundle @ ${commit}: total ${MB(total)} (gzip ${MB(totalGz)}) · initial ${MB(initBytes)} (gzip ${MB(initGz)}, ${initial.size} files) · lazy gzip ${MB(totalGz - initGz)}`);
const mainJs = chunks.filter((c) => c.initial && c.kind === 'js' && !/^assets\/rapier-/.test(c.file)).reduce((n, c) => n + c.gzip, 0);
console.log(`targets (docs/part4/Z12.md): initial ≤ 8 MB gzip ${initGz <= 8 * 1048576 ? 'OK' : 'OVER'} · game JS without Rapier ≤ 2.5 MB gzip ${mainJs <= 2.5 * 1048576 ? 'OK' : 'OVER'} (${MB(mainJs)})`);
if (before) {
  const d = (now, was) => `${now >= was ? '+' : '−'}${(Math.abs(now - was) / 1024).toFixed(0)} kB`;
  console.log(`since ${before.commit} (${String(before.date).slice(0, 10)}): initial gzip ${d(initGz, before.initial.gzip)} · total gzip ${d(totalGz, before.total.gzip)}`);
  const was = new Map(before.dirs.map((x) => [x.dir, x.initial]));
  const moved = dirList.map((x) => ({ dir: x.dir, n: x.initial - (was.get(x.dir) ?? 0), known: was.has(x.dir) })).filter((x) => x.known && Math.abs(x.n) > 10240);
  for (const x of moved.sort((a, b) => a.n - b.n).slice(0, 12)) console.log(`  first load ${d(x.n, 0).padStart(9)}  ${x.dir}`);
}
console.log('\nchunks (minified · gzip · initial):');
for (const c of chunks.slice(0, 14)) console.log(`  ${KB(c.bytes)} ${KB(c.gzip)}  ${c.initial ? 'init' : 'lazy'}  ${c.file}${c.top.length ? '  ← ' + c.top.slice(0, 3).map((t) => `${t.dir} ${(t.bytes / 1024).toFixed(0)}k`).join(', ') : ''}`);
console.log(`\ntop ${TOP} source directories (minified bytes, approx; initial part):`);
for (const d of dirList.slice(0, TOP)) console.log(`  ${KB(d.bytes)}  init ${KB(d.initial)}  ${d.dir}`);
console.log('\n→ perf/bundle.json · perf/history.jsonl ("bundle")');
