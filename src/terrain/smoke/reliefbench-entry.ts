// Entry for reliefbench.mjs (bundled by rolldown, run in Node). Not part of the game bundle.
// W06 relief numbers with one biome forced: node src/terrain/smoke/reliefbench.mjs [alpine|desert] [km=20] [step=100]
import { CONFIG } from '../../config';
import { genFromInfo, newGen, newInfo, resetHeightCaches, sampleTerrain } from '../gen/height';
import { MEGA, megaMountains } from '../gen/relief';
import { sstep } from '../gen/noise';
import { ARCH_CELL, archAtCell } from '../overlays/sites';
import { CAVES, NOTCH } from '../gen/notchCache';

export async function main(args: string[]): Promise<void> {
  const key = args[0] ?? 'alpine';
  if (args.includes('arches')) {
    (CONFIG.terrain.rings as { force: string }).force = key;
    resetHeightCaches();
    const t0 = performance.now();
    let n = 0;
    let found = 0;
    let tF = 0;
    let tN = 0;
    for (let j = -20; j < -10; j++) for (let i = 20; i < 30; i++) {
      n++;
      const t1 = performance.now();
      const a = archAtCell(i, j);
      if (a) tF += performance.now() - t1;
      else tN += performance.now() - t1;
      if (a) {
        found++;
        if (found <= 12) console.log(`  arch ${a.id} span ${a.span.toFixed(0)} rise ${a.rise.toFixed(0)} thick ${a.thick.toFixed(0)} floor ${a.floorY.toFixed(0)} legs ${a.hA.toFixed(0)}/${a.hB.toFixed(0)} depth ${a.depth.toFixed(0)}`);
      }
    }
    console.log(`found ${(tF / Math.max(1, found)).toFixed(2)} ms each · empty ${(tN / Math.max(1, n - found)).toFixed(2)} ms each`);
    console.log(`arches: ${found}/${n} cells (${ARCH_CELL} m) · ${((performance.now() - t0) / n).toFixed(2)} ms/cell`);
    return;
  }
  const km = Number(args[1]) || 20;
  const step = Number(args[2]) || 100;
  (CONFIG.terrain.rings as { force: string }).force = key;
  resetHeightCaches();
  const info = newInfo();
  const x0 = 60000;
  const z0 = -60000;
  const N = Math.round((km * 1000) / step);
  const H = new Float64Array((N + 1) * (N + 1));
  const t0 = performance.now();
  let max = -1e9;
  let min = 1e9;
  let mx = 0;
  let mz = 0;
  for (let j = 0; j <= N; j++) {
    for (let i = 0; i <= N; i++) {
      const h = sampleTerrain(x0 + i * step, z0 + j * step, info);
      H[j * (N + 1) + i] = h;
      if (h > max) {
        max = h;
        mx = x0 + i * step;
        mz = z0 + j * step;
      }
      if (h < min) min = h;
    }
  }
  const us = ((performance.now() - t0) * 1000) / ((N + 1) * (N + 1));
  if (args.includes('twice')) {
    const t1 = performance.now();
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) sampleTerrain(x0 + i * step, z0 + j * step, info);
    console.log(`second pass ${(((performance.now() - t1) * 1000) / ((N + 1) * (N + 1))).toFixed(2)} µs/sample`);
    NOTCH.off = true;
    const t2 = performance.now();
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) sampleTerrain(x0 + i * step, z0 + j * step, info);
    console.log(`third pass (no notch) ${(((performance.now() - t2) * 1000) / ((N + 1) * (N + 1))).toFixed(2)} µs/sample`);
    NOTCH.off = false;
    const t3 = performance.now();
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) sampleTerrain(x0 + i * step, z0 + j * step, info);
    console.log(`fourth pass (notch) ${(((performance.now() - t3) * 1000) / ((N + 1) * (N + 1))).toFixed(2)} µs/sample`);
  }
  if (args.includes('parts')) {
    const g = newGen();
    const acc: Record<string, number[]> = { ridge: [], mask: [], valley: [], fade: [], mega: [], c: [] };
    for (let k = 0; k < 4000; k++) {
      const x = x0 + Math.random() * km * 1000;
      const z = z0 + Math.random() * km * 1000;
      sampleTerrain(x, z, info);
      genFromInfo(g, x, z, info, CONFIG.game.seed);
      const m = megaMountains(g, 5000, 14000);
      acc.ridge.push(MEGA.ridge);
      acc.mask.push(MEGA.mask);
      acc.valley.push(g.valley);
      acc.fade.push(sstep(150, 2600, g.c) * sstep(1500, 9000, g.flat));
      acc.mega.push(m);
      acc.c.push(g.c);
    }
    for (const [k, v] of Object.entries(acc)) {
      v.sort((a, b) => a - b);
      const q = (p: number) => v[Math.floor(p * (v.length - 1))].toFixed(2);
      console.log(`  ${k.padEnd(7)} p10 ${q(0.1)} p50 ${q(0.5)} p90 ${q(0.9)} p99 ${q(0.99)} max ${q(1)}`);
    }
  }
  const hist = new Map<number, number>();
  for (const h of H) {
    const b = Math.floor(h / 500) * 500;
    hist.set(b, (hist.get(b) ?? 0) + 1);
  }
  let caves = 0;
  for (const c of CAVES.map.values()) if (c) caves++;
  if (CAVES.map.size) console.log(`caves: ${caves} of ${CAVES.map.size} cells`);
  console.log(`${key}: ${km} km square @ ${step} m · ${us.toFixed(2)} µs/sample · min ${min.toFixed(0)} · max ${max.toFixed(0)} at ${mx} ${mz}`);
  for (const [b, c] of [...hist].sort((a, b) => a[0] - b[0])) console.log(`  ${String(b).padStart(6)}  ${'#'.repeat(Math.round((c / H.length) * 120))} ${((c / H.length) * 100).toFixed(1)}%`);
  // slopes
  let steep = 0;
  let maxSlope = 0;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const a = H[j * (N + 1) + i];
      const s = Math.max(Math.abs(H[j * (N + 1) + i + 1] - a), Math.abs(H[(j + 1) * (N + 1) + i] - a)) / step;
      if (s > 1.2) steep++;
      if (s > maxSlope) maxSlope = s;
    }
  }
  {
    const sl: number[] = [];
    const slH: number[] = [];
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const a = H[j * (N + 1) + i];
      const gx = (H[j * (N + 1) + i + 1] - a) / step;
      const gz = (H[(j + 1) * (N + 1) + i] - a) / step;
      const d = (Math.atan(Math.sqrt(gx * gx + gz * gz)) * 180) / Math.PI;
      sl.push(d);
      if (a > 1500) slH.push(d);
    }
    sl.sort((a, b) => a - b);
    slH.sort((a, b) => a - b);
    const q = (v: number[], p: number) => (v.length ? v[Math.floor(p * (v.length - 1))].toFixed(0) : '-');
    console.log(`  slope° p50 ${q(sl, 0.5)} p75 ${q(sl, 0.75)} p90 ${q(sl, 0.9)} · above 1.5 km p50 ${q(slH, 0.5)} p90 ${q(slH, 0.9)}`);
  }
  console.log(`  > 50° cells ${((steep / (N * N)) * 100).toFixed(1)}% · max slope ${((Math.atan(maxSlope) * 180) / Math.PI).toFixed(0)}°`);
  // a profile line (ascii) through the middle
  const row: string[] = [];
  const jm = Math.round(N / 2);
  for (let i = 0; i <= N; i += Math.max(1, Math.round(N / 100))) row.push(String(Math.round(H[jm * (N + 1) + i])));
  console.log('  mid row: ' + row.slice(0, 60).join(' '));
}
