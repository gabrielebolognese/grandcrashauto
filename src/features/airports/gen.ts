import { CONFIG } from '../../config';
import { hash32 } from '../../core/rng';
import type { CorridorSegment } from '../../core/genTypes';
import { lakeLevelAt, newInfo, rawHeight, rectDist, type TerrainInfo } from '../../terrain/gen/height';
import { climate } from '../../terrain/gen/biome';
import { edgesNearRectWhere } from '../../highway/net/lattice';
import { KIND_LABEL, PROFILE, RUNWAYS, SITE_SIZE, headingOfYaw, profileY } from '../../world/gen/airportSite';
import type { SiteProfile } from '../../world/gen/airport';
import type { AirportKind } from '../../world/types';
import { PAD_HOOK, PAD_STATE } from './padHook';
import { len2 } from '../../core/math';

/**
 * S02 · Where the airports are (PURE, worker-safe, ABSOLUTE coordinates, order-independent).
 *
 * A lattice of CELL × CELL cells; each holds at most one airport site: up to TRIES jittered candidates (central 60 % of
 * the cell), kind picked from ring / climate / hash, runway heading = the flattest of 4 headings, rejected in seas,
 * lakes, rivers, rough ground, near the city / home airport or near the straight line of a highway macro edge.
 * Any point of rings 0–2 has an airport within ~12 km (one per 10 km cell, the cells that are all sea excepted).
 * TODO(W05): move to W05's airport tier of `sitesInRect` (priority airport > wonder > town) and its `padsInRect`.
 *
 * Terrain: `airportPadBlend` flattens each pad (+ a smooth blend) inside the terrain's `sampleTerrain` (marked T5 hook)
 * so every LOD, collider and scatter sees the airport ground; `airportPadSegments` adds the pads to the highway
 * corridor set (trees keep off, gravel under the airport). Placement + the highway planner sample NATURAL terrain
 * (PAD_STATE.off) so neither depends on the pads.
 */

export const CELL = 9000;
/** m: the farthest any pad point lies from its site centre (half-diagonal of the biggest SITE_SIZE) + 1. */
const PAD_DIAG = Math.max(...Object.values(SITE_SIZE).map((z) => len2(z.hl, z.hw))) + 1;
const TRIES = 12;
/** Terrain blend distance beyond the pad (m). */
export const PAD_BLEND = 260;
/** The terrain sits this far under the airport's own ground meshes (no z-fighting). */
export const PAD_SINK = 0.3;
/** Pad half-width margin carved as corridor formation beyond the rendered pad (m). */
const SEG_MARGIN = 30;

export interface AirportRunwayInfo {
  ax: number;
  az: number;
  /** Compass heading of the A→B direction (deg, 0 = north = −Z, 90 = east). */
  headingDeg: number;
  length: number;
  width: number;
}

export interface AirportSite {
  /** Stable id (cell key or 'home'). */
  id: string;
  kind: AirportKind;
  name: string;
  /** Pad centre (ABSOLUTE), runway heading (world yaw A→B), ground elevation. */
  ax: number;
  az: number;
  yaw: number;
  elevation: number;
  hl: number;
  hw: number;
  ring: number;
  seed: number;
  runways: AirportRunwayInfo[];
  /** Bounding radius of pad + blend (m). */
  reach: number;
  /** Terrain blend distance beyond the pad (m): short for altiports (the ledge ends in a cliff). */
  blend: number;
  /** Sloped pad (altiport). */
  prof?: SiteProfile;
}

/** P04's view: an airport and its runways, without building anything. */
export interface AirportNear {
  id: string;
  type: AirportKind;
  name: string;
  ax: number;
  az: number;
  elevation: number;
  distance: number;
  runways: AirportRunwayInfo[];
}

export { PAD_STATE };

// ─────────────────────────────── home airport (part 2, west of the city) ───────────────────────────────
/** The start airport (src/world/gen/airport.ts constants: main runway 09/27 x −3350…−1150 at z −300, crosswind). */
export const HOME_SITE: AirportSite = {
  id: 'home', kind: 'hub', name: 'Coastline International', ax: -2250, az: -250, yaw: -Math.PI / 2, elevation: 1.2, hl: 1200, hw: 500,
  ring: 0, seed: 0, reach: 0, blend: 0,
  runways: [
    { ax: -2250, az: -300, headingDeg: 270, length: 2200, width: 45 },
    { ax: -2510, az: -632.5, headingDeg: headingOfYaw(Math.atan2(1100, -495)), length: 1206, width: 30 },
  ],
};

