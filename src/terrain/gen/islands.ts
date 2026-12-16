import { CONFIG } from '../../config';
import { BIOMES } from '../biomes/registry';
import { newBiomeMix, sampleBiome } from './field';
import { newSeaInfo, SHORE_Z, seaSigned } from './geo';
import { hash2, noiseFor, smin, sstep, type Noise2 } from './noise';

/**
 * O02 · Islands everywhere. PURE + worker-safe, ABSOLUTE coordinates, seeded by CONFIG.game.seed.
 *
 * A jittered grid (`CONFIG.terrain.islands.cell`, 4 km) over every sea. A cell's candidate qualifies when it lies
 * ≥ `minOffshore` from every shore (W01 `seaSigned`) and clear of the city sea front and Lake City's ferry line; it
 * rolls `chance`, and a qualifying cell with no rolled neighbour in its 3×3 is forced (no sea point is far from an
 * island). Type by ring (W02) × the biome there: archipelago (palm islets threaded by liner-wide channels), volcanic
 * (a cone with a crater), sandbar (a 1.5 m high drivable bar kilometres long), cliff (a sheer plateau), resort (a low
 * lawn island with a beach ring and a flat runway strip). Sizes fit the room to the mainland and half the way to the
 * neighbours' candidates, so island land never touches the mainland or another island. The cell holding the most
 * offshore point of the Halcyon Sea on the home arc (south-west of the city) always gets a volcano: E01's
 * `erupt island` works from the start.
 *
 * Islands are REAL terrain: `islandSample` is read by height.ts' sea branch (max with the seabed); it reports the
 * island's own signed shore distance, cliffiness, dune factor and type, so shading, scatter, colliders, the horizon
 * ring and the ocean's shallows treat it as land. Records are memoized per cell (cleared on seed change and by
 * `resetIslandCaches`, which height.ts' `resetHeightCaches` calls when the biome mapping changes).
 */

export type IslandType = 'archipelago' | 'volcanic' | 'sandbar' | 'cliff' | 'resort';

/** `TerrainInfo.isle` codes (0 = not an island). */
export const ISLE = { none: 0, archipelago: 1, volcanic: 2, sandbar: 3, cliff: 4, resort: 5 } as const;
/** Index = code − 1. */
export const ISLAND_TYPES: readonly IslandType[] = ['archipelago', 'volcanic', 'sandbar', 'cliff', 'resort'];
export const ISLAND_ICONS: Readonly<Record<IslandType, string>> = { archipelago: '🏝️', volcanic: '🌋', sandbar: '🏖️', cliff: '🗼', resort: '🏨' };

export interface Island {
  /** Cell key '<ci>_<cj>' (place id `island.<key>`). */
  key: string;
  type: IslandType;
  /** ISLE code. */
  code: number;
  name: string;
  /** Centre (ABSOLUTE). */
  ax: number;
  az: number;
  /**
   * Size (m): volcanic = cone radius at sea level, cliff = mean plateau radius, resort = short semi-axis, sandbar =
   * half length, archipelago = spread radius.
   */
  R: number;
  /** Long-axis direction (rad): axis = (cos rot, sin rot) in x / z. */
  rot: number;
  /** Long / short axis ratio (≥ 1). */
  elong: number;
  /** Highest ground above sea level (m; volcanic = the crater rim). */
  peak: number;
  /** Per-island hash seed. */
  seed: number;
  /** W02 ring and dominant biome key at the centre. */
  ring: number;
  biome: string;
  /** Placed by the 3×3 guarantee (no rolled neighbour). */
  forced: boolean;
  /** The home volcano (south-west of the city). */
  home: boolean;
  /** Land half-extent along the long axis, wobble included (m). */
  land: number;
  /** Influence radius: land + underwater flanks (m). */
  ext: number;
  /** Volcanic: crater rim radius (m), depth (m), rim / floor heights (m above sea level). 0 otherwise. */
  craterR: number;
  /** internal (volcanic): the cone's virtual apex height (m). */
  hc: number;
  craterDepth: number;
  rimY: number;
  floorY: number;
  /** Cliff plateau / resort ground height (m). */
  top: number;
  /** Resort: hill height (m) and its offset (along / across the long axis, m). */
  hill: number;
  hillU: number;
  hillV: number;
  /** Sandbar: half width (m) and bend (lateral offset of the ends / half length). */
  width: number;
  bend: number;
  /** Resort runway strip (ABSOLUTE ends, half width m), null otherwise. */
  runway: { ax0: number; az0: number; ax1: number; az1: number; halfWidth: number } | null;
  /** internal (resort): half length of the level strip (m). */
  runHalf: number;
  /** Archipelago islets: x, z (ABSOLUTE), R, H per islet; null otherwise. */
  islets: number[] | null;
  /** internal: cos / sin of rot, noise offsets */
  cr: number;
  sr: number;
  o1: number;
  o2: number;
  o3: number;
  o4: number;
}

