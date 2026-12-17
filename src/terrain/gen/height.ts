import { applyMods } from './mods';
import { CONFIG } from '../../config';
import { BIOMES, biomeIndexOf, mixOn } from '../biomes/registry';
import { notchCarve, resetCaveSites } from './notch';
import type { GenSample } from '../biomes/types';
import { biomeFieldForRect, newBiomeMix, sampleBiome } from './field';
import { features, newSeaInfo, resetGeoCaches, SHORE_Z, seaSigned } from './geo';
import { hash2, mix, noiseFor, sstep, type Noise2 } from './noise';
import { newRiverInfo, riverCarve, riverField } from './river';
import { PAD_HOOK } from '../../features/airports/padHook'; // T5 hook (S02)
import { LM_PAD } from '../sites/padHook'; // W05-b: landmark pads (installed by sites/lattice.ts)
import { lakeCityDredge } from '../../features/biome-lakecity/gen'; // B01: dredged harbour / marina / ferry channel
import { harbourDredge, resetHarbourCaches } from './harbour';
import { beachLift, cliffBoostBase, resetSaltCaches } from './saltflats';
import { resetForestSites } from './forestSites';
import { resetVioletSites } from './violetSites';
import { resetJungleSites } from './jungleSites';
import { resetAlpineSites } from './alpineSites';
import { islandSample, newIsleHit, quayCarve, resetIslandCaches } from './islands';
import { len2 } from '../../core/math';
import { voxBlend, voxCentre, voxQuant, voxWeight } from './voxel'; // T4 hook (B22)
import { wetlandDepthEstimate } from './wetland'; // B10: swamp water counts as offshore
import { wetlandAny } from './waterGlow';

/**
 * NATURAL terrain height (before highway corridor carving) in ABSOLUTE coordinates. PURE + worker-safe.
 *
 * Layers: seas (W01 geo.ts: the Halcyon Sea around the old west + south coasts, noise seas anywhere beyond ~9 km;
 * wiggle, headland, cove, cliffs, dunes, islets) → continentalness (flat suburbs/farmland near the city and coast,
 * rolling hills, ridged mountains up to ~950 m, valleys, mesas) → the Summit peak → lakes in basins → flat zones
 * blended to the city/airport ground.
 *
 * `baseHeight(ax, az)` is imported by the highway generator (route planning): keep it fast (~1–2 µs).
 */

// The part-3 coastline + seeded coast features live in geo.ts now; re-exported for existing importers
// (the highway's terrainSample reads southShoreZ / westShoreX through `import * as TH`).
export { features, SHORE_Z, southShoreZ, westShoreX, type FeatureSet } from './geo';

// City beach profile (mirrors the world module's city beach so the coast continues seamlessly).
export const SEA_WALL_Z = 300; // promenade sea wall centre line
export const SAND_TOP = 0.85;
const BEACH_START_Z = SEA_WALL_Z + 0.4;

export interface TerrainInfo {
  h: number;
  /** Signed inland distance from the coastline (m); < 0 offshore. */
  coast: number;
  /** 0..1 cliffiness of the nearest coast. */
  cliff: number;
  /** 0..1 mountain mask. */
  mtn: number;
  /** Signed distance to the city/airport rectangles (m); < 0 inside. */
  flat: number;
  /** Signed distance to the city rectangle only. */
  city: number;
  /** Lake water level, or NaN. */
  lake: number;
  /** Normalised radius inside the nearest lake (r / R); 9 when none. */
  lakeR: number;
  /** 0..1 weight of the city sea-wall coast zone. */
  zone: number;
  /** 0..1 dune factor. */
  dune: number;
  /** 0..1 relief scale (0 next to the city/airport). */
  relief: number;
  /** W01: distance to the nearest river channel centreline (m), 1e9 when none. */
  river: number;
  /** W01: river water level (m), NaN when none. */
  riverLevel: number;
  // ── W03: the shared generator sample (GenSample fields) + the biome mix at the point ──
  /** Continentalness, valley factor, warped coordinates, temperate hill amplitude (0 / 1 / ax / az / 0 offshore). */
  cont: number;
  valley: number;
  wx: number;
  wz: number;
  hillAmp: number;
  /** Biome mix (indices into BIOMES): a weight 1 − bt − bu, b weight bt, c weight bu. */
  ba: number;
  bb: number;
  bt: number;
  bc: number;
  bu: number;
  // ── O02: islands (gen/islands.ts) — the island whose surface makes this point (0 = none) ──
  /** ISLE code (1 archipelago, 2 volcanic, 3 sandbar, 4 cliff, 5 resort), 0 = not an island. */
  isle: number;
  /** Normalised island radius (1 = its shoreline). */
  isleQ: number;
  /** Island extra 0..1: volcanic crater, resort runway strip, sandbar crest. */
  isleK: number;
}

export function newInfo(): TerrainInfo {
  return {
    h: 0, coast: 0, cliff: 0, mtn: 0, flat: 0, city: 0, lake: NaN, lakeR: 9, zone: 0, dune: 0, relief: 0, river: 1e9, riverLevel: NaN,
    cont: 0, valley: 1, wx: 0, wz: 0, hillAmp: 0, ba: 0, bb: 0, bt: 0, bc: 0, bu: 0, isle: 0, isleQ: 9, isleK: 0,
  };
}

/**
 * W03 · Per-vertex TerrainInfo storage for the tile / chunk builders (pass 1 samples heights, pass 2 shades). Float32
 * like before (shading reads the same rounded values the pre-W03 builders stored). One grid per size, reused (a
 * worker builds one thing at a time).
 */
