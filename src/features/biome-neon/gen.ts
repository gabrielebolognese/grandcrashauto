import { CONFIG } from '../../config';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { baseHeight, coastDistance, lakeLevelAt } from '../../terrain/gen/height';
import { hash2 } from '../../terrain/gen/noise';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { len2 } from '../../core/math';
import { CELL as AP_CELL, airportCellKnown, airportSiteAtCell } from '../airports/gen';
import { AIRPORT_PREFETCH } from '../structures/warmAirports';

/**
 * B23 · Where the neon kit stands. PURE + deterministic (ABSOLUTE coordinates, seed salts 6200+), memoized per cell.
 *  - The dense lattice (1.5 km cells): each cell holds at most ONE item — a neon pyramid (100–600 m), a neon arch
 *    (300 m span) or a floating ring (200 m, 120–320 m up) — whose footprint stays inside its cell, so nothing
 *    overlaps. Only where the neon biome is dominant, on dry, fairly flat glass (the grid mountains stay bare).
 *  - The landmark lattice (24 km cells): the Neon Grand Pyramid (1.2 km, five colour tiers) + the Sun Gate (4 km
 *    west of it, an arch that frames the retro sun from its viewpoint 1.3 km north) + the Lightwell (4 km east, a
 *    5 km beam). Dense cells within 2.2 km of a landmark stay empty.
 * W04 / W05 may adopt these as giant / landmark rules later; the shape (ABSOLUTE centre, ground, yaw, size) is theirs.
 */

export const NEON_CELL = 1500;
export const NEON_GRAND_CELL = 24000;

export const KIND_PYRAMID = 0;
export const KIND_ARCH = 1;
export const KIND_RING = 2;
export const KIND_GRAND = 3;
export const KIND_GATE = 4;
export const KIND_WELL = 5;
export const KIND_RINGROAD = 6;
export const KIND_NAMES = ['pyramid', 'arch', 'ring', 'grand pyramid', 'sun gate', 'lightwell', 'ring road'] as const;

export interface NeonItem {
  kind: number;
  /** Stable key ('p3_-7', 'G1_-30', 'S1_-30', 'L1_-30'). */
  key: string;
  /** ABSOLUTE centre on the ground (ring: the point under it). */
  ax: number;
  az: number;
  /** Ground height (m). */
  ay: number;
  /** Facing (rad about +Y, THREE convention: 0 = +Z). */
  yaw: number;
  /** Pyramid / grand: height (m). Arch / gate: span (m). Ring: radius (m). Well: beam height (m). */
  size: number;
  /** Pyramid / grand: base half-width (m). Arch / gate: height (m). Ring: centre altitude above the ground (m). */
  size2: number;
  /** Colour district 0..4. */
  district: number;
  seed: number;
}

const SALT = 6200;
const MIX = newBiomeMix();
const DQ = newNeonDistrict();
let neonIdx = -2;
const idx = () => (neonIdx === -2 ? (neonIdx = biomeIndexOf('neon')) : neonIdx);

/** Neon biome dominant at an ABSOLUTE point (forced worlds count). */
export function neonAt(ax: number, az: number, seed = CONFIG.game.seed, maxT = 0.45): boolean {
  const m = sampleBiome(ax, az, seed, MIX);
  return m.a === idx() && m.t < maxT;
}

/** Keep clear of the start city and the airport zone (forced worlds: neon around the city). */
function nearFlatZone(ax: number, az: number, r: number): boolean {
  const W = CONFIG.world as unknown as { cityBounds?: { minX: number; maxX: number; minZ: number; maxZ: number }; airportBounds?: { minX: number; maxX: number; minZ: number; maxZ: number } };
  for (const b of [W.cityBounds, W.airportBounds]) {
    if (!b) continue;
    if (ax > b.minX - r - 800 && ax < b.maxX + r + 800 && az > b.minZ - r - 800 && az < b.maxZ + r + 800) return true;
  }
  return len2(ax, az) < 3000 + r;
}

