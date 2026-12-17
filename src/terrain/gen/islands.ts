import { CONFIG } from '../../config';
import { BIOMES } from '../biomes/registry';
import { newBiomeMix, sampleBiome } from './field';
import { newSeaInfo, SHORE_Z, seaSigned } from './geo';
import { hash2, noiseFor, smin, sstep, type Noise2 } from './noise';
import type { HarbourSite } from './harbour';
import { EGG_INFO, EGG_KINDS, EGG_MAX_EXT, EGG_PLACE, eggLand, type EggKind, type EggLand } from '../../features/eggs/gen'; // T4 hook (O03): egg slots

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
  /**
   * O02-b · Resort: the S02 'island' airport pad (site frame: centre ABSOLUTE, runway heading `yaw` A→B, ground
   * `elevation` incl. S02's PAD_SINK; `vc` = the pad centre's offset across the island axis, m). Null otherwise.
   */
  pad: IslandPad | null;
  /** O02-b · Resort / cliff: the ferry quay (O01 harbour record source). Null otherwise. */
  harbour: IslandQuay | null;
  /** internal: cos / sin of rot, noise offsets */
  cr: number;
  sr: number;
  o1: number;
  o2: number;
  o3: number;
  o4: number;
}

/** O02-b · A resort island's S02 airport pad (see `Island.pad`). */
export interface IslandPad {
  ax: number;
  az: number;
  yaw: number;
  elevation: number;
  vc: number;
}

/** O02-b · An island's ferry quay: waterline centre (ABSOLUTE), unit normal toward the sea, length, depth at the berths. */
export interface IslandQuay {
  ax: number;
  az: number;
  nx: number;
  nz: number;
  len: number;
  depth: number;
  /** Deck height (m above sea level). */
  deck: number;
}

/**
 * O02-b · The S02 'island' pad in the island frame (= SITE_SIZE.island / RUNWAYS.island in world/gen/airportSite.ts:
 * hl 1000 along the runway, hw 220 across, runway centreline at z' −110, 1,600 × 30 m). The pad is level out to
 * `margin`, then its own beach falls to −1.2 m over `shore` and joins the resort's lagoon shelf; `blend` = the hill
 * fade beyond the margin. The landside (+z': apron, terminal, car park) faces away from the hotel hill.
 */
export const RESORT_PAD = { hl: 1000, hw: 220, runZ: -110, runHalf: 800, margin: 30, shore: 70, blend: 80, sink: 0.3 } as const;
/** Ferry quay: deck height, face offset (m off the waterline), berths × length, depth. */
const QUAY = { deck: 1.8, berths: 2, berthLen: 90, depth: 20 } as const;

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
  /** O02-b: a ferry quay whose basin may reach this point (height.ts carves it AFTER the max with the seabed). */
  quay: IslandQuay | null;
}