/** What `islandSample` found at a point (REUSED: copy what you keep). */
export interface IsleHit {
  /** ISLE code of the island whose surface wins there (0 = none). */
  code: number;
  /** That island's surface height (m), −1e9 when none. */
  h: number;
  /** Normalised radius (1 = its shoreline; > 1 offshore). */
  q: number;
  /** Signed distance to the nearest evaluated island shore (m, > 0 on the island), −1e9 when none is near. */
  coast: number;
  cliff: number;
  dune: number;
  /** Type extra 0..1: volcanic crater, resort runway strip, sandbar crest. */
  k: number;
  island: Island | null;
}

export function newIsleHit(): IsleHit {
  return { code: 0, h: -1e9, q: 9, coast: -1e9, cliff: 0, dune: 0, k: 0, island: null };
}

export const ISLAND_STATS = { cells: 0, islands: 0, samples: 0, evaluated: 0 };

// ─────────────────────────────── caches ───────────────────────────────

interface Cand {
  x: number;
  z: number;
  /** Signed sea distance at the candidate (m, < 0 offshore). */
  c: number;
  ok: boolean;
  rolled: boolean;
  home: boolean;
}

const cands = new Map<number, Cand>();
const isles = new Map<number, Island | null>();
let cacheSeed = NaN;
/** Bumped whenever the caches are dropped (the sampler's neighbourhood cache follows it). */
let gen = 0;
const SEA = newSeaInfo();
const MIX = newBiomeMix();
const cellKey = (ci: number, cj: number) => ci * 1048583 + cj;

function checkSeed(seed: number): void {
  if (seed !== cacheSeed || isles.size > 40000 || cands.size > 80000) {
    cands.clear();
    isles.clear();
    cacheSeed = seed;
    homeSeed = NaN;
    gen++;
  }
}

/** Forget every memoized island (the seas or the biome mapping changed: `biome force`, live def edits). */
export function resetIslandCaches(): void {
  cands.clear();
  isles.clear();
  homeSeed = NaN;
  gen++;
}

// ─────────────────────────────── keep-outs ───────────────────────────────

function segDist(ax: number, az: number, x0: number, z0: number, x1: number, z1: number): number {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const L2 = dx * dx + dz * dz;
  let t = L2 > 0 ? ((ax - x0) * dx + (az - z0) * dz) / L2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const px = ax - (x0 + dx * t);
  const pz = az - (z0 + dz * t);
  return Math.sqrt(px * px + pz * pz);
}

/** Distance to the city's sea front (the promenade coast the start area looks out over). */
function cityFrontDist(ax: number, az: number): number {
  return segDist(ax, az, -4500, SHORE_Z, 8500, SHORE_Z);
}

/** Distance to Lake City's straight ferry line (due south from the terminal: B01's preferred crossing). */
function ferryDist(ax: number, az: number): number {
  const x = CONFIG.terrain.seaWallEndX + 130;
  return segDist(ax, az, x, 400, x, 36500);
}

/** Distance to the home airport's west climb-out corridor (runway 09/27 at z −300, x −3350…−1150) and its disc. */
function airportDist(ax: number, az: number): number {
  const A = CONFIG.terrain.islands.airport;
  const along = segDist(ax, az, -3350 - A.len, -300, -3350, -300) - A.width;
  const disc = Math.sqrt((ax + 2250) * (ax + 2250) + (az + 300) * (az + 300)) - A.disc;
  return along < disc ? along : disc;
}

// ─────────────────────────────── home volcano ───────────────────────────────

let homeSeed = NaN;
let homeX = NaN;
let homeZ = NaN;

/**
 * The home volcano's centre (ABSOLUTE) or null: the most offshore point of the home arc (bearings / distances from
 * the city in CONFIG.terrain.islands.homeVolcano) that keeps clear of the ferry line and the airport corridor.
 */
export function homeVolcano(seed = CONFIG.game.seed): { x: number; z: number } | null {
  checkSeed(seed);
  if (homeSeed !== seed) {
    homeSeed = seed;
    homeX = NaN;
    homeZ = NaN;
    const C = CONFIG.terrain.islands;
    const H = C.homeVolcano;
    if (H.on) {
      let best = C.minOffshore + 1000;
      for (let b = H.bearings[0]; b <= H.bearings[1] + 1e-6; b += 5) {
        const th = (b * Math.PI) / 180;
        for (let d = H.dist[0]; d <= H.dist[1] + 1e-6; d += 1000) {
          const x = Math.sin(th) * d;
          const z = -Math.cos(th) * d;
          if (airportDist(x, z) < 2600 || ferryDist(x, z) < C.ferryClear + 2600 || cityFrontDist(x, z) < C.cityClear + 2000) continue;
          const off = -seaSigned(x, z, seed, SEA).c;
          if (off > best) {
            best = off;
            homeX = x;
            homeZ = z;
          }
        }
      }
    }
  }
  return homeX === homeX ? { x: homeX, z: homeZ } : null;
}

// ─────────────────────────────── cells ───────────────────────────────