export class InfoGrid {
  readonly coast: Float32Array;
  readonly cliff: Float32Array;
  readonly mtn: Float32Array;
  readonly flat: Float32Array;
  readonly city: Float32Array;
  readonly lake: Float32Array;
  readonly lakeR: Float32Array;
  readonly zone: Float32Array;
  readonly dune: Float32Array;
  readonly river: Float32Array;
  readonly riverLevel: Float32Array;
  readonly relief: Float32Array;
  readonly cont: Float32Array;
  readonly valley: Float32Array;
  readonly wx: Float32Array;
  readonly wz: Float32Array;
  readonly hillAmp: Float32Array;
  readonly ba: Uint8Array;
  readonly bb: Uint8Array;
  readonly bc: Uint8Array;
  readonly bt: Float32Array;
  readonly bu: Float32Array;
  readonly isle: Uint8Array;
  readonly isleQ: Float32Array;
  readonly isleK: Float32Array;
  constructor(readonly size: number) {
    const f = () => new Float32Array(size);
    this.coast = f();
    this.cliff = f();
    this.mtn = f();
    this.flat = f();
    this.city = f();
    this.lake = f();
    this.lakeR = f();
    this.zone = f();
    this.dune = f();
    this.river = f();
    this.riverLevel = f();
    this.relief = f();
    this.cont = f();
    this.valley = f();
    this.wx = f();
    this.wz = f();
    this.hillAmp = f();
    this.ba = new Uint8Array(size);
    this.bb = new Uint8Array(size);
    this.bc = new Uint8Array(size);
    this.bt = f();
    this.bu = f();
    this.isle = new Uint8Array(size);
    this.isleQ = f();
    this.isleK = f();
  }
  private static cache = new Map<number, InfoGrid>();
  /** The shared grid of this size (valid until the next build of the same size on this thread). */
  static of(size: number): InfoGrid {
    let g = InfoGrid.cache.get(size);
    if (!g) {
      g = new InfoGrid(size);
      InfoGrid.cache.set(size, g);
    }
    return g;
  }
  save(v: number, s: TerrainInfo): void {
    this.coast[v] = s.coast;
    this.cliff[v] = s.cliff;
    this.mtn[v] = s.mtn;
    this.flat[v] = s.flat;
    this.city[v] = s.city;
    this.lake[v] = s.lake;
    this.lakeR[v] = s.lakeR;
    this.zone[v] = s.zone;
    this.dune[v] = s.dune;
    this.river[v] = s.river;
    this.riverLevel[v] = s.riverLevel;
    this.relief[v] = s.relief;
    this.cont[v] = s.cont;
    this.valley[v] = s.valley;
    this.wx[v] = s.wx;
    this.wz[v] = s.wz;
    this.hillAmp[v] = s.hillAmp;
    this.ba[v] = s.ba;
    this.bb[v] = s.bb;
    this.bc[v] = s.bc;
    this.bt[v] = s.bt;
    this.bu[v] = s.bu;
    this.isle[v] = s.isle;
    this.isleQ[v] = s.isleQ;
    this.isleK[v] = s.isleK;
  }
  /** Restores everything but `h` (the builders keep heights in their own grid). */
  load(v: number, s: TerrainInfo): void {
    s.coast = this.coast[v];
    s.cliff = this.cliff[v];
    s.mtn = this.mtn[v];
    s.flat = this.flat[v];
    s.city = this.city[v];
    s.lake = this.lake[v];
    s.lakeR = this.lakeR[v];
    s.zone = this.zone[v];
    s.dune = this.dune[v];
    s.river = this.river[v];
    s.riverLevel = this.riverLevel[v];
    s.relief = this.relief[v];
    s.cont = this.cont[v];
    s.valley = this.valley[v];
    s.wx = this.wx[v];
    s.wz = this.wz[v];
    s.hillAmp = this.hillAmp[v];
    s.ba = this.ba[v];
    s.bb = this.bb[v];
    s.bc = this.bc[v];
    s.bt = this.bt[v];
    s.bu = this.bu[v];
    s.isle = this.isle[v];
    s.isleQ = this.isleQ[v];
    s.isleK = this.isleK[v];
  }
}

// ─────────────────────────────── W03 · biome mix + GenSample ───────────────────────────────

const MIXS = newBiomeMix();
let rectOn = false;
let rx0 = 0;
let rz0 = 0;
let rx1 = 0;
let rz1 = 0;
let rectA = 0;

/**
 * W03 fast path: a builder announces the ABSOLUTE rectangle it is about to sample (incl. borders / probes). When the
 * W02 field guarantees it is ONE biome, points inside skip the per-sample field lookup (exact: a uniform claim is
 * rigorous, so tiles, chunks and scatter agree whichever path they take). Points outside (lake settling, power-line
 * nodes…) still sample. Always pair with `endGenRect()`.
 */
export function beginGenRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed): void {
  rectOn = false;
  if (!mixOn()) return;
  const rf = biomeFieldForRect(minX, minZ, maxX, maxZ, seed);
  if (!rf.uniform) return;
  rectOn = true;
  rx0 = minX;
  rz0 = minZ;
  rx1 = maxX;
  rz1 = maxZ;
  rectA = rf.a;
}
export function endGenRect(): void {
  rectOn = false;
}
/** T4 hook (B22): the biome index the current gen rect is uniformly made of, or −1 (mixed / none announced). */
export function genRectBiome(): number {
  return rectOn ? rectA : -1;
}

