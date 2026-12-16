// Entry for geobench.mjs (bundled by rolldown, run in Node). Not part of the game bundle.
import { CONFIG } from '../../config';
import { buildTile } from '../gen/tile';
import { newInfo, rawHeight, sampleTerrain } from '../gen/height';
import { riverNear, riversInRect, type RiverSample } from '../gen/river';
import { cliffZonesInRect, straitsInRect } from '../gen/coastSites';
import { basinD, features, GEO_STATS, FIELD, homeSeaD, noiseSeaD, seaField, seasNear, seaSigned, southShoreZ } from '../gen/geo';
import { len2 } from '../../core/math';

const INFO = newInfo();

function arg(argv: string[], k: string, d: number): number {
  const i = argv.indexOf('--' + k);
  return i >= 0 ? Number(argv[i + 1]) : d;
}

/** Deterministic pseudo-random sequence (bench points). */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function map(argv: string[]): void {
  const size = arg(argv, 'size', 120); // chars per side
  const step = arg(argv, 'step', 1000); // m per char
  const cx = arg(argv, 'cx', 0);
  const cz = arg(argv, 'cz', 4000);
  const rows: string[] = [];
  let sea = 0;
  let n = 0;
  for (let j = 0; j < size; j++) {
    let row = '';
    const az = cz + (j - size / 2 + 0.5) * step;
    for (let i = 0; i < size; i++) {
      const ax = cx + (i - size / 2 + 0.5) * step;
      const h = sampleTerrain(ax, az, INFO);
      let ch = '.';
      if (Math.abs(ax) < 420 && Math.abs(az) < 420) ch = '#';
      else if (INFO.coast < 0) {
        ch = h < -60 ? '~' : '-';
        sea++;
      } else if (h > 600) ch = '^';
      else if (h > 250) ch = 'n';
      else if (INFO.coast < 400) ch = ',';
      if (Math.abs(ax) < step / 2 && Math.abs(az) < step / 2) ch = '@';
      row += ch;
      n++;
    }
    rows.push(row);
  }
  console.log(`map centre (${cx}, ${cz}) step ${step} m, north = up (−z)  ~ deep sea  - shallow sea  , coast land  . land  n hills  ^ mountains  # city  @ origin`);
  console.log(rows.join('\n'));
  console.log(`sea fraction ${(sea / n * 100).toFixed(1)} %`);
}

function bench(argv: string[]): void {
  const N = arg(argv, 'n', 200000);
  const areas: [string, number, number, number][] = [
    ['home (±6 km)', 0, 2000, 6000],
    ['ring 10–20 km', 0, 0, 20000],
    ['far 40 km', 40000, -30000, 15000],
  ];
  for (const [name, cx, cz, r] of areas) {
    const rnd = lcg(1234);
    const xs = new Float64Array(N);
    const zs = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      xs[i] = cx + (rnd() * 2 - 1) * r;
      zs[i] = cz + (rnd() * 2 - 1) * r;
    }
    // warm
    for (let i = 0; i < 5000; i++) sampleTerrain(xs[i], zs[i], INFO);
    // coherent (tile-like) sampling: runs of 33 neighbours 2·2^L m apart
    const t0 = performance.now();
    let acc = 0;
    for (let i = 0; i < N; i++) acc += sampleTerrain(xs[i], zs[i], INFO);
    const us = ((performance.now() - t0) * 1000) / N;
    console.log(`${name.padEnd(16)} random  ${us.toFixed(3)} µs/sample  (checksum ${acc.toFixed(1)})`);
  }
}