function candAt(ci: number, cj: number, seed: number): Cand {
  const key = cellKey(ci, cj);
  const hit = cands.get(key);
  if (hit) return hit;
  const C = CONFIG.terrain.islands;
  const cell = C.cell;
  let x = (ci + 0.15 + 0.7 * hash2(seed, ci, cj, 6101)) * cell;
  let z = (cj + 0.15 + 0.7 * hash2(seed, ci, cj, 6102)) * cell;
  let home = false;
  const hv = homeVolcano(seed);
  if (hv && Math.floor(hv.x / cell) === ci && Math.floor(hv.z / cell) === cj) {
    x = hv.x;
    z = hv.z;
    home = true;
  }
  const c = seaSigned(x, z, seed, SEA).c;
  let ok = c < -C.minOffshore;
  if (ok) ok = cityFrontDist(x, z) > C.cityClear && ferryDist(x, z) > C.ferryClear + 250;
  const res: Cand = { x, z, c, ok, rolled: ok && (home || hash2(seed, ci, cj, 6103) < C.chance), home };
  cands.set(key, res);
  return res;
}

// type tables (index = code − 1): minimum / maximum land half-extent (m)
const MIN_LAND = [760, 720, 760, 280, 960];
const MAX_LAND = [1650, 2050, 2080, 1000, 1350];
const TALL = [false, true, false, true, false];

/** The island of a cell (memoized), or null. */
export function islandAtCell(ci: number, cj: number, seed = CONFIG.game.seed): Island | null {
  checkSeed(seed);
  const key = cellKey(ci, cj);
  const hit = isles.get(key);
  if (hit !== undefined) return hit;
  ISLAND_STATS.cells++;
  const res = buildIsland(ci, cj, seed);
  if (res) ISLAND_STATS.islands++;
  isles.set(key, res);
  return res;
}

function buildIsland(ci: number, cj: number, seed: number): Island | null {
  const C = CONFIG.terrain.islands;
  if (!C.on) return null;
  const K = candAt(ci, cj, seed);
  if (!K.ok) return null;
  let forced = false;
  if (!K.rolled) {
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++) {
        if (di === 0 && dj === 0) continue;
        const N = candAt(ci + di, cj + dj, seed);
        if (N.ok && N.rolled) return null;
      }
    forced = true;
  }
  // room: water to the mainland, the city front, the ferry line, half the way to every neighbour's candidate
  let space = -K.c - C.gap;
  space = Math.min(space, cityFrontDist(K.x, K.z) - (C.cityClear - 1500), ferryDist(K.x, K.z) - C.ferryClear);
  for (let dj = -1; dj <= 1; dj++)
    for (let di = -1; di <= 1; di++) {
      if (di === 0 && dj === 0) continue;
      const N = candAt(ci + di, cj + dj, seed);
      if (!N.ok) continue;
      const d = Math.sqrt((N.x - K.x) * (N.x - K.x) + (N.z - K.z) * (N.z - K.z));
      space = Math.min(space, d / 2 - C.neighbourGap / 2);
    }
  if (space < MIN_LAND[3]) return null;
  // ring + biome at the centre
  const m = sampleBiome(K.x, K.z, seed, MIX);
  const ring = Math.min(4, Math.max(0, m.ring));
  const biome = BIOMES[m.a]?.key ?? '';
  const nearAirport = airportDist(K.x, K.z);
  // type weights: ring table × biome boosts, only types that fit
  const W = C.weights[ring] ?? C.weights[C.weights.length - 1];
  const w = [W[0], W[1], W[2], W[3], W[4]];
  const boost = BIOME_BOOST[biome];
  if (boost) for (let t = 0; t < 5; t++) w[t] *= boost[t];
  let total = 0;
  for (let t = 0; t < 5; t++) {
    if (MIN_LAND[t] > space || (TALL[t] && nearAirport < MIN_LAND[t] + 400)) w[t] = 0;
    total += w[t];
  }
  let type = -1;
  if (K.home && w[1] > 0) type = 1;
  else if (total > 0) {
    let r = hash2(seed, ci, cj, 6104) * total;
    for (let t = 0; t < 5; t++) {
      r -= w[t];
      if (r < 0 && w[t] > 0) {
        type = t;
        break;
      }
    }
    if (type < 0) for (let t = 4; t >= 0; t--) if (w[t] > 0) { type = t; break; }
  }
  if (type < 0) return null;
  const roomTall = TALL[type] ? Math.min(space, nearAirport - 400) : space;
  // shape (shrink until the mainland probes stay in open water)
  let scale = 1;
  for (let attempt = 0; attempt < 4; attempt++) {
    const I = shape(type, ci, cj, seed, K, Math.min(roomTall, MAX_LAND[type]) * scale, ring, biome, forced);
    if (!I) return null;
    if (clearOfMainland(I, seed)) return I;
    scale *= 0.78;
    if (Math.min(roomTall, MAX_LAND[type]) * scale < MIN_LAND[type]) return null;
  }
  return null;
}

/** Per-biome type multipliers (archipelago, volcanic, sandbar, cliff, resort). */
const BIOME_BOOST: Record<string, readonly number[]> = {
  volcanic: [0.5, 6, 0.4, 1.2, 0.2],
  desert: [0.6, 0.8, 2.4, 1.6, 0.6],
  saltflats: [0.4, 0.5, 3, 0.8, 0.4],
  savanna: [1, 1, 1.6, 1, 1],
  jungle: [1.8, 1.4, 0.8, 1, 1.4],
  swamp: [2, 0.6, 1.6, 0.4, 0.4],
  arctic: [0.8, 1, 0.5, 2.4, 0],
  alpine: [0.8, 0.8, 0.5, 2.4, 0.4],
  lakecity: [1, 0.8, 1.2, 1, 1.5],
  isles: [2.4, 0.6, 0.6, 1.6, 0.8],
};