/** The biome mix at a point into info.ba…bu (all 0 while every def is the temperate default: nothing to choose). */
export function mixInto(ax: number, az: number, seed: number, out: TerrainInfo): void {
  if (!mixOn()) {
    out.ba = out.bb = out.bc = 0;
    out.bt = out.bu = 0;
    return;
  }
  if (rectOn && ax >= rx0 && ax <= rx1 && az >= rz0 && az <= rz1) {
    out.ba = out.bb = out.bc = rectA;
    out.bt = out.bu = 0;
    return;
  }
  const m = sampleBiome(ax, az, seed, MIXS);
  out.ba = m.a;
  out.bb = m.b;
  out.bt = m.t;
  out.bc = m.c;
  out.bu = m.u;
}

/** A fresh GenSample (fill with `genFromInfo`). */
export function newGen(seed = CONFIG.game.seed): GenSample {
  return {
    ax: 0, az: 0, r: 0, bearing: 0, wx: 0, wz: 0, cont: 0, valley: 1, c: 0, cliff: 0, river: 1e9, relief: 0, seed, n: noiseFor(seed),
    mtn: 0, hillAmp: 0, flat: 0, city: 0, w: 1, lakeR: 9,
  };
}

/** Fill a GenSample from a sampled TerrainInfo (weight `w` = the dominant biome's). */
export function genFromInfo(g: GenSample, ax: number, az: number, info: TerrainInfo, seed: number): GenSample {
  g.ax = ax;
  g.az = az;
  g.r = Math.sqrt(ax * ax + az * az);
  const b = (Math.atan2(ax, -az) * 180) / Math.PI;
  g.bearing = b < 0 ? b + 360 : b;
  g.wx = info.wx;
  g.wz = info.wz;
  g.cont = info.cont;
  g.valley = info.valley;
  g.c = info.coast;
  g.cliff = info.cliff;
  g.river = info.river;
  g.relief = info.relief;
  if (g.seed !== seed) {
    g.seed = seed;
    g.n = noiseFor(seed);
  }
  g.mtn = info.mtn;
  g.hillAmp = info.hillAmp;
  g.flat = info.flat;
  g.city = info.city;
  g.w = 1 - info.bt - info.bu;
  g.lakeR = info.lakeR; // B03: cabins by the lakes (cluster masks)
  return g;
}

const GEN = newGen();

/** Land height of the biome mix: the dominant def, plus the other slots' DIFFERING height functions weighted in. */
function landOf(info: TerrainInfo, g: GenSample): number {
  const A = BIOMES[info.ba];
  if (!A) return 0;
  const hA = A.height(g);
  let land = hA;
  const t = info.bt;
  const u = info.bu;
  if (t > 0) {
    const B = BIOMES[info.bb];
    if (B && B.height !== A.height) {
      g.w = t;
      land += (B.height(g) - hA) * t;
    }
  }
  if (u > 0) {
    const C = BIOMES[info.bc];
    if (C && C.height !== A.height) {
      g.w = u;
      land += (C.height(g) - hA) * u;
    }
  }
  g.w = 1 - t - u;
  return land;
}

/** Weighted water multiplier (`lakes` / `rivers`) of the mix. */
function waterMul(info: TerrainInfo, key: 'lakes' | 'rivers'): number {
  const A = BIOMES[info.ba];
  const ma = A ? A[key] : 1;
  let m = ma;
  if (info.bt > 0) m += ((BIOMES[info.bb]?.[key] ?? 1) - ma) * info.bt;
  if (info.bu > 0) m += ((BIOMES[info.bc]?.[key] ?? 1) - ma) * info.bu;
  return m;
}
const LAKE_MIX = newInfo();

const SCRATCH = newInfo();

/** Natural terrain height (m) at ABSOLUTE (ax, az). */
export function baseHeight(ax: number, az: number, seed = CONFIG.game.seed): number {
  return sampleTerrain(ax, az, SCRATCH, seed);
}

// ─────────────────────────────── coast distance ───────────────────────────────

const SEA = newSeaInfo();
const RAW_SEA = newSeaInfo();
const RIV = newRiverInfo();
const ISH = newIsleHit();

/** Signed inland distance to the nearest sea (m, < 0 offshore) — W01 geo.seaSigned(…).c. */
export function coastDistance(ax: number, az: number, seed = CONFIG.game.seed): number {
  return seaSigned(ax, az, seed, SEA).c;
}

/** Metres offshore (0 over land). B10: wetland water (swamp ponds, bayous, flooded forest) reads 12 m + 10 × depth. */
export function oceanDistanceAbs(ax: number, az: number, seed = CONFIG.game.seed): number {
  const c = coastDistance(ax, az, seed);
  if (c < 0) return -c;
  if (wetlandAny()) {
    const d = wetlandDepthEstimate(ax, az, seed);
    if (d > 0.02) return 12 + d * 10;
  }
  return 0;
}

/** The world module's city beach profile (z only + a gentle x undulation), valid for z > the sea wall. */
export function cityBeach(ax: number, az: number): number {
  const und = 0.1 * Math.sin(ax * 0.021 + 1.3) + 0.06 * Math.sin(ax * 0.057 + 0.4);
  if (az <= BEACH_START_Z) return SAND_TOP;
  if (az < SHORE_Z) {
    const t = (az - BEACH_START_Z) / (SHORE_Z - BEACH_START_Z);
    return SAND_TOP * (1 - t) + und * Math.sin(t * Math.PI);
  }
  if (az < 365) return -0.9 * ((az - SHORE_Z) / 30) + und * 0.5;
  if (az < 420) {
    const t = (az - 365) / 55;
    return -0.9 - 5.1 * (t * t * (3 - 2 * t));
  }
  return -6 - Math.min(3, (az - 420) * 0.012);
}