export function newIsleHit(): IsleHit {
  return { code: 0, h: -1e9, q: 9, coast: -1e9, cliff: 0, dune: 0, k: 0, island: null, quay: null };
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

// ─────────────────────────────── O03 · egg slots (T4 hook) ───────────────────────────────

/** An easter-egg island (O03): ABSOLUTE centre, yaw of its frame (see features/eggs/gen.ts), slot 0..7 or −1 (repeat). */
export interface EggSite {
  /** Place id: 'egg-duck' for the eight, 'egg-duck-<ci>_<cj>' for the rare repeats beyond 45 km. */
  id: string;
  kind: EggKind;
  ax: number;
  az: number;
  yaw: number;
  /** cos / sin of yaw (egg frame: x' = cy·dx − sy·dz, z' = sy·dx + cy·dz). */
  cy: number;
  sy: number;
  slot: number;
  /** Influence radius of the island mask (0 = none: the duck), keep-out radius for O02 islands. */
  ext: number;
  clear: number;
}

const ESEA = newSeaInfo();
let eggSeed = NaN;
const EGG_FIXED: EggSite[] = [];
const eggRep = new Map<number, EggSite | null>();
let eggRepSeed = NaN;

function eggClear(kind: EggKind): number {
  const I = EGG_INFO[kind];
  return I.ext > 0 ? I.ext : 500;
}

/** Egg frame yaw: the skull faces where `fly … target skull` comes from (south when z > 150, else east). */
function eggYaw(kind: EggKind, az: number, seed: number, salt: number): number {
  if (kind === 'skull') return az > 150 ? 0 : Math.PI / 2;
  return hash2(seed, salt, 7, 7105) * Math.PI * 2;
}

function eggSpot(kind: EggKind, x: number, z: number, seed: number, placed: readonly EggSite[]): boolean {
  const I = EGG_INFO[kind];
  const C = CONFIG.terrain.islands;
  if (seaSigned(x, z, seed, ESEA).c > -(EGG_PLACE.offshore + I.land)) return false;
  // the land must not touch any shore either (long islands: probe the ends of the extent)
  if (I.land > 600) {
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2;
      if (seaSigned(x + Math.cos(a) * I.land, z + Math.sin(a) * I.land, seed, ESEA).c > -900) return false;
    }
  }
  const clr = eggClear(kind);
  if (cityFrontDist(x, z) < C.cityClear + clr || ferryDist(x, z) < C.ferryClear + clr || airportDist(x, z) < 2600 + clr) return false;
  const hv = homeVolcano(seed);
  if (hv && (hv.x - x) * (hv.x - x) + (hv.z - z) * (hv.z - z) < (clr + MAX_LAND[1] + 2 * C.gap) ** 2) return false;
  for (const E of placed) {
    const m = clr + E.clear + 1500;
    if ((E.ax - x) * (E.ax - x) + (E.az - z) * (E.az - z) < m * m) return false;
  }
  return true;
}

function makeEgg(kind: EggKind, id: string, x: number, z: number, seed: number, slot: number, salt: number): EggSite {
  const yaw = eggYaw(kind, z, seed, salt);
  return { id, kind, ax: x, az: z, yaw, cy: Math.cos(yaw), sy: Math.sin(yaw), slot, ext: EGG_INFO[kind].ext, clear: eggClear(kind) };
}

/**
 * The eight eggs of a seed (memoized): slot k (kinds shuffled by the seed) at 9 + 3.5·k km from (0, 0) on a seeded
 * bearing, snapped to the nearest sea point ≥ 1.5 km offshore (spiral ≤ 10 km; failing that, the next radius).
 */
export function eggSlots(seed = CONFIG.game.seed): readonly EggSite[] {
  if (seed === eggSeed) return EGG_FIXED;
  eggSeed = seed;
  EGG_FIXED.length = 0;
  if (!CONFIG.terrain.islands.on) return EGG_FIXED;
  const order = EGG_KINDS.map((k, i) => ({ k, r: hash2(seed, i, 0, 7100) })).sort((a, b) => a.r - b.r);
  const P = EGG_PLACE;
  for (let slot = 0; slot < order.length; slot++) {
    const kind = order[slot].k;
    const th = hash2(seed, slot, 1, 7101) * Math.PI * 2;
    let found: EggSite | null = null;
    for (let tryR = 0; tryR < 8 && !found; tryR++) {
      const R = P.r0 + P.dr * (slot + tryR * 0.5);
      const cx = Math.cos(th) * R;
      const cz = Math.sin(th) * R;
      for (let s = 0; s * P.spiralStep <= P.spiralMax && !found; s++) {
        const n = s === 0 ? 1 : Math.ceil(Math.PI * 2 * s);
        for (let j = 0; j < n; j++) {
          const a = th + (j / n) * Math.PI * 2;
          const x = cx + Math.cos(a) * s * P.spiralStep;
          const z = cz + Math.sin(a) * s * P.spiralStep;
          if (eggSpot(kind, x, z, seed, EGG_FIXED)) {
            found = makeEgg(kind, `egg-${kind}`, x, z, seed, slot, slot);
            break;
          }
        }
      }
    }
    if (found) EGG_FIXED.push(found);
  }
  return EGG_FIXED;
}

