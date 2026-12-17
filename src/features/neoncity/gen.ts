import { CONFIG } from '../../config';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { CARVE_MARGIN, fetchCorridors } from '../../terrain/gen/carve';
import { corridorsInRect, type CorridorQuery } from '../../highway/net/corridors';
import type { CorridorSegment } from '../../core/genTypes';
import { newBiomeMix, sampleBiome, siteOf } from '../../terrain/gen/field';
import { hash2 } from '../../terrain/gen/noise';
import { districtSite, DISTRICT_CELL, neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { NEON_DISTRICT_RGB } from '../../terrain/neon/kit';
import { METRO_RINGS, METRO_Y, metroLatticeSite, metroRadius } from '../../terrain/neoncity/lattice';

/**
 * B27 · Neon metropolis generator: PURE (no three.js, no DOM, no game state), ABSOLUTE coordinates, deterministic
 * from the seed. Main thread (it asks W02 which biome a site picked).
 *
 *  - Sites: every W02 site of ring 4 (and ring-3 outliers) whose biome is B27 and whose centre really is B27 carries one
 *    metropolis on its centre, radius 6–10 km (src/terrain/neoncity/lattice.ts; the def flattens the floor there).
 *  - Districts: B23's colour districts (2.5 km Voronoi, five colours). Each district cell has its own street grid
 *    (rotation, block 120–220 m, street 24–34 m) anchored on its site; blocks never straddle a district border, so the
 *    borders read as wide avenues.
 *  - Towers: 1–4 per block; height h = 150 + 1050·(1 − d/R)^1.6 ± 20 %; kinds by height (needle, slab, ziggurat,
 *    twisted, ring). Blocks clear the plaza (600 m), the power plant, the expressways and R01 highway corridors.
 *  - Expressways: two rings (levels 0 / 1) and four diameters (levels 1 / 2) resampled every ~50 m; diameters ramp
 *    down to the plains at their ends. Lanes: 2 + 2 per way (right-hand traffic).
 */

export const CELL = 1000;
export const PLAZA_R = 300;
/** Deck spacing (m) of the resampled expressway centrelines (= deck piece length, D03 chain pieces later). */
export const WAY_STEP = 50;
/** Deck width / thickness (m). */
export const DECK_W = 20;
export const DECK_T = 2.4;
/** Lane offsets from the centreline (m, + = right of the polyline direction: forward traffic). */
export const LANES: readonly number[] = [2.4, 6.2, -2.4, -6.2];
/** Deck top heights (m above the city floor) per level. */
export const LEVEL_Y: readonly number[] = [30, 55, 80];
/** Ramp length at the open ends of the diameters (m). */
export const RAMP_L = 500;

export const K_NEEDLE = 0;
export const K_SLAB = 1;
export const K_ZIG = 2;
export const K_TWIST = 3;
export const K_RING = 4;
export const KIND_NAMES = ['needle', 'slab', 'ziggurat', 'twisted', 'ring'] as const;

export interface Way {
  /** Index in metro.ways (= DataTexture row). */
  idx: number;
  level: number;
  /** 'ring' (closed, centre + r) or 'line' (through the centre at `angle`, ±half). */
  type: 'ring' | 'line';
  r: number;
  angle: number;
  half: number;
  closed: boolean;
  /** Resampled centreline: x, y (deck top, ABSOLUTE m), z per point. */
  pts: Float64Array;
  n: number;
  /** Spacing (m) and total length (m, closed: incl. the closing piece). */
  step: number;
  len: number;
}

export interface Metro {
  key: string;
  k: number;
  i: number;
  j: number;
  /** ABSOLUTE centre and radius (m). */
  ax: number;
  az: number;
  R: number;
  /** Floor height (m). */
  y: number;
  seed: number;
  /** Rotation of the expressway star (rad). */
  rot: number;
  /** Power plant (reactor tower) ABSOLUTE centre, radius, height. */
  plantX: number;
  plantZ: number;
  plantR: number;
  plantH: number;
  ways: Way[];
}

const B27 = (() => {
  try {
    return biomeIndexOf('neoncity');
  } catch {
    return -1;
  }
})();
const MIX = newBiomeMix();
const SITE = { x: 0, z: 0, biome: 0 };
const LAT = { x: 0, z: 0 };

const memo = new Map<string, Metro | null>();
let memoSeed = NaN;
let memoForce = '\u0000';
let latticeChecked = false;
/** Set when W02's site formula no longer matches the def's lattice (the city floor would not be flat). */
export let latticeMismatch = false;

function checkMemo(seed: number): void {
  const f = CONFIG.terrain.rings.force;
  if (seed !== memoSeed || f !== memoForce) {
    memo.clear();
    memoSeed = seed;
    memoForce = f;
  }
}

function forcedHere(): boolean {
  return CONFIG.terrain.rings.force === 'neoncity' || CONFIG.terrain.rings.force === 'B27';
}

/** The metropolis on ring k's site (i, j), or null (memoized). */
export function metroAt(k: number, i: number, j: number, seed = CONFIG.game.seed): Metro | null {
  checkMemo(seed);
  const key = `${k}_${i}_${j}`;
  const got = memo.get(key);
  if (got !== undefined) return got;
  let out: Metro | null = null;
  if (B27 >= 0) {
    const forced = forcedHere();
    siteOf(k, i, j, seed, SITE);
    if (!latticeChecked) {
      latticeChecked = true;
      metroLatticeSite(k, i, j, seed, LAT);
      if (Math.abs(LAT.x - SITE.x) > 1 || Math.abs(LAT.z - SITE.z) > 1) latticeMismatch = true;
    }
    if (forced ? k === 4 : SITE.biome === B27) {
      const m = sampleBiome(SITE.x, SITE.z, seed, MIX);
      if (forced || (m.a === B27 && m.t < 0.35)) out = buildMetro(k, i, j, SITE.x, SITE.z, seed);
    }
  }
  memo.set(key, out);
  return out;
}

/** Every metropolis whose centre is within maxDist of an ABSOLUTE point (nearest first). */
export function metrosNear(ax: number, az: number, maxDist: number, seed = CONFIG.game.seed): Metro[] {
  const out: Metro[] = [];
  for (const k of METRO_RINGS) {
    const C = CONFIG.terrain.rings.cell[k];
    const i0 = Math.floor((ax - maxDist) / C) - 1;
    const i1 = Math.floor((ax + maxDist) / C) + 1;
    const j0 = Math.floor((az - maxDist) / C) - 1;
    const j1 = Math.floor((az + maxDist) / C) + 1;
    if ((i1 - i0 + 1) * (j1 - j0 + 1) > 4096) continue;
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        // cheap pre-check on the lattice point before W02's site + biome pick
        metroLatticeSite(k, i, j, seed, LAT);
        const dx = LAT.x - ax;
        const dz = LAT.z - az;
        if (dx * dx + dz * dz > maxDist * maxDist) continue;
        const m = metroAt(k, i, j, seed);
        if (m) out.push(m);
      }
    }
  }
  out.sort((a, b) => (a.ax - ax) ** 2 + (a.az - az) ** 2 - ((b.ax - ax) ** 2 + (b.az - az) ** 2));
  return out;
}