// ─────────────────────────────── names ───────────────────────────────
const PRE = [
  'Salt', 'Kestrel', 'Amber', 'Lark', 'Cinder', 'Moon', 'Bright', 'Juniper', 'Fallow', 'Gull', 'Thorn', 'Vel', 'Harrow', 'Quill', 'Dusk',
  'Marrow', 'Peregrine', 'Sable', 'West', 'Iron', 'Hal', 'Cobalt', 'Raven', 'Sun', 'Drift', 'Ash', 'Wren', 'Storm', 'Gale', 'Ember',
  'North', 'Tallow', 'Sky', 'Bramble', 'Fen', 'Glimmer', 'Pine', 'Oriel', 'Zephyr', 'Copper',
];
const POST = [
  'mere', 'field', 'haven', 'vale', 'crest', 'ford', 'gate', 'moor', 'wick', 'holm', 'bury', 'combe', 'ridge', 'water', 'stead',
  'hollow', 'reach', 'cross', 'marsh', 'point', 'fell', 'shaw', 'by', 'ton', 'well', 'dale', 'brook', 'cliff', 'wood', 'down',
];
const NOUN: Record<AirportKind, string> = {
  hub: 'International', regional: 'Field', desert: 'Desert Air Base', altiport: 'Altiport', island: 'Island Airstrip', branch: 'Branch Airstrip', military: 'Air Force Base',
};

// ─────────────────────────────── helpers ───────────────────────────────
const h01 = (...v: number[]) => hash32(...v) / 4294967296;

export function ringOf(ax: number, az: number): number {
  const r = len2(ax, az);
  const R = CONFIG.terrain.rings.radii; // T3 hook (IN rings ×10): the ring radii live in CONFIG (40/120/300/700 km now)
  return r < R[0] ? 0 : r < R[1] ? 1 : r < R[2] ? 2 : r < R[3] ? 3 : 4;
}

/** Signed distance (m) from (ax, az) to a site's pad rectangle (< 0 inside). */
export function padDistance(s: { ax: number; az: number; yaw: number; hl: number; hw: number }, ax: number, az: number): number {
  const dx = ax - s.ax, dz = az - s.az;
  const sn = Math.sin(s.yaw), cs = Math.cos(s.yaw);
  const u = Math.abs(dx * sn + dz * cs) - s.hl, v = Math.abs(-dx * cs + dz * sn) - s.hw;
  if (u <= 0 && v <= 0) return Math.max(u, v);
  return len2(Math.max(0, u), Math.max(0, v));
}

function runwaysOf(kind: AirportKind, ax: number, az: number, yaw: number): AirportRunwayInfo[] {
  const th = yaw - Math.PI / 2, c = Math.cos(th), s = Math.sin(th);
  return RUNWAYS[kind].map((r) => ({ ax: ax + (r.x ?? 0) * c + r.z * s, az: az - (r.x ?? 0) * s + r.z * c, headingDeg: headingOfYaw(yaw), length: r.len, width: r.w }));
}

// ─────────────────────────────── memo ───────────────────────────────
const memo = new Map<number, AirportSite | null>();
const busy = new Set<number>();
let memoSeed = NaN;
let INFO: TerrainInfo | null = null;

function checkMemo(): number {
  const seed = CONFIG.game.seed;
  if (seed !== memoSeed || memo.size > 20000) {
    memo.clear();
    memoSeed = seed;
    nearKey = NaN;
  }
  return seed;
}

const cellKey = (i: number, j: number) => (i + 30000) * 60000 + (j + 30000);

/** The airport site of lattice cell (i, j), or null (memoized, pure). */
export function airportSiteAtCell(i: number, j: number): AirportSite | null {
  const seed = checkMemo();
  const k = cellKey(i, j);
  const hit = memo.get(k);
  if (hit !== undefined) return hit;
  if (busy.has(k)) return null; // re-entrant query while this cell is being placed (natural terrain only)
  busy.add(k);
  PAD_STATE.off++;
  let site: AirportSite | null = null;
  try {
    site = placeInCell(i, j, seed);
  } finally {
    PAD_STATE.off--;
    busy.delete(k);
  }
  memo.set(k, site);
  return site;
}