/** Signed distance to an axis-aligned rectangle (> 0 outside). */
export function rectDist(ax: number, az: number, r: { minX: number; maxX: number; minZ: number; maxZ: number }): number {
  const dx = Math.max(r.minX - ax, ax - r.maxX);
  const dz = Math.max(r.minZ - az, az - r.maxZ);
  if (dx <= 0 && dz <= 0) return Math.max(dx, dz);
  const ox = dx > 0 ? dx : 0;
  const oz = dz > 0 ? dz : 0;
  return Math.sqrt(ox * ox + oz * oz);
}

// ─────────────────────────────── islets ───────────────────────────────

interface Islet {
  x: number;
  z: number;
  R: number;
  H: number;
}
const isletCache = new Map<number, Islet | null>();
let isletSeed = NaN;

function isletAt(seed: number, ci: number, cj: number): Islet | null {
  if (isletSeed !== seed || isletCache.size > 30000) {
    isletCache.clear();
    isletSeed = seed;
  }
  const key = ci * 131071 + cj;
  const hit = isletCache.get(key);
  if (hit !== undefined) return hit;
  let res: Islet | null = null;
  const T = CONFIG.terrain.islet;
  if (hash2(seed, ci, cj, 301) < T.chance) {
    const x = (ci + 0.15 + 0.7 * hash2(seed, ci, cj, 302)) * T.cell;
    const z = (cj + 0.15 + 0.7 * hash2(seed, ci, cj, 303)) * T.cell;
    const c = coastDistance(x, z, seed);
    const F = features(seed);
    const nearCove = Math.abs(x - F.coveX) < 900 && z > SHORE_Z - 400 && z < SHORE_Z + 1200;
    const nearPier = Math.abs(x - F.pierX) < 500 && z < SHORE_Z + 800;
    const nearCity = x > -800 && x < 1600 && z < 1100; // keep the city's sea view to the env's own islands
    if (c < -170 && c > -1900 && !nearCove && !nearPier && !nearCity) {
      const hR = hash2(seed, ci, cj, 304);
      res = { x, z, R: 38 + 125 * hR, H: 6 + 30 * Math.pow(hash2(seed, ci, cj, 305), 1.4) * (0.5 + hR) };
    }
  }
  isletCache.set(key, res);
  return res;
}

/** Islet heights (max over the 3×3 cells); each islet is a seamount whose skirt meets the seabed `hSea`. */
function isletHeight(n: Noise2, seed: number, ax: number, az: number, hSea: number): number {
  const cell = CONFIG.terrain.islet.cell;
  const ci = Math.floor(ax / cell);
  const cj = Math.floor(az / cell);
  let best = -1e9;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const isl = isletAt(seed, ci + di, cj + dj);
      if (!isl) continue;
      const dx = ax - isl.x;
      const dz = az - isl.z;
      const r2 = (dx * dx + dz * dz) / (isl.R * isl.R);
      if (r2 >= 6.76) continue;
      let s: number;
      if (r2 < 1.44) {
        const wob = 1 + 0.28 * n.n(ax / 48 + isl.x * 0.013, az / 48 - isl.z * 0.011);
        const q = 1 - r2 / 1.44;
        s = isl.H * Math.pow(q, 1.6) * wob - 3.5;
      } else {
        // seamount skirt: from the islet's toe (−3.5 m at 1.2 R) down to the seabed at 2.6 R (W01 deep basins)
        if (hSea >= -3.5) continue;
        s = mix(-3.5, hSea, sstep(1.2, 2.6, Math.sqrt(r2)));
      }
      if (s > best) best = s;
    }
  }
  return best;
}

// ─────────────────────────────── lakes ───────────────────────────────

export interface Lake {
  key: number;
  x: number;
  z: number;
  R: number;
  W: number;
  level: number;
  depth: number;
  /** O01: body id 'lake.<key>' and name, filled lazily on the main thread (gen/water.ts lakeId / lakeName). */
  id?: string;
  name?: string;
}
const lakeCache = new Map<number, Lake | null>();
let lakeSeed = NaN;
const LAKE_INFO = newInfo();