/** The nearest metropolis (search radius in km, default: far enough for any point inside ring 4). */
export function nearestMetro(ax: number, az: number, maxKm = 1800, seed = CONFIG.game.seed): Metro | null {
  // grow the search: most calls are made inside or near a city
  const max = maxKm * 1000;
  for (const r0 of [30000, 200000, 600000, max]) {
    const r = Math.min(r0, max);
    const l = metrosNear(ax, az, r, seed);
    if (l.length) return l[0];
    if (r >= max) break;
  }
  return null;
}

/** The metropolis that contains an ABSOLUTE point (within R + margin), else null. Cheap after the first call. */
export function metroContaining(ax: number, az: number, margin = 0, seed = CONFIG.game.seed): Metro | null {
  const l = metrosNear(ax, az, 12000 + margin, seed);
  for (const m of l) {
    const d = Math.sqrt((m.ax - ax) ** 2 + (m.az - az) ** 2);
    if (d <= m.R + margin) return m;
  }
  return null;
}

// ─────────────────────────────── the metropolis ───────────────────────────────

function buildMetro(k: number, i: number, j: number, ax: number, az: number, seed: number): Metro {
  const R = metroRadius(k, i, j, seed);
  const s = Math.floor(hash2(seed, i, j, 27000 + k) * 0x7fffffff);
  const rot = hash2(seed, i, j, 27001 + k) * Math.PI * 0.5;
  // the reactor stands at the plaza's rim, between two diameters
  const pa = rot + Math.PI / 8;
  const plantD = PLAZA_R + 230;
  const m: Metro = {
    key: `${k}_${i}_${j}`,
    k,
    i,
    j,
    ax,
    az,
    R,
    y: METRO_Y,
    seed: s,
    rot,
    plantX: ax + Math.sin(pa) * plantD,
    plantZ: az + Math.cos(pa) * plantD,
    plantR: 70,
    plantH: 420,
    ways: [],
  };
  const y0 = METRO_Y;
  addRing(m, 0.28 * R, 0, y0);
  addRing(m, 0.62 * R, 1, y0);
  for (let q = 0; q < 4; q++) addLine(m, rot + (q * Math.PI) / 4, R + 1500, q % 2 === 0 ? 2 : 1, y0);
  return m;
}