/**
 * ASK-T1-mxr3fr1o · far sliced scans (the hyperloop's 60 km cells settling S01 wonder sites) must never place cold
 * airport cells on the main thread (3–15 ms each, several per candidate: 1.1 s in T1's far-teleport profile). While
 * `AIRPORT_GATE.on > 0`, `airportCellsGate` (called by S01's settle before any probe) throws `AirportCellsPending` listing
 * the unplaced cells of its rect: nothing is memoized yet, so the caller requests them from the placement worker and
 * retries its (memoized) job once they are known.
 */
export const AIRPORT_GATE = { on: 0 };

export class AirportCellsPending extends Error {
  /** Flat (i, j) pairs of the unplaced cells. */
  constructor(readonly cells: number[]) {
    super('airport cells pending');
  }
}

/** Throws `AirportCellsPending` when the gate is on and a cell overlapping the ABSOLUTE rect is not placed yet. */
export function airportCellsGate(minX: number, minZ: number, maxX: number, maxZ: number): void {
  if (AIRPORT_GATE.on <= 0) return;
  checkMemo();
  let miss: number[] | null = null;
  const i0 = Math.floor(minX / CELL), i1 = Math.floor(maxX / CELL);
  const j0 = Math.floor(minZ / CELL), j1 = Math.floor(maxZ / CELL);
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) if (!memo.has(cellKey(i, j))) (miss ??= []).push(i, j);
  if (miss) throw new AirportCellsPending(miss);
}

/** Z02: is cell (i, j) placed already (memo hit, no placement)? The highway streamer waits for the worker instead. */
export function airportCellKnown(i: number, j: number): boolean {
  checkMemo();
  return memo.has(cellKey(i, j));
}

/**
 * S02-b: a cell placed by the placement worker (same pure code, same seed): store it so main-thread callers (the
 * terrain pad hook, airportSiteById, nearest) don't place it again. Ignored for another seed or a known cell.
 */
export function primeAirportCell(i: number, j: number, site: AirportSite | null, seed: number): AirportSite | null {
  if (checkMemo() !== seed) return null;
  const k = cellKey(i, j);
  const hit = memo.get(k);
  if (hit !== undefined) return hit;
  memo.set(k, site);
  return site;
}

const HOME_KEEP = { minX: -3400 - 3500, maxX: 400 + 3500, minZ: -2600 - 3500, maxZ: 420 + 3500 };