function tiles(argv: string[]): void {
  const reps = arg(argv, 'reps', 2);
  const seed = CONFIG.game.seed;
  const specs: [number, number, number][] = [];
  // a spread of tiles over levels 0..5 around home and far away
  for (const [ax, az] of [[3000, -2000], [6000, 900], [-5000, -4000], [12000, -9000], [2000, 12000], [30000, 25000], [-40000, 8000]]) {
    for (let L = 0; L <= 5; L++) {
      const size = CONFIG.terrain.tileCells * (2 << L);
      for (let k = 0; k < (L <= 1 ? 4 : 2); k++) specs.push([L, Math.floor(ax / size) + k, Math.floor(az / size)]);
    }
  }
  for (const s of specs.slice(0, 6)) buildTile(s[0], s[1], s[2], seed); // warm
  let ms = 0;
  let n = 0;
  for (let r = 0; r < reps; r++) {
    for (const s of specs) {
      const t0 = performance.now();
      buildTile(s[0], s[1], s[2], seed);
      ms += performance.now() - t0;
      n++;
    }
  }
  console.log(`tiles: ${n} builds, ${(ms / n).toFixed(2)} ms/tile avg`);
}

function check(argv: string[]): void {
  const seed = CONFIG.game.seed;
  // 1) analytic sea-field gradient vs central differences
  const rnd = lcg(99);
  let worst = 0;
  for (let k = 0; k < 4000; k++) {
    const ax = (rnd() * 2 - 1) * 60000;
    const az = (rnd() * 2 - 1) * 60000;
    if (ax * ax + az * az < 9500 * 9500) continue;
    seaField(ax, az, seed);
    const gx = FIELD.gx;
    const gz = FIELD.gz;
    const e = 0.5;
    const nx = (seaField(ax + e, az, seed) - seaField(ax - e, az, seed)) / (2 * e);
    const nz = (seaField(ax, az + e, seed) - seaField(ax, az - e, seed)) / (2 * e);
    const err = len2(gx - nx, gz - nz) / Math.max(1e-7, len2(nx, nz));
    if (err > worst) worst = err;
  }
  console.log(`seaField gradient: worst relative error ${worst.toExponential(2)}`);
  // 2) continuity of c and h along long lines (4 m steps)
  const lines = arg(argv, 'lines', 10);
  const L = arg(argv, 'len', 80000);
  const step = 4;
  const r2 = lcg(7);
  let maxDc = 0;
  let maxDh = 0;
  const dcs: number[] = [];
  let at = '';
  let atH = '';
  for (let l = 0; l < lines; l++) {
    const a = r2() * Math.PI * 2;
    const x0 = (r2() * 2 - 1) * 30000;
    const z0 = (r2() * 2 - 1) * 30000;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    const C = (x: number, z: number) => seaSigned(x, z, seed).c;
    const Hh = (x: number, z: number) => sampleTerrain(x, z, INFO);
    let pc = C(x0, z0);
    let ph = Hh(x0, z0);
    for (let s = step; s < L; s += step) {
      const x = x0 + dx * s;
      const z = z0 + dz * s;
      const c = C(x, z);
      const h = Hh(x, z);
      const dc = Math.abs(c - pc);
      const dh = Math.abs(h - ph);
      dcs.push(dc / step);
      if (dc > maxDc) {
        maxDc = dc;
        at = `(${x.toFixed(0)}, ${z.toFixed(0)}) c ${pc.toFixed(1)} → ${c.toFixed(1)}`;
      }
      if (dh > maxDh) {
        maxDh = dh;
        atH = `(${x.toFixed(0)}, ${z.toFixed(0)}) h ${ph.toFixed(1)} → ${h.toFixed(1)} c ${c.toFixed(0)}`;
      }
      pc = c;
      ph = h;
    }
  }
  dcs.sort((a, b) => a - b);
  const pct = (q: number) => dcs[Math.min(dcs.length - 1, Math.floor(dcs.length * q))].toFixed(2);
  console.log(`|∇c| p50 ${pct(0.5)} · p99 ${pct(0.99)} · p99.9 ${pct(0.999)} · p99.99 ${pct(0.9999)} · max ${dcs[dcs.length - 1].toFixed(2)}`);
  console.log(`continuity over ${lines} × ${L / 1000} km: max |Δc| ${maxDc.toFixed(2)} m per ${step} m at ${at}`);
  console.log(`                              max |Δh| ${maxDh.toFixed(2)} m per ${step} m at ${atH}`);
}