/** The island land must keep `gap / 2` of open water to the mainland: probes just outside its wobbled outline. */
function clearOfMainland(I: Island, seed: number): boolean {
  const half = CONFIG.terrain.islands.gap * 0.5;
  const A = I.land * 1.08;
  const B = I.type === 'sandbar' ? I.width + 260 : I.type === 'resort' ? I.R * 1.12 : I.type === 'archipelago' ? I.land * 1.08 : A / I.elong;
  for (let k = 0; k < 10; k++) {
    const a = (k / 10) * Math.PI * 2;
    const u = Math.cos(a) * A;
    const v = Math.sin(a) * B;
    const x = I.ax + u * I.cr - v * I.sr;
    const z = I.az + u * I.sr + v * I.cr;
    if (seaSigned(x, z, seed, SEA).c > -half) return false;
  }
  return true;
}

function base(type: number, ci: number, cj: number, seed: number, K: Cand, ring: number, biome: string, forced: boolean): Island {
  const rot = hash2(seed, ci, cj, 6105) * Math.PI;
  const s = Math.floor(hash2(seed, ci, cj, 6106) * 2147483647);
  return {
    key: `${ci}_${cj}`,
    type: ISLAND_TYPES[type],
    code: type + 1,
    name: islandName(ISLAND_TYPES[type], seed, ci, cj),
    ax: K.x,
    az: K.z,
    R: 0,
    rot,
    elong: 1,
    peak: 0,
    seed: s,
    ring,
    biome,
    forced,
    home: K.home,
    land: 0,
    ext: 0,
    craterR: 0,
    hc: 0,
    craterDepth: 0,
    rimY: 0,
    floorY: 0,
    top: 0,
    hill: 0,
    hillU: 0,
    hillV: 0,
    width: 0,
    bend: 0,
    runway: null,
    runHalf: 0,
    islets: null,
    cr: Math.cos(rot),
    sr: Math.sin(rot),
    o1: 37.1 + (s % 997) * 0.173,
    o2: -11.3 + (s % 991) * 0.161,
    o3: 5.7 + (s % 983) * 0.149,
    o4: 71.9 - (s % 977) * 0.137,
  };
}