/** Ground + flatness probe over a footprint: NaN when wet, steep or not neon. */
function settle(ax: number, az: number, hw: number, tol: number, seed: number): number {
  if (!neonAt(ax, az, seed)) return NaN;
  if (nearFlatZone(ax, az, hw)) return NaN;
  if (coastDistance(ax, az, seed) < hw + 150) return NaN;
  const l = lakeLevelAt(ax, az, seed);
  if (l === l) return NaN;
  const h0 = baseHeight(ax, az, seed);
  let lo = h0;
  let hi = h0;
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2 + 0.4;
    const h = baseHeight(ax + Math.cos(a) * hw, az + Math.sin(a) * hw, seed);
    if (h < lo) lo = h;
    if (h > hi) hi = h;
    if (hi - lo > tol) return NaN;
  }
  const lk = lakeLevelAt(ax + hw * 0.7, az, seed);
  if (lk === lk) return NaN;
  return lo;
}

// ─────────────────────────────── landmarks (24 km lattice) ───────────────────────────────

export interface NeonGrand {
  grand: NeonItem;
  gate: NeonItem | null;
  well: NeonItem | null;
  /** The Ring Road: centre 6.5 km south of the grand pyramid; size = radius, ay = deck top height (m). */
  road: NeonItem | null;
}

const grandMemo = new Map<number, NeonGrand | null>();
let memoSeed = NaN;
function checkSeed(seed: number): void {
  if (seed !== memoSeed || grandMemo.size > 4000 || cellMemo.size > 40000) {
    grandMemo.clear();
    cellMemo.clear();
    memoSeed = seed;
  }
}
const gk = (i: number, j: number) => (i + 100000) * 200001 + (j + 100000);

export function neonGrandAt(gi: number, gj: number, seed = CONFIG.game.seed): NeonGrand | null {
  checkSeed(seed);
  const key = gk(gi, gj);
  const got = grandMemo.get(key);
  if (got !== undefined) return got;
  let out: NeonGrand | null = null;
  const C = NEON_GRAND_CELL;
  // a few jittered tries inside the cell (the realm's glass, clear of mountains / lakes)
  for (let t = 0; t < 4 && !out; t++) {
    const ax = (gi + 0.25 + 0.5 * hash2(seed, gi, gj, SALT + 40 + t)) * C;
    const az = (gj + 0.25 + 0.5 * hash2(seed, gi, gj, SALT + 50 + t)) * C;
    const ay = settle(ax, az, 760, 40, seed);
    if (!(ay === ay)) continue;
    const s = Math.floor(hash2(seed, gi, gj, SALT + 60) * 2147483647);
    const grand: NeonItem = { kind: KIND_GRAND, key: `G${gi}_${gj}`, ax, az, ay, yaw: 0, size: 1200, size2: 760, district: neonDistrictAt(ax, az, DQ, seed).index, seed: s };
    // Sun Gate: 4 km west, facing north–south (the viewpoint north of it looks south through it at the retro sun)
    let gate: NeonItem | null = null;
    {
      const gx = ax - 4000;
      const gz = az;
      const gy = settle(gx, gz, 260, 30, seed);
      if (gy === gy) gate = { kind: KIND_GATE, key: `S${gi}_${gj}`, ax: gx, az: gz, ay: gy, yaw: 0, size: 460, size2: 380, district: 0, seed: s + 1 };
    }
    let well: NeonItem | null = null;
    {
      const wx = ax + 4000;
      const wz = az;
      const wy = settle(wx, wz, 60, 40, seed);
      if (wy === wy) well = { kind: KIND_WELL, key: `L${gi}_${gj}`, ax: wx, az: wz, ay: wy, yaw: 0, size: 5000, size2: 0, district: 2, seed: s + 2 };
    }
    // the Ring Road: a 3 km floating ring 55 m above the glass, 6.5 km south (beyond it from the grand's north view)
    let road: NeonItem | null = null;
    {
      const rx = ax;
      const rz = az + 6500;
      const R = 1500;
      let hi = -1e9;
      let ok = neonAt(rx, rz, seed) && !nearFlatZone(rx, rz, R);
      for (let k = 0; k < 16 && ok; k++) {
        const a = (k / 16) * Math.PI * 2;
        const px = rx + Math.sin(a) * R;
        const pz = rz + Math.cos(a) * R;
        if (!neonAt(px, pz, seed, 0.6)) ok = false;
        const lk = lakeLevelAt(px, pz, seed);
        if (lk === lk) ok = false;
        hi = Math.max(hi, baseHeight(px, pz, seed));
      }
      if (ok && hi < 1e8) road = { kind: KIND_RINGROAD, key: `R${gi}_${gj}`, ax: rx, az: rz, ay: hi + 55, yaw: 0, size: R, size2: 26, district: 0, seed: s + 3 };
    }
    out = { grand, gate, well, road };
  }
  grandMemo.set(key, out);
  return out;
}