function eggRepeatAt(ci: number, cj: number, seed: number): EggSite | null {
  if (seed !== eggRepSeed || eggRep.size > 20000) {
    eggRep.clear();
    eggRepSeed = seed;
  }
  const key = cellKey(ci, cj);
  const hit = eggRep.get(key);
  if (hit !== undefined) return hit;
  let res: EggSite | null = null;
  const P = EGG_PLACE;
  const cell = P.repeatCell;
  const roll = (i: number, j: number) => hash2(seed, i, j, 7201) < P.repeatChance;
  const kindOf = (i: number, j: number) => Math.min(EGG_KINDS.length - 1, Math.floor(hash2(seed, i, j, 7202) * EGG_KINDS.length));
  const x = (ci + 0.2 + 0.6 * hash2(seed, ci, cj, 7204)) * cell;
  const z = (cj + 0.2 + 0.6 * hash2(seed, ci, cj, 7205)) * cell;
  if (roll(ci, cj) && x * x + z * z > P.repeatFrom * P.repeatFrom) {
    const k = kindOf(ci, cj);
    const kind = EGG_KINDS[k];
    const prio = hash2(seed, ci, cj, 7203);
    let ok = true;
    // same kind ≥ 40 km apart: the lower priority roll of a pair gives way (rolls only: no sea probes, no cascade)
    const span = Math.ceil(P.repeatSameKind / cell);
    for (let dj = -span; dj <= span && ok; dj++)
      for (let di = -span; di <= span; di++) {
        if ((di === 0 && dj === 0) || !roll(ci + di, cj + dj) || kindOf(ci + di, cj + dj) !== k) continue;
        const ddx = di * cell;
        const ddz = dj * cell;
        if (ddx * ddx + ddz * ddz > (P.repeatSameKind + cell) ** 2) continue;
        if (hash2(seed, ci + di, cj + dj, 7203) < prio) {
          ok = false;
          break;
        }
      }
    if (ok)
      for (const E of eggSlots(seed))
        if (E.kind === kind && (E.ax - x) * (E.ax - x) + (E.az - z) * (E.az - z) < P.repeatSameKind * P.repeatSameKind) ok = false;
    if (ok && eggSpot(kind, x, z, seed, eggSlots(seed))) res = makeEgg(kind, `egg-${kind}-${ci}_${cj}`, x, z, seed, -1, ci * 7 + cj * 13);
  }
  eggRep.set(key, res);
  return res;
}

/** Eggs whose centre lies in the ABSOLUTE rectangle (the eight + the rare repeats beyond 45 km). */
export function eggsInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed, out: EggSite[] = []): EggSite[] {
  for (const E of eggSlots(seed)) if (E.ax >= minX && E.ax <= maxX && E.az >= minZ && E.az <= maxZ) out.push(E);
  const cell = EGG_PLACE.repeatCell;
  const i0 = Math.floor(minX / cell);
  const i1 = Math.floor(maxX / cell);
  const j0 = Math.floor(minZ / cell);
  const j1 = Math.floor(maxZ / cell);
  if ((i1 - i0 + 1) * (j1 - j0 + 1) > 4000) return out;
  const near = EGG_PLACE.repeatFrom - cell * 1.5;
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) {
      // skip cells wholly inside the 45 km disc (no repeat can sit there)
      const fx = Math.max(Math.abs(i * cell), Math.abs((i + 1) * cell));
      const fz = Math.max(Math.abs(j * cell), Math.abs((j + 1) * cell));
      if (fx * fx + fz * fz < near * near) continue;
      const E = eggRepeatAt(i, j, seed);
      if (E && E.ax >= minX && E.ax <= maxX && E.az >= minZ && E.az <= maxZ) out.push(E);
    }
  return out;
}

const ROOM_TMP: EggSite[] = [];
/** Clear water from an ABSOLUTE point to the nearest egg's keep-out ring (m; large when none is near). */
function eggRoom(x: number, z: number, seed: number): number {
  const R = 4 * CONFIG.terrain.islands.cell + EGG_MAX_EXT;
  ROOM_TMP.length = 0;
  let room = 1e9;
  for (const E of eggsInRect(x - R, z - R, x + R, z + R, seed, ROOM_TMP)) {
    const d = Math.sqrt((E.ax - x) * (E.ax - x) + (E.az - z) * (E.az - z)) - E.clear;
    if (d < room) room = d;
  }
  return room;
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
  if (ok && !home) ok = eggRoom(x, z, seed) > MIN_LAND[3] + C.gap; // T4 hook (O03): egg slots are reserved
  const res: Cand = { x, z, c, ok, rolled: ok && (home || hash2(seed, ci, cj, 6103) < C.chance), home };
  cands.set(key, res);
  return res;
}

