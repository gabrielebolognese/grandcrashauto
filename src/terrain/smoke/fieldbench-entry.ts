// Entry for fieldbench.mjs (bundled by rolldown, run in Node). Not part of the game bundle.
// W02 checks of the pure biome field: node src/terrain/smoke/fieldbench.mjs [lip|probe|line|uniform|det|time|map|all]
import { CONFIG } from '../../config';
import { BIOMES } from '../biomes/registry';
import { biomeFieldForRect, FIELD_STATS, findBiome, lastCandidates, newBiomeMix, ringOfRadius, sampleBiome, warpedRadius } from '../gen/field';
import { noiseFor } from '../gen/noise';
import { seamNear, type SeamSpire } from '../gen/seam';
import { radiusAlong } from '../gen/field';
import { seaSigned } from '../gen/geo';
import { fetchCorridors } from '../gen/carve';
import { len2 } from '../../core/math';

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function lip(): void {
  const n = noiseFor(CONFIG.game.seed);
  const rnd = lcg(7);
  let g = 0;
  for (let i = 0; i < 2_000_000; i++) {
    const x = rnd() * 400 - 200;
    const y = rnd() * 400 - 200;
    n.fbmd(x, y, 2);
    const m = len2(n.gx, n.gy);
    if (m > g) g = m;
  }
  console.log(`max |∇fbm(·,2)| ≈ ${g.toFixed(3)} per noise unit (G_FBM in field.ts must be ≥ this)`);
  // finite differences (checks fbmd) + percentiles + 1 octave
  const e = 1e-4;
  const gs: number[] = [];
  let g1 = 0;
  for (let i = 0; i < 300000; i++) {
    const x = rnd() * 400 - 200;
    const y = rnd() * 400 - 200;
    const gx = (n.fbm(x + e, y, 2) - n.fbm(x - e, y, 2)) / (2 * e);
    const gy = (n.fbm(x, y + e, 2) - n.fbm(x, y - e, 2)) / (2 * e);
    gs.push(len2(gx, gy));
    const hx = (n.n(x + e, y) - n.n(x - e, y)) / (2 * e);
    const hy = (n.n(x, y + e) - n.n(x, y - e)) / (2 * e);
    g1 = Math.max(g1, len2(hx, hy));
  }
  gs.sort((a, b) => a - b);
  const pc = (q: number) => gs[Math.floor(q * (gs.length - 1))].toFixed(2);
  // Hessian bound: max |∇F(p+δ) − ∇F(p)| / |δ| (operator-norm estimate)
  let H = 0;
  for (let i = 0; i < 400000; i++) {
    const x = rnd() * 400 - 200;
    const y = rnd() * 400 - 200;
    const d = 0.002 + rnd() * 0.05;
    const a = rnd() * Math.PI * 2;
    n.fbmd(x, y, 2);
    const ax = n.gx, ay = n.gy;
    n.fbmd(x + Math.cos(a) * d, y + Math.sin(a) * d, 2);
    H = Math.max(H, len2(n.gx - ax, n.gy - ay) / d);
  }
  console.log(`Hessian bound of fbm2 ≈ ${H.toFixed(1)} per unit²`);
  console.log(`finite-diff fbm2: median ${pc(0.5)} · 99% ${pc(0.99)} · 99.9% ${pc(0.999)} · max ${pc(1)} · one octave max ${g1.toFixed(2)}`);
}

function probe(): void {
  const R = CONFIG.terrain.rings;
  const rnd = lcg(11);
  const M = newBiomeMix();
  const ranges: [number, number][] = [[0, 4000], [4000, 12000], [12000, 30000], [30000, 70000], [70000, 140000]];
  for (let k = 0; k <= 4; k++) {
    const counts = new Map<string, number>();
    let n = 0;
    let out = 0;
    let wrong = 0;
    while (n < 10000) {
      const a = rnd() * Math.PI * 2;
      const r = ranges[k][0] + Math.sqrt(rnd()) * (ranges[k][1] - ranges[k][0]);
      const x = Math.sin(a) * r;
      const z = -Math.cos(a) * r;
      const rw = warpedRadius(x, z);
      if (ringOfRadius(rw) !== k) continue;
      // outside the border bands
      let inBand = false;
      for (let b = 0; b < 4; b++) if (Math.abs(rw - R.radii[b]) < R.widths[b] / 2) inBand = true;
      if (inBand) continue;
      n++;
      const m = sampleBiome(x, z, CONFIG.game.seed, M);
      const d = BIOMES[m.a];
      counts.set(d.key, (counts.get(d.key) ?? 0) + 1);
      if (d.ring === k + 1) out++;
      else if (d.ring !== k) wrong++;
    }
    const list = [...counts].sort((p, q) => q[1] - p[1]).map(([key, c]) => `${key} ${(c / 100).toFixed(1)}%`).join(' · ');
    console.log(`ring ${k}: outliers from ring ${k + 1} ${(out / 100).toFixed(2)} % · WRONG ${wrong} · ${list}`);
  }
}