const clampN = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Build an island of a type within `room` m of land half-extent. */
function shape(type: number, ci: number, cj: number, seed: number, K: Cand, room: number, ring: number, biome: string, forced: boolean): Island | null {
  const I = base(type, ci, cj, seed, K, ring, biome, forced);
  const h1 = hash2(seed, ci, cj, 6110);
  const h2 = hash2(seed, ci, cj, 6111);
  const h3 = hash2(seed, ci, cj, 6112);
  const h4 = hash2(seed, ci, cj, 6113);
  switch (I.type) {
    case 'volcanic': {
      // cone R 600–1500 m at sea level, peak 300–900 m, crater ~0.11 R (≤ 120 m deep)
      I.elong = 1 + 0.14 * h2;
      const maxR = room / (I.elong * 1.17);
      if (maxR < 600) return null;
      I.R = clampN(K.home ? 900 + 500 * h1 : 600 + 900 * h1, 600, Math.min(1500, maxR));
      I.peak = clampN(I.R * (0.44 + 0.2 * h3), 300, 900);
      I.craterR = clampN(I.R * 0.11, 60, 200);
      I.craterDepth = Math.min(120, I.craterR * 0.85 + 22);
      I.rimY = I.peak;
      I.floorY = I.peak - I.craterDepth;
      I.hc = I.peak / Math.pow(1 - I.craterR / I.R, VOLC_P);
      I.land = I.R * I.elong * 1.17;
      I.ext = I.land + 460;
      break;
    }
    case 'cliff': {
      // plateau R 250–700 m at 60–140 m, sheer sides
      I.elong = 1 + 0.5 * h2;
      const maxL = room / 1.14;
      const L = clampN(260 + 520 * h1, 250, Math.min(800, maxL));
      if (L < 250) return null;
      I.R = L / Math.sqrt(I.elong);
      I.top = 60 + 80 * h3;
      I.peak = I.top * 1.04;
      I.land = L * 1.14;
      I.ext = I.land + 180;
      break;
    }
    case 'sandbar': {
      // 1.5–4 km long, 40–120 m wide, 1.5 m high
      I.width = 20 + 40 * h3;
      const maxL = room - I.width;
      if (maxL < 700) return null;
      I.R = clampN(750 + 1250 * h1, 700, Math.min(2000, maxL));
      I.bend = (h2 - 0.5) * 0.5;
      I.elong = I.R / I.width;
      I.peak = 1.5;
      I.land = I.R + I.width;
      I.ext = I.land + 720;
      break;
    }
    case 'resort': {
      // R 500–900 m (short semi-axis), stretched along a 1,400 m runway strip, beach ring, a hill for the hotels
      const A = clampN(880 + 320 * h1, 880, room / 1.09);
      if (A < 880) return null;
      const B = clampN(A / (1.3 + 0.35 * h2), 500, 900);
      I.R = B;
      I.elong = A / B;
      I.top = 4 + 2 * h3;
      I.hill = 16 + 18 * h4;
      I.hillU = (hash2(seed, ci, cj, 6114) - 0.5) * 0.6 * A;
      I.hillV = (hash2(seed, ci, cj, 6115) < 0.5 ? -1 : 1) * 0.56 * B;
      I.peak = I.top + I.hill;
      I.land = A * 1.09;
      I.ext = I.land + 970;
      const half = Math.min(720, 0.82 * A);
      I.runHalf = half;
      I.runway = { ax0: I.ax - I.cr * half, az0: I.az - I.sr * half, ax1: I.ax + I.cr * half, az1: I.az + I.sr * half, halfWidth: 45 };
      break;
    }
    case 'archipelago': {
      // 5–14 islets (R 40–300 m) over ~3 km; channels between them ≥ 250 m wide at 30 m depth (liners thread them)
      const hiS = Math.min(1500, room - 60);
      if (hiS < 700) return null;
      const S = clampN(900 + 600 * h1, 700, hiS);
      const want = clampN(Math.round(5 + 9 * h3 * (S / 1500)), 5, 14);
      const L: number[] = [];
      let peak = 0;
      for (let k = 0; k < want; k++) {
        const Rk = 40 + 260 * Math.pow(hash2(seed, ci * 31 + k, cj, 6120), 2) * (k === 0 ? 1 : 0.85);
        for (let t = 0; t < 24; t++) {
          const a = hash2(seed, ci * 97 + k, cj * 13 + t, 6121) * Math.PI * 2;
          const rr = Math.sqrt(hash2(seed, ci * 97 + k, cj * 13 + t, 6122)) * (S - Rk * 1.2);
          const x = K.x + Math.cos(a) * rr;
          const z = K.z + Math.sin(a) * rr;
          let fits = true;
          for (let j = 0; j < L.length; j += 4) {
            const d = Math.sqrt((L[j] - x) * (L[j] - x) + (L[j + 1] - z) * (L[j + 1] - z));
            if (d < (Rk + L[j + 2]) * 1.18 + 390) {
              fits = false;
              break;
            }
          }
          if (!fits) continue;
          const H = 3 + Rk * (0.05 + 0.06 * hash2(seed, ci * 7 + k, cj, 6123));
          L.push(x, z, Rk, H);
          if (H > peak) peak = H;
          break;
        }
      }
      if (L.length < 12) return null;
      I.islets = L;
      I.R = S;
      I.peak = peak;
      I.land = S;
      I.ext = S + 360;
      break;
    }
  }
  return I;
}

// ─────────────────────────────── names ───────────────────────────────

const WORDS = ['Gull', 'Salt', 'Lantern', 'Coral', 'Heron', 'Pelican', 'Mango', 'Opal', 'Saffron', 'Driftwood', 'Moon', 'Tern', 'Puffin', 'Amber', 'Pearl', 'Jade', 'Shell', 'Palm', 'Whale', 'Seal', 'Otter', 'Osprey', 'Marlin', 'Conch', 'Sandpiper', 'Albatross', 'Turtle', 'Kelp', 'Brine', 'Spindrift', 'Lark', 'Kingfisher', 'Cormorant', 'Dolphin', 'Starling', 'Sunset', 'Lagoon', 'Breaker', 'Mistral', 'Juniper', 'Cobalt', 'Lumen', 'Marigold', 'Wren', 'Pebble', 'Glass', 'Velvet', 'Tamsin'];
const FIRE_WORDS = ['Ember', 'Cinder', 'Ash', 'Smoke', 'Sulphur', 'Obsidian', 'Brimstone', 'Furnace', 'Scoria', 'Thunder', 'Kiln', 'Forge', 'Char', 'Flint', 'Ruby', 'Blaze', 'Pumice', 'Basalt'];
const SUFFIX: Readonly<Record<IslandType, readonly string[]>> = {
  archipelago: [' Keys', ' Isles', ' Cays', ' Skerries', 'reefs', ' Islets'],
  volcanic: [' Isle', 'crown', ' Peak', 'fell', ' Cone'],
  sandbar: [' Bar', ' Shoal', ' Sands', ' Spit', 'bank'],
  cliff: [' Rock', ' Stack', ' Head', 'crag', ' Bluff'],
  resort: [' Key', ' Cay', ' Island', 'haven', ' Lagoon'],
};

/** "Gull Key", "Saltreef", "Ember Isle", "Lantern Rock" (pure syllable / word generator). */
export function islandName(type: IslandType, seed: number, ci: number, cj: number): string {
  const words = type === 'volcanic' && hash2(seed, ci, cj, 6130) < 0.7 ? FIRE_WORDS : WORDS;
  const w = words[Math.floor(hash2(seed, ci, cj, 6131) * words.length)];
  if (type === 'volcanic' && hash2(seed, ci, cj, 6132) < 0.25) return `Mount ${w}`;
  const S = SUFFIX[type];
  const s = S[Math.floor(hash2(seed, ci, cj, 6133) * S.length)];
  return s.startsWith(' ') ? w + s : w + s.toLowerCase();
}