function placeInCell(i: number, j: number, seed: number): AirportSite | null {
  const info = (INFO ??= newInfo());
  for (let t = 0; t < TRIES; t++) {
    const x = (i + 0.1 + 0.8 * h01(seed, i, j, t, 0x5a1)) * CELL;
    const z = (j + 0.1 + 0.8 * h01(seed, i, j, t, 0x5a2)) * CELL;
    // keep clear of the city + the home airport (≥ ~3.5 km)
    if (x > HOME_KEEP.minX && x < HOME_KEEP.maxX && z > HOME_KEEP.minZ && z < HOME_KEEP.maxZ) {
      const cb = CONFIG.world.cityBounds, ab = CONFIG.world.airportBounds;
      if (rectDist(x, z, cb) < 3500 || rectDist(x, z, ab) < 3500) continue;
    }
    const h0 = rawHeight(x, z, info, seed);
    if (info.coast < 350 || h0 < 2 || info.river < 200) continue;
    const ring = ringOf(x, z);
    if (info.mtn > 0.7) continue;
    const kind = pickKind(seed, i, j, t, ring, x, z, h0, info.coast);
    const size = SITE_SIZE[kind];
    // the whole pad ≥ 1.5 km from the city and the home airport
    const rad = len2(size.hl, size.hw);
    if (rectDist(x, z, CONFIG.world.cityBounds) - rad < 1500 || rectDist(x, z, CONFIG.world.airportBounds) - rad < 1500) continue;
    // the pad is levelled to the mean and blended over PAD_BLEND: hill airports get terraces (cuts / embankments)
    const tol = kind === 'hub' || kind === 'military' ? 42 : 52;
    // coarse pre-check (5 points): hopeless ground is skipped before the full heading search
    {
      let lo = h0, hi = h0;
      const R = size.hl * 0.8;
      for (const [ox, oz] of [[R, 0], [-R, 0], [0, R], [0, -R]]) {
        const h = rawHeight(x + ox, z + oz, info, seed);
        if (h < lo) lo = h;
        if (h > hi) hi = h;
      }
      if (hi - lo > 4 * tol) continue;
    }
    // flattest of 6 headings
    const base = h01(seed, i, j, t, 0x5a3) * Math.PI;
    let bestDev = Infinity, bestYaw = 0, bestMean = 0;
    for (let k = 0; k < 6; k++) {
      const yaw = base + (k * Math.PI) / 6;
      const r = padStats(x, z, yaw, size.hl + 120, size.hw + 80, info, seed, 2 * Math.min(tol, bestDev));
      if (!r) continue;
      if (r.dev < bestDev) {
        bestDev = r.dev;
        bestYaw = yaw;
        bestMean = r.mean;
      }
    }
    if (bestDev > tol) continue;
    if (!clearOfHighways(x, z, bestYaw, size.hl, size.hw)) continue;
    const E = Math.max(2.5, Math.round(bestMean * 10) / 10);
    const name = `${PRE[Math.floor(h01(seed, i, j, 0x5a4) * PRE.length)]}${POST[Math.floor(h01(seed, i, j, 0x5a7) * POST.length)]} ${NOUN[kind]}`;
    return {
      id: `${i}_${j}`, kind, name, ax: x, az: z, yaw: bestYaw, elevation: E, hl: size.hl, hw: size.hw, ring, seed: hash32(seed, i, j, 0x5a5),
      runways: runwaysOf(kind, x, z, bestYaw), reach: len2(size.hl, size.hw) + PAD_BLEND + 10, blend: PAD_BLEND,
    };
  }
  return altiportInCell(i, j, seed);
}

/** Mountain cells with no regular airport: the best ledge of a 3×3 grid of spots (4 headings each). */
function altiportInCell(i: number, j: number, seed: number): AirportSite | null {
  const info = (INFO ??= newInfo());
  const size = SITE_SIZE.altiport;
  let best: { x: number; z: number; yaw: number; E: number; score: number } | null = null;
  for (let a = 0; a < 3; a++)
    for (let b = 0; b < 3; b++) {
      const x = (i + 0.2 + 0.3 * a + 0.1 * (h01(seed, i, j, a, b, 0x5a9) - 0.5)) * CELL;
      const z = (j + 0.2 + 0.3 * b + 0.1 * (h01(seed, i, j, a, b, 0x5aa) - 0.5)) * CELL;
      if (ringOf(x, z) < 1) continue;
      const h0 = rawHeight(x, z, info, seed);
      if (!(info.mtn > 0.25 && h0 > 100 && info.coast > 300)) continue;
      const rad = len2(size.hl, size.hw);
      if (rectDist(x, z, CONFIG.world.cityBounds) - rad < 1500 || rectDist(x, z, CONFIG.world.airportBounds) - rad < 1500) continue;
      const fit = altiportFit(x, z, seed, h01(seed, i, j, a, b, 0x5a8) * Math.PI);
      if (!fit || (best && fit.score <= best.score)) continue;
      if (!clearOfHighways(x, z, fit.yaw, size.hl, size.hw)) continue;
      best = { x, z, yaw: fit.yaw, E: fit.E, score: fit.score };
    }
  if (!best) return null;
  const name = `${PRE[Math.floor(h01(seed, i, j, 0x5a4) * PRE.length)]}${POST[Math.floor(h01(seed, i, j, 0x5a7) * POST.length)]} ${NOUN.altiport}`;
  return {
    id: `${i}_${j}`, kind: 'altiport', name, ax: best.x, az: best.z, yaw: best.yaw, elevation: Math.round(best.E * 10) / 10, hl: size.hl, hw: size.hw,
    ring: ringOf(best.x, best.z), seed: hash32(seed, i, j, 0x5a5), runways: runwaysOf('altiport', best.x, best.z, best.yaw),
    reach: len2(size.hl, size.hw) + ALTI_BLEND + 10, blend: ALTI_BLEND, prof: PROFILE.altiport,
  };
}