/** Landmarks whose grand pyramid lies within `pad` of an ABSOLUTE rect. */
export function neonGrandsInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: NeonGrand[], seed = CONFIG.game.seed): NeonGrand[] {
  out.length = 0;
  const C = NEON_GRAND_CELL;
  for (let gi = Math.floor((minX - 5000) / C); gi <= Math.floor((maxX + 5000) / C); gi++) {
    for (let gj = Math.floor((minZ - 5000) / C); gj <= Math.floor((maxZ + 5000) / C); gj++) {
      const g = neonGrandAt(gi, gj, seed);
      if (g) out.push(g);
    }
  }
  return out;
}

/** Pieces of work done by the current `neonScanWarm` call (one at least per call, then the deadline rules). */
let units = 0;

const COLD: number[] = [];
let waitT0 = 0;

/** The cold 9 km airport cells over an ABSOLUTE rect (± 1 cell: pads look at the neighbours) until the deadline. */
function airportsWarm(minX: number, minZ: number, maxX: number, maxZ: number, deadline: number): boolean {
  const i0 = Math.floor(minX / AP_CELL) - 1, i1 = Math.floor(maxX / AP_CELL) + 1;
  const j0 = Math.floor(minZ / AP_CELL) - 1, j1 = Math.floor(maxZ / AP_CELL) + 1;
  // ASK-T1-mxrih38l: the cold cells go to the airport placement worker (one cell placed here = 30–120 ms: the
  // neon.kit frames of T1's Z09-s); the scan stays pending meanwhile. No worker / one silent for 15 s: placed here.
  const pf = AIRPORT_PREFETCH.fn;
  if (pf) {
    COLD.length = 0;
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (!airportCellKnown(i, j)) COLD.push(i, j);
    if (!COLD.length) return true;
    let r: boolean | null;
    try {
      r = pf(COLD);
    } catch {
      r = null;
    }
    if (r === true) {
      waitT0 = 0;
      return true;
    }
    if (r === false) {
      const now = performance.now();
      if (!waitT0) waitT0 = now;
      if (now - waitT0 < 15000) return false;
    }
  }
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) {
      if (airportCellKnown(i, j)) continue;
      if (units > 0 && performance.now() > deadline) return false;
      try {
        airportSiteAtCell(i, j);
      } catch {
        /* the probe reports it */
      }
      units++;
    }
  return true;
}

/**
 * ASK-T1-mxrd92xi · the cold inputs of a kit scan of this ABSOLUTE rect, piece by piece until `deadline`
 * (performance.now ms), one piece at least per call: the landmark cells it reads (its grands ± 5 km and the ±1 cell
 * ring `nearLandmark` reads for its dense cells), each after the airport cells under its probes (`baseHeight` places
 * a cold 9 km airport cell INSIDE the probe: one grand was 0.1–0.2 s in one call), then the airport cells under the
 * dense cells. true = all done: `neonGrandsInRect` / `neonItemsInRect` of the rect only pay their own probes.
 */