function probe(argv: string[]): void {
  const seed = CONFIG.game.seed;
  const x0 = arg(argv, 'x', 0);
  const z0 = arg(argv, 'z', 0);
  const dx = arg(argv, 'dx', 4);
  const dz = arg(argv, 'dz', 0);
  const n = arg(argv, 'n', 12);
  for (let k = -n; k <= n; k++) {
    const x = x0 + dx * k;
    const z = z0 + dz * k;
    const S = seaSigned(x, z, seed);
    const c = S.c;
    const cH = S.cHome;
    const cN = S.cNoise;
    const f = seaField(x, z, seed);
    const g = len2(FIELD.gx, FIELD.gz);
    const h = sampleTerrain(x, z, INFO);
    console.log(`(${x.toFixed(0)}, ${z.toFixed(0)}) c ${c.toFixed(1)} cHome ${cH.toFixed(1)} cNoise ${cN.toFixed(1)} f ${f.toFixed(5)} |g| ${g.toExponential(3)} h ${h.toFixed(2)} mtn ${INFO.mtn.toFixed(3)} cliff ${INFO.cliff.toFixed(2)}`);
  }
}

function micro(argv: string[]): void {
  const seed = CONFIG.game.seed;
  const N = arg(argv, 'n', 300000);
  for (const [name, cx, cz, r] of [['home', 0, 2000, 6000], ['ring', 0, 0, 20000], ['far', 40000, -30000, 15000]] as [string, number, number, number][]) {
    const rnd = lcg(1234);
    const xs = new Float64Array(N);
    const zs = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      xs[i] = cx + (rnd() * 2 - 1) * r;
      zs[i] = cz + (rnd() * 2 - 1) * r;
    }
    let acc = 0;
    for (let i = 0; i < 20000; i++) acc += seaSigned(xs[i], zs[i], seed).c;
    let t0 = performance.now();
    for (let i = 0; i < N; i++) acc += seaSigned(xs[i], zs[i], seed).c;
    const a = ((performance.now() - t0) * 1000) / N;
    t0 = performance.now();
    for (let i = 0; i < N; i++) acc += basinD(xs[i], zs[i], seed);
    const b = ((performance.now() - t0) * 1000) / N;
    t0 = performance.now();
    for (let i = 0; i < N; i++) acc += seaField(xs[i], zs[i], seed);
    const c = ((performance.now() - t0) * 1000) / N;
    t0 = performance.now();
    for (let i = 0; i < N; i++) acc += homeSeaD(xs[i], zs[i], seed);
    const d = ((performance.now() - t0) * 1000) / N;
    t0 = performance.now();
    for (let i = 0; i < N; i++) acc += rawHeight(xs[i], zs[i], INFO, seed);
    const e = ((performance.now() - t0) * 1000) / N;
    t0 = performance.now();
    for (let i = 0; i < N; i++) acc += sampleTerrain(xs[i], zs[i], INFO, seed);
    const f2 = ((performance.now() - t0) * 1000) / N;
    console.log(`${name.padEnd(5)} rawHeight ${e.toFixed(3)} · sampleTerrain ${f2.toFixed(3)}`);
    console.log(`${name.padEnd(5)} seaSigned ${a.toFixed(3)} µs · basinD ${b.toFixed(3)} · homeSeaD ${d.toFixed(3)} · seaField ${c.toFixed(3)}  (${acc > 0 ? '+' : '-'})`);
  }
}