/** Altiport blend: the ground meets the ledge within ~90 m (steep cut walls, a cliff past the low end). */
const ALTI_BLEND = 90;

/** Best heading for an altiport at (x, z): the runway profile fits the slope (≤ 70 m cut/fill) and the ground drops
 * ≥ 90 m within 400 m beyond the low end. Returns the profile's mid elevation. */
function altiportFit(x: number, z: number, seed: number, base: number): { yaw: number; E: number; score: number } | null {
  const P = PROFILE.altiport!;
  const size = SITE_SIZE.altiport;
  const info = (INFO ??= newInfo());
  let best: { yaw: number; E: number; score: number } | null = null;
  let bestScore = -Infinity;
  const US = [-545, -400, -200, 0, 200, 375, 460, 545];
  for (let k = 0; k < 4; k++) {
    const yaw = base + (k * Math.PI) / 2;
    const sn = Math.sin(yaw), cs = Math.cos(yaw);
    let sum = 0, n = 0, lo = Infinity, hi = -Infinity, bad = false;
    for (const v of [-size.hw * 0.8, 0, size.hw * 0.8]) {
      for (const u of US) {
        const h = rawHeight(x + u * sn - v * cs, z + u * cs + v * sn, info, seed);
        if (info.coast < 200 || h < 5 || info.river < 50) {
          bad = true;
          break;
        }
        const d = h - profileY(0, P, u);
        sum += d;
        n++;
        if (d < lo) lo = d;
        if (d > hi) hi = d;
        if (hi - lo > 140) {
          bad = true;
          break;
        }
      }
      if (bad) break;
    }
    if (bad || !n) continue;
    const E = sum / n;
    const dev = Math.max(hi - E, E - lo);
    if (dev > 80) continue;
    const hA = profileY(E, P, P.uLo);
    let drop = Infinity;
    for (const du of [200, 400]) {
      const u = -size.hl - du;
      const h = rawHeight(x + u * sn, z + u * cs, info, seed);
      drop = Math.min(drop, hA - h);
    }
    if (drop < 50) continue;
    const score = drop - 2 * dev;
    if (score > bestScore) {
      bestScore = score;
      best = { yaw, E, score };
    }
  }
  return best;
}

function pickKind(seed: number, i: number, j: number, t: number, ring: number, x: number, z: number, h: number, coast: number): AirportKind {
  const moist = climate(x, z, h, coast, seed).moist;
  const dry = moist < 0.4 ? 3 : moist < 0.55 ? 1 : 0.3;
  const w: [AirportKind, number][] = [
    ['hub', ring <= 2 ? 1.0 : 0.5],
    ['regional', ring <= 1 ? 1.1 : 0.85],
    ['desert', (ring >= 1 ? 0.45 : 0) * dry],
    ['military', ring <= 3 ? 0.55 : 0.35],
  ];
  let sum = 0;
  for (const [, v] of w) sum += v;
  let r = h01(seed, i, j, t, 0x5a6) * sum;
  for (const [k, v] of w) {
    r -= v;
    if (r <= 0) return k;
  }
  return 'regional';
}

/** Height stats over an oriented rectangle (natural terrain); null if it touches sea / lake / river or its height range
 * exceeds maxRange (early exit). */
function padStats(x: number, z: number, yaw: number, hl: number, hw: number, info: TerrainInfo, seed: number, maxRange = Infinity): { mean: number; dev: number } | null {
  const sn = Math.sin(yaw), cs = Math.cos(yaw);
  const NU = 7, NV = 3;
  let sum = 0, lo = Infinity, hi = -Infinity, n = 0;
  for (let b = 0; b < NV; b++) {
    const v = -hw + (2 * hw * b) / (NV - 1);
    for (let a = 0; a < NU; a++) {
      const u = -hl + (2 * hl * a) / (NU - 1);
      const px = x + u * sn - v * cs, pz = z + u * cs + v * sn;
      const h = rawHeight(px, pz, info, seed);
      if (info.coast < 120 || h < 1.5 || info.river < 120) return null;
      if (info.coast > 1000) {
        const lake = lakeLevelAt(px, pz, seed); // lakes are inland only
        if (lake === lake) return null; // in a lake (not NaN)
      }
      sum += h;
      n++;
      if (h < lo) lo = h;
      if (h > hi) hi = h;
      if (hi - lo > maxRange) return null;
    }
  }
  const mean = sum / n;
  return { mean, dev: Math.max(hi - mean, mean - lo) };
}