function line(argv: string[]): void {
  const di = argv.indexOf('--deg');
  const deg = di >= 0 ? Number(argv[di + 1]) : 40;
  const th = (deg * Math.PI) / 180;
  const M = newBiomeMix();
  const prev = new Float64Array(BIOMES.length);
  const cur = new Float64Array(BIOMES.length);
  let maxJ = 0;
  let at = 0;
  let changes = 0;
  let lastA = -1;
  const seq: string[] = [];
  for (let s = 0; s <= 30000; s += 10) {
    const x = Math.sin(th) * s;
    const z = -Math.cos(th) * s;
    const m = sampleBiome(x, z, CONFIG.game.seed, M);
    cur.fill(0);
    cur[m.a] += 1 - m.t - m.u;
    cur[m.b] += m.t;
    cur[m.c] += m.u;
    if (s > 0) {
      let j = 0;
      for (let i = 0; i < cur.length; i++) j = Math.max(j, Math.abs(cur[i] - prev[i]));
      if (j > maxJ) {
        maxJ = j;
        at = s;
      }
    }
    if (m.a !== lastA) {
      changes++;
      seq.push(`${(s / 1000).toFixed(1)}km ${BIOMES[m.a].key}`);
      lastA = m.a;
    }
    prev.set(cur);
  }
  console.log(`line bearing ${deg}°, 0–30 km, 10 m steps: max weight jump ${maxJ.toFixed(4)} at ${at} m (must be ≤ 0.05)`);
  console.log(`dominant changes ${changes}: ${seq.join(' → ')}`);
}

const CEIL = newBiomeMix();
function uniform(): void {
  // a 20 km flight north-east from the city: every terrain tile (levels 0–6) touched within 4 km of the path
  const T0 = FIELD_STATS.rects;
  const U0 = FIELD_STATS.uniform;
  const seen = new Set<string>();
  const th = (40 * Math.PI) / 180;
  let ceil = 0;
  const lvN = [0, 0, 0, 0, 0, 0, 0];
  const lvC = [0, 0, 0, 0, 0, 0, 0];
  const lvU = [0, 0, 0, 0, 0, 0, 0];
  for (let s = 0; s <= 20000; s += 64) {
    const px = Math.sin(th) * (s + 3000);
    const pz = -Math.cos(th) * (s + 3000);
    for (let L = 0; L <= 6; L++) {
      const size = 64 << L;
      const reach = Math.min(4000, 115 * (1 << L) * 2);
      const i0 = Math.floor((px - reach) / size);
      const i1 = Math.floor((px + reach) / size);
      const j0 = Math.floor((pz - reach) / size);
      const j1 = Math.floor((pz + reach) / size);
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          const k = `${L}:${i}:${j}`;
          if (seen.has(k)) continue;
          seen.add(k);
          biomeFieldForRect(i * size, j * size, (i + 1) * size, (j + 1) * size);
          // true uniformity by dense sampling (the ceiling of any fast path)
          const g = Math.min(17, 3 + Math.round(size / 128));
          let pure = true;
          let a0 = -1;
          for (let u = 0; u < g && pure; u++) {
            for (let v = 0; v < g && pure; v++) {
              const mm = sampleBiome(i * size + (u / (g - 1)) * size, j * size + (v / (g - 1)) * size, CONFIG.game.seed, CEIL);
              if (a0 < 0) a0 = mm.a;
              if (mm.a !== a0 || mm.t > 0 || mm.u > 0) pure = false;
            }
          }
          if (pure) ceil++;
          lvN[L]++;
          if (pure) lvC[L]++;
        }
      }
    }
  }
  const n = FIELD_STATS.rects - T0;
  const u = FIELD_STATS.uniform - U0;
  console.log(`uniform rate on a 20 km flight: ${((u / n) * 100).toFixed(1)} % of ${n} tiles (target ≥ 85 %) · true single-biome ceiling ${((ceil / n) * 100).toFixed(1)} %`);
  console.log('per level (tiles · ceiling %): ' + lvN.map((c, L) => `L${L} ${c} · ${((lvC[L] / Math.max(1, c)) * 100).toFixed(0)}%`).join('  '));
  // exactness of the fast path: a uniform rect's corners + centre must all be pure `a`
  const rnd = lcg(5);
  const M = newBiomeMix();
  let bad = 0;
  let checked = 0;
  for (let q = 0; q < 12000; q++) {
    const L = Math.floor(rnd() * 7);
    const size = 64 << L;
    const x0 = (rnd() - 0.5) * 120000;
    const z0 = (rnd() - 0.5) * 120000;
    const F = biomeFieldForRect(x0, z0, x0 + size, z0 + size);
    if (!F.uniform) continue;
    const a = F.a;
    checked++;
    for (let s = 0; s < 25; s++) {
      const m = sampleBiome(x0 + (s % 5) * size * 0.25, z0 + Math.floor(s / 5) * size * 0.25, CONFIG.game.seed, M);
      if (m.a !== a || m.t > 1e-9 || m.u > 1e-9) {
        bad++;
        break;
      }
    }
  }
  console.log(`fast-path exactness: ${bad} wrong of ${checked} uniform rects`);
}