// ─────────────────────────────── queries ───────────────────────────────

/** Islands whose centre lies in the ABSOLUTE rectangle (memoized per cell: ~40 µs per new cell). */
export function islandsInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed, out: Island[] = []): Island[] {
  const cell = CONFIG.terrain.islands.cell;
  const i0 = Math.floor(minX / cell);
  const i1 = Math.floor(maxX / cell);
  const j0 = Math.floor(minZ / cell);
  const j1 = Math.floor(maxZ / cell);
  if ((i1 - i0 + 1) * (j1 - j0 + 1) > 40000) return out; // ≥ 800 km across: refuse (callers page their queries)
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) {
      const I = islandAtCell(i, j, seed);
      if (I && I.ax >= minX && I.ax <= maxX && I.az >= minZ && I.az <= maxZ) out.push(I);
    }
  return out;
}

/** Islands within `radius` m of an ABSOLUTE point, nearest first (≤ max). */
export function islandsNear(ax: number, az: number, radius: number, max = 64, seed = CONFIG.game.seed): { island: Island; dist: number }[] {
  const list = islandsInRect(ax - radius, az - radius, ax + radius, az + radius, seed);
  const out: { island: Island; dist: number }[] = [];
  for (const I of list) {
    const d = Math.sqrt((I.ax - ax) * (I.ax - ax) + (I.az - az) * (I.az - az));
    if (d <= radius) out.push({ island: I, dist: d });
  }
  out.sort((a, b) => a.dist - b.dist);
  if (out.length > max) out.length = max;
  return out;
}

/** The island by key ('3_-7'), or null. */
export function islandByKey(key: string, seed = CONFIG.game.seed): Island | null {
  const m = /^(-?\d+)_(-?\d+)$/.exec(key.trim());
  return m ? islandAtCell(Number(m[1]), Number(m[2]), seed) : null;
}

const HIT = newIsleHit();

/**
 * The island whose land (or shallows within `reach` m of its shore) holds an ABSOLUTE point, or null. Fills `out`
 * when given (the surface there).
 */
export function islandAt(ax: number, az: number, reach = 0, seed = CONFIG.game.seed, out: IsleHit = HIT): Island | null {
  islandSample(ax, az, seed, out);
  if (!out.island) return null;
  return out.coast >= -reach ? out.island : null;
}

/**
 * O02 · SH03 hook: the shallows of an island at an ABSOLUTE point (ships run aground): depth of the island's ground
 * under the sea level (m) where it is shallower than `maxDepth` (default 12), else NaN. NaN on dry land too.
 */
export function shoalAt(ax: number, az: number, maxDepth = 12, seed = CONFIG.game.seed): number {
  const h = islandSample(ax, az, seed, HIT);
  if (!HIT.island || h >= 0 || h < -maxDepth) return NaN;
  return -h;
}

// ─────────────────────────────── per-sample terrain ───────────────────────────────

const NB: Island[] = [];
let nbKey = NaN;
let nbSeed = NaN;
let nbGen = -1;

/** Islands whose influence may touch the 4 km cell of a point (3×3 cells; cached for consecutive samples). */
function neighbourhood(ax: number, az: number, seed: number): Island[] {
  checkSeed(seed);
  const cell = CONFIG.terrain.islands.cell;
  const ci = Math.floor(ax / cell);
  const cj = Math.floor(az / cell);
  const key = cellKey(ci, cj);
  if (key === nbKey && seed === nbSeed && gen === nbGen) return NB;
  nbKey = key;
  nbSeed = seed;
  nbGen = gen;
  NB.length = 0;
  const x0 = ci * cell;
  const z0 = cj * cell;
  for (let dj = -1; dj <= 1; dj++)
    for (let di = -1; di <= 1; di++) {
      const I = islandAtCell(ci + di, cj + dj, seed);
      if (!I) continue;
      const ex = (I.ax < x0 ? x0 : I.ax > x0 + cell ? x0 + cell : I.ax) - I.ax;
      const ez = (I.az < z0 ? z0 : I.az > z0 + cell ? z0 + cell : I.az) - I.az;
      if (ex * ex + ez * ez > I.ext * I.ext) continue;
      NB.push(I);
    }
  // islands may have changed (seed / reset) while the key stayed: `islandAtCell` refreshed the caches above
  nbGen = gen;
  return NB;
}

const ONE = newIsleHit();

/**
 * Island surface at an ABSOLUTE sea point: the highest island surface there (−1e9 when none is near). Fills `out`:
 * the winning island's code / q / cliff / dune / k and the signed shore distance of the nearest evaluated island
 * (> 0 on its land). ~20 ns when no island is near, ~0.2 µs on one.
 */
