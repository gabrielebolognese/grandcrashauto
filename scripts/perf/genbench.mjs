#!/usr/bin/env node
/**
 * Z09-d · Worker generation cost, in Node (no browser, no smoke slot, a few seconds of CPU):
 *
 *   node scripts/perf/genbench.mjs [--spots "x,z;x,z"]
 *
 * Bundles the pure, worker-safe generators (src/terrain/gen, src/highway/net) with vite (SSR build into
 * .smoke/genbench/), then times, per ABSOLUTE spot, in ONE process (= one terrain worker's caches):
 *   corridorsInRect (a 400 m rect: the region's highway routes, first touch) · the first collider chunk after it ·
 *   a neighbour chunk · the coarse cover tiles L6 / L5 / L4 (uncarved) · a carved L3 tile here and 2.5 km away.
 * Z09-d result (2026-12-17): corridorsInRect first touch 0.5–1.7 s, then a chunk 30–140 ms, L6 8–34 ms; every
 * worker pays the first touch on its own → teleport arrivals rush the cover tiles before the colliders, and a
 * prefetch warms each worker (WorkerPool.warmAll).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..').replace(/\\/g, '/');
const dir = join(root, '.smoke', 'genbench').replace(/\\/g, '/');
const arg = process.argv.indexOf('--spots');
// Z09-i: --cold = the cover tiles FIRST at each spot (what a teleport arrival's first job pays in a fresh worker region)
const cold = process.argv.includes('--cold');
// Z09-k: --far = the horizon ring (HorizonRing: 192 × 19 samples out to the horizon) and the giants job (horizon + 2 km)
// per spot, ground (60 km, quality high) and air (500 m: 70 km); the in-flight job that held a worker 10–80 s
const far = process.argv.includes('--far');
// Z09-m: the terrain worker imports sites/lattice (W05 landmark pads blended into every height sample); --no-lattice = without
const noLattice = process.argv.includes('--no-lattice');
// Z09-n: --chunk = a COLD collider chunk first at each spot (what a ground arrival's colliders pay), split into lattice
// (landmark pad cells, LATTICE_STATS.ms) / corridors (corridorsInRect again = cached → the chunk's own first touch) / rest
const chunkCold = process.argv.includes('--chunk');
// Z09-r: --pose = what the Teleporter's pose pays on the MAIN thread at a cold spot: one height sample (sampleTerrain,
// lattice pads included), the 256 m corridor cell from cached routes only (coarse) and exact (sync routing)
const pose = process.argv.includes('--pose');
// Z09-s: --pose --coarse = the same under a teleport's coarse hold (LM_PAD.off + the strict cachedOnly corridor query),
// split into sampleTerrain (natural height + biome code) and the cell, at the targets the stream really prepared
const coarse = process.argv.includes('--coarse');
// Z09-v: --prov = a COLD provisional (natural-ground) chunk first at each spot (the fast lane's job at a ground arrival)
const provCold = process.argv.includes('--prov');
const spots = (arg > 0 ? process.argv[arg + 1] : '-21000,9000;60000,-40000;180000,-200000;9000,-15000;30000,30000')
  .split(';')
  .map((s) => s.split(',').map(Number));
mkdirSync(dir, { recursive: true });
writeFileSync(
  join(dir, 'entry.ts'),
  `import { buildTile } from '${root}/src/terrain/gen/tile';
import { buildChunk } from '${root}/src/terrain/gen/chunk';
import { corridorsInRect } from '${root}/src/highway/net/corridors';
import { buildRing } from '${root}/src/terrain/gen/ring';
import { giantsAround } from '${root}/src/terrain/giants/gen';
import { CONFIG } from '${root}/src/config';
import { sampleTerrain, newInfo } from '${root}/src/terrain/gen/height';
import { CorridorSet } from '${root}/src/terrain/gen/carve';
import { LM_PAD } from '${root}/src/terrain/sites/padHook';
${noLattice ? 'const LATTICE_STATS = { ms: 0, cells: 0 };' : `import { LATTICE_STATS } from '${root}/src/terrain/sites/lattice'; // Z09-m: the worker imports it (landmark pads in every height sample)`}
const seed = CONFIG.game.seed;
const t = (f: () => unknown) => { const a = performance.now(); f(); return Math.round(performance.now() - a); };
buildTile(6, 0, 0, seed); buildChunk(0, 0, seed); buildTile(3, 0, 0, seed); // JIT + home region
const T = (L: number, x: number, z: number) => { const S = 64 * 2 ** L; return t(() => buildTile(L, Math.floor(x / S), Math.floor(z / S), seed)); };
for (const [x, z] of ${JSON.stringify(spots)}) {
  if (${far}) {
    const R = CONFIG.terrain.ring;
    const ring = (h: number) => t(() => buildRing(Math.round(x / 256) * 256, Math.round(z / 256) * 256, 2000, Math.max(R.outer, 2200 * 3.2), Math.max(R.outer, h), R.segments, R.rings, R.outerRings, seed));
    const gi = (h: number) => t(() => giantsAround(Math.round(x / 1000) * 1000, Math.round(z / 1000) * 1000, h + 2000, seed));
    console.log(\`[gen] \${x},\${z}: FAR giants \${gi(60000)} ms · ring \${ring(60000)} ms · again giants \${gi(60000)} ring \${ring(60000)} · air 70 km giants \${gi(70000)} ring \${ring(70000)}\`);
    continue;
  }
  if (${pose} && ${coarse}) {
    const info = newInfo();
    LM_PAD.off++;
    const h1 = t(() => sampleTerrain(x, z, info));
    const flat = info.flat;
    const h2 = t(() => sampleTerrain(x + 30, z + 30, info));
    const cs = 256, i = Math.floor(x / cs), j = Math.floor(z / cs);
    const q = { cachedOnly: true, misses: 0 } as any;
    const kc = t(function coarseCell() { return CorridorSet.forRect(i * cs, j * cs, (i + 1) * cs, (j + 1) * cs, q); });
    const kc2 = t(() => CorridorSet.forRect(i * cs, j * cs, (i + 1) * cs, (j + 1) * cs, q));
    const kn = t(() => CorridorSet.forRect((i + 1) * cs, j * cs, (i + 2) * cs, (j + 1) * cs, q));
    const back = t(() => sampleTerrain(x - 2000, z, info));
    LM_PAD.off--;
    const hp = t(() => sampleTerrain(x + 60, z + 60, info));
    console.log(\`[gen] \${x},\${z}: COARSE height \${h1} ms (flat \${flat}) · next \${h2} · cell cachedOnly \${kc} (misses \${q.misses}) · again \${kc2} · next cell \${kn} · run-up 2 km \${back} · with pads \${hp}\`);
    continue;
  }
  if (${pose}) {
    const info = newInfo();
    const l0 = LATTICE_STATS.ms;
    const h1 = t(() => sampleTerrain(x, z, info));
    const lat = Math.round(LATTICE_STATS.ms - l0);
    const h2 = t(() => sampleTerrain(x + 30, z + 30, info));
    const cs = 256, i = Math.floor(x / cs), j = Math.floor(z / cs);
    const peek = { missed: 0 } as any;
    const kc = t(() => CorridorSet.forRect(i * cs, j * cs, (i + 1) * cs, (j + 1) * cs, peek));
    const ke = t(() => CorridorSet.forRect(i * cs, j * cs, (i + 1) * cs, (j + 1) * cs));
    const back = t(() => sampleTerrain(x - 2000, z, info));
    console.log(\`[gen] \${x},\${z}: POSE height \${h1} ms (lattice \${lat}) · next \${h2} · cell coarse \${kc} (missed \${peek.missed}) · exact \${ke} · run-up 2 km \${back}\`);
    continue;
  }
  if (${provCold}) {
    // Z09-v: what the FAST lane pays at a cold arrival: a provisional (natural) chunk first, then its neighbours, a cover tile
    const cx = Math.floor(x / 128), cz = Math.floor(z / 128);
    const p1 = t(() => buildChunk(cx, cz, seed, true));
    const p2 = t(() => buildChunk(cx + 1, cz, seed, true));
    const p3 = t(() => buildChunk(cx - 1, cz + 1, seed, true));
    const l6 = T(6, x, z);
    const ex = t(() => buildChunk(cx, cz - 1, seed));
    console.log(\`[gen] \${x},\${z}: PROV cold \${p1} ms · next \${p2} · \${p3} · L6 \${l6} · exact chunk then \${ex}\`);
    continue;
  }
  if (${chunkCold}) {
    const l0 = LATTICE_STATS.ms, n0 = LATTICE_STATS.cells;
    const c = t(() => buildChunk(Math.floor(x / 128), Math.floor(z / 128), seed));
    const lat = Math.round(LATTICE_STATS.ms - l0), cells = LATTICE_STATS.cells - n0;
    const l1 = LATTICE_STATS.ms;
    const c2 = t(() => buildChunk(Math.floor(x / 128) + 1, Math.floor(z / 128) + 1, seed));
    const lat2 = Math.round(LATTICE_STATS.ms - l1);
    const c3 = t(() => buildChunk(Math.floor(x / 128) + 3, Math.floor(z / 128) - 2, seed));
    console.log(\`[gen] \${x},\${z}: COLD CHUNK \${c} ms (lattice \${lat} ms, \${cells} cells) · next \${c2} (lattice \${lat2}) · +3,-2 \${c3}\`);
    continue;
  }
  if (${cold}) { const l6 = T(6, x, z); const l6b = T(6, x + 4096, z); const l5 = T(5, x, z); console.log(\`[gen] \${x},\${z}: COLD L6 \${l6} · L6 neighbour \${l6b} · L5 \${l5}\`); }
  const k = t(() => corridorsInRect(x - 200, z - 200, x + 200, z + 200));
  const c = t(() => buildChunk(Math.floor(x / 128), Math.floor(z / 128), seed));
  const c2 = t(() => buildChunk(Math.floor(x / 128) + 1, Math.floor(z / 128), seed));
  console.log(\`[gen] \${x},\${z}: corridors \${k} ms · chunk \${c} / \${c2} · L6 \${T(6, x, z)} · L5 \${T(5, x, z)} · L4 \${T(4, x, z)} · L3 \${T(3, x, z)} · L3 +2.5 km \${T(3, x + 2500, z)}\`);
}
`,
);
const { build } = await import(pathToFileURL(join(root, 'node_modules', 'vite', 'dist', 'node', 'index.js')).href).catch(() => import('vite'));
await build({
  configFile: false,
  root,
  logLevel: 'warn',
  build: { ssr: `${dir}/entry.ts`, outDir: `${dir}/dist`, emptyOutDir: true, minify: false, rollupOptions: { output: { format: 'esm', entryFileNames: 'out.mjs' } } },
});
await import(pathToFileURL(join(dir, 'dist', 'out.mjs')).href);