// type tables (index = code − 1): minimum / maximum land half-extent (m)
const MIN_LAND = [760, 720, 760, 280, 1195]; // resort: the S02 pad's corner (O02-b)
const MAX_LAND = [1650, 2050, 2080, 1000, 1500];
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
  if (!K.home) space = Math.min(space, eggRoom(K.x, K.z, seed) - C.gap); // T4 hook (O03)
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
  const P = I.pad;
  if (P) {
    // O02-b: the pad's corners (it may poke out of the ellipse)
    const ue = RESORT_PAD.hl + RESORT_PAD.margin + RESORT_PAD.shore;
    const ve = RESORT_PAD.hw + RESORT_PAD.margin + RESORT_PAD.shore;
    for (let k = 0; k < 4; k++) {
      const u = k & 1 ? ue : -ue;
      const v = P.vc + (k & 2 ? ve : -ve);
      if (seaSigned(I.ax + u * I.cr - v * I.sr, I.az + u * I.sr + v * I.cr, seed, SEA).c > -half) return false;
    }
  }
  return true;
}

const QHIT = newIsleHit();

/**
 * O02-b · The first quay (rays turned by ±step from (dx, dz), nearest first) whose two berths lie in open water and
 * whose deck ends are not buried in a cliff: tight cliff corners and headlands are skipped.
 */
function pickQuay(I: Island, seed: number, x0: number, z0: number, dx: number, dz: number, step: number): IslandQuay | null {
  const n = noiseFor(seed);
  const at = (x: number, z: number) => (I.code === 4 ? cliffIsle(I, n, x, z, x - I.ax, z - I.az, QHIT) : resort(I, n, x, z, x - I.ax, z - I.az, QHIT));
  for (let k = 0; k < 9; k++) {
    const a = (k & 1 ? 1 : -1) * Math.ceil(k / 2) * step;
    const c = Math.cos(a);
    const sn = Math.sin(a);
    const Q = quayFrom(I, seed, x0, z0, dx * c - dz * sn, dx * sn + dz * c);
    if (!Q) continue;
    const tx = -Q.nz;
    const tz = Q.nx;
    let ok = true;
    for (const s of [-Q.len / 2, -Q.len / 4, Q.len / 4, Q.len / 2]) {
      const half = s === -Q.len / 2 || s === Q.len / 2;
      // berths (half way out each side) in natural water (≥ 4 m under cliffs; the resort lagoon is dredged); the deck's
      // outer corners not inside a wall
      const h = half ? at(Q.ax + tx * s + Q.nx * QUAY_FACE, Q.az + tz * s + Q.nz * QUAY_FACE) : at(Q.ax + tx * s + Q.nx * (QUAY_FACE + 14), Q.az + tz * s + Q.nz * (QUAY_FACE + 14));
      if (half ? h > 3 : h > (I.code === 4 ? -4 : -0.3)) {
        ok = false;
        break;
      }
    }
    if (ok) return Q;
  }
  return null;
}

/**
 * O02-b · The ferry quay of a resort / cliff island: march from (x0, z0) along (dx, dz) to the waterline of the
 * island's own profile (no dredge yet: `harbour` is still null), facing out along the march.
 */