export function islandSample(ax: number, az: number, seed: number, out: IsleHit): number {
  out.code = 0;
  out.h = -1e9;
  out.q = 9;
  out.coast = -1e9;
  out.cliff = 0;
  out.dune = 0;
  out.k = 0;
  out.island = null;
  if (!CONFIG.terrain.islands.on) return -1e9;
  ISLAND_STATS.samples++;
  const list = neighbourhood(ax, az, seed);
  if (list.length === 0) return -1e9;
  const n = noiseFor(seed);
  for (let i = 0; i < list.length; i++) {
    const I = list[i];
    const dx = ax - I.ax;
    const dz = az - I.az;
    if (dx * dx + dz * dz >= I.ext * I.ext) continue;
    ISLAND_STATS.evaluated++;
    let h: number;
    switch (I.code) {
      case 2:
        h = volcanic(I, n, ax, az, dx, dz, ONE);
        break;
      case 3:
        h = sandbar(I, n, ax, az, dx, dz, ONE);
        break;
      case 4:
        h = cliffIsle(I, n, ax, az, dx, dz, ONE);
        break;
      case 5:
        h = resort(I, n, ax, az, dx, dz, ONE);
        break;
      default:
        h = archipelago(I, n, ax, az, ONE);
    }
    if (ONE.coast > out.coast) out.coast = ONE.coast;
    if (h > out.h) {
      out.h = h;
      out.code = I.code;
      out.q = ONE.q;
      out.cliff = ONE.cliff;
      out.dune = ONE.dune;
      out.k = ONE.k;
      out.island = I;
    }
  }
  return out.h;
}

/** Concave cone exponent (steep summit, gentle apron). */
const VOLC_P = 1.8;

function volcanic(I: Island, n: Noise2, ax: number, az: number, dx: number, dz: number, o: IsleHit): number {
  const u = (dx * I.cr + dz * I.sr) / I.elong;
  const v = -dx * I.sr + dz * I.cr;
  const r = Math.sqrt(u * u + v * v);
  const inv = r > 1e-3 ? 1 / r : 0;
  const ux = u * inv;
  const vz = v * inv;
  const wob = 1 + 0.11 * n.n(ux * 1.7 + I.o1, vz * 1.7 + I.o2) + 0.045 * n.n(ax / 140 + I.o3, az / 140 + I.o4);
  const q = r / (I.R * wob);
  // metres along the ray from the centre to the shoreline (u was squashed by elong): real offshore distances
  const rm = Math.sqrt(dx * dx + dz * dz);
  const Rray = q > 1e-3 ? rm / q : I.R * wob;
  let h: number;
  if (q < 1) {
    const qc = I.craterR / I.R;
    const Hc = I.hc;
    h = Hc * Math.pow(1 - q, VOLC_P);
    // lava channels / gullies radiating down the mid slopes
    const g = n.n(ux * 5.5 + I.o3, vz * 5.5 + I.o4 + q * 2.2);
    if (g > 0) h -= Hc * 0.055 * g * sstep(qc * 1.4, 0.4, q) * (1 - sstep(0.75, 0.97, q));
    // crater bowl under the rim (smooth minimum: a crisp lip)
    const rr = r / I.craterR;
    if (rr < 2.2) h = smin(h, I.floorY + I.craterDepth * Math.pow(rr, 2.4), 12);
    o.k = 1 - sstep(0.8, 1.05, rr);
  } else {
    const s = (q - 1) * Rray;
    h = -(0.35 * s + 120 * sstep(0, 450, s));
    o.k = 0;
  }
  o.q = q;
  o.coast = (1 - q) * Rray;
  o.cliff = 0;
  o.dune = 0;
  return h;
}

function cliffIsle(I: Island, n: Noise2, ax: number, az: number, dx: number, dz: number, o: IsleHit): number {
  const u = (dx * I.cr + dz * I.sr) / I.elong;
  const v = -dx * I.sr + dz * I.cr;
  const r = Math.sqrt(u * u + v * v);
  const inv = r > 1e-3 ? 1 / r : 0;
  const Rs = I.R * Math.sqrt(I.elong) / I.elong; // short semi-axis (u is divided by elong)
  const wob = 1 + 0.08 * n.n(u * inv * 1.9 + I.o1, v * inv * 1.9 + I.o2) + 0.05 * n.n(ax / 70 + I.o3, az / 70 + I.o4);
  const q = r / (Rs * wob);
  const rm = Math.sqrt(dx * dx + dz * dz);
  const Rray = q > 1e-3 ? rm / q : Rs * wob;
  let h: number;
  const qe = 0.9;
  if (q < 1) {
    const dome = I.top * (1 + 0.04 * n.n(ax / 160 + I.o2, az / 160 + I.o1)) - I.top * 0.07 * q * q;
    if (q < qe) h = dome;
    else if (q < 0.985) h = 0.6 + (dome - 0.6) * (1 - sstep(0, 1, (q - qe) / (0.985 - qe)));
    else h = 0.6 * (1 - sstep(0.985, 1, q));
    o.cliff = sstep(qe - 0.04, qe + 0.01, q);
  } else {
    const s = (q - 1) * Rray;
    h = -(0.9 * s + 70 * sstep(0, 160, s));
    o.cliff = 1;
  }
  o.q = q;
  o.coast = (1 - q) * Rray;
  o.dune = 0;
  o.k = 0;
  return h;
}

