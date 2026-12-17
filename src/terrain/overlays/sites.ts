/**
 * W06 Slice B · overlay sites (PURE, ABSOLUTE metres; main thread: they read `sampleTerrain`, never call them from
 * inside the height function). Stone arches span the red desert's canyons: one candidate per 3 km cell walks onto the
 * nearest canyon centreline (Newton steps on the canyon zero-line field of relief.ts) and keeps it when the desert
 * dominates there and the canyon is really cut (≥ 250 m deep). Sizes are seeded from the cell.
 */
import { CONFIG } from '../../config';
import { biomeIndexOf } from '../biomes/registry';
import { newBiomeMix, sampleBiome } from '../gen/field';
import { newInfo, sampleTerrain } from '../gen/height';
import { hash2, noiseFor } from '../gen/noise';
import { CANYON_SCALE, canyonSigned } from '../gen/relief';

export interface ArchSite {
  /** Stable id 'i_j' of its 3 km cell. */
  id: string;
  key: number;
  /** ABSOLUTE centre on the canyon floor. */
  ax: number;
  az: number;
  /** Unit vector ACROSS the canyon (leg A at −span/2, leg B at +span/2). */
  ux: number;
  uz: number;
  /** Opening between the legs (m, 200–600), crown height of the opening above the floor (m), beam thickness at the
   *  crown (m), beam width along the canyon (m). */
  span: number;
  rise: number;
  thick: number;
  width: number;
  floorY: number;
  /** Ground under leg A / B (m). */
  hA: number;
  hB: number;
  /** Canyon depth there (m). */
  depth: number;
  seed: number;
}

export const ARCH_CELL = 3000;
const INFO = newInfo();
const MIX = newBiomeMix();
const cache = new Map<number, ArchSite | null>();
let cacheSeed = NaN;
let desertIdx = -2;

const cellKey = (i: number, j: number) => (i + 1048576) * 2097152 + (j + 1048576);

/** Walk from (x, z) onto the nearest zero-line of the canyon field; null when it doesn't converge. */
function onCentreline(x: number, z: number, seed: number): { x: number; z: number; gx: number; gz: number } | null {
  const n = noiseFor(seed);
  const C = { s: 0, gx: 0, gz: 0 };
  for (let k = 0; k < 10; k++) {
    canyonSigned(n, x, z, CANYON_SCALE, C);
    const gl = Math.sqrt(C.gx * C.gx + C.gz * C.gz);
    if (gl < 1e-6) return null;
    const s = C.s;
    if (Math.abs(s) < 4) return { x, z, gx: C.gx / gl, gz: C.gz / gl };
    // never jump more than 600 m at once (the field is warped)
    const step = Math.max(-600, Math.min(600, s));
    x -= (C.gx / gl) * step;
    z -= (C.gz / gl) * step;
  }
  canyonSigned(n, x, z, CANYON_SCALE, C);
  if (Math.abs(C.s) > 20) return null;
  const gl = Math.sqrt(C.gx * C.gx + C.gz * C.gz) || 1;
  return { x, z, gx: C.gx / gl, gz: C.gz / gl };
}