/** No highway macro edge (straight node-to-node line) within 320 m of the pad (routes detour around pads). */
function clearOfHighways(x: number, z: number, yaw: number, hl: number, hw: number): boolean {
  const R = len2(hl, hw) + 600;
  const s = { ax: x, az: z, yaw, hl, hw };
  // ASK-T1 (Z09-d): the chord test runs before each edge's presence (edgesNearRectWhere: same answer, the rescue
  // rule's second ring of junctions is only built for chords near the pad)
  try {
    return edgesNearRectWhere(x - R, z - R, x + R, z + R, 0, (A, B) => chordNearPad(s, A, B), true).length === 0;
  } catch {
    return true;
  }
}

/** The node-to-node chord A → B passes within 320 m of the pad (sampled every ≤ 90 m). */
function chordNearPad(s: { ax: number; az: number; yaw: number; hl: number; hw: number }, A: { x: number; z: number }, B: { x: number; z: number }): boolean {
  const L = len2(B.x - A.x, B.z - A.z);
  const n = Math.max(1, Math.ceil(L / 90));
  for (let k = 0; k <= n; k++) {
    const px = A.x + ((B.x - A.x) * k) / n, pz = A.z + ((B.z - A.z) * k) / n;
    if (padDistance(s, px, pz) < 320) return true;
  }
  return false;
}

// ─────────────────────────────── external sources (O02 islands, B16 branches) ───────────────────────────────
/**
 * Another lane's PURE site source: push AirportSite records (kind 'island' | 'branch' | any) whose pad centre lies in the
 * ABSOLUTE rectangle. Register at module load of a worker-safe gen file (so workers and the main thread agree). Use ids
 * like 'isl.<id>' / 'br.<id>', blend 0 (the source shapes its own ground) and SITE_SIZE[kind] for hl / hw.
 */
export type AirportSource = (minX: number, minZ: number, maxX: number, maxZ: number, out: AirportSite[]) => void;
const sources: AirportSource[] = [];
const externalById = new Map<string, AirportSite>();

export function registerAirportSource(fn: AirportSource): void {
  sources.push(fn);
  nearKey = NaN;
}

/** Sites from the registered sources only, in the rectangle. */
export function externalSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: AirportSite[] = []): AirportSite[] {
  for (const fn of sources) {
    const n0 = out.length;
    try {
      fn(minX, minZ, maxX, maxZ, out);
    } catch {
      out.length = n0;
      continue;
    }
    for (let k = n0; k < out.length; k++) {
      externalById.set(out[k].id, out[k]);
      if (externalById.size > 2000) externalById.delete(externalById.keys().next().value!);
    }
  }
  return out;
}

// ─────────────────────────────── queries ───────────────────────────────

/** Every site whose pad centre lies in cells overlapping the rectangle (+ the home airport when it overlaps). */
export function airportSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: AirportSite[] = []): AirportSite[] {
  checkMemo();
  const i0 = Math.floor(minX / CELL), i1 = Math.floor(maxX / CELL);
  const j0 = Math.floor(minZ / CELL), j1 = Math.floor(maxZ / CELL);
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) {
      const s = airportSiteAtCell(i, j);
      if (s) out.push(s);
    }
  if (sources.length) externalSitesInRect(minX, minZ, maxX, maxZ, out);
  return out;
}

/** Airports within r m of (ax, az), nearest first (home included). PURE: P04's sky traffic and the agent use it. */
export function airportsNear(ax: number, az: number, r: number): AirportNear[] {
  const list = airportSitesInRect(ax - r, az - r, ax + r, az + r);
  list.push(HOME_SITE);
  const out: AirportNear[] = [];
  for (const s of list) {
    const d = len2(s.ax - ax, s.az - az);
    if (d > r) continue;
    out.push({ id: s.id, type: s.kind, name: s.name, ax: s.ax, az: s.az, elevation: s.elevation, distance: d, runways: s.runways });
  }
  out.sort((a, b) => a.distance - b.distance);
  return out;
}