function det(): void {
  const listOf = () => BIOMES.map((d) => {
    const s = findBiome(d.key, 0, 0, CONFIG.game.seed, d.ring >= 4 ? 220000 : 150000);
    return `${d.id} ${s ? `${Math.round(s.ax)} ${Math.round(s.az)}` : 'none'}`;
  }).join('\n');
  const a = listOf();
  const b = listOf();
  console.log(a);
  console.log(`same seed twice → identical: ${a === b}`);
}

function time(): void {
  const M = newBiomeMix();
  const rnd = lcg(3);
  const N = 300000;
  const xs = new Float64Array(N);
  const zs = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    xs[i] = (rnd() - 0.5) * 140000;
    zs[i] = (rnd() - 0.5) * 140000;
  }
  for (let i = 0; i < 20000; i++) sampleBiome(xs[i], zs[i], CONFIG.game.seed, M);
  let t = performance.now();
  for (let i = 0; i < N; i++) sampleBiome(xs[i], zs[i], CONFIG.game.seed, M);
  const us = ((performance.now() - t) * 1000) / N;
  console.log(`sampleBiome ≈ ${us.toFixed(2)} µs (random points, warm cache)`);
  t = performance.now();
  let n = 0;
  for (const d of BIOMES) {
    findBiome(d.key, 3000, -2000, CONFIG.game.seed, 150000);
    n++;
  }
  console.log(`findBiome ≈ ${((performance.now() - t) / n).toFixed(2)} ms each`);
  // seam cost split
  t = performance.now();
  for (let i = 0; i < 30; i++) radiusAlong((i / 30) * 0.7, 12000);
  console.log(`radiusAlong ≈ ${((performance.now() - t) / 30).toFixed(3)} ms`);
  t = performance.now();
  for (let i = 0; i < 30; i++) seaSigned(Math.sin(i * 0.02) * 12000, -Math.cos(i * 0.02) * 12000);
  console.log(`seaSigned ≈ ${((performance.now() - t) / 30).toFixed(3)} ms`);
  t = performance.now();
  for (let i = 0; i < 30; i++) {
    const x = Math.sin(i * 0.033) * 12000, z = -Math.cos(i * 0.033) * 12000;
    fetchCorridors(x - 60, z - 60, x + 60, z + 60);
  }
  console.log(`fetchCorridors ≈ ${((performance.now() - t) / 30).toFixed(3)} ms (cold region)`);
  t = performance.now();
  for (let i = 0; i < 30; i++) {
    const x = Math.sin(i * 0.033) * 12000, z = -Math.cos(i * 0.033) * 12000;
    fetchCorridors(x - 60, z - 60, x + 60, z + 60);
  }
  console.log(`fetchCorridors ≈ ${((performance.now() - t) / 30).toFixed(3)} ms (warm)`);
  t = performance.now();
  const out: SeamSpire[] = [];
  seamNear(0, -12000, 9000, out);
  console.log(`seam: ${out.length} spires within 9 km of (0, −12000) in ${(performance.now() - t).toFixed(1)} ms (cold)`);
}