/** The arch of a 3 km cell (cached; null = none). */
export function archAtCell(i: number, j: number, seed = CONFIG.game.seed): ArchSite | null {
  if (cacheSeed !== seed || cache.size > 6000) {
    cache.clear();
    cacheSeed = seed;
  }
  const key = cellKey(i, j);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let res: ArchSite | null = null;
  if (desertIdx === -2) desertIdx = biomeIndexOf('desert');
  if (desertIdx >= 0 && hash2(seed, i, j, 6101) < 0.62) {
    const sx = (i + 0.25 + 0.5 * hash2(seed, i, j, 6102)) * ARCH_CELL;
    const sz = (j + 0.25 + 0.5 * hash2(seed, i, j, 6103)) * ARCH_CELL;
    const p = onCentreline(sx, sz, seed);
    if (p && Math.floor(p.x / ARCH_CELL) === i && Math.floor(p.z / ARCH_CELL) === j) {
      const m = sampleBiome(p.x, p.z, seed, MIX);
      if (m.a === desertIdx && m.t + m.u < 0.12) {
        // across = the field gradient; floor and the walls on both sides
        const ux = p.gx;
        const uz = p.gz;
        const floorY = sampleTerrain(p.x, p.z, INFO, seed);
        let wallA = -1e9;
        let wallB = -1e9;
        for (let d = 150; d <= 900; d += 150) {
          wallA = Math.max(wallA, sampleTerrain(p.x - ux * d, p.z - uz * d, INFO, seed));
          wallB = Math.max(wallB, sampleTerrain(p.x + ux * d, p.z + uz * d, INFO, seed));
        }
        const depth = Math.min(wallA, wallB) - floorY;
        if (depth > 250 && floorY > 2) {
          // the opening: as wide as the floor allows, 200–600 m
          let half = 100;
          for (let d = 40; d <= 320; d += 20) {
            const a = sampleTerrain(p.x - ux * d, p.z - uz * d, INFO, seed) - floorY;
            const b = sampleTerrain(p.x + ux * d, p.z + uz * d, INFO, seed) - floorY;
            if (a > 25 || b > 25) break;
            half = d;
          }
          const span = Math.max(200, Math.min(600, half * 2 * (0.95 + 0.25 * hash2(seed, i, j, 6104))));
          const rise = Math.min(depth * 0.78, span * (0.5 + 0.35 * hash2(seed, i, j, 6105)));
          if (rise > 110) {
            const hA = sampleTerrain(p.x - ux * span * 0.5, p.z - uz * span * 0.5, INFO, seed);
            const hB = sampleTerrain(p.x + ux * span * 0.5, p.z + uz * span * 0.5, INFO, seed);
            res = {
              id: `${i}_${j}`,
              key,
              ax: p.x,
              az: p.z,
              ux,
              uz,
              span,
              rise,
              thick: span * (0.075 + 0.05 * hash2(seed, i, j, 6106)),
              width: span * (0.09 + 0.06 * hash2(seed, i, j, 6107)),
              floorY,
              hA,
              hB,
              depth,
              seed: Math.floor(hash2(seed, i, j, 6108) * 1e9),
            };
          }
        }
      }
    }
  }
  cache.set(key, res);
  return res;
}

// ─────────────────────────────── B05 · Arch Gauntlets ───────────────────────────────

/**
 * B05 · an Arch Gauntlet: 3–5 natural arches in one canyon reach, 380–650 m apart along the floor (one candidate per
 * 9 km cell, 80 %; the reach must be a real canyon ≥ 350 m deep in the desert). Its arches are ordinary ArchSites
 * (ids `g<i>_<j>_<k>`, smaller openings: 150–420 m) that Overlays draws, collides and breaks like the others.
 */
export interface Gauntlet {
  id: string;
  i: number;
  j: number;
  arches: ArchSite[];
  /** ABSOLUTE start of the reach (before the first arch, on the floor) and the heading along it (unit). */
  sx: number;
  sz: number;
  dx: number;
  dz: number;
  /** Length of the reach (m) from the start to past the last arch. */
  length: number;
}

export const GAUNTLET_CELL = 9000;
const gCache = new Map<number, Gauntlet | null>();
let gSeed = NaN;

/** An arch at a centreline point (gx, gz = unit across the canyon), or null when the canyon there can't hold one. */
function archAt(px: number, pz: number, ux: number, uz: number, seed: number, id: string, key: number, rnd: (k: number) => number, spanMin: number, spanMax: number, minDepth: number, minRise: number): ArchSite | null {
  const floorY = sampleTerrain(px, pz, INFO, seed);
  let wallA = -1e9;
  let wallB = -1e9;
  for (let d = 150; d <= 900; d += 150) {
    wallA = Math.max(wallA, sampleTerrain(px - ux * d, pz - uz * d, INFO, seed));
    wallB = Math.max(wallB, sampleTerrain(px + ux * d, pz + uz * d, INFO, seed));
  }
  const depth = Math.min(wallA, wallB) - floorY;
  if (!(depth > minDepth && floorY > 2)) return null;
  let half = 80;
  for (let d = 40; d <= 320; d += 20) {
    const a = sampleTerrain(px - ux * d, pz - uz * d, INFO, seed) - floorY;
    const b = sampleTerrain(px + ux * d, pz + uz * d, INFO, seed) - floorY;
    if (a > 25 || b > 25) break;
    half = d;
  }
  const span = Math.max(spanMin, Math.min(spanMax, half * 2 * (0.95 + 0.25 * rnd(4))));
  const rise = Math.min(depth * 0.7, span * (0.5 + 0.35 * rnd(5)));
  if (rise < minRise) return null;
  return {
    id,
    key,
    ax: px,
    az: pz,
    ux,
    uz,
    span,
    rise,
    thick: span * (0.075 + 0.05 * rnd(6)),
    width: span * (0.09 + 0.06 * rnd(7)),
    floorY,
    hA: sampleTerrain(px - ux * span * 0.5, pz - uz * span * 0.5, INFO, seed),
    hB: sampleTerrain(px + ux * span * 0.5, pz + uz * span * 0.5, INFO, seed),
    depth,
    seed: Math.floor(rnd(8) * 1e9),
  };
}