function addRing(m: Metro, r: number, level: number, y0: number): void {
  const n = Math.max(24, Math.round((2 * Math.PI * r) / WAY_STEP));
  const pts = new Float64Array(n * 3);
  const y = y0 + LEVEL_Y[level];
  for (let q = 0; q < n; q++) {
    const a = (q / n) * Math.PI * 2;
    pts[q * 3] = m.ax + Math.sin(a) * r;
    pts[q * 3 + 1] = y;
    pts[q * 3 + 2] = m.az + Math.cos(a) * r;
  }
  const step = (2 * Math.PI * r) / n;
  m.ways.push({ idx: m.ways.length, level, type: 'ring', r, angle: 0, half: 0, closed: true, pts, n, step, len: step * n });
}

function addLine(m: Metro, angle: number, half: number, level: number, y0: number): void {
  const n = Math.max(2, Math.round((2 * half) / WAY_STEP) + 1);
  const pts = new Float64Array(n * 3);
  const dx = Math.sin(angle);
  const dz = Math.cos(angle);
  const step = (2 * half) / (n - 1);
  const top = y0 + LEVEL_Y[level];
  for (let q = 0; q < n; q++) {
    const s = -half + q * step;
    pts[q * 3] = m.ax + dx * s;
    pts[q * 3 + 2] = m.az + dz * s;
    // ramps down to the plains over the last RAMP_L m (smooth at both ends of the ramp)
    const toEnd = half - Math.abs(s);
    const t = Math.min(1, Math.max(0, toEnd / RAMP_L));
    const e = t * t * (3 - 2 * t);
    pts[q * 3 + 1] = y0 + 0.3 + (top - y0 - 0.3) * e;
  }
  m.ways.push({ idx: m.ways.length, level, type: 'line', r: 0, angle, half, closed: false, pts, n, step, len: step * (n - 1) });
}

/** Distance (m) from an ABSOLUTE point to the nearest expressway centreline of a metropolis. */
export function wayDistance(m: Metro, x: number, z: number): number {
  const dx = x - m.ax;
  const dz = z - m.az;
  const dc = Math.sqrt(dx * dx + dz * dz);
  let best = 1e9;
  for (const w of m.ways) {
    let d: number;
    if (w.type === 'ring') d = Math.abs(dc - w.r);
    else {
      const ux = Math.sin(w.angle);
      const uz = Math.cos(w.angle);
      const along = dx * ux + dz * uz;
      const perp = Math.abs(-dx * uz + dz * ux);
      d = Math.abs(along) <= w.half ? perp : Math.sqrt(perp * perp + (Math.abs(along) - w.half) ** 2);
    }
    if (d < best) best = d;
  }
  return best;
}

// ─────────────────────────────── towers per 1 km cell ───────────────────────────────

/** One 1 km cell of towers (SoA, ABSOLUTE). Lot id = tower index. */
export interface TowerCell {
  /** Cell indices (floor(x / CELL), floor(z / CELL)) and numeric key. */
  cx: number;
  cz: number;
  key: number;
  metro: Metro;
  n: number;
  x: Float64Array;
  z: Float64Array;
  /** Footprint (m, local X / Z of the tower before yaw), height (m), yaw (rad). */
  w: Float32Array;
  d: Float32Array;
  h: Float32Array;
  yaw: Float32Array;
  kind: Uint8Array;
  district: Uint8Array;
  /** sRGB 0..1 district colour. */
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
  /** 0..1 per tower. */
  seed: Float32Array;
  /** Kind parameter: twist (rad over the height), ring tilt, … */
  param: Float32Array;
  /** Window pattern 0..4. */
  pattern: Uint8Array;
  /** Tallest tower (m) and the ground (m) under the cell. */
  maxH: number;
  y: number;
}