export function lakeAtCell(seed: number, ci: number, cj: number): Lake | null {
  if (lakeSeed !== seed || lakeCache.size > 20000) {
    lakeCache.clear();
    lakeSeed = seed;
  }
  const key = ci * 65521 + cj;
  const hit = lakeCache.get(key);
  if (hit !== undefined) return hit;
  let res: Lake | null = null;
  const T = CONFIG.terrain.lake;
  let chance = T.chance;
  if (mixOn()) {
    // W03: per-biome lake multiplier (violet × 1.3, desert 0…) from the mix at the cell centre
    mixInto((ci + 0.5) * T.cell, (cj + 0.5) * T.cell, seed, LAKE_MIX);
    chance *= waterMul(LAKE_MIX, 'lakes');
  }
  if (hash2(seed, ci, cj, 401) < chance) {
    const R = 110 + 230 * hash2(seed, ci, cj, 402);
    let x = (ci + 0.22 + 0.56 * hash2(seed, ci, cj, 403)) * T.cell;
    let z = (cj + 0.22 + 0.56 * hash2(seed, ci, cj, 404)) * T.cell;
    const c0 = coastDistance(x, z, seed);
    const cityD = rectDist(x, z, CONFIG.world.cityBounds);
    const airD = rectDist(x, z, CONFIG.world.airportBounds);
    const F = features(seed);
    const sd = len2(x - F.summitX, z - F.summitZ);
    if (c0 > 1300 && cityD > 1500 && airD > 1200 && sd > 2900) {
      // settle into the lowest of 7 candidates (basins)
      let h0 = rawHeight(x, z, LAKE_INFO, seed);
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * Math.PI * 2 + 0.3;
        const px = x + Math.cos(a) * R * 0.6;
        const pz = z + Math.sin(a) * R * 0.6;
        const hk = rawHeight(px, pz, LAKE_INFO, seed);
        if (hk < h0) {
          h0 = hk;
          x = px;
          z = pz;
        }
      }
      let rimMin = 1e9;
      let rimMax = -1e9;
      for (let k = 0; k < 10; k++) {
        const a = (k / 10) * Math.PI * 2;
        const hk = rawHeight(x + Math.cos(a) * R * 1.3, z + Math.sin(a) * R * 1.3, LAKE_INFO, seed);
        if (hk < rimMin) rimMin = hk;
        if (hk > rimMax) rimMax = hk;
      }
      let level = h0 + 2.2;
      // T4 hook (B22): voxel lakes sit on 4 m multiples (0.5 m under the next block top, gen/voxel.ts)
      if (voxIx() >= 0 && mixOn() && voxWeight(VOXEL_IX, LAKE_MIX.ba, LAKE_MIX.bb, LAKE_MIX.bc, LAKE_MIX.bt, LAKE_MIX.bu) > 0) level = 4 * Math.round(level / 4);
      // O01: lakes at any height (4 m … CONFIG.terrain.lake.maxLevel, glacier lakes in the high ranges)
      if (level > 4 && level < (T.maxLevel ?? 720) && rimMin > level - 3.0 && rimMax - rimMin < 120) {
        res = { key, x, z, R, W: 46 + 0.15 * R, level, depth: 3 + 7 * hash2(seed, ci, cj, 405) };
      }
    }
  }
  lakeCache.set(key, res);
  return res;
}

/**
 * W03: forget the cached islets / lakes / lake neighbourhood (they depend on the biome mapping: lake multipliers).
 * Call after the mapping changes (`biome force`, live def edits).
 */
export function resetHeightCaches(): void {
  isletCache.clear();
  lakeCache.clear();
  nbKey = NaN;
  resetGeoCaches(); // W03-b: a forced biome may change the seas
  resetHarbourCaches(); // O01: harbour sites follow the seas
  resetForestSites(); // B03: lookouts / logging camps follow the forest
  resetVioletSites(); // B14-b: walkways / lodges / domes / arches / pillar gardens follow the violet forest
  resetJungleSites(); // B06-rope: rope bridges follow the jungle (its ravines are pure)
  resetAlpineSites(); // B04: ski resorts / avalanche zones follow the alps
  resetIslandCaches(); // O02: island types follow the ring / biome mapping and the seas
  resetCaveSites(); // W06: cave mouths follow the desert
  resetSaltCaches(); // B11: salt sites / Speed Strips follow the salt flats
  DESERT_IX = -2;
}

/** Lakes whose influence may touch the absolute rectangle. */
export function lakesInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed, out: Lake[] = []): Lake[] {
  const cell = CONFIG.terrain.lake.cell;
  const m = 420;
  const i0 = Math.floor((minX - m) / cell);
  const i1 = Math.floor((maxX + m) / cell);
  const j0 = Math.floor((minZ - m) / cell);
  const j1 = Math.floor((maxZ + m) / cell);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const L = lakeAtCell(seed, i, j);
      if (!L) continue;
      const ext = (L.R + L.W) * 1.3;
      if (L.x + ext < minX || L.x - ext > maxX || L.z + ext < minZ || L.z - ext > maxZ) continue;
      out.push(L);
    }
  }
  return out;
}

/** ASK-T1-mxr54yp3 (Z09-h): `lakesInRect` as steps (yields after every lake cell: a cold one is 2–10 ms) for lazy place searches. */
export function* lakesInRectSteps(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed, out: Lake[] = []): Generator<void, Lake[], void> {
  const cell = CONFIG.terrain.lake.cell;
  const m = 420;
  const i0 = Math.floor((minX - m) / cell);
  const i1 = Math.floor((maxX + m) / cell);
  const j0 = Math.floor((minZ - m) / cell);
  const j1 = Math.floor((maxZ + m) / cell);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      if (i > i0 || j > j0) yield;
      const L = lakeAtCell(seed, i, j);
      if (!L) continue;
      const ext = (L.R + L.W) * 1.3;
      if (L.x + ext < minX || L.x - ext > maxX || L.z + ext < minZ || L.z - ext > maxZ) continue;
      out.push(L);
    }
  }
  return out;
}

/** Lake wobble radius multiplier at an absolute point (organic shorelines). */
export function lakeWobble(n: Noise2, L: Lake, ax: number, az: number): number {
  return 1 + 0.2 * n.n(ax / 140 + L.x * 0.0007, az / 140 - L.z * 0.0009);
}

// ─────────────────────────────── main sampler ───────────────────────────────

/**
 * Everything except lakes: coast, relief, mountains, features. Fills `out` (coast, cliff, mtn, zone, dune, relief).
 * The city/airport flattening is applied in sampleTerrain().
 */