/** The gauntlet of a 9 km cell (cached; null = none). Main thread (~2–6 ms cold: ≈ 250 terrain samples). */
export function gauntletAtCell(i: number, j: number, seed = CONFIG.game.seed): Gauntlet | null {
  if (gSeed !== seed || gCache.size > 3000) {
    gCache.clear();
    gSeed = seed;
  }
  const ck = cellKey(i, j);
  const hit = gCache.get(ck);
  if (hit !== undefined) return hit;
  let res: Gauntlet | null = null;
  if (desertIdx === -2) desertIdx = biomeIndexOf('desert');
  if (desertIdx >= 0 && hash2(seed, i, j, 6301) < 0.8) {
    const p = onCentreline((i + 0.3 + 0.4 * hash2(seed, i, j, 6302)) * GAUNTLET_CELL, (j + 0.3 + 0.4 * hash2(seed, i, j, 6303)) * GAUNTLET_CELL, seed);
    if (p && Math.floor(p.x / GAUNTLET_CELL) === i && Math.floor(p.z / GAUNTLET_CELL) === j) {
      const m = sampleBiome(p.x, p.z, seed, MIX);
      if (m.a === desertIdx && m.t + m.u < 0.12) {
        const want = 3 + Math.floor(hash2(seed, i, j, 6304) * 2.999);
        // walk back half the reach so the chain is centred on the candidate, then forward placing arches
        let dx = -p.gz;
        let dz = p.gx;
        if (hash2(seed, i, j, 6305) < 0.5) {
          dx = -dx;
          dz = -dz;
        }
        const back = canyonWalk(p.x, p.z, -dx, -dz, want * 260, 80, seed);
        const sx = back.x;
        const sz = back.z;
        const sdx = -back.dx;
        const sdz = -back.dz;
        const arches: ArchSite[] = [];
        let x = sx;
        let z = sz;
        let hx = sdx;
        let hz = sdz;
        let walked = 0;
        for (let k = 0; k < want + 3 && arches.length < want; k++) {
          const step = 380 + 270 * hash2(seed, i, j, 6310 + k);
          const w = canyonWalk(x, z, hx, hz, step, 80, seed);
          x = w.x;
          z = w.z;
          hx = w.dx;
          hz = w.dz;
          walked += step;
          const q = onCentreline(x, z, seed);
          if (!q) continue;
          const n = arches.length;
          const key = 35184372088832 + ck * 8 + n;
          const rnd = (s: number) => hash2(seed, i * 8 + n, j, 6320 + s);
          const a = archAt(q.x, q.z, q.gx, q.gz, seed, `g${i}_${j}_${n}`, key, rnd, 150, 420, 300, 70);
          if (!a) continue;
          // keep clear of the 3 km cell's own arch (they'd overlap)
          const own = archAtCell(Math.floor(a.ax / ARCH_CELL), Math.floor(a.az / ARCH_CELL), seed);
          if (own && (own.ax - a.ax) ** 2 + (own.az - a.az) ** 2 < 420 * 420) continue;
          arches.push(a);
        }
        if (arches.length >= 3) res = { id: `${i}_${j}`, i, j, arches, sx, sz, dx: sdx, dz: sdz, length: walked + 300 };
      }
    }
  }
  gCache.set(ck, res);
  return res;
}