export function cellKey(cx: number, cz: number): number {
  return (cx + 1048576) * 2097152 + (cz + 1048576);
}

const DQ = newNeonDistrict();
const DS = { x: 0, z: 0 };
const TMP_MAX = 2048;
const T_X = new Float64Array(TMP_MAX);
const T_Z = new Float64Array(TMP_MAX);
const T_W = new Float32Array(TMP_MAX);
const T_D = new Float32Array(TMP_MAX);
const T_H = new Float32Array(TMP_MAX);
const T_Y = new Float32Array(TMP_MAX);
const T_K = new Uint8Array(TMP_MAX);
const T_DI = new Uint8Array(TMP_MAX);
const T_S = new Float32Array(TMP_MAX);
const T_P = new Float32Array(TMP_MAX);
const T_PT = new Uint8Array(TMP_MAX);

/** Street grid of a district cell (i, j): rotation (rad), block (m), street (m). */
export function districtGrid(di: number, dj: number, seed: number, out: { rot: number; block: number; street: number }): { rot: number; block: number; street: number } {
  out.rot = hash2(seed, di, dj, 27100) * Math.PI * 0.5;
  out.block = 120 + 100 * hash2(seed, di, dj, 27101);
  out.street = 24 + 10 * hash2(seed, di, dj, 27102);
  return out;
}
const GRID = { rot: 0, block: 0, street: 0 };

/**
 * Generate the towers of 1 km cell (cx, cz) of a metropolis (null when the cell holds none). `groundY` = the city
 * floor (METRO_Y unless the def changed). Deterministic: the same towers for the same seed, whatever the order.
 * `q` (ASK-T5-mxr4ft9z, main-thread callers): `{ cachedOnly: true }` = highway corridors from cached routes only
 * (never a 15–150 ms cold route here); `q.misses > 0` afterwards = PROVISIONAL (a superset of the exact towers:
 * the missing highways would have cleared some lots); `q.missKeys` lists the unrouted edges.
 */
