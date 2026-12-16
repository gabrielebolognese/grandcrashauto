// Entry for junglebench.mjs (bundled by rolldown, run in Node). Not part of the game bundle.
// B06-rope: rope bridge site density / shape around the jungle's nearest site (and cost per cell).
import { CONFIG } from '../../config';
import { findBiome, homeSites, sampleBiome } from '../gen/field';
import { newInfo, sampleTerrain } from '../gen/height';
import { riversInRect } from '../gen/river';
import { setJungleSampler } from '../gen/jungleSites';
import { BIOMES, biomeIndexOf, mixOn } from '../biomes/registry';
import { JSITES, JUNGLE_STATS, jungleClear, ravineOf, ropeBridgeAt, type RopeBridgeSite } from '../gen/jungleSites';
import { installJungleSites } from '../gen/jungleSitesSampler';
import { len2 } from '../../core/math';

function arg(argv: string[], k: string, d: number): number {
  const i = argv.indexOf('--' + k);
  return i >= 0 ? Number(argv[i + 1]) : d;
}

export async function main(argv: string[]): Promise<void> {
  const seed = arg(argv, 'seed', CONFIG.game.seed);
  CONFIG.game.seed = seed;
  installJungleSites();
  const tf = performance.now();
  const site = findBiome('jungle', 0, 0, seed);
  console.log(`first findBiome (incl. W02-b homes) ${(performance.now() - tf).toFixed(0)} ms`);
  // timed sampler (same calls as jungleSitesSampler.ts)
  const T = { probe: 0, probeN: 0, height: 0, heightN: 0, weight: 0, weightN: 0 };
  const INFO = newInfo();
  const J = biomeIndexOf('jungle');
  setJungleSampler({
    probe(ax, az, out) {
      const t = performance.now();
      const h = sampleTerrain(ax, az, INFO, seed);
      out.h = h;
      out.jungle = J >= 0 && mixOn() && INFO.ba === J && INFO.bt + INFO.bu < 0.5 && INFO.flat > 400;
      out.coast = INFO.coast; out.lake = INFO.lake; out.lakeR = INFO.lakeR; out.river = INFO.river; out.riverLevel = INFO.riverLevel;
      T.probe += performance.now() - t; T.probeN++;
    },
    height(ax, az) { const t = performance.now(); const h = sampleTerrain(ax, az, INFO, seed); T.height += performance.now() - t; T.heightN++; return h; },
    weight(ax, az) { const t = performance.now(); const m = sampleBiome(ax, az, seed); T.weight += performance.now() - t; T.weightN++; return (m.a === J ? 1 - m.t - m.u : 0) + (m.b === J && m.b !== m.a ? m.t : 0) + (m.c === J && m.c !== m.b && m.c !== m.a ? m.u : 0); },
  });
  (globalThis as unknown as { __T: unknown }).__T = T;
  console.log('W02-b home sites:', JSON.stringify(homeSites()));
  if (!site) {
    console.log('no jungle found');
    for (const b of BIOMES) if (b.weight > 0 && !findBiome(b.key, 0, 0, seed)) console.log('  MISSING', b.id, b.key);
    return;
  }
  for (const b of BIOMES) if (b.weight > 0 && !findBiome(b.key, 0, 0, seed)) console.log('  MISSING', b.id, b.key);
  const R = arg(argv, 'r', 9000);
  {
    const I2 = newInfo();
    for (let rep = 0; rep < 3; rep++) {
      const t = performance.now();
      for (let k = 0; k < 2000; k++) sampleTerrain(site.ax + (k % 50) * 7, site.az + Math.floor(k / 50) * 7, I2, seed);
      console.log(`sampleTerrain warm: ${(((performance.now() - t) / 2000) * 1000).toFixed(1)} µs/sample`);
    }
  }
  if (argv[0] === 'rivers') {
    riverProfiles(site.ax, site.az, R, seed);
    return;
  }
  const C = JSITES.ravine.cell;
  const JB = JSITES.bridge as unknown as Record<string, number>;
  for (const kv of (argv.find((a) => a.startsWith('set=')) ?? 'set=').slice(4).split(',').filter(Boolean)) {
    const [k, v] = kv.split(':');
    JB[k] = Number(v);
  }
  console.log('bridge params', JSON.stringify(JSITES.bridge));
  console.log(`jungle site at ${Math.round(site.ax)} ${Math.round(site.az)} (ring ${site.ring}), scanning ±${R} m in ${C} m cells`);
  const i0 = Math.floor((site.ax - R) / C), i1 = Math.floor((site.ax + R) / C);
  const j0 = Math.floor((site.az - R) / C), j1 = Math.floor((site.az + R) / C);
  const found: RopeBridgeSite[] = [];
  let cells = 0;
  let worst = 0;
  const t0 = performance.now();
  for (let i = i0; i <= i1; i++) {
    for (let j = j0; j <= j1; j++) {
      const t = performance.now();
      const s = ropeBridgeAt(i, j, seed);
      worst = Math.max(worst, performance.now() - t);
      cells++;
      if (s) found.push(s);
    }
  }
  const ms = performance.now() - t0;
  console.log(`${cells} cells, ${found.length} bridges (${((found.length / cells) * 100).toFixed(0)} %), ${(ms / cells).toFixed(2)} ms/cell avg, worst ${worst.toFixed(1)} ms`);
  console.log('sampler time', JSON.stringify(Object.fromEntries(Object.entries(T).map(([k, v]) => [k, Math.round(v)]))));
  let rav = 0;
  for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) if (ravineOf(i, j, seed)) rav++;
  console.log(`ravines ${rav} (bridges on ${found.length})`, JSON.stringify(JUNGLE_STATS));
  found.sort((a, b) => (a.x - site.ax) ** 2 + (a.z - site.az) ** 2 - ((b.x - site.ax) ** 2 + (b.z - site.az) ** 2));
  for (const s of found.slice(0, 14)) {
    const d = len2(s.x - site.ax, s.z - site.az);
    console.log(
      `  ${s.key.padEnd(10)} d ${(d / 1000).toFixed(1)} km · span ${Math.round(s.span)} m · air ${s.air.toFixed(1)} m · rims ${s.ay.toFixed(0)}/${s.by.toFixed(0)} · floor ${s.floor.toFixed(0)}`,
    );
  }
  // clear-mask cost (the scatter's per-candidate hook) on random points around the first bridge
  if (found.length) {
    const s = found[0];
    let n = 0;
    let cleared = 0;
    const t1 = performance.now();
    for (let k = 0; k < 20000; k++) {
      const x = s.x + (Math.random() - 0.5) * 600;
      const z = s.z + (Math.random() - 0.5) * 600;
      if (jungleClear(x, z, seed) < 0.5) cleared++;
      n++;
    }
    console.log(`jungleClear: ${(((performance.now() - t1) / n) * 1000).toFixed(2)} µs/query (memo warm), ${cleared} of ${n} cleared`);
  }
}

/** River valley cross-sections around a point: ground at ±30..±150 m across the flow, relative to the water level. */
export function riverProfiles(cx: number, cz: number, R: number, seed: number): void {
  const samples = riversInRect(cx - R, cz - R, cx + R, cz + R, seed, [], 400);
  console.log(`rivers: ${samples.length} centreline samples within ±${R} m`);
  const INFO = newInfo();
  for (const s of samples.slice(0, 12)) {
    const nx = -s.flowZ;
    const nz = s.flowX;
    const row: string[] = [];
    for (const d of [-150, -110, -80, -50, -25, 0, 25, 50, 80, 110, 150]) row.push(String(Math.round(sampleTerrain(s.x + nx * d, s.z + nz * d, INFO, seed) - s.level)).padStart(4));
    console.log(`  ${Math.round(s.x)},${Math.round(s.z)} hw ${s.halfWidth.toFixed(0)} lvl ${s.level.toFixed(1)} | ${row.join(' ')}`);
  }
}