function quayFrom(I: Island, seed: number, x0: number, z0: number, dx: number, dz: number): IslandQuay | null {
  const n = noiseFor(seed);
  const at = (x: number, z: number) => (I.code === 4 ? cliffIsle(I, n, x, z, x - I.ax, z - I.az, QHIT) : resort(I, n, x, z, x - I.ax, z - I.az, QHIT));
  // march out to the waterline, then turn the quay square to the real shore (the profile's downhill direction there)
  // and snap again along that normal: a quay at a grazing angle would leave its berths in the shallows
  for (let pass = 0; pass < 2; pass++) {
    let px = x0;
    let pz = z0;
    let hit = false;
    for (let k = 0; k < 500; k++) {
      const nx = px + dx * 4;
      const nz = pz + dz * 4;
      if (at(nx, nz) < 0) {
        hit = true;
        break;
      }
      px = nx;
      pz = nz;
    }
    if (!hit) return null;
    const wx = px + dx * 2;
    const wz = pz + dz * 2;
    if (pass === 1) return { ax: wx, az: wz, nx: dx, nz: dz, len: QUAY.berths * QUAY.berthLen, depth: QUAY.depth, deck: QUAY.deck };
    const e = 8;
    const gx = at(wx + e, wz) - at(wx - e, wz);
    const gz = at(wx, wz + e) - at(wx, wz - e);
    const gl = Math.sqrt(gx * gx + gz * gz);
    if (gl > 1e-4 && -(gx * dx + gz * dz) / gl > 0.3) {
      dx = -gx / gl;
      dz = -gz / gl;
    }
    x0 = wx - dx * 60;
    z0 = wz - dz * 60;
    if (at(x0, z0) < 0) return { ax: wx, az: wz, nx: dx, nz: dz, len: QUAY.berths * QUAY.berthLen, depth: QUAY.depth, deck: QUAY.deck };
  }
  return null;
}

/** Quay frame (m along the normal from the waterline): the deck runs from QUAY_IN to the face, a ramp up from QUAY_RAMP. */
export const QUAY_FACE = 14;
export const QUAY_IN = -8;
export const QUAY_RAMP = -30;

/**
 * The quay itself is terrain (so cars and the teleport stand on it without the structure being built): a level deck
 * at `deck` from QUAY_IN to the face, a ramp down to the beach behind it (raise only: the cliff wall stays).
 */
function quayRaise(Q: IslandQuay, ax: number, az: number, h: number): number {
  const rx = ax - Q.ax;
  const rz = az - Q.az;
  const a = rx * Q.nx + rz * Q.nz;
  if (a > QUAY_FACE || a < QUAY_RAMP) return h;
  const t = -rx * Q.nz + rz * Q.nx;
  if ((t < 0 ? -t : t) > Q.len / 2) return h;
  const top = a >= QUAY_IN ? Q.deck : (Q.deck * (a - QUAY_RAMP)) / (QUAY_IN - QUAY_RAMP);
  return h > top ? h : top;
}

/**
 * O02-b · height.ts calls this on the FINAL sea height (after the max with the seabed, which is often shallower than
 * the island's flank): the basin dredged in front of the face, then the deck raised again over it.
 */
export function quayCarve(Q: IslandQuay, ax: number, az: number, h: number, coast: number): number {
  if (h < 0) h = quayDredge(Q, ax, az, h, coast);
  return quayRaise(Q, ax, az, h);
}