export function neonScanWarm(minX: number, minZ: number, maxX: number, maxZ: number, deadline: number, seed = CONFIG.game.seed): boolean {
  checkSeed(seed);
  units = 0;
  const C = NEON_GRAND_CELL;
  // a grand's probes: tries at 0.25–0.75 of its cell, the Sun Gate 4 km west, the well 4 km east, the Ring Road
  // 6.5 km south ± 1.5 km, footprints up to 760 m
  const P = 8500;
  for (let gi = Math.floor(minX / C) - 1; gi <= Math.floor(maxX / C) + 1; gi++) {
    for (let gj = Math.floor(minZ / C) - 1; gj <= Math.floor(maxZ / C) + 1; gj++) {
      if (grandMemo.has(gk(gi, gj))) continue;
      if (!airportsWarm(gi * C - P, gj * C - P, (gi + 1) * C + P, (gj + 1) * C + P, deadline)) return false;
      if (units > 0 && performance.now() > deadline) return false;
      neonGrandAt(gi, gj, seed);
      units++;
    }
  }
  return airportsWarm(minX - 500, minZ - 500, maxX + 500, maxZ + 500, deadline);
}

/** The nearest Grand Pyramid to an ABSOLUTE point (searches ±`cells` landmark cells). */
export function nearestGrand(ax: number, az: number, cells = 3, seed = CONFIG.game.seed): NeonGrand | null {
  const C = NEON_GRAND_CELL;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  let best: NeonGrand | null = null;
  let bd = Infinity;
  for (let i = ci - cells; i <= ci + cells; i++) {
    for (let j = cj - cells; j <= cj + cells; j++) {
      const g = neonGrandAt(i, j, seed);
      if (!g) continue;
      const d = len2(g.grand.ax - ax, g.grand.az - az);
      if (d < bd) {
        bd = d;
        best = g;
      }
    }
  }
  return best;
}

/** Is an ABSOLUTE point within `r` of a landmark (grand / gate / well)? */
function nearLandmark(ax: number, az: number, r: number, seed: number): boolean {
  const C = NEON_GRAND_CELL;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  for (let i = ci - 1; i <= ci + 1; i++) {
    for (let j = cj - 1; j <= cj + 1; j++) {
      const g = neonGrandAt(i, j, seed);
      if (!g) continue;
      if (len2(g.grand.ax - ax, g.grand.az - az) < r + 1400) return true;
      if (g.gate && len2(g.gate.ax - ax, g.gate.az - az) < r + 1500) return true;
      if (g.well && len2(g.well.ax - ax, g.well.az - az) < r + 300) return true;
    }
  }
  return false;
}

// ─────────────────────────────── the dense lattice (1.5 km) ───────────────────────────────

const cellMemo = new Map<number, NeonItem | null>();
const ck = (i: number, j: number) => (i + 1000000) * 2000001 + (j + 1000000);