function resort(I: Island, n: Noise2, ax: number, az: number, dx: number, dz: number, o: IsleHit): number {
  const u = dx * I.cr + dz * I.sr;
  const v = -dx * I.sr + dz * I.cr;
  const A = I.R * I.elong;
  const B = I.R;
  const eu = u / A;
  const ev = v / B;
  const re = Math.sqrt(eu * eu + ev * ev);
  const inv = re > 1e-6 ? 1 / re : 0;
  const wob = 1 + 0.07 * n.n(eu * inv * 1.6 + I.o1, ev * inv * 1.6 + I.o2) + 0.03 * n.n(ax / 90 + I.o3, az / 90 + I.o4);
  const q = re / wob;
  const rm = Math.sqrt(dx * dx + dz * dz);
  const Rray = q > 1e-3 ? rm / q : B * wob;
  let h: number;
  let k = 0;
  if (q < 1) {
    const hu = u - I.hillU;
    const hv = v - I.hillV;
    const hs = 0.3 * B;
    let hin = I.top + I.hill * Math.exp(-(hu * hu + hv * hv) / (hs * hs)) + 0.5 * n.n(ax / 60 + I.o2, az / 60 + I.o3);
    // the runway strip along the long axis stays level
    const half = I.runHalf;
    const av = v < 0 ? -v : v;
    const au = u < 0 ? -u : u;
    k = (1 - sstep(45, 75, av)) * (1 - sstep(half, half + 40, au));
    if (k > 0) hin += (I.top - hin) * k;
    h = hin * (1 - sstep(0.8, 1, q));
  } else {
    // a turquoise lagoon shelf, then the dive below the deepest seabed before `ext` ends
    const s = (q - 1) * Rray;
    h = -(0.03 * s + 26 * sstep(120, 700, s) + 180 * sstep(650, 950, s));
  }
  o.q = q;
  o.coast = (1 - q) * Rray;
  o.cliff = 0;
  o.dune = 0;
  o.k = k;
  return h;
}

function sandbar(I: Island, n: Noise2, ax: number, az: number, dx: number, dz: number, o: IsleHit): number {
  const u = dx * I.cr + dz * I.sr;
  const v = -dx * I.sr + dz * I.cr;
  const Lh = I.R;
  const uu = u < -Lh ? -Lh : u > Lh ? Lh : u;
  const f = uu / Lh;
  const vc = I.bend * Lh * (f * f - 0.33);
  const du = u - uu;
  const dv = v - vc;
  const f4 = f * f * f * f;
  const Wt = I.width * (1 - 0.55 * f4);
  const Hc = 1.5 * (1 - 0.45 * f4);
  const d = Math.sqrt(du * du + dv * dv) * (1 + 0.15 * n.n(ax / 80 + I.o1, az / 80 + I.o2));
  let h: number;
  let k = 0;
  if (d < Wt) {
    const t = d / Wt;
    k = 1 - t;
    h = Hc * (1 - Math.pow(t, 2.5)) + 0.08 * n.n(ax / 9 + I.o3, az / 9 + I.o4) * k;
  } else {
    // the shoal (ships run aground), then the dive below the deepest seabed before `ext` ends
    const s = d - Wt;
    h = -(0.02 * s + 14 * sstep(30, 450, s) + 180 * sstep(450, 700, s));
  }
  o.q = d / Wt;
  o.coast = Wt - d;
  o.cliff = 0;
  o.dune = d < Wt ? 1 : 0;
  o.k = k;
  return h;
}

function archipelago(I: Island, n: Noise2, ax: number, az: number, o: IsleHit): number {
  const L = I.islets;
  let best = -1e9;
  let bq = 9;
  let bc = -1e9;
  if (L) {
    for (let k = 0; k < L.length; k += 4) {
      const ddx = ax - L[k];
      const ddz = az - L[k + 1];
      const R = L[k + 2];
      const lim = R * 1.25 + 275;
      const d2 = ddx * ddx + ddz * ddz;
      if (d2 > lim * lim) continue;
      const r = Math.sqrt(d2);
      const inv = r > 1e-3 ? 1 / r : 0;
      const ok = k * 0.37;
      const wob = 1 + 0.17 * n.n(ddx * inv * 1.6 + I.o1 + ok, ddz * inv * 1.6 + I.o2 - ok) + 0.05 * n.n(ax / 45 + I.o3, az / 45 + I.o4);
      const Rw = R * wob;
      const q = r / Rw;
      let h: number;
      if (q < 1) {
        const w = 1 - q * q;
        h = L[k + 3] * w * Math.sqrt(w);
      } else {
        const s = (q - 1) * Rw;
        h = -(0.12 * s + 40 * sstep(0, 120, s) + 170 * sstep(120, 260, s));
      }
      const c = (1 - q) * Rw;
      if (c > bc) bc = c;
      if (h > best) {
        best = h;
        bq = q;
      }
    }
  }
  o.q = bq;
  o.coast = bc;
  o.cliff = 0;
  o.dune = 0;
  o.k = 0;
  return best;
}