/** Basin in front of a quay face (lower only): 220 m out, quay + 60 m either side, faded over 90 m and the first 30 m offshore. */
function quayDredge(Q: IslandQuay, ax: number, az: number, h: number, coast: number): number {
  const floor = -Q.depth;
  if (h <= floor) return h;
  const cx = Q.ax + Q.nx * (QUAY_FACE + 110);
  const cz = Q.az + Q.nz * (QUAY_FACE + 110);
  const dx = ax - cx;
  const dz = az - cz;
  const al = dx * -Q.nz + dz * Q.nx;
  const ac = dx * Q.nx + dz * Q.nz;
  const along = (al < 0 ? -al : al) - (Q.len / 2 + 60);
  const across = (ac < 0 ? -ac : ac) - 110;
  const ox = along > 0 ? along : 0;
  const oz = across > 0 ? across : 0;
  const dist = Math.sqrt(ox * ox + oz * oz);
  if (dist >= 90) return h;
  const t = dist / 90;
  // the shore fade keeps the beaches either side; straight out from the face the basin starts at the face itself
  const fa = dx * Q.nx + dz * Q.nz + 110; // m from the face (the basin centre is 110 m out from it)
  const face = (al < 0 ? -al : al) <= Q.len / 2 + 10 && fa >= 0 ? 1 : 0;
  const sh0 = coast < -30 ? 1 : (-5 - coast) / 25;
  const sh = face > sh0 ? face : sh0;
  const k = (1 - t * t * (3 - 2 * t)) * sh * sh * (3 - 2 * sh);
  return h + k * (floor - h);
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
    pad: null,
    harbour: null,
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
      // O02-b: the ferry quay at the cliff foot on the side you sail in from (the lighthouse looks the other way)
      const cl = Math.sqrt(K.x * K.x + K.z * K.z) || 1;
      I.harbour = pickQuay(I, seed, K.x, K.z, -K.x / cl, -K.z / cl, 0.5);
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
      // R 500–900 m (short semi-axis), stretched along the S02 runway (O02-b: a 2 × 0.44 km level pad, which pokes out
      // of the ellipse as a reclaimed tab when the island is shorter), beach ring, a hill for the hotels
      const P = RESORT_PAD;
      const corner = Math.sqrt((P.hl + P.margin + P.shore) ** 2 + (P.hw - P.runZ + P.margin + P.shore) ** 2);
      if (room < corner + 10) return null;
      const A = clampN(1000 + 300 * h1, 1000, Math.max(1000, room / 1.09));
      const B = clampN(A / (1.3 + 0.35 * h2), 500, 900);
      I.R = B;
      I.elong = A / B;
      I.top = 4 + 2 * h3;
      I.hill = 16 + 18 * h4;
      I.hillU = (hash2(seed, ci, cj, 6114) - 0.5) * 0.6 * A;
      I.hillV = (hash2(seed, ci, cj, 6115) < 0.5 ? -1 : 1) * 0.56 * B;
      I.peak = I.top + I.hill;
      I.land = Math.min(room, Math.max(A * 1.09, corner + 10));
      I.ext = I.land + 970;
      const half = P.runHalf;
      I.runHalf = half;
      I.runway = { ax0: I.ax - I.cr * half, az0: I.az - I.sr * half, ax1: I.ax + I.cr * half, az1: I.az + I.sr * half, halfWidth: 15 };
      // the pad: runway on the long axis (v = 0), landside (+z') away from the hill (the hotels keep their side)
      const side = I.hillV >= 0 ? 1 : -1;
      const vc = side * P.runZ; // = −side·110: the pad centre sits 110 m to the landside of the runway
      I.pad = { ax: I.ax - vc * I.sr, az: I.az + vc * I.cr, yaw: Math.atan2(-side * I.cr, -side * I.sr), elevation: I.top + P.sink, vc };
      // the ferry quay on the hotel side, past the hotels (march out along the ellipse normal to the waterline)
      const uq = side * 0.3 * A;
      const vq = side * 0.95 * B;
      let nu = uq / (A * A);
      let nv = vq / (B * B);
      const nl = Math.sqrt(nu * nu + nv * nv) || 1;
      nu /= nl;
      nv /= nl;
      I.harbour = pickQuay(I, seed, I.ax + uq * I.cr - side * 0.3 * B * I.sr, I.az + uq * I.sr + side * 0.3 * B * I.cr, nu * I.cr - nv * I.sr, nu * I.sr + nv * I.cr, 0.22);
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

/** ASK-T1-mxr54yp3 (Z09-h): `islandsInRect` as steps (yields per 4 km cell: a cold one is ~1–5 ms far from home). */
export function* islandsInRectSteps(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed, out: Island[] = []): Generator<void, Island[], void> {
  const cell = CONFIG.terrain.islands.cell;
  const i0 = Math.floor(minX / cell);
  const i1 = Math.floor(maxX / cell);
  const j0 = Math.floor(minZ / cell);
  const j1 = Math.floor(maxZ / cell);
  if ((i1 - i0 + 1) * (j1 - j0 + 1) > 40000) return out;
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) {
      if (i > i0 || j > j0) yield;
      const I = islandAtCell(i, j, seed);
      if (I && I.ax >= minX && I.ax <= maxX && I.az >= minZ && I.az <= maxZ) out.push(I);
    }
  return out;
}