/** The site with this id ('home' or a cell key "i_j"), or null. */
export function airportSiteById(id: string): AirportSite | null {
  if (id === 'home') return HOME_SITE;
  const ext = externalById.get(id);
  if (ext) return ext;
  const m = /^(-?\d+)_(-?\d+)$/.exec(id);
  if (!m) return null;
  return airportSiteAtCell(Number(m[1]), Number(m[2]));
}

// ─────────────────────────────── terrain hooks ───────────────────────────────
const PAD_BUCKET = 1000;
let nearKey = NaN;
const nearList: AirportSite[] = [];

/** Terrain height with the airport pads blended in (called by sampleTerrain on its natural height). */
export function airportPadBlend(ax: number, az: number, h: number): number {
  if (PAD_STATE.off > 0) return h;
  checkMemo();
  const bi = Math.floor(ax / PAD_BUCKET), bj = Math.floor(az / PAD_BUCKET);
  const key = (bi + 4e6) * 8e6 + (bj + 4e6);
  if (key !== nearKey) {
    nearKey = NaN; // stays invalid if the rebuild throws
    nearList.length = 0;
    const x0 = bi * PAD_BUCKET, z0 = bj * PAD_BUCKET;
    const reach = 2400;
    const i0 = Math.floor((x0 - reach) / CELL), i1 = Math.floor((x0 + PAD_BUCKET + reach) / CELL);
    const j0 = Math.floor((z0 - reach) / CELL), j1 = Math.floor((z0 + PAD_BUCKET + reach) / CELL);
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const s = airportSiteAtCell(i, j);
        if (!s) continue;
        const dx = Math.max(x0 - s.ax, 0, s.ax - (x0 + PAD_BUCKET)), dz = Math.max(z0 - s.az, 0, s.az - (z0 + PAD_BUCKET));
        if (dx * dx + dz * dz < s.reach * s.reach) nearList.push(s);
      }
    nearKey = key;
  }
  for (let k = 0; k < nearList.length; k++) {
    const s = nearList[k];
    const dx = ax - s.ax, dz = az - s.az;
    if (dx * dx + dz * dz > s.reach * s.reach) continue;
    const d = padDistance(s, ax, az);
    if (d >= s.blend) continue;
    const target = (s.prof ? profileY(s.elevation, s.prof, dx * Math.sin(s.yaw) + dz * Math.cos(s.yaw)) : s.elevation) - PAD_SINK;
    if (d <= 0) return target;
    const t = d / s.blend;
    const w = t * t * (3 - 2 * t);
    h = target + (h - target) * w;
  }
  return h;
}

/** Pad formations as corridor segments (trees keep off; road-level gravel under the airport), for corridorsInRect. */
export function airportPadSegments(minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[], knownOnly = false): void {
  const list = knownOnly ? knownAirportSitesInRect(minX - 2200, minZ - 2200, maxX + 2200, maxZ + 2200) : airportSitesInRect(minX - 2200, minZ - 2200, maxX + 2200, maxZ + 2200);
  for (const s of list) {
    if (s.kind === 'branch') continue; // T4 hook (B16): branch strips sit on titan limbs, no ground formation
    if (s.kind === 'island') continue; // T3 hook (O02-b): islands.ts shapes the resort pad itself (no road pad into the sea)
    const r = len2(s.hl, s.hw) + SEG_MARGIN;
    if (s.ax + r < minX || s.ax - r > maxX || s.az + r < minZ || s.az - r > maxZ) continue;
    const hl = s.hl + SEG_MARGIN, hw = s.hw + SEG_MARGIN;
    const N = Math.max(1, Math.ceil(hw / 50)); // parallel strips across the pad, each 2·hs wide
    const hs = hw / N;
    const sn = Math.sin(s.yaw), cs = Math.cos(s.yaw);
    const y = s.elevation - PAD_SINK + 0.22; // carve puts the formation 0.22 m under the "road" surface
    const u = hl - hs; // capsule caps reach ±hl
    // along-axis pieces: one flat piece, or (sloped pads) low flat · ramp · top flat
    const P = s.prof;
    const cuts = P ? [-u, Math.max(-u, Math.min(u, P.uLo)), Math.max(-u, Math.min(u, P.uHi)), u] : [-u, u];
    for (let k = 0; k < N; k++) {
      const v = -hw + hs * (2 * k + 1);
      for (let c = 0; c + 1 < cuts.length; c++) {
        const u0 = cuts[c], u1 = cuts[c + 1];
        if (u1 - u0 < 1) continue;
        out.push({
          ax: s.ax + u0 * sn - v * cs, az: s.az + u0 * cs + v * sn,
          bx: s.ax + u1 * sn - v * cs, bz: s.az + u1 * cs + v * sn,
          ya: P ? profileY(s.elevation, P, u0) - PAD_SINK + 0.22 : y, yb: P ? profileY(s.elevation, P, u1) - PAD_SINK + 0.22 : y, halfWidth: hs, kind: 'road',
        });
      }
    }
  }
}