export function genCell(m: Metro, cx: number, cz: number, seed = CONFIG.game.seed, q?: CorridorQuery): TowerCell | null {
  const x0 = cx * CELL;
  const z0 = cz * CELL;
  const x1 = x0 + CELL;
  const z1 = z0 + CELL;
  // quick reject: the cell is beyond the city (+ the outermost blocks)
  const ccx = Math.max(x0, Math.min(m.ax, x1));
  const ccz = Math.max(z0, Math.min(m.az, z1));
  if (q) {
    q.misses = 0;
    if (q.missKeys) q.missKeys.length = 0;
  }
  if ((ccx - m.ax) ** 2 + (ccz - m.az) ** 2 > (m.R + 200) ** 2) return null;
  const corr = q ? corridorsQ(x0 - 60, z0 - 60, x1 + 60, z1 + 60, q) : fetchCorridors(x0 - 60, z0 - 60, x1 + 60, z1 + 60);
  let n = 0;
  const di0 = Math.floor(x0 / DISTRICT_CELL) - 1;
  const di1 = Math.floor(x1 / DISTRICT_CELL) + 1;
  const dj0 = Math.floor(z0 / DISTRICT_CELL) - 1;
  const dj1 = Math.floor(z1 / DISTRICT_CELL) + 1;
  for (let di = di0; di <= di1; di++) {
    for (let dj = dj0; dj <= dj1; dj++) {
      districtSite(di, dj, DS, seed);
      const sx = DS.x;
      const sz = DS.z;
      districtGrid(di, dj, seed, GRID);
      const P = GRID.block + GRID.street;
      const B = GRID.block;
      const c = Math.cos(GRID.rot);
      const s = Math.sin(GRID.rot);
      // the cell's corners in the grid frame (u along (c, s), v along (−s, c))
      let umin = Infinity;
      let umax = -Infinity;
      let vmin = Infinity;
      let vmax = -Infinity;
      for (let q = 0; q < 4; q++) {
        const px = (q & 1 ? x1 : x0) - sx;
        const pz = (q & 2 ? z1 : z0) - sz;
        const u = px * c + pz * s;
        const v = -px * s + pz * c;
        if (u < umin) umin = u;
        if (u > umax) umax = u;
        if (v < vmin) vmin = v;
        if (v > vmax) vmax = v;
      }
      const bu0 = Math.floor(umin / P);
      const bu1 = Math.floor(umax / P);
      const bv0 = Math.floor(vmin / P);
      const bv1 = Math.floor(vmax / P);
      for (let bu = bu0; bu <= bu1; bu++) {
        for (let bv = bv0; bv <= bv1; bv++) {
          const uc = (bu + 0.5) * P;
          const vc = (bv + 0.5) * P;
          const bx = sx + uc * c - vc * s;
          const bz = sz + uc * s + vc * c;
          if (bx < x0 || bx >= x1 || bz < z0 || bz >= z1) continue;
          const hd = B * 0.71;
          const dxm = bx - m.ax;
          const dzm = bz - m.az;
          const dc = Math.sqrt(dxm * dxm + dzm * dzm);
          if (dc > m.R || dc < PLAZA_R + hd + 40) continue;
          // the district must own the whole block (borders = avenues)
          const dq = neonDistrictAt(bx, bz, DQ, seed);
          if (dq.i !== di || dq.j !== dj || dq.edge < hd + 14) continue;
          // clear of the plant, the expressways and the highways
          if ((bx - m.plantX) ** 2 + (bz - m.plantZ) ** 2 < (m.plantR + hd + 60) ** 2) continue;
          if (wayDistance(m, bx, bz) < hd + DECK_W * 0.5 + 10) continue;
          if (corr.length && nearCorridor(corr, bx, bz, hd + 18)) continue;
          // the edge thins out: empty lots (dark glass plazas) grow toward the rim
          const fr = dc / m.R;
          const hb = hash2(seed, bu * 7 + di * 131, bv * 13 + dj * 71, 27110);
          if (hb < Math.max(0, (fr - 0.55) * 0.9)) continue;
          n = layBlock(m, seed, bu, bv, di, dj, bx, bz, B, GRID.rot, dc, dq.index, n);
          if (n >= TMP_MAX - 4) break;
        }
      }
    }
  }
  if (n === 0) return null;
  const cell: TowerCell = {
    cx,
    cz,
    key: cellKey(cx, cz),
    metro: m,
    n,
    x: T_X.slice(0, n),
    z: T_Z.slice(0, n),
    w: T_W.slice(0, n),
    d: T_D.slice(0, n),
    h: T_H.slice(0, n),
    yaw: T_Y.slice(0, n),
    kind: T_K.slice(0, n),
    district: T_DI.slice(0, n),
    r: new Float32Array(n),
    g: new Float32Array(n),
    b: new Float32Array(n),
    seed: T_S.slice(0, n),
    param: T_P.slice(0, n),
    pattern: T_PT.slice(0, n),
    maxH: 0,
    y: m.y,
  };
  for (let q = 0; q < n; q++) {
    const di = cell.district[q];
    cell.r[q] = NEON_DISTRICT_RGB[di * 3];
    cell.g[q] = NEON_DISTRICT_RGB[di * 3 + 1];
    cell.b[q] = NEON_DISTRICT_RGB[di * 3 + 2];
    if (cell.h[q] > cell.maxH) cell.maxH = cell.h[q];
  }
  return cell;
}

/** `fetchCorridors` (same carve margin, same safety) with a caller's CorridorQuery (ASK-T5-mxr4ft9z). */
function corridorsQ(minX: number, minZ: number, maxX: number, maxZ: number, q: CorridorQuery): CorridorSegment[] {
  try {
    const r = corridorsInRect(minX - CARVE_MARGIN, minZ - CARVE_MARGIN, maxX + CARVE_MARGIN, maxZ + CARVE_MARGIN, q);
    return Array.isArray(r) ? r : [];
  } catch {
    q.misses = 1; // unknown: provisional (the exact path reports the error)
    return [];
  }
}

function nearCorridor(corr: ReturnType<typeof fetchCorridors>, x: number, z: number, pad: number): boolean {
  for (const g of corr) {
    const dx = g.bx - g.ax;
    const dz = g.bz - g.az;
    const l2 = dx * dx + dz * dz;
    let t = l2 > 1e-9 ? ((x - g.ax) * dx + (z - g.az) * dz) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = g.ax + dx * t - x;
    const qz = g.az + dz * t - z;
    if (Math.sqrt(qx * qx + qz * qz) - g.halfWidth < pad) return true;
  }
  return false;
}

