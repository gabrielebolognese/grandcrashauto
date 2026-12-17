#!/usr/bin/env node
/**
 * Z09-g · who calls / what is under a function in a CPU profile (inclusive ms per call chain), offline.
 *
 *   node scripts/perf/callers.mjs <file.cpuprofile> <perf build dir> "<regex on 'fn src/file.ts:line'>" [depth 4] [--down]
 *
 * The build dir is the one profile.mjs built (it stays in %TEMP%/crashgame-smoke-perf-profile until the next run): its
 * assets/*.map resolve minified frames to src/…:line. Default = the outermost match's CALLERS; --down = its CALLEES.
 */
import { readFileSync } from 'node:fs';
import { makeResolver, where } from './sourcemap.mjs';

const args = process.argv.slice(2).filter((a) => a !== '--down');
const down = process.argv.includes('--down');
const [prof, dir, pat, depthArg] = args;
if (!prof || !dir || !pat) {
  console.log('usage: node scripts/perf/callers.mjs <file.cpuprofile> <build dir> "<regex>" [depth] [--down]');
  process.exit(1);
}
const depth = Number(depthArg || 4);
globalThis.fetch = async (u) => {
  try {
    const t = readFileSync(`${dir}/assets/${String(u).split('/').pop()}`, 'utf8');
    return { ok: true, json: async () => JSON.parse(t) };
  } catch {
    return { ok: false };
  }
};
const p = JSON.parse(readFileSync(prof, 'utf8'));
const r = makeResolver();
for (const u of new Set(p.nodes.map((n) => n.callFrame.url).filter(Boolean))) await r.load(u);
const parent = new Map();
for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
const byId = new Map(p.nodes.map((n) => [n.id, n]));
const keys = new Map();
const k = (id) => {
  if (!keys.has(id)) {
    const cf = byId.get(id).callFrame;
    keys.set(id, cf.url ? where(r, cf) : cf.functionName);
  }
  return keys.get(id);
};
const re = new RegExp(pat);
const agg = new Map();
for (let i = 0; i < p.samples.length; i++) {
  const us = p.timeDeltas[i] || 0;
  const chain = [];
  for (let id = p.samples[i]; id !== undefined; id = parent.get(id)) chain.push(id); // leaf → root
  const at = chain.findLastIndex((id) => re.test(k(id))); // outermost match
  if (at < 0) continue;
  const path = down
    ? chain.slice(Math.max(0, at - depth), at).map(k).reverse().join('  ->  ')
    : chain.slice(at, at + 1 + depth).map(k).join('  <-  ');
  agg.set(path || '(self)', (agg.get(path || '(self)') || 0) + us);
}
[...agg].sort((a, b) => b[1] - a[1]).slice(0, 30).forEach(([s, us]) => console.log(`${(us / 1000).toFixed(0).padStart(6)} ms  ${s}`));