/** R01: site-frame x' of the landside gate per kind (airportSite.ts lays the access road there, on the +z' edge). */
const GATE_X: Record<AirportKind, number> = { hub: 200, regional: -60, island: -60, branch: 180, desert: 600, military: 400, altiport: 500 };

/**
 * R01: the landside gate of a site (ABSOLUTE): position on the pad's +z' edge, road height there and the unit
 * direction pointing out of the airport (where its access spur leaves).
 */
export function airportGate(s: AirportSite): { x: number; z: number; y: number; dirX: number; dirZ: number } {
  const th = s.yaw - Math.PI / 2, c = Math.cos(th), sn = Math.sin(th);
  const gx = GATE_X[s.kind] ?? 0, gz = s.hw;
  return {
    x: s.ax + gx * c + gz * sn,
    z: s.az - gx * sn + gz * c,
    y: s.prof ? profileY(s.elevation, s.prof, gx) : s.elevation,
    dirX: sn,
    dirZ: c,
  };
}

/** R01: like airportSitesInRect, but only cells already placed (never places one: main-thread spur discovery). */
export function knownAirportSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: AirportSite[] = []): AirportSite[] {
  checkMemo();
  const i0 = Math.floor(minX / CELL), i1 = Math.floor(maxX / CELL);
  const j0 = Math.floor(minZ / CELL), j1 = Math.floor(maxZ / CELL);
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) {
      const s = memo.get(cellKey(i, j));
      if (s) out.push(s);
      else if (s === undefined) KNOWN_MISS.n++;
    }
  if (sources.length) externalSitesInRect(minX, minZ, maxX, maxZ, out);
  return out;
}
/** ASK-T1-mxr3fr1o: cells `knownAirportSitesInRect` skipped (unplaced) so far: corridorsInRect cachedOnly counts misses. */
export const KNOWN_MISS = { n: 0 };

/** Inside (or within `margin` m of) any airport pad — the highway planner routes around it. */
export function insideAirportPad(ax: number, az: number, margin: number): boolean {
  checkMemo();
  const i = Math.floor(ax / CELL), j = Math.floor(az / CELL);
  // ASK-T1 (Z09-d): a cell's site centre always lies in the cell's central [0.1, 0.9] box (regular tries and
  // altiport spots alike) and a pad reaches ≤ PAD_DIAG from it: a neighbour cell whose box is farther than that
  // (+ margin) can't answer yes, so it is never placed (every country junction asked all 9 cells: ~27 km of
  // airport placement around any cold point)
  const lim = PAD_DIAG + Math.max(0, margin);
  for (let dj = -1; dj <= 1; dj++)
    for (let di = -1; di <= 1; di++) {
      if (di !== 0 || dj !== 0) {
        const bx0 = (i + di + 0.1) * CELL, bx1 = (i + di + 0.9) * CELL, bz0 = (j + dj + 0.1) * CELL, bz1 = (j + dj + 0.9) * CELL;
        const dx = ax < bx0 ? bx0 - ax : ax > bx1 ? ax - bx1 : 0;
        const dz = az < bz0 ? bz0 - az : az > bz1 ? az - bz1 : 0;
        if (dx * dx + dz * dz >= lim * lim) continue;
      }
      const s = airportSiteAtCell(i + di, j + dj);
      if (s && padDistance(s, ax, az) < margin) return true;
    }
  return false;
}

export { KIND_LABEL };

// the terrain's sampleTerrain blends the pads in through this hook (padHook.ts breaks the import cycle)
PAD_HOOK.fn = airportPadBlend;