function prof(argv: string[]): void {
  const seed = CONFIG.game.seed;
  const N = 400000;
  const rnd = lcg(4321);
  const xs = new Float64Array(N);
  const zs = new Float64Array(N);
  const cx = arg(argv, 'cx', 0), cz = arg(argv, 'cz', 0), r = arg(argv, 'r', 20000);
  for (let i = 0; i < N; ) {
    const cell = 2 << Math.floor(rnd() * 6);
    const size = 32 * cell;
    const x0 = Math.floor((cx + (rnd() * 2 - 1) * r) / size) * size;
    const z0 = Math.floor((cz + (rnd() * 2 - 1) * r) / size) * size;
    for (let jz = 0; jz <= 32 && i < N; jz++) for (let ix = 0; ix <= 32 && i < N; ix++, i++) { xs[i] = x0 + ix * cell; zs[i] = z0 + jz * cell; }
  }
  let acc = 0;
  for (let k = 0; k < 6; k++) for (let i = 0; i < N; i++) acc += sampleTerrain(xs[i], zs[i], INFO, seed);
  console.log('done', acc > 0);
}

function iso(argv: string[]): void {
  const seed = CONFIG.game.seed;
  const N = 1000000;
  const xs = new Float64Array(N);
  const zs = new Float64Array(N);
  const rnd = lcg(5);
  for (let i = 0; i < N; i++) { xs[i] = 40000 + (rnd() * 2 - 1) * 15000; zs[i] = -30000 + (rnd() * 2 - 1) * 15000; }
  let acc = 0;
  for (let rep = 0; rep < 3; rep++) {
    let t0 = performance.now();
    for (let i = 0; i < N; i++) acc += basinD(xs[i], zs[i], seed);
    const a = ((performance.now() - t0) * 1000) / N;
    t0 = performance.now();
    const G = CONFIG.terrain.geo;
    for (let i = 0; i < N; i++) acc += G.homeSouth.rx + G.keepSouth.x0 * xs[i];
    const b2 = ((performance.now() - t0) * 1000) / N;
    t0 = performance.now();
    for (let i = 0; i < N; i++) acc += Math.sqrt(xs[i] * xs[i] + zs[i] * zs[i]);
    const c = ((performance.now() - t0) * 1000) / N;
    console.log(`basinD ${a.toFixed(4)} µs · 2 config reads ${b2.toFixed(4)} µs · sqrt ${c.toFixed(4)} µs  ${acc > 0}`);
  }
}

function rivers(argv: string[]): void {
  const seed = CONFIG.game.seed;
  for (const [x, z] of [[0, 0], [8000, -8000], [20000, -5000], [-15000, -20000], [30000, 20000]]) {
    const t0 = performance.now();
    const r = riverNear(x, z, 12000, seed);
    const ms = performance.now() - t0;
    if (!r) { console.log(`(${x}, ${z}) no river within 12 km (${ms.toFixed(0)} ms)`); continue; }
    const I = r.info;
    const h = sampleTerrain(r.x, r.z, INFO);
    const box: RiverSample[] = riversInRect(r.x - 500, r.z - 500, r.x + 500, r.z + 500, seed);
    console.log(`(${x}, ${z}) river at (${r.x.toFixed(0)}, ${r.z.toFixed(0)}) ${(r.dist / 1000).toFixed(1)} km · w ${I.halfWidth.toFixed(0)} m · level ${I.level.toFixed(1)} · ground ${h.toFixed(1)} · weight ${I.weight.toFixed(2)} · flow (${I.flowX.toFixed(2)}, ${I.flowZ.toFixed(2)}) · ${box.length} centreline samples in 1 km² · ${ms.toFixed(0)} ms`);
  }
}