/** ASK-T1-mxr54yp3: `islandHarboursInRect` as steps (see islandsInRectSteps). */
export function* islandHarboursInRectSteps(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed, out: HarbourSite[] = []): Generator<void, HarbourSite[], void> {
  const R = 2600;
  for (const I of yield* islandsInRectSteps(minX - R, minZ - R, maxX + R, maxZ + R, seed)) {
    const Q = I.harbour;
    if (!Q || Q.ax < minX || Q.ax > maxX || Q.az < minZ || Q.az > maxZ) continue;
    const H = islandHarbourSite(I);
    if (H) out.push(H);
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

// ─────────────────────────────── O02-b · ferry quays as O01 harbour records ───────────────────────────────

const HARBOURS = new WeakMap<Island, HarbourSite>();

/**
 * The O01 harbour record of a resort / cliff island's ferry quay (null for other types): quay pose at the waterline,
 * 2 berths 90 m long in a basin dredged to 20 m (`quayDredge`), no cranes / stacks (a ferry landing). Cached.
 */
export function islandHarbourSite(I: Island): HarbourSite | null {
  const Q = I.harbour;
  if (!Q) return null;
  let H = HARBOURS.get(I);
  if (H) return H;
  const tx = -Q.nz;
  const tz = Q.nx;
  const shipYaw = Math.atan2(tx, tz);
  H = {
    id: `harbour.isl.${I.key}`,
    name: `${I.name} Ferry Quay`,
    ax: Q.ax,
    az: Q.az,
    yaw: Math.atan2(Q.nx, Q.nz),
    nx: Q.nx,
    nz: Q.nz,
    tx,
    tz,
    quayLen: Q.len,
    depth: Q.depth,
    berths: [],
    cranes: [],
    stacks: [],
    basin: { cx: Q.ax + Q.nx * (QUAY_FACE + 110), cz: Q.az + Q.nz * (QUAY_FACE + 110), halfL: Q.len / 2 + 60, halfW: 110, floor: -Q.depth, blend: 90 },
  };
  const bl = Q.len / QUAY.berths;
  for (let b = 0; b < QUAY.berths; b++) {
    const s = (b + 0.5) * bl - Q.len / 2;
    H.berths.push({ id: `${H.id}.b${b + 1}`, ax: Q.ax + tx * s + Q.nx * (QUAY_FACE + 14), az: Q.az + tz * s + Q.nz * (QUAY_FACE + 14), yaw: shipYaw, len: bl - 8, depth: Q.depth });
  }
  HARBOURS.set(I, H);
  return H;
}

/** Harbour records of the islands whose quay lies in the ABSOLUTE rectangle. */
export function islandHarboursInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed, out: HarbourSite[] = []): HarbourSite[] {
  const R = 2600; // a quay is within ~land of its island's centre
  for (const I of islandsInRect(minX - R, minZ - R, maxX + R, maxZ + R, seed)) {
    const Q = I.harbour;
    if (!Q || Q.ax < minX || Q.ax > maxX || Q.az < minZ || Q.az > maxZ) continue;
    const H = islandHarbourSite(I);
    if (H) out.push(H);
  }
  return out;
}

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
  // T4 hook (O03): the eggs whose influence touches this cell
  EGG_NB.length = 0;
  EGG_TMP.length = 0;
  for (const E of eggsInRect(x0 - EGG_MAX_EXT, z0 - EGG_MAX_EXT, x0 + cell + EGG_MAX_EXT, z0 + cell + EGG_MAX_EXT, seed, EGG_TMP)) {
    if (E.ext <= 0) continue;
    const ex = (E.ax < x0 ? x0 : E.ax > x0 + cell ? x0 + cell : E.ax) - E.ax;
    const ez = (E.az < z0 ? z0 : E.az > z0 + cell ? z0 + cell : E.az) - E.az;
    if (ex * ex + ez * ez <= E.ext * E.ext) EGG_NB.push(E);
  }
  return NB;
}
const EGG_NB: EggSite[] = [];
const EGG_TMP: EggSite[] = [];
const ELAND: EggLand = { h: 0, coast: 0, q: 9, cliff: 0, k: 0 };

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
  out.quay = null;
  if (!CONFIG.terrain.islands.on) return -1e9;
  ISLAND_STATS.samples++;
  const list = neighbourhood(ax, az, seed);
  // T4 hook (O03): egg islands (their own masks, gen.ts); O02 islands keep clear of them
  for (let i = 0; i < EGG_NB.length; i++) {
    const E = EGG_NB[i];
    const dx = ax - E.ax;
    const dz = az - E.az;
    if (dx * dx + dz * dz >= E.ext * E.ext) continue;
    const h = eggLand(E.kind, E.cy * dx - E.sy * dz, E.sy * dx + E.cy * dz, ELAND);
    if (ELAND.coast > out.coast) out.coast = ELAND.coast;
    if (h > out.h) {
      out.h = h;
      out.code = EGG_INFO[E.kind].code;
      out.q = ELAND.q;
      out.cliff = ELAND.cliff;
      out.dune = 0;
      out.k = ELAND.k;
    }
  }
  if (list.length === 0) return out.h;
  const n = noiseFor(seed);
  for (let i = 0; i < list.length; i++) {
    const I = list[i];
    const dx = ax - I.ax;
    const dz = az - I.az;
    if (dx * dx + dz * dz >= I.ext * I.ext) continue;
    ISLAND_STATS.evaluated++;
    const Q = I.harbour;
    if (Q && (ax - Q.ax) * (ax - Q.ax) + (az - Q.az) * (az - Q.az) < 420 * 420) out.quay = Q;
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
  if (I.harbour) h = quayRaise(I.harbour, ax, az, h);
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
  let q = re / wob;
  const rm = Math.sqrt(dx * dx + dz * dz);
  const Rray = q > 1e-3 ? rm / q : B * wob;
  let h: number;
  let k = 0;
  const P = I.pad;
  if (q < 1) {
    const hu = u - I.hillU;
    const hv = v - I.hillV;
    const hs = 0.3 * B;
    let hin = I.top + I.hill * Math.exp(-(hu * hu + hv * hv) / (hs * hs)) + 0.5 * n.n(ax / 60 + I.o2, az / 60 + I.o3);
    if (!P) {
      // (no pad) the runway strip along the long axis stays level
      const half = I.runHalf;
      const av = v < 0 ? -v : v;
      const au = u < 0 ? -u : u;
      k = (1 - sstep(45, 75, av)) * (1 - sstep(half, half + 40, au));
      if (k > 0) hin += (I.top - hin) * k;
    }
    h = hin * (1 - sstep(0.8, 1, q));
  } else {
    // a turquoise lagoon shelf, then the dive below the deepest seabed before `ext` ends
    const s = (q - 1) * Rray;
    h = -(0.03 * s + 26 * sstep(120, 700, s) + 180 * sstep(650, 950, s));
  }
  let coast = (1 - q) * Rray;
  if (P) {
    // O02-b · the S02 pad: level to `margin` past the pad box, its own beach beyond (the ellipse wins where it is
    // higher: the hill fades in over `blend`), so the airport always stands on flat dry land
    const R = RESORT_PAD;
    const pv = v - P.vc;
    const bu = (u < 0 ? -u : u) - R.hl;
    const bv = (pv < 0 ? -pv : pv) - R.hw;
    const d = bu > 0 ? (bv > 0 ? Math.sqrt(bu * bu + bv * bv) : bu) : bv > 0 ? bv : bu > bv ? bu : bv;
    const M = R.margin;
    if (d <= M) {
      h = I.top;
      // the runway band (pale prepared strip under the asphalt) + the rest of the pad (kept clear of palms)
      const av = v < 0 ? -v : v;
      const au = u < 0 ? -u : u;
      const kr = (1 - sstep(30, 55, av)) * (1 - sstep(R.runHalf + 20, R.runHalf + 60, au));
      k = kr > 0.3 ? kr : 0.3 * (1 - sstep(M - 10, M, d));
      if (k < 0.06 && d < M - 4) k = 0.06;
    } else {
      let hp: number;
      const s = d - M - R.shore;
      if (s < 0) hp = I.top + (-1.2 - I.top) * sstep(0, R.shore, d - M);
      else hp = -(1.2 + 0.03 * s + 26 * sstep(120, 700, s) + 180 * sstep(650, 950, s));
      const out = h > hp ? h : hp;
      h = I.top + (out - I.top) * sstep(M, M + R.blend, d);
      k = 0;
    }
    // the pad's own shoreline (~70 % down its beach): signed shore distance + q for the shading / scatter
    const cp = M + 0.7 * R.shore - d;
    if (cp > coast) {
      coast = cp;
      const qp = cp > 0 ? 1 - (cp < 150 ? cp : 150) / 150 : 1 - cp / 300;
      if (qp < q || q >= 1) q = qp;
    }
  }
  if (I.harbour) h = quayRaise(I.harbour, ax, az, h);
  o.q = q;
  o.coast = coast;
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