/** The item of dense cell (i, j), memoized. `budget`: false = only memoized results (no new evaluation). */
export function neonCellAt(i: number, j: number, seed = CONFIG.game.seed, evaluate = true): NeonItem | null | undefined {
  checkSeed(seed);
  const key = ck(i, j);
  const got = cellMemo.get(key);
  if (got !== undefined || !evaluate) return got;
  let out: NeonItem | null = null;
  const C = NEON_CELL;
  const u = hash2(seed, i, j, SALT);
  const kind = u < 0.4 ? KIND_PYRAMID : u < 0.52 ? KIND_ARCH : u < 0.72 ? KIND_RING : -1;
  if (kind >= 0) {
    const s = Math.floor(hash2(seed, i, j, SALT + 1) * 2147483647);
    const r1 = hash2(seed, i, j, SALT + 2);
    let size = 0;
    let size2 = 0;
    let foot = 0;
    if (kind === KIND_PYRAMID) {
      size = 100 + 500 * r1 * r1 * r1; // mostly 100–250 m, now and then a 600 m giant
      size2 = size * 0.74;
      foot = size2 * 1.42;
    } else if (kind === KIND_ARCH) {
      size = 240 + 140 * r1; // span
      size2 = size * (0.55 + 0.25 * hash2(seed, i, j, SALT + 3));
      foot = size * 0.55;
    } else {
      size = 70 + 60 * r1; // ring radius (≈ 200 m across)
      size2 = size + 120 + 200 * hash2(seed, i, j, SALT + 3); // centre altitude
      foot = size;
    }
    const m = Math.min(foot + 60, C * 0.5 - 10);
    const ax = (i * C) + m + (C - 2 * m) * hash2(seed, i, j, SALT + 4);
    const az = (j * C) + m + (C - 2 * m) * hash2(seed, i, j, SALT + 5);
    const tol = kind === KIND_PYRAMID ? 18 + size * 0.04 : kind === KIND_ARCH ? 25 : 400;
    const ay = nearLandmark(ax, az, foot, seed) ? NaN : settle(ax, az, kind === KIND_RING ? 40 : Math.min(foot, 420), tol, seed);
    if (ay === ay) {
      out = {
        kind, key: `${kind === KIND_PYRAMID ? 'p' : kind === KIND_ARCH ? 'a' : 'r'}${i}_${j}`, ax, az, ay,
        yaw: hash2(seed, i, j, SALT + 6) * Math.PI * 2, size, size2,
        district: neonDistrictAt(ax, az, DQ, seed).index, seed: s,
      };
    }
  }
  cellMemo.set(key, out);
  return out;
}

/**
 * Every dense item whose cell intersects the ABSOLUTE rect, nearest cells first is NOT guaranteed. At most `maxNew`
 * cells are evaluated for the first time per call, and none more once `deadline` (performance.now ms) passed (one at
 * least): the rest next call. Returns true when the rect was complete.
 */
export function neonItemsInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: NeonItem[], maxNew = 1e9, seed = CONFIG.game.seed, deadline = Infinity): boolean {
  out.length = 0;
  const C = NEON_CELL;
  let fresh = 0;
  let complete = true;
  for (let i = Math.floor(minX / C); i <= Math.floor(maxX / C); i++) {
    for (let j = Math.floor(minZ / C); j <= Math.floor(maxZ / C); j++) {
      let it = neonCellAt(i, j, seed, false);
      if (it === undefined) {
        // ASK-T1-mxrd92xi: also a time budget (performance.now ms): far-ring probes cost 10× the near ones
        if (fresh >= maxNew || (fresh > 0 && deadline !== Infinity && performance.now() > deadline)) {
          complete = false;
          continue;
        }
        fresh++;
        it = neonCellAt(i, j, seed, true);
      }
      if (it) out.push(it);
    }
  }
  return complete;
}

/** The nearest dense item of a kind (or any kind: −1) to an ABSOLUTE point within `cells` cells (memo + evaluation). */
export function nearestItem(kind: number, ax: number, az: number, cells = 6, seed = CONFIG.game.seed): NeonItem | null {
  const C = NEON_CELL;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  let best: NeonItem | null = null;
  let bd = Infinity;
  for (let r = 0; r <= cells; r++) {
    for (let i = ci - r; i <= ci + r; i++) {
      for (let j = cj - r; j <= cj + r; j++) {
        if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== r) continue;
        const it = neonCellAt(i, j, seed, true);
        if (!it || (kind >= 0 && it.kind !== kind)) continue;
        const d = len2(it.ax - ax, it.az - az);
        if (d < bd) {
          bd = d;
          best = it;
        }
      }
    }
    if (best && bd < r * C) break;
  }
  return best;
}