export function rawHeight(ax: number, az: number, out: TerrainInfo, seed = CONFIG.game.seed): number {
  const n = noiseFor(seed);
  const F = features(seed);
  const W = CONFIG.world;
  const T = CONFIG.terrain;

  // ── seas (W01 geo.ts): signed distance to the nearest shore, its cliffiness and kind ──
  const S = seaSigned(ax, az, seed, RAW_SEA);
  const c = S.c;
  const cl = S.cliff;
  const high = S.high;
  // the city promenade zone only where the part-3 south coast is the shore (S.old = 1 around the city)
  const zone = (1 - sstep(T.seaWallEndX, T.seaWallEndX + 450, ax)) * sstep(W.coast.westX + 140, W.coast.westX + 420, ax) * S.tSouth * S.old;

  // ── flat zones (city + airport) ──
  const city = rectDist(ax, az, W.cityBounds);
  const air = rectDist(ax, az, W.airportBounds);
  const flat = city < air ? city : air;
  const relief = sstep(40, 2300, flat);

  out.coast = c;
  out.cliff = cl;
  out.flat = flat;
  out.city = city;
  out.zone = zone;
  out.relief = relief;
  out.lake = NaN;
  out.lakeR = 9;
  out.dune = 0;
  out.mtn = 0;
  out.river = 1e9;
  out.riverLevel = NaN;
  out.cont = 0;
  out.valley = 1;
  out.wx = ax;
  out.wz = az;
  out.hillAmp = 0;
  out.isle = 0;
  out.isleQ = 9;
  out.isleK = 0;
  // W03: which biome(s) shape this point (all 0 while every def is the temperate default)
  mixInto(ax, az, seed, out);

  let h: number;
  if (c >= 0) {
    const inland = c;
    const cont = n.fbm(ax / 11000 + 13.7, az / 11000 - 4.1, 3);
    // domain-warped coordinates for natural ridgelines
    const wx = ax + 480 * n.fbm(ax / 2700 + 3.1, az / 2700 - 1.7, 2);
    const wz = az + 480 * n.fbm(ax / 2700 - 7.3, az / 2700 + 4.9, 2);
    // long valleys through the hills/mountains (the highway likes them)
    const vn = Math.abs(n.n(wx / 5600 + 21.1, wz / 5600 - 8.8));
    const valley = sstep(0.015, 0.17, vn);
    // rolling hills (amplitude shared: the river carve reads it too)
    const hillAmp = (9 + 78 * sstep(300, 4200, inland + cont * 1400)) * relief;
    // mountain mask: continentalness and distance from the flat zones
    const mtn = sstep(1800, 7600, inland + cont * 2600) * sstep(1800, 5000, flat);
    out.mtn = mtn;
    out.cont = cont;
    out.valley = valley;
    out.wx = wx;
    out.wz = wz;
    out.hillAmp = hillAmp;
    // W01 rivers: the channel field (independent of the land, so the defs can read g.river); carved further down
    riverField(n, ax, az, wx, wz, c, flat, hillAmp, relief, S.old, RIV);
    if (RIV.d < 1e9 && mixOn()) {
      const rm = waterMul(out, 'rivers'); // W03: dry biomes have no rivers, fading over their border band
      if (rm <= 0) RIV.d = 1e9;
      else RIV.weight *= rm;
    }
    // W03: the biome defs' land (temperateHeight by default: hills, valleys, ridged mountains, mesas)
    const g = genFromInfo(GEN, ax, az, out, seed);
    g.river = RIV.d;
    let land = landOf(out, g);

    // the Summit: a dedicated tall peak (max with the natural ridges) with a viewpoint platform on top
    const sdx = ax - F.summitX;
    const sdz = az - F.summitZ;
    const sr2 = sdx * sdx + sdz * sdz;
    if (sr2 < 2700 * 2700) {
      const sr = Math.sqrt(sr2);
      const q = 1 - sr / 2700;
      const rid = n.ridged(ax / 900 + 3.7, az / 900 - 1.9, 3);
      const peak = (F.summitTop + 10) * Math.pow(q, 1.55) * (0.9 + 0.1 * rid);
      if (peak > land) land = mix(land, peak, sstep(0, 0.25, q));
      if (sr < 60) land = mix(F.summitTop, land, sstep(20, 55, sr));
    }

    // coast shaping: beach rise, dunes, cliffs
    const beach = beachLift(c);
    const duneF = (1 - cl) * sstep(18, 55, c) * (1 - sstep(170, 330, c)) * (1 - zone);
    const dunes = duneF * 3.4 * Math.max(0, n.fbm(ax / 55 + 1.3, az / 55 - 7.7, 2) + 0.2);
    out.dune = duneF;
    const landW = mix(650, 80, cl);
    const t = sstep(mix(25, 0, cl), landW, c);
    let cliffBoost = cliffBoostBase(n, ax, az, cl, c); // B11 undoes these two exactly (gen/saltflats.ts)
    // high cliff country (far Halcyon rim, some noise-sea shores): sea cliffs up to ~200 m, the plateau behind them
    // easing back down over a few km inland
    if (high > 0) cliffBoost *= 1 + 4.5 * high * (1 - sstep(1500, 5000, c));
    h = beach + dunes + (land + cliffBoost) * t;

    // the lighthouse headland: a flat grassy top
    const ldx = ax - F.lighthouseX;
    const ldz = az - F.lighthouseZ;
    const lr2 = ldx * ldx + ldz * ldz;
    if (lr2 < 90 * 90) h = mix(26, h, sstep(32, 80, Math.sqrt(lr2)));

    // W01 rivers: along the valley floors, carved after the land/sea shaping (gorges through mountains, deltas);
    // RIV was filled above (before the biome land)
    if (RIV.d < 1e9) {
      h = riverCarve(h, RIV);
      out.river = RIV.d;
      if (RIV.weight > 0.35) out.riverLevel = RIV.level;
    }
  } else {
    // W01 basin profile: beach shelf, slope, then deep enough for ships (≥ 35 m 1.5 km out, ~120 m at the centre)
    const d = -c;
    const steep = 1 + cl * 1.3;
    const B = T.geo.basin;
    h = -(B[0] * sstep(0, 40, d) + B[1] * sstep(15, 320, d * steep) + B[2] * sstep(150, 1500, d) + B[3] * sstep(1500, 8000, d)) - cl * (9 + 26 * high) * sstep(0, 35, d);
    if (d > 60) {
      const isl = isletHeight(n, seed, ax, az, h);
      if (isl > h) h = isl;
    }
    // a river mouth keeps its channel a little way out into the sea
    if (d < CONFIG.terrain.river.mouthOffshore) {
      const rwx = ax + 480 * n.fbm(ax / 2700 + 3.1, az / 2700 - 1.7, 2);
      const rwz = az + 480 * n.fbm(ax / 2700 - 7.3, az / 2700 + 4.9, 2);
      const cont = n.fbm(ax / 11000 + 13.7, az / 11000 - 4.1, 3);
      const hillAmp = (9 + 78 * sstep(300, 4200, cont * 1400)) * relief;
      riverField(n, ax, az, rwx, rwz, c, flat, hillAmp, relief, S.old, RIV);
      if (RIV.d < 1e9 && mixOn()) {
        const rm = waterMul(out, 'rivers');
        if (rm <= 0) RIV.d = 1e9;
        else RIV.weight *= rm;
      }
      if (RIV.d < 1e9) {
        h = riverCarve(h, RIV);
        out.river = RIV.d;
      }
    }
  }

  // the promenade coast next to the city / airport: city beach profile + low land behind the sea wall
  if (zone > 0) {
    if (az > BEACH_START_Z) h = mix(h, cityBeach(ax, az), zone);
    else h = mix(h, mix(0.12, h, sstep(0, 170, SEA_WALL_Z - az)), zone);
  }
  // O02 · islands (gen/islands.ts): real terrain rising out of the sea (after the promenade seabed, which covers
  // the whole sea column in front of the city). Its own shore distance (the nearest island shore when closer than the
  // mainland's), cliffs and dunes let shading / scatter / the horizon ring see land.
  if (c < -60) {
    const ih = islandSample(ax, az, seed, ISH);
    if (ISH.coast > out.coast) out.coast = ISH.coast;
    if (ih > h) {
      h = ih;
      out.isle = ISH.code;
      out.isleQ = ISH.q;
      out.isleK = ISH.k;
      out.cliff = ISH.cliff;
      out.dune = ISH.dune;
    }
    if (ISH.quay) h = quayCarve(ISH.quay, ax, az, h, ISH.coast); // O02-b: ferry quay deck + its 20 m basin
  }
  // B01: the Lake City waterfront's dredged basins (harbour 14 m, marina 4 m, ferry channel 9 m); sea points only
  if (c < -5) {
    h = lakeCityDredge(ax, az, h, c, seed);
    h = harbourDredge(ax, az, h, c, seed); // O01: harbour basins 20 m deep in front of the quays
  }
  return h;
}