function map(): void {
  const size = 72;
  const step = 2000;
  const M = newBiomeMix();
  const chars = 'LFfAdjsavwSmcViTbCMkGxNUsnq';
  const rows: string[] = [];
  for (let j = 0; j < size; j++) {
    let row = '';
    for (let i = 0; i < size; i++) {
      const x = (i - size / 2 + 0.5) * step;
      const z = (j - size / 2 + 0.5) * step;
      const m = sampleBiome(x, z, CONFIG.game.seed, M);
      row += chars[m.a] ?? '?';
    }
    rows.push(row);
  }
  console.log(`biome map, ${step} m per char, north up: ${BIOMES.map((d, i) => `${chars[i]}=${d.key}`).join(' ')}`);
  console.log(rows.join('\n'));
}

function dbg(argv: string[]): void {
  const di = argv.indexOf('--deg');
  const deg = di >= 0 ? Number(argv[di + 1]) : 40;
  const s0 = Number(argv[argv.indexOf('--from') + 1]);
  const s1 = Number(argv[argv.indexOf('--to') + 1]);
  const th = (deg * Math.PI) / 180;
  const M = newBiomeMix();
  for (let s = s0; s <= s1; s += 10) {
    const x = Math.sin(th) * s;
    const z = -Math.cos(th) * s;
    const m = sampleBiome(x, z, CONFIG.game.seed, M);
    const cs = lastCandidates().map((c) => `${BIOMES[c.b].key}:${c.w.toFixed(3)}`).join(' ');
    console.log(`${s} [${cs}] a=${BIOMES[m.a].key} b=${BIOMES[m.b].key} t=${m.t.toFixed(4)} ring=${m.ring} ringT=${m.ringT.toFixed(3)} rw=${warpedRadius(x, z).toFixed(1)} margin=${m.margin.toFixed(0)}`);
  }
}

function lines(): void {
  const M = newBiomeMix();
  const prev = new Float64Array(BIOMES.length);
  const cur = new Float64Array(BIOMES.length);
  const res: string[] = [];
  let worst = 0;
  for (let deg = 0; deg < 360; deg += 30) {
    const th = (deg * Math.PI) / 180;
    let maxJ = 0;
    let at = 0;
    for (let s = 0; s <= 40000; s += 10) {
      const m = sampleBiome(Math.sin(th) * s, -Math.cos(th) * s, CONFIG.game.seed, M);
      cur.fill(0);
      cur[m.a] += 1 - m.t - m.u;
      cur[m.b] += m.t;
      cur[m.c] += m.u;
      if (s > 0) for (let i = 0; i < cur.length; i++) {
        const j = Math.abs(cur[i] - prev[i]);
        if (j > maxJ) { maxJ = j; at = s; }
      }
      prev.set(cur);
    }
    worst = Math.max(worst, maxJ);
    res.push(`${deg}°: ${maxJ.toFixed(3)}@${(at / 1000).toFixed(1)}km`);
  }
  console.log(`max weight jump per 10 m, 0–40 km: ${res.join(' · ')} → worst ${worst.toFixed(3)}`);
}

export function main(argv: string[]): void {
  if (argv[0] === 'lines') return lines();
  if (argv[0] === 'dbg') return dbg(argv);
  const mode = argv[0] ?? 'all';
  if (mode === 'lip' || mode === 'all') lip();
  if (mode === 'probe' || mode === 'all') probe();
  if (mode === 'line' || mode === 'all') line(argv);
  if (mode === 'uniform' || mode === 'all') uniform();
  if (mode === 'det' || mode === 'all') det();
  if (mode === 'time' || mode === 'all') time();
  if (mode === 'map') map();
}