/** Height of a tower at distance dc from the centre (spec curve, before noise). */
export function towerHeight(R: number, dc: number): number {
  const f = Math.max(0, 1 - dc / R);
  return 150 + 1050 * Math.pow(f, 1.6);
}

/** Lots of one block → towers (writes the scratch arrays from index n, returns the new count). */
function layBlock(m: Metro, seed: number, bu: number, bv: number, di: number, dj: number, bx: number, bz: number, B: number, rot: number, dc: number, district: number, n: number): number {
  const hs = (salt: number) => hash2(seed, bu * 7 + di * 131 + salt * 3, bv * 13 + dj * 71, 27200 + salt);
  const fr = dc / m.R;
  // lots: 1 (a block-filling giant), 2 halves, 3 (a half + 2 quarters) or 4 quarters; downtown keeps them big
  const r0 = hs(0);
  let lots: number;
  if (fr < 0.35) lots = r0 < 0.45 ? 1 : r0 < 0.8 ? 2 : 4;
  else if (fr < 0.7) lots = r0 < 0.25 ? 1 : r0 < 0.6 ? 2 : r0 < 0.8 ? 3 : 4;
  else lots = r0 < 0.3 ? 2 : r0 < 0.6 ? 3 : 4;
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  const flip = hs(1) < 0.5;
  const base = towerHeight(m.R, dc);
  for (let l = 0; l < lots; l++) {
    // lot rectangle in block coordinates (u, v ∈ [−B/2, B/2])
    let lu0 = -B / 2;
    let lu1 = B / 2;
    let lv0 = -B / 2;
    let lv1 = B / 2;
    if (lots === 2) {
      if (l === 0) lu1 = 0;
      else lu0 = 0;
    } else if (lots === 3) {
      if (l === 0) lu1 = 0;
      else {
        lu0 = 0;
        if (l === 1) lv1 = 0;
        else lv0 = 0;
      }
    } else if (lots === 4) {
      if (l & 1) lu0 = 0;
      else lu1 = 0;
      if (l & 2) lv0 = 0;
      else lv1 = 0;
    }
    if (flip) {
      const a0 = lu0;
      const a1 = lu1;
      lu0 = lv0;
      lu1 = lv1;
      lv0 = a0;
      lv1 = a1;
    }
    const gap = 9;
    const lw = lu1 - lu0 - gap;
    const ld = lv1 - lv0 - gap;
    if (lw < 20 || ld < 20) continue;
    const hl = (k: number) => hs(10 + l * 5 + k);
    const lu = (lu0 + lu1) * 0.5;
    const lv = (lv0 + lv1) * 0.5;
    const x = bx + lu * c - lv * s;
    const z = bz + lu * s + lv * c;
    // height ± 20 %, smaller lots a bit lower
    let h = base * (0.8 + 0.4 * hl(0)) * (lots >= 3 ? 0.86 : 1);
    // a few landmark spikes downtown
    if (fr < 0.3 && hl(1) < 0.06) h *= 1.18;
    h = Math.min(1250, h);
    // kind by height
    const kr = hl(2);
    let kind: number;
    if (h > 700) kind = kr < 0.42 ? K_NEEDLE : kr < 0.66 ? K_TWIST : kr < 0.88 ? K_RING : K_SLAB;
    else if (h > 350) kind = kr < 0.36 ? K_SLAB : kr < 0.56 ? K_TWIST : kr < 0.74 ? K_NEEDLE : kr < 0.86 ? K_ZIG : K_RING;
    else kind = kr < 0.5 ? K_SLAB : kr < 0.84 ? K_ZIG : kr < 0.94 ? K_NEEDLE : K_RING;
    let w = lw * (0.72 + 0.22 * hl(3));
    let d = ld * (0.72 + 0.22 * hl(4));
    // three's yaw θ maps local +X to (cos θ, −sin θ): −rot lines the footprint up with the grid's u axis
    let yaw = -rot;
    if (kind === K_NEEDLE || kind === K_TWIST || kind === K_RING) {
      // round / square footprints (fit the lot), slenderness ≥ 6
      const f = Math.min(w, d, h / 6);
      w = f;
      d = f;
      if (kind === K_TWIST) yaw = -rot + hl(5) * Math.PI * 0.5;
    } else if (kind === K_ZIG) {
      // ziggurats are squat: keep them under 2.4 × their width
      h = Math.min(h, Math.max(w, d) * 2.4);
    }
    if (h < 60) continue;
    T_X[n] = x;
    T_Z[n] = z;
    T_W[n] = w;
    T_D[n] = d;
    T_H[n] = h;
    T_Y[n] = yaw;
    T_K[n] = kind;
    T_DI[n] = district;
    T_S[n] = hl(6);
    // kind parameter: twist 70–200° over the height; ring tilt 8–22°; slab setback variant
    T_P[n] = kind === K_TWIST ? (1.2 + 2.3 * hl(7)) * (hl(8) < 0.5 ? -1 : 1) : kind === K_RING ? 0.14 + 0.24 * hl(7) : hl(7);
    // window patterns: equalizer bars are the signature (40 %)
    const pr = hl(9);
    T_PT[n] = pr < 0.4 ? 0 : pr < 0.55 ? 1 : pr < 0.7 ? 2 : pr < 0.82 ? 3 : 4;
    n++;
  }
  return n;
}