/**
 * ASK-T1-mxr8yytm: > 0 = sampleTerrain skips the pad hooks (airport + landmark pads). The far giants ring (giants/gen
 * FARC) samples 60–70 km out: each new airport cell placed itself against the highway plan there (5 s cold).
 */
export const NO_PADS = { n: 0 };

/** Full natural height with lakes and flat-zone blending; fills `out`. */
export function sampleTerrain(ax: number, az: number, out: TerrainInfo, seed = CONFIG.game.seed): number {
  // T4 hook (B22): a uniform voxel rect samples each point at its 4 m column's centre and quantises (gen/voxel.ts)
  if (rectOn && rectA === voxIx() && !voxBusy) {
    voxBusy = true;
    const q = voxQuant(sampleTerrain(voxCentre(ax), voxCentre(az), out, seed));
    voxBusy = false;
    out.h = q;
    return q;
  }
  let h = rawHeight(ax, az, out, seed);
  const flat = out.flat;
  // Ground level of the nearer flat zone: the airport is raised to CONFIG.world.airportElevation (world module).
  const zoneGround = flat !== out.city ? (CONFIG.world.airportElevation ?? 0) : 0;
  if (flat < 0) {
    // inside the city / airport: below their ground (never rendered; colliders stay under the world's ground)
    h = (out.zone > 0 && az > BEACH_START_Z ? Math.min(zoneGround, cityBeach(ax, az)) : zoneGround) - 1.0;
    out.h = h;
    return h;
  }
  // lakes (inland only)
  if (out.coast > 1100 && flat > 900) {
    const n = noiseFor(seed);
    const near = lakeNeighbourhood(seed, ax, az);
    for (let k = 0; k < near.length; k++) {
      {
        const L = near[k];
        const dx = ax - L.x;
        const dz = az - L.z;
        // cull radius ≥ the bowl's reach at the largest wobble (1.2): (outer + 0.4) · 1.2 R
        const lim = 1.7 * L.R + 1.25 * L.W + 30;
        if (dx * dx + dz * dz > lim * lim) continue;
        const re = Math.sqrt(dx * dx + dz * dz) / (L.R * lakeWobble(n, L, ax, az));
        const outer = 1 + L.W / L.R;
        if (re >= outer + 0.4) continue;
        // bowl + gentle banks (only lowers), faded back into the terrain beyond the banks (no step on hillsides)
        let bowl = re < 1 ? L.level - 0.45 - L.depth * (1 - re * re) : L.level - 0.45 + (re - 1) * L.R * 0.12;
        if (re > outer) bowl = mix(bowl, h, sstep(outer, outer + 0.4, re));
        if (bowl < h) h = bowl;
        // closed rim (only raises): the water plane never floats over lower ground
        if (re >= 1 && re < outer) {
          const u = (re - 1) / (outer - 1);
          const levee = mix(L.level + 0.35, h, sstep(0.55, 1, u));
          if (levee > h) h = levee;
        }
        if (re < out.lakeR) {
          out.lakeR = re;
          out.lake = L.level;
        }
      }
    }
  }
  // blend into the flat zones' ground level at their borders
  if (flat < 300) {
    const edge = out.zone > 0 && az > BEACH_START_Z ? cityBeach(ax, az) : zoneGround;
    h = mix(edge, h, sstep(0, 300, flat));
  }
  if (NO_PADS.n === 0) {
    if (PAD_HOOK.fn) h = PAD_HOOK.fn(ax, az, h); // T5 hook (S02): airport pads flatten every LOD (TODO(W05): padsInRect)
    if (LM_PAD.fn && LM_PAD.off === 0) h = LM_PAD.fn(ax, az, h); // W05-b: level pads under wide landmarks
  }
  // W06 Slice B: cave mouths cut into the desert canyon walls (free unless the desert is in the mix here)
  if (DESERT_IX === -2) DESERT_IX = biomeIndexOf('desert');
  if (DESERT_IX >= 0) {
    NOTCH_SEED = seed;
    h = notchCarve(h, ax, az, seed, DESERT_IX, out.ba, out.bb, out.bc, NOTCH_RAW);
  }
  h = applyMods(h, ax, az); // W06 Slice C: runtime craters / trenches / mounds (no-op when none is near)
  // T4 hook (B22): voxel lands (and their borders, by weight) take their 4 m column's quantised height
  if (voxIx() >= 0 && !voxBusy && (out.ba === VOXEL_IX || out.bb === VOXEL_IX || out.bc === VOXEL_IX)) h = voxelHeight(ax, az, h, out, seed);
  out.h = h;
  return h;
}