/** The cached gauntlet of a cell: undefined = not computed yet. */
export function gauntletCached(i: number, j: number, seed = CONFIG.game.seed): Gauntlet | null | undefined {
  return gSeed === seed ? gCache.get(cellKey(i, j)) : undefined;
}

/** Gauntlets whose first arch lies within `r` m of an ABSOLUTE point (nearest first; computes missing cells unless
 *  `cachedOnly`). */
export function gauntletsNear(ax: number, az: number, r: number, out: Gauntlet[] = [], seed = CONFIG.game.seed, cachedOnly = false): Gauntlet[] {
  out.length = 0;
  for (let j = Math.floor((az - r) / GAUNTLET_CELL); j <= Math.floor((az + r) / GAUNTLET_CELL); j++) {
    for (let i = Math.floor((ax - r) / GAUNTLET_CELL); i <= Math.floor((ax + r) / GAUNTLET_CELL); i++) {
      const g = cachedOnly ? gauntletCached(i, j, seed) : gauntletAtCell(i, j, seed);
      if (g && (g.arches[0].ax - ax) ** 2 + (g.arches[0].az - az) ** 2 <= r * r) out.push(g);
    }
  }
  const d2 = (g: Gauntlet) => (g.arches[0].ax - ax) ** 2 + (g.arches[0].az - az) ** 2;
  out.sort((p, q) => d2(p) - d2(q));
  return out;
}

/** The cached arch of a cell: undefined = not computed yet, null = none. */
export function archCached(i: number, j: number, seed = CONFIG.game.seed): ArchSite | null | undefined {
  if (cacheSeed !== seed) return undefined;
  return cache.get(cellKey(i, j));
}

/** Arches whose centre lies within `r` m of an ABSOLUTE point (nearest first). */
export function archesNear(ax: number, az: number, r: number, out: ArchSite[] = [], seed = CONFIG.game.seed): ArchSite[] {
  out.length = 0;
  const i0 = Math.floor((ax - r) / ARCH_CELL);
  const i1 = Math.floor((ax + r) / ARCH_CELL);
  const j0 = Math.floor((az - r) / ARCH_CELL);
  const j1 = Math.floor((az + r) / ARCH_CELL);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const a = archAtCell(i, j, seed);
      if (!a) continue;
      const dx = a.ax - ax;
      const dz = a.az - az;
      if (dx * dx + dz * dz <= r * r) out.push(a);
    }
  }
  out.sort((p, q) => (p.ax - ax) ** 2 + (p.az - az) ** 2 - ((q.ax - ax) ** 2 + (q.az - az) ** 2));
  return out;
}

/** Arch by id ('i_j', or a gauntlet arch 'g<i>_<j>_<k>'), or null. */
export function archById(id: string, seed = CONFIG.game.seed): ArchSite | null {
  const g = /^g(-?\d+)_(-?\d+)_(\d+)$/.exec(id);
  if (g) return gauntletAtCell(Number(g[1]), Number(g[2]), seed)?.arches[Number(g[3])] ?? null;
  const m = /^(-?\d+)_(-?\d+)$/.exec(id);
  return m ? archAtCell(Number(m[1]), Number(m[2]), seed) : null;
}

/**
 * Walk `dist` m along the canyon centreline from an ABSOLUTE point (direction hint dx, dz), re-projecting onto the
 * zero-line every `step` m. Returns the end point and the direction of travel there (unit).
 */
export function canyonWalk(ax: number, az: number, dx: number, dz: number, dist: number, step = 80, seed = CONFIG.game.seed): { x: number; z: number; dx: number; dz: number } {
  let x = ax;
  let z = az;
  let l = Math.sqrt(dx * dx + dz * dz) || 1;
  dx /= l;
  dz /= l;
  for (let w = 0; w < dist; w += step) {
    const p = onCentreline(x + dx * step, z + dz * step, seed);
    if (!p) {
      x += dx * step;
      z += dz * step;
      continue;
    }
    // tangent = perpendicular to the gradient, same sense as before
    let tx = -p.gz;
    let tz = p.gx;
    if (tx * dx + tz * dz < 0) {
      tx = -tx;
      tz = -tz;
    }
    x = p.x;
    z = p.z;
    l = Math.sqrt(tx * tx + tz * tz) || 1;
    dx = tx / l;
    dz = tz / l;
  }
  return { x, z, dx, dz };
}