// ─────────────────────────────── queries ───────────────────────────────

/** The point on a way at arc length s (ABSOLUTE): writes out.x/y/z + the unit direction dx/dz. */
export function wayPoint(w: Way, s: number, out: { x: number; y: number; z: number; dx: number; dz: number }): typeof out {
  let ss = s;
  if (w.closed) ss = ((ss % w.len) + w.len) % w.len;
  else ss = Math.max(0, Math.min(w.len - 1e-6, ss));
  const f = ss / w.step;
  let i0 = Math.floor(f);
  const t = f - i0;
  let i1 = i0 + 1;
  if (w.closed) {
    i0 %= w.n;
    i1 %= w.n;
  } else if (i1 >= w.n) {
    i1 = w.n - 1;
    i0 = w.n - 2;
  }
  const p = w.pts;
  const ax = p[i0 * 3];
  const ay = p[i0 * 3 + 1];
  const az = p[i0 * 3 + 2];
  const bx = p[i1 * 3];
  const by = p[i1 * 3 + 1];
  const bz = p[i1 * 3 + 2];
  out.x = ax + (bx - ax) * t;
  out.y = ay + (by - ay) * t;
  out.z = az + (bz - az) * t;
  const dx = bx - ax;
  const dz = bz - az;
  const l = Math.sqrt(dx * dx + dz * dz) || 1;
  out.dx = dx / l;
  out.dz = dz / l;
  return out;
}

/** Nearest point on any way of a metropolis to an ABSOLUTE point: way index + arc length, distance (m). */
export function nearestWayPoint(m: Metro, x: number, z: number, out: { way: number; s: number; d: number }): typeof out {
  out.way = -1;
  out.d = 1e12;
  out.s = 0;
  for (const w of m.ways) {
    const p = w.pts;
    const segs = w.closed ? w.n : w.n - 1;
    for (let q = 0; q < segs; q++) {
      const a = q;
      const b = (q + 1) % w.n;
      const ax = p[a * 3];
      const az = p[a * 3 + 2];
      const dx = p[b * 3] - ax;
      const dz = p[b * 3 + 2] - az;
      const l2 = dx * dx + dz * dz;
      let t = l2 > 1e-9 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = ax + dx * t - x;
      const qz = az + dz * t - z;
      const d = qx * qx + qz * qz;
      if (d < out.d) {
        out.d = d;
        out.way = w.idx;
        out.s = (q + t) * w.step;
      }
    }
  }
  out.d = Math.sqrt(out.d);
  return out;
}

/** The colour district grid rotation at an ABSOLUTE point (for teleports facing down a street). */
export function streetYawAt(x: number, z: number, seed = CONFIG.game.seed): number {
  const dq = neonDistrictAt(x, z, DQ, seed);
  return districtGrid(dq.i, dq.j, seed, GRID).rot;
}

// ─────────────────────────────── B27-b: skyline summary (far impostor) ───────────────────────────────

/** The tallest towers of every cell of a metropolis, packed (ABSOLUTE): what the far skyline draws beyond 8 km. */
export interface Skyline {
  metroKey: string;
  n: number;
  x: Float64Array;
  z: Float64Array;
  w: Float32Array;
  d: Float32Array;
  h: Float32Array;
  yaw: Float32Array;
  kind: Uint8Array;
  /** sRGB district colour. */
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
  seed: Float32Array;
  pattern: Uint8Array;
  /** Source cell key + tower index (destroyed towers of the live city are skipped). */
  cellKey: Float64Array;
  q: Uint16Array;
}