function sites(argv: string[]): void {
  const seed = CONFIG.game.seed;
  const list = argv.includes('--wide') ? [[0, 0, 45000]] : [[2000, 17000, 8000], [-12000, -14000, 8000], [25000, -25000, 10000]];
  for (const [x, z, r] of list as [number, number, number][]) {
    let t0 = performance.now();
    const cz = cliffZonesInRect(x - r, z - r, x + r, z + r, seed);
    const t1 = performance.now() - t0;
    t0 = performance.now();
    const st = straitsInRect(x - r, z - r, x + r, z + r, seed);
    const t2 = performance.now() - t0;
    const hmax = cz.reduce((m, q) => Math.max(m, q.height), 0);
    console.log(`(${x}, ${z}) ±${r / 1000} km: ${cz.length} cliff zones (max lip ${hmax.toFixed(0)} m, ${t1.toFixed(0)} ms) · narrows: ${st.map((q) => q.kind + ' ' + Math.round(q.width) + ' m @(' + Math.round(q.x) + ',' + Math.round(q.z) + ')').join(', ') || 'none'} (${t2.toFixed(0)} ms)`);
  }
}

function places(argv: string[]): void {
  const seed = CONFIG.game.seed;
  const x = arg(argv, 'x', 0);
  const z = arg(argv, 'z', 0);
  const t0 = performance.now();
  const list = seasNear(x, z, 60000, 8, seed);
  const ms = performance.now() - t0;
  console.log(`seasNear(${x}, ${z}) ${ms.toFixed(1)} ms`);
  for (const s of list) {
    console.log(`  ${s.id.padEnd(9)} ${s.name.padEnd(22)} size ${(s.size / 1000).toFixed(1)} km  centre (${s.cx.toFixed(0)}, ${s.cz.toFixed(0)})  shore (${s.shoreX.toFixed(0)}, ${s.shoreZ.toFixed(0)}) yaw ${(s.shoreYaw * 57.3).toFixed(0)}°  dist ${(s.dist / 1000).toFixed(1)} km`);
  }
  const t1 = performance.now();
  seasNear(x + 100, z + 100, 60000, 8, seed);
  console.log(`cached: ${(performance.now() - t1).toFixed(2)} ms`);
}

/** B01: the city's south shore between the pier and the lighthouse (waterline z, depth profile, features). */
function lakecity(argv: string[]): void {
  const seed = CONFIG.game.seed;
  const F = features(seed);
  console.log(`pierX ${F.pierX.toFixed(1)} lighthouseX ${F.lighthouseX.toFixed(1)} lighthouseZ ${F.lighthouseZ.toFixed(1)} coveX ${F.coveX}`);
  const x0 = arg(argv, 'x0', 1500);
  const x1 = arg(argv, 'x1', 4600);
  const step = arg(argv, 'step', 50);
  for (let x = x0; x <= x1; x += step) {
    // waterline: first z (from 0 southward) where the ground drops below 0
    let zw = NaN;
    for (let z = -200; z < 2000; z += 2) {
      if (sampleTerrain(x, z, INFO) < 0) {
        zw = z;
        break;
      }
    }
    const prof: string[] = [];
    for (const dz of [-150, -80, -40, -15, 0, 30, 80, 150, 250, 400]) prof.push(sampleTerrain(x, zw + dz, INFO).toFixed(1));
    console.log(`x ${x}  shoreZ ${southShoreZ(x, seed).toFixed(0)}  water@ ${zw}  h[-150,-80,-40,-15,0,30,80,150,250,400] ${prof.join(' ')}`);
  }
}

export async function main(argv: string[]): Promise<void> {
  const seed = arg(argv, 'seed', CONFIG.game.seed);
  CONFIG.game.seed = seed;
  const mode = argv[0] ?? 'all';
  if (mode === 'map' || mode === 'all') map(argv);
  if (mode === 'bench' || mode === 'all') bench(argv);
  if (mode === 'tile' || mode === 'all') tiles(argv);
  if (mode === 'check' || mode === 'all') check(argv);
  if (mode === 'places') places(argv);
  if (mode === 'probe') probe(argv);
  if (mode === 'micro') micro(argv);
  if (mode === 'prof') prof(argv);
  if (mode === 'rivers') rivers(argv);
  if (mode === 'sites') sites(argv);
  if (mode === 'iso') iso(argv);
  if (mode === 'lakecity') lakecity(argv);
}