// ─────────────────────────────── overhangs ───────────────────────────────

export interface LedgeSite {
  id: string;
  /** ABSOLUTE root point on the canyon rim (the ledge's top at `topY`). */
  ax: number;
  az: number;
  /** Unit direction OUT over the canyon (toward its centreline). */
  ox: number;
  oz: number;
  /** Reach over the drop (m, 40–120), back into the rim (m), width along the rim (m), root thickness (m). */
  len: number;
  back: number;
  width: number;
  thick: number;
  topY: number;
  /** Drop below the tip (m). */
  drop: number;
  seed: number;
}

export const LEDGE_CELL = 2000;
const ledgeCache = new Map<number, LedgeSite | null>();
let ledgeSeed = NaN;

/** The overhang of a 2 km cell (cached; null = none): a rock ledge jutting from a desert canyon rim. */
export function ledgeAtCell(i: number, j: number, seed = CONFIG.game.seed): LedgeSite | null {
  if (ledgeSeed !== seed || ledgeCache.size > 8000) {
    ledgeCache.clear();
    ledgeSeed = seed;
  }
  const key = cellKey(i, j);
  const hit = ledgeCache.get(key);
  if (hit !== undefined) return hit;
  let res: LedgeSite | null = null;
  if (desertIdx === -2) desertIdx = biomeIndexOf('desert');
  if (desertIdx >= 0 && hash2(seed, i, j, 6501) < 0.55) {
    const p = onCentreline((i + 0.2 + 0.6 * hash2(seed, i, j, 6502)) * LEDGE_CELL, (j + 0.2 + 0.6 * hash2(seed, i, j, 6503)) * LEDGE_CELL, seed);
    if (p && Math.floor(p.x / LEDGE_CELL) === i && Math.floor(p.z / LEDGE_CELL) === j) {
      const m = sampleBiome(p.x, p.z, seed, MIX);
      if (m.a === desertIdx && m.t + m.u < 0.12) {
        const side = hash2(seed, i, j, 6504) < 0.5 ? -1 : 1;
        const wx = side * p.gx;
        const wz = side * p.gz;
        const floor = sampleTerrain(p.x, p.z, INFO, seed);
        // out to the rim: the wall stops rising after ≥ 200 m of climb
        let prev = floor;
        let rim = -1;
        for (let d = 40; d <= 1400; d += 20) {
          const h = sampleTerrain(p.x + wx * d, p.z + wz * d, INFO, seed);
          if (h - floor > 200 && h - prev < 2.5) {
            rim = d - 20;
            break;
          }
          prev = h;
        }
        if (rim > 0) {
          const rx = p.x + wx * rim;
          const rz = p.z + wz * rim;
          const topY = sampleTerrain(rx, rz, INFO, seed);
          const len = 40 + 80 * hash2(seed, i, j, 6505);
          // what lies under the tip: it must be a real drop
          const below = sampleTerrain(rx - wx * len, rz - wz * len, INFO, seed);
          if (topY - below > 60) {
            res = {
              id: `${i}_${j}`,
              ax: rx,
              az: rz,
              ox: -wx,
              oz: -wz,
              len,
              back: 24,
              width: 30 + 50 * hash2(seed, i, j, 6506),
              thick: 10 + 12 * hash2(seed, i, j, 6507),
              topY: topY + 1.5,
              drop: topY - below,
              seed: Math.floor(hash2(seed, i, j, 6508) * 1e9),
            };
          }
        }
      }
    }
  }
  ledgeCache.set(key, res);
  return res;
}

/** The cached overhang of a cell (undefined = not computed). */
export function ledgeCached(i: number, j: number, seed = CONFIG.game.seed): LedgeSite | null | undefined {
  return ledgeSeed === seed ? ledgeCache.get(cellKey(i, j)) : undefined;
}

/** Forget cached sites (biome force / seed change). */
export function resetArchSites(): void {
  cache.clear();
  ledgeCache.clear();
  gCache.clear();
  desertIdx = -2;
}