/** Every cell index pair of a metropolis (cell centres within R + 900 m). */
export function metroCells(m: Metro): number[] {
  const out: number[] = [];
  const i0 = Math.floor((m.ax - m.R - 300) / CELL);
  const i1 = Math.floor((m.ax + m.R + 300) / CELL);
  const j0 = Math.floor((m.az - m.R - 300) / CELL);
  const j1 = Math.floor((m.az + m.R + 300) / CELL);
  for (let i = i0; i <= i1; i++) {
    for (let j = j0; j <= j1; j++) {
      const cx = (i + 0.5) * CELL;
      const cz = (j + 0.5) * CELL;
      if ((cx - m.ax) ** 2 + (cz - m.az) ** 2 > (m.R + 900) ** 2) continue;
      out.push(i, j);
    }
  }
  return out;
}

/** An empty skyline with room for `cap` towers. */
export function newSkyline(metroKey: string, cap: number): Skyline {
  return {
    metroKey, n: 0,
    x: new Float64Array(cap), z: new Float64Array(cap), w: new Float32Array(cap), d: new Float32Array(cap),
    h: new Float32Array(cap), yaw: new Float32Array(cap), kind: new Uint8Array(cap), r: new Float32Array(cap),
    g: new Float32Array(cap), b: new Float32Array(cap), seed: new Float32Array(cap), pattern: new Uint8Array(cap),
    cellKey: new Float64Array(cap), q: new Uint16Array(cap),
  };
}

const TOP_IDX = new Int32Array(64);
/** Append the `perCell` tallest towers of a cell to a skyline (growing it as needed: returns the skyline to keep). */
export function addToSkyline(sk: Skyline, cell: TowerCell, perCell: number): Skyline {
  const N = Math.min(perCell, cell.n, TOP_IDX.length);
  // partial selection of the N tallest
  let k = 0;
  for (let q = 0; q < cell.n; q++) {
    const h = cell.h[q];
    if (k < N) {
      let p = k++;
      while (p > 0 && cell.h[TOP_IDX[p - 1]] < h) {
        TOP_IDX[p] = TOP_IDX[p - 1];
        p--;
      }
      TOP_IDX[p] = q;
    } else if (h > cell.h[TOP_IDX[N - 1]]) {
      let p = N - 1;
      while (p > 0 && cell.h[TOP_IDX[p - 1]] < h) {
        TOP_IDX[p] = TOP_IDX[p - 1];
        p--;
      }
      TOP_IDX[p] = q;
    }
  }
  let out = sk;
  if (out.n + k > out.x.length) {
    const g = newSkyline(sk.metroKey, Math.max(out.n + k, out.x.length * 2, 256));
    g.n = out.n;
    for (const f of ['x', 'z', 'w', 'd', 'h', 'yaw', 'kind', 'r', 'g', 'b', 'seed', 'pattern', 'cellKey', 'q'] as const) (g[f] as Float32Array).set(out[f] as Float32Array);
    out = g;
  }
  for (let t = 0; t < k; t++) {
    const q = TOP_IDX[t];
    const s = out.n++;
    out.x[s] = cell.x[q];
    out.z[s] = cell.z[q];
    out.w[s] = cell.w[q];
    out.d[s] = cell.d[q];
    out.h[s] = cell.h[q];
    out.yaw[s] = cell.yaw[q];
    out.kind[s] = cell.kind[q];
    out.r[s] = cell.r[q];
    out.g[s] = cell.g[q];
    out.b[s] = cell.b[q];
    out.seed[s] = cell.seed[q];
    out.pattern[s] = cell.pattern[q];
    out.cellKey[s] = cell.key;
    out.q[s] = q;
  }
  return out;
}

/** Transferable buffers of a cell / skyline (worker → main). */
export function cellBuffers(c: TowerCell | Skyline): ArrayBuffer[] {
  const o = c as unknown as Record<string, unknown>;
  const out: ArrayBuffer[] = [];
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (ArrayBuffer.isView(v) && v.buffer instanceof ArrayBuffer && !out.includes(v.buffer)) out.push(v.buffer);
  }
  return out;
}