// T4 hook (B22): voxel quantisation state (single-threaded per worker / main thread)
let VOXEL_IX = -2;
let voxBusy = false;
function voxIx(): number {
  if (VOXEL_IX === -2) VOXEL_IX = biomeIndexOf('voxel');
  return VOXEL_IX;
}
const VOX_INFO = newInfo();
function voxelHeight(ax: number, az: number, h: number, out: TerrainInfo, seed: number): number {
  const k = voxBlend(voxWeight(VOXEL_IX, out.ba, out.bb, out.bc, out.bt, out.bu));
  if (k <= 0) return h;
  const cx = voxCentre(ax);
  const cz = voxCentre(az);
  let hc = h;
  if (cx !== ax || cz !== az) {
    voxBusy = true;
    hc = sampleTerrain(cx, cz, VOX_INFO, seed);
    voxBusy = false;
  }
  return h + (voxQuant(hc) - h) * k;
}

// W06: the cave-site search samples the natural height (its own scratch: the caller's `out` is already complete)
let DESERT_IX = -2;
let NOTCH_SEED = 0;
const NOTCH_INFO = newInfo();
const NOTCH_RAW = (x: number, z: number): number => rawHeight(x, z, NOTCH_INFO, NOTCH_SEED);

// 3×3 lake-cell neighbourhood cache (consecutive samples are almost always in the same cell)
let nbKey = NaN;
let nbSeed = NaN;
const nbList: Lake[] = [];
function lakeNeighbourhood(seed: number, ax: number, az: number): Lake[] {
  const cell = CONFIG.terrain.lake.cell;
  const ci = Math.floor(ax / cell);
  const cj = Math.floor(az / cell);
  const key = ci * 65521 + cj;
  if (key === nbKey && seed === nbSeed && lakeSeed === seed) return nbList;
  nbKey = key;
  nbSeed = seed;
  nbList.length = 0;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const L = lakeAtCell(seed, ci + di, cj + dj);
      if (L) nbList.push(L);
    }
  }
  return nbList;
}

/**
 * O01: the lake whose shoreline (wobbled radius × `slack`) contains an ABSOLUTE point, or null. Same test as
 * `lakeLevelAt` (slack 1.05) and the same cached Lake objects (stable identity → body ids).
 */
export function lakeAt(ax: number, az: number, seed = CONFIG.game.seed, slack = 1.05): Lake | null {
  const cell = CONFIG.terrain.lake.cell;
  const ci = Math.floor(ax / cell);
  const cj = Math.floor(az / cell);
  const n = noiseFor(seed);
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const L = lakeAtCell(seed, ci + di, cj + dj);
      if (!L) continue;
      const dx = ax - L.x;
      const dz = az - L.z;
      const lim = (L.R + L.W) * 1.3 * slack;
      if (dx * dx + dz * dz > lim * lim) continue;
      const re = Math.sqrt(dx * dx + dz * dz) / (L.R * lakeWobble(n, L, ax, az));
      if (re < slack) return L;
    }
  }
  return null;
}

/** Lake water level at an absolute point (inside the lake's shoreline), or NaN. */
export function lakeLevelAt(ax: number, az: number, seed = CONFIG.game.seed): number {
  const cell = CONFIG.terrain.lake.cell;
  const ci = Math.floor(ax / cell);
  const cj = Math.floor(az / cell);
  const n = noiseFor(seed);
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const L = lakeAtCell(seed, ci + di, cj + dj);
      if (!L) continue;
      const dx = ax - L.x;
      const dz = az - L.z;
      const lim = (L.R + L.W) * 1.3;
      if (dx * dx + dz * dz > lim * lim) continue;
      const re = Math.sqrt(dx * dx + dz * dz) / (L.R * lakeWobble(n, L, ax, az));
      if (re < 1.05) return L.level;
    }
  }
  return NaN;
}
