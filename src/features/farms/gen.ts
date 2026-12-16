import type { CorridorSegment } from '../../core/genTypes';
import { CONFIG } from '../../config';
import { countryEdgesNearRect, nodeAny } from '../../highway/net/country';
import { edgesNearRect, getNode, nearHome } from '../../highway/net/lattice';
import { BIOMES } from '../../terrain/biomes/registry';
import { newBiomeMix, ringAt, sampleBiome } from '../../terrain/gen/field';
import { fieldFuelAt as fieldFuelB02 } from '../../terrain/gen/fieldFuel';
import { baseHeight, coastDistance, lakeLevelAt } from '../../terrain/gen/height';
import { hash2 } from '../../terrain/gen/noise';
import { newRiverInfo, riverAt } from '../../terrain/gen/river';
import { CROP_FALLOW, CROP_WHEAT, farmMaskW, fieldAt } from '../../terrain/gen/temperate';
import { CELL as AIRPORT_CELL, airportCellKnown, airportSitesInRect, padDistance, type AirportSite } from '../airports/gen';
import { cellSiteJob, nameOf, sitesInRect, structureType, structureTypes } from '../structures/lattice';
import type { StructureSite } from '../structures/types';

/**
 * S03 · Big farms: the PURE part (worker-safe: no three.js, no DOM, no main-thread state). ABSOLUTE metres.
 *
 * Placement: the S01 site contract (`StructureSite` shape, type ids `farm.big` / `farm.ranch`) on its OWN lattice
 * (1.2 km cells: the shared S01 lattice settles every type out to 72 km around the player and its memo caps at 30k
 * cells, so a 1.2 km type would flood it). Rings 0–1; B02 farmland weight 1.0, B07 savanna 0.5 (ranches: no silos,
 * more horses and fences), the temperate fields around Lake City 0.3, plus one guaranteed farm 3–6 km from the
 * centre. A farm needs dry land, a level yard (≤ 7 m over ±85 m), fields around it (big farms), no river, airport pad,
 * S01 site or road through it (highway chords ≥ 430 m, country chords ≥ 240 m away); its front faces the nearest
 * country road (≤ 1.5 km) and a dirt track runs from the yard gate to it (≤ 900 m, gentle grade).
 * Neighbouring candidates closer than 520 m: the lower rank wins.
 *
 * Terrain: `farmPadSegments` turns every yard (and its track) into level corridor strips (highway/net/corridors.ts),
 * so the terrain workers cut/fill a gravel yard at the site floor and keep trees, scatter farmsteads and hay off it.
 *
 * Site frame (THREE yaw convention): site +X → (cos yaw, −sin yaw), +Z (the front, toward the road) → (sin yaw, cos yaw).
 */

export const FARM_CELL = 1200;
/** Yard pad half extents (site frame, m). */
export const YARD_HX = 78;
export const YARD_HZ = 62;
/** Footprint radius of the buildings (m). */
export const FARM_RADIUS = 110;
const MIN_GAP = 520;
const SALT = 6100;

export type FarmKind = 'big' | 'ranch';
export type Species = 'cow' | 'pig' | 'sheep' | 'chicken' | 'horse';
export type MachineKind = 'tractor' | 'combine';

/** A placed farm (the S01 StructureSite shape + the farm's own fields). */
export interface FarmSite extends StructureSite {
  kind: FarmKind;
  /** Neighbour tie-break (lower wins). */
  rank: number;
  /** Nearest road chord point (ABSOLUTE) and its distance, NaN when none within 1.5 km. */
  roadX: number;
  roadZ: number;
  roadD: number;
  /** Dirt track from the yard gate to the road: [ax, az, bx, bz, ya, yb] or null. */
  track: number[] | null;
}

export interface FarmPart {
  /** ABSOLUTE centre on the ground (x, z) and world yaw. */
  x: number;
  z: number;
  yaw: number;
}

export interface FarmSilo extends FarmPart {
  r: number;
  h: number;
}

export interface FarmPen {
  x: number;
  z: number;
  hx: number;
  hz: number;
  yaw: number;
  species: Species;
  count: number;
  /** Chicken run: the coop box stands in it. */
  coop: boolean;
}

export interface FarmMachine extends FarmPart {
  kind: MachineKind;
}

export interface FarmLayout {
  site: FarmSite;
  kind: FarmKind;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  cs: number;
  sn: number;
  barn: FarmPart;
  silos: FarmSilo[];
  house: FarmPart;
  shed: FarmPart;
  windmill: FarmPart | null;
  troughs: FarmPart[];
  lamps: FarmPart[];
  coops: FarmPart[];
  machines: FarmMachine[];
  /** Hay bales: x, z, yaw triples (ABSOLUTE; y comes from the ground at runtime). */
  bales: Float64Array;
  /** Fence polylines: x0, z0, x1, z1, … (ABSOLUTE). */
  fences: Float64Array[];
  fenceLength: number;
  pens: FarmPen[];
  /** Barn tint (hex) and roof tint. */
  barnColor: number;
  roofColor: number;
}

// ─────────────────────────────── seed / memo ───────────────────────────────
const memo = new Map<number, FarmSite | null>();
const keptMemo = new Map<number, boolean>();
let memoSeed = NaN;
let guaranteed: FarmSite | null | undefined;
let work = 0;
let busy = false;
const MIX = newBiomeMix();
const RIV = newRiverInfo();
const AIRPORTS: AirportSite[] = [];
const SITES: StructureSite[] = [];

const ck = (i: number, j: number) => i * 100003 + j;
const MAIN_THREAD = typeof window !== 'undefined' && typeof document !== 'undefined';

function checkSeed(seed: number): void {
  if (seed !== memoSeed) {
    memo.clear();
    keptMemo.clear();
    guaranteed = undefined;
    memoSeed = seed;
  } else if (memo.size > 24000) {
    memo.clear();
    keptMemo.clear();
  }
}

let waiting = false;
/** True while the last farmCellJob step is waiting on another system (airport cells): skip the rest of the slice. */
export function farmJobWaiting(): boolean {
  const w = waiting;
  waiting = false; // read-and-clear: an abandoned job never leaves it set
  return w;
}

/** Memo misses so far (sliced jobs yield when it changes). */
export function farmWork(): number {
  return work;
}

const segDist = (px: number, pz: number, ax: number, az: number, bx: number, bz: number, out: { x: number; z: number }): number => {
  const vx = bx - ax, vz = bz - az;
  const vv = vx * vx + vz * vz;
  const t = vv > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / vv)) : 0;
  out.x = ax + vx * t;
  out.z = az + vz * t;
  const dx = out.x - px, dz = out.z - pz;
  return Math.sqrt(dx * dx + dz * dz);
};
const NP = { x: 0, z: 0 };

const dry = (x: number, z: number, margin: number, seed: number): boolean => {
  if (coastDistance(x, z, seed) < margin) return false;
  const l = lakeLevelAt(x, z, seed);
  return !(l === l);
};

/** Biome weight of a candidate (0 = no farm here) + its kind. */
function biomeWeight(key: string): { w: number; kind: FarmKind } {
  if (key === 'farmland') return { w: 1, kind: 'big' };
  if (key === 'savanna') return { w: 0.5, kind: 'ranch' };
  if (key === 'lakecity') return { w: 0.3, kind: 'big' };
  return { w: 0, kind: 'big' };
}

/**
 * Settle a candidate: dry, level, fields around (big farms), no river / airport / S01 site / road through it.
 * Returns the site (yaw facing the nearest country road) or null.
 */
function settle(kind: FarmKind, ax: number, az: number, yaw0: number, seed: number, ring: number, biome: string, key: string, i: number, j: number, rank: number): FarmSite | null {
  if (nearHome(ax, az, 700)) return null;
  let lo = Infinity, hi = -Infinity, sum = 0;
  for (let k = 0; k < 9; k++) {
    const a = (k / 8) * Math.PI * 2;
    const r = k === 8 ? 0 : 85;
    const x = ax + Math.cos(a) * r, z = az + Math.sin(a) * r;
    if (!dry(x, z, 220, seed)) return null;
    const h = baseHeight(x, z, seed);
    if (!(h > 2)) return null;
    if (h < lo) lo = h;
    if (h > hi) hi = h;
    sum += h;
  }
  if (hi - lo > 10) return null;
  if (kind === 'big') {
    const fw = BIOMES[MIX.a]?.farmland?.farm ?? 1;
    if (farmMaskW(ax, az, seed, fw) < 0.45) return null;
  }
  try {
    if (riverAt(ax, az, seed, RIV).d < 170) return null;
  } catch {
    /* rivers off */
  }
  // airports win (S02 pads + their blend)
  AIRPORTS.length = 0;
  const ap = airportSitesInRect(ax - 4000, az - 4000, ax + 4000, az + 4000, AIRPORTS);
  for (let k = 0; k < ap.length; k++) if (padDistance(ap[k], ax, az) < FARM_RADIUS + 250 + (ap[k].blend ?? 300)) return null;
  // S01 sites (chain sites, wonders, landmarks…) keep their ground
  const sr = 7000;
  for (const s of sitesInRect(ax - sr, az - sr, ax + sr, az + sr, seed, SITES)) {
    const t = structureType(s.type);
    const rr = (t?.radius ?? 300) + FARM_RADIUS + 250;
    const dx = s.ax - ax, dz = s.az - az;
    if (dx * dx + dz * dz < rr * rr) return null;
  }
  // roads: nothing through the yard; the front faces the nearest country road (LAST: builds country junctions)
  let roadX = NaN, roadZ = NaN, roadD = Infinity;
  try {
    const R = 1500;
    for (const e of edgesNearRect(ax - R, az - R, ax + R, az + R, 0)) {
      const A = getNode(e.a), B = getNode(e.b);
      if (!A || !B) continue;
      const d = segDist(ax, az, A.x, A.z, B.x, B.z, NP);
      if (d < 430) return null;
      if (d < roadD) {
        roadD = d;
        roadX = NP.x;
        roadZ = NP.z;
      }
    }
    let cd = Infinity;
    for (const e of countryEdgesNearRect(ax - R, az - R, ax + R, az + R, 0)) {
      const A = nodeAny(e.a), B = nodeAny(e.b);
      if (!A || !B) continue;
      const d = segDist(ax, az, A.x, A.z, B.x, B.z, NP);
      if (d < 240) return null;
      if (d < cd) {
        cd = d;
        // prefer the country road for the front (highways have no farm gates)
        roadD = d;
        roadX = NP.x;
        roadZ = NP.z;
      }
    }
  } catch {
    return null;
  }
  const ay = Math.round((sum / 9 - 0.3) * 10) / 10;
  let yaw = yaw0;
  let track: number[] | null = null;
  if (roadD <= 1500) {
    yaw = Math.atan2(roadX - ax, roadZ - az);
    if (roadD <= 900) {
      const fx = Math.sin(yaw), fz = Math.cos(yaw);
      const gx = ax + fx * YARD_HZ, gz = az + fz * YARD_HZ;
      const L = Math.max(0, roadD - YARD_HZ - 6);
      const bx = gx + fx * L, bz = gz + fz * L;
      const yb = baseHeight(bx, bz, seed);
      if (L > 12 && Math.abs(yb - ay) / L < 0.09 && dry(bx, bz, 60, seed)) track = [gx, gz, bx, bz, ay, yb];
    }
  } else roadD = NaN;
  const sSeed = Math.floor(hash2(seed, i * 7 + 3, j * 13 + 5, SALT + 77) * 2147483647);
  // the viewpoint: 34 m out of the gate, facing the yard
  const fx = Math.sin(yaw), fz = Math.cos(yaw);
  const gx = ax + fx * (YARD_HZ + 34), gz = az + fz * (YARD_HZ + 34);
  const heading = ((Math.atan2(-fx, fz) * 180) / Math.PI + 360) % 360;
  return {
    key, type: kind === 'ranch' ? 'farm.ranch' : 'farm.big', ax, ay, az, yaw, seed: sSeed, ring, biome,
    name: `${nameOf(sSeed, 3)} ${kind === 'ranch' ? 'Ranch' : 'Farm'}`,
    gate: { ax: gx, az: gz, heading }, i, j, kind, rank, roadX, roadZ, roadD, track,
  };
}

/** The cheap part of a candidate (hashes, ring, biome): its position when the cell may hold a farm, else null. */
const PRE = { ax: 0, az: 0, ring: 0, biome: '', kind: 'big' as FarmKind };
function precheck(i: number, j: number, seed: number): typeof PRE | null {
  const r0 = hash2(seed, i, j, SALT);
  const ax = (i + 0.2 + 0.6 * hash2(seed, i, j, SALT + 1)) * FARM_CELL;
  const az = (j + 0.2 + 0.6 * hash2(seed, i, j, SALT + 2)) * FARM_CELL;
  const ring = ringAt(ax, az, seed);
  if (ring > 1) return null;
  sampleBiome(ax, az, seed, MIX);
  const bk = BIOMES[MIX.a]?.key ?? '';
  const bw = biomeWeight(bk);
  if (!(r0 < bw.w)) return null;
  PRE.ax = ax;
  PRE.az = az;
  PRE.ring = ring;
  PRE.biome = bk;
  PRE.kind = bw.kind;
  return PRE;
}

/** Raw candidate of a lattice cell (own checks only), memoized. */
function candidate(i: number, j: number, seed: number): FarmSite | null {
  const mk = ck(i, j);
  const got = memo.get(mk);
  if (got !== undefined) return got;
  let out: FarmSite | null = null;
  const p = precheck(i, j, seed);
  if (p) {
    const yaw = hash2(seed, i, j, SALT + 3) * Math.PI * 2;
    out = settle(p.kind, p.ax, p.az, yaw, seed, p.ring, p.biome, `farm-${i}_${j}`, i, j, hash2(seed, i, j, SALT + 4));
  }
  memo.set(mk, out);
  work++;
  return out;
}

/**
 * Main thread: before a candidate's settle runs, its expensive dependencies are made ready in slices: the airport
 * cells around it (placed by S02's worker, primed by the highway streamer: wait ≤ 4 s) and the S01 cells it checks
 * (settled through S01's own sliced job). The settle then only hits memos (same result as a cold synchronous one).
 */
function* warmDeps(i: number, j: number, seed: number): Generator<void, void, void> {
  if (memo.has(ck(i, j))) return;
  const p = precheck(i, j, seed);
  if (!p) return;
  const ax = p.ax, az = p.az;
  const t0 = performance.now();
  for (;;) {
    let known = true;
    const r = 4000;
    for (let cj = Math.floor((az - r) / AIRPORT_CELL); cj <= Math.floor((az + r) / AIRPORT_CELL) && known; cj++)
      for (let ci = Math.floor((ax - r) / AIRPORT_CELL); ci <= Math.floor((ax + r) / AIRPORT_CELL) && known; ci++) if (!airportCellKnown(ci, cj)) known = false;
    if (known || performance.now() - t0 > 4000) break;
    waiting = true;
    yield;
  }
  const sr = 7000;
  for (const t of structureTypes()) {
    const S = t.spacing;
    for (let ci = Math.floor((ax - sr) / S); ci <= Math.floor((ax + sr) / S); ci++)
      for (let cj = Math.floor((az - sr) / S); cj <= Math.floor((az + sr) / S); cj++) yield* cellSiteJob(t, ci, cj, seed);
  }
}

/** The guaranteed farm 3–6 km from the world centre as a sliced job (one candidate per step). */
function* guaranteedJob(seed: number): Generator<void, FarmSite | null, void> {
  if (guaranteed !== undefined) return guaranteed;
  let got: FarmSite | null = null;
  const b0 = hash2(seed, 0, 0, SALT + 50) * Math.PI * 2;
  for (let k = 0; k < 28 && !got; k++) {
    if (k) yield;
    if (guaranteed !== undefined) return guaranteed; // a synchronous caller finished it meanwhile
    const th = b0 + k * 0.65;
    const rr = 3000 + 3000 * hash2(seed, k, 1, SALT + 51);
    const ax = Math.sin(th) * rr, az = -Math.cos(th) * rr;
    sampleBiome(ax, az, seed, MIX);
    const bk = BIOMES[MIX.a]?.key ?? '';
    got = settle(bk === 'savanna' ? 'ranch' : 'big', ax, az, hash2(seed, k, 2, SALT + 52) * Math.PI * 2, seed, ringAt(ax, az, seed), bk, 'farm-g', -9999, -9999, -1);
  }
  if (seed === memoSeed) guaranteed = got;
  work++;
  return got;
}

/** The guaranteed farm (synchronous: drains the job). */
function guaranteedFarm(seed: number): FarmSite | null {
  if (guaranteed !== undefined) return guaranteed;
  const g = guaranteedJob(seed);
  let r = g.next();
  while (!r.done) r = g.next();
  return r.value;
}

/** Is the lattice candidate kept (no lower-ranked neighbour within 520 m, clear of the guaranteed farm)? */
function keptVerdict(s: FarmSite, seed: number): boolean {
  const mk = ck(s.i, s.j);
  const got = keptMemo.get(mk);
  if (got !== undefined) return got;
  let ok = true;
  const g = guaranteedFarm(seed);
  if (g && len(g.ax - s.ax, g.az - s.az) < 900) ok = false;
  for (let di = -1; di <= 1 && ok; di++) {
    for (let dj = -1; dj <= 1 && ok; dj++) {
      if (!di && !dj) continue;
      const o = candidate(s.i + di, s.j + dj, seed);
      if (o && o.rank < s.rank && len(o.ax - s.ax, o.az - s.az) < MIN_GAP) ok = false;
    }
  }
  keptMemo.set(mk, ok);
  work++;
  return ok;
}

const len = (x: number, z: number) => Math.sqrt(x * x + z * z);

/** The kept farm of a lattice cell (or null). Evaluates up to 9 candidates on a cold cell. */
export function farmAtCell(i: number, j: number, seed = CONFIG.game.seed): FarmSite | null {
  checkSeed(seed);
  const s = candidate(i, j, seed);
  return s && keptVerdict(s, seed) ? s : null;
}

/** Memo only: the kept farm, null (none) or undefined (not settled yet). */
export function farmAtCellCached(i: number, j: number, seed = CONFIG.game.seed): FarmSite | null | undefined {
  checkSeed(seed);
  const mk = ck(i, j);
  const c = memo.get(mk);
  if (c === undefined) return undefined;
  if (c === null) return null;
  const k = keptMemo.get(mk);
  if (k === undefined) return undefined;
  return k ? c : null;
}

/** A sliced job settling one cell: yields after every memo miss (≈ one candidate's probes). */
export function* farmCellJob(i: number, j: number, seed = CONFIG.game.seed): Generator<void, FarmSite | null, void> {
  checkSeed(seed);
  if (guaranteed === undefined) {
    yield* guaranteedJob(seed);
    yield;
  }
  if (MAIN_THREAD) yield* warmDeps(i, j, seed);
  let w = work;
  const s = candidate(i, j, seed);
  if (work !== w) yield;
  if (!s) return null;
  if (keptMemo.has(ck(i, j))) return keptMemo.get(ck(i, j)) ? s : null;
  for (let di = -1; di <= 1; di++) {
    for (let dj = -1; dj <= 1; dj++) {
      if (!di && !dj) continue;
      if (MAIN_THREAD) yield* warmDeps(i + di, j + dj, seed);
      w = work;
      candidate(i + di, j + dj, seed);
      if (work !== w) yield;
    }
  }
  checkSeed(seed);
  return keptVerdict(s, seed) ? s : null;
}

/** The guaranteed farm (computed once per seed; `cachedOnly` → null until a job / sync caller settled it). */
export function guaranteedFarmSite(seed = CONFIG.game.seed, cachedOnly = false): FarmSite | null {
  checkSeed(seed);
  if (cachedOnly) return guaranteed ?? null;
  return guaranteedFarm(seed);
}

/** Every farm with its centre in the ABSOLUTE rect. `cachedOnly`: never evaluates a cell (menus, lists). */
export function farmsInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: FarmSite[] = [], cachedOnly = false, seed = CONFIG.game.seed): FarmSite[] {
  checkSeed(seed);
  out.length = 0;
  const g = cachedOnly ? (guaranteed ?? null) : guaranteedFarm(seed);
  if (g && g.ax >= minX && g.ax <= maxX && g.az >= minZ && g.az <= maxZ) out.push(g);
  const i0 = Math.floor(minX / FARM_CELL), i1 = Math.floor(maxX / FARM_CELL);
  const j0 = Math.floor(minZ / FARM_CELL), j1 = Math.floor(maxZ / FARM_CELL);
  for (let i = i0; i <= i1; i++) {
    for (let j = j0; j <= j1; j++) {
      const s = cachedOnly ? farmAtCellCached(i, j, seed) : farmAtCell(i, j, seed);
      if (s && s.ax >= minX && s.ax <= maxX && s.az >= minZ && s.az <= maxZ) out.push(s);
    }
  }
  return out;
}

/** A farm by key ('farm-<i>_<j>' or 'farm-g'). */
export function farmByKey(key: string, seed = CONFIG.game.seed): FarmSite | null {
  checkSeed(seed);
  if (key === 'farm-g') return guaranteedFarm(seed);
  const m = /^farm-(-?\d+)_(-?\d+)$/.exec(key);
  return m ? farmAtCell(parseInt(m[1], 10), parseInt(m[2], 10), seed) : null;
}

// ─────────────────────────────── terrain pads ───────────────────────────────
const PADS: FarmSite[] = [];

/**
 * Farm yards (+ their tracks) as level formation strips for corridorsInRect (terrain workers + the main-thread
 * height fallback): cut / fill to the yard floor, gravel, no trees or scatter farmsteads. Huge rects (zoomed-out map
 * tiles, far LOD tiles > 9 km) skip it: the yards are sub-pixel there and level enough anyway.
 */
export function farmPadSegments(minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[]): void {
  if (busy) return;
  if (Math.max(maxX - minX, maxZ - minZ) > 6000) return;
  busy = true;
  try {
    const reach = 1000;
    // the main thread (height fallback away from colliders) never settles a cell here: the farms system's sliced
    // scan does that around the player; workers compute everything (same pure code + seed)
    const list = farmsInRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, PADS, MAIN_THREAD);
    for (const s of list) {
      const cs = Math.cos(s.yaw), sn = Math.sin(s.yaw);
      const r = YARD_HX + YARD_HZ;
      if (s.ax + r >= minX && s.ax - r <= maxX && s.az + r >= minZ && s.az - r <= maxZ) {
        const N = Math.max(1, Math.ceil(YARD_HZ / 32));
        const hs = YARD_HZ / N;
        const u = YARD_HX - hs;
        for (let q = 0; q < N; q++) {
          const v = -YARD_HZ + hs * (2 * q + 1);
          out.push({
            ax: s.ax - u * cs + v * sn, az: s.az + u * sn + v * cs,
            bx: s.ax + u * cs + v * sn, bz: s.az - u * sn + v * cs,
            ya: s.ay, yb: s.ay, halfWidth: hs, kind: 'road',
          });
        }
      }
      const t = s.track;
      if (t) {
        const tminX = Math.min(t[0], t[2]) - 160, tmaxX = Math.max(t[0], t[2]) + 160;
        const tminZ = Math.min(t[1], t[3]) - 160, tmaxZ = Math.max(t[1], t[3]) + 160;
        if (tmaxX >= minX && tminX <= maxX && tmaxZ >= minZ && tminZ <= maxZ) {
          out.push({ ax: t[0], az: t[1], bx: t[2], bz: t[3], ya: t[4], yb: t[5], halfWidth: 3.2, kind: 'road' });
        }
      }
    }
  } catch {
    /* never break terrain generation */
  } finally {
    busy = false;
  }
}

// ─────────────────────────────── field fuel (D05 data) ───────────────────────────────
/**
 * S03 · how well an ABSOLUTE point burns (0..1; −1 = not a field): the B02 crop table (wheat / fallow 1, canola 0.8,
 * corn 0.7, pasture 0.5, green crops 0.3, ploughed 0) except inside a farm yard (gravel: 0). PURE + worker-safe.
 * D05 calls it for its burn front; S03's own field fires use it until D05 lands.
 */
export function fieldFuelAt(ax: number, az: number, seed = CONFIG.game.seed): number {
  const i = Math.floor(ax / FARM_CELL), j = Math.floor(az / FARM_CELL);
  for (let di = -1; di <= 1; di++) {
    for (let dj = -1; dj <= 1; dj++) {
      const s = farmAtCellCached(i + di, j + dj, seed);
      if (!s) continue;
      const dx = ax - s.ax, dz = az - s.az;
      const u = dx * Math.cos(s.yaw) - dz * Math.sin(s.yaw);
      const v = dx * Math.sin(s.yaw) + dz * Math.cos(s.yaw);
      if (Math.abs(u) < YARD_HX && Math.abs(v) < YARD_HZ) return 0;
    }
  }
  return fieldFuelB02(ax, az, seed);
}

// ─────────────────────────────── layout ───────────────────────────────
const BARN_COLORS = [0xb5483c, 0xa63f35, 0xbf5a3a, 0x9c3b34, 0xc2b8a3];
const ROOF_COLORS = [0x4e5361, 0x5b4a44, 0x6a6f78, 0x47505c];

/** Seeded [0, 1) for a farm part. */
const rnd = (s: FarmSite, a: number, b = 0) => hash2(s.seed, a, b, SALT + 200);

/**
 * The whole farm in ABSOLUTE coordinates (pure, ~0.3 ms): buildings, silo row, windmill, troughs, lamps, machines,
 * pens with their herds, fences, hay bales in the wheat / fallow fields around. Same site → same layout.
 */
export function layoutFarm(site: FarmSite, seed = CONFIG.game.seed): FarmLayout {
  const s = site;
  const cs = Math.cos(s.yaw), sn = Math.sin(s.yaw);
  const X = (x: number, z: number) => s.ax + x * cs + z * sn;
  const Z = (x: number, z: number) => s.az - x * sn + z * cs;
  const part = (x: number, z: number, yaw = 0): FarmPart => ({ x: X(x, z), z: Z(x, z), yaw: s.yaw + yaw });
  const ranch = s.kind === 'ranch';
  // buildings
  const barn = part(-20, -16);
  const silos: FarmSilo[] = [];
  if (!ranch) {
    const n = 2 + Math.floor(rnd(s, 1) * 3);
    for (let k = 0; k < n; k++) {
      const p = part(12 + 10 * k, -22, rnd(s, 2, k) * Math.PI * 2);
      silos.push({ ...p, r: 4, h: 24 });
    }
  }
  const house = part(38, 30);
  const shed = part(-42, 30);
  const windmill = part(ranch ? 60 : 64, ranch ? 12 : -46, rnd(s, 3) * Math.PI * 2);
  const troughs = ranch ? [part(52, 18, 0.2), part(-62, -40, 1.4)] : [part(56, -40, 0.4)];
  const lamps = [part(4, -8), part(-4, 14), part(24, 12), part(-28, 12)];
  const machines: FarmMachine[] = [
    { ...part(-46, 30, 0), kind: 'tractor' },
    { ...part(10, 20, 1.2 + rnd(s, 4) * 0.6), kind: 'tractor' },
  ];
  if (!ranch) machines.push({ ...part(-16, 32, 0.3 + rnd(s, 5) * 0.4), kind: 'combine' });
  // pens around the yard (outside the pad), each on dry ground
  const pens: FarmPen[] = [];
  const coops: FarmPart[] = [];
  const penSpots: { x: number; z: number; hx: number; hz: number; sp: Species[] }[] = ranch
    ? [
        { x: -30, z: -110, hx: 55, hz: 40, sp: ['horse'] },
        { x: -165, z: 0, hx: 45, hz: 60, sp: ['horse', 'cow'] },
        { x: 160, z: -40, hx: 50, hz: 50, sp: ['cow', 'horse'] },
      ]
    : [
        { x: -20, z: -105, hx: 42, hz: 32, sp: ['cow'] },
        { x: -155, z: -10, hx: 36, hz: 46, sp: ['sheep', 'pig'] },
        { x: 145, z: -30, hx: 32, hz: 32, sp: ['pig', 'horse', 'sheep'] },
      ];
  const nPens = ranch ? 3 : 1 + Math.floor(rnd(s, 6) * 3);
  for (let k = 0; k < penSpots.length && pens.length < nPens; k++) {
    const P = penSpots[k];
    const x = X(P.x, P.z), z = Z(P.x, P.z);
    if (!dry(x, z, 80, seed)) continue;
    const sp = P.sp[Math.floor(rnd(s, 7, k) * P.sp.length)];
    pens.push({ x, z, hx: P.hx, hz: P.hz, yaw: s.yaw, species: sp, count: herdSize(sp, rnd(s, 8, k), ranch), coop: false });
  }
  // the chicken run beside the house (big farms), with its coop
  if (!ranch) {
    const x = X(98, 28), z = Z(98, 28);
    if (dry(x, z, 60, seed)) {
      pens.push({ x, z, hx: 13, hz: 10, yaw: s.yaw, species: 'chicken', count: herdSize('chicken', rnd(s, 9), false), coop: true });
      coops.push(part(104, 32, Math.PI));
    }
  }
  // fences: every pen's perimeter (a gate gap on the side facing the yard) + the front fence lines along the road side
  const fences: Float64Array[] = [];
  let fenceLength = 0;
  for (const p of pens) {
    const lx = (p.x - s.ax) * cs - (p.z - s.az) * sn; // site-frame centre
    const lz = (p.x - s.ax) * sn + (p.z - s.az) * cs;
    const x0 = lx - p.hx, x1 = lx + p.hx, z0 = lz - p.hz, z1 = lz + p.hz;
    // gate on the side nearest the yard centre: split that edge around its middle (4 m gap)
    const toYardX = -lx, toYardZ = -lz;
    const sideX = Math.abs(toYardX) / p.hx > Math.abs(toYardZ) / p.hz;
    const corners: [number, number][] = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];
    // edge k from corners[k] to corners[k+1]; the gate edge index
    const gateEdge = sideX ? (toYardX > 0 ? 1 : 3) : toYardZ > 0 ? 2 : 0;
    const pts: number[] = [];
    for (let k = 0; k < 4; k++) {
      const [ax, az] = corners[(gateEdge + 1 + k) % 4];
      pts.push(X(ax, az), Z(ax, az));
    }
    // close the loop up to the gate gap: walk the 4 edges starting after the gate edge, end half-way into it
    const [gx0, gz0] = corners[gateEdge];
    const [gx1, gz1] = corners[(gateEdge + 1) % 4];
    const gl = len(gx1 - gx0, gz1 - gz0);
    const t0 = Math.max(0, 0.5 - 2.5 / gl), t1 = Math.min(1, 0.5 + 2.5 / gl);
    const a = [gx0 + (gx1 - gx0) * t1, gz0 + (gz1 - gz0) * t1];
    const b = [gx0 + (gx1 - gx0) * t0, gz0 + (gz1 - gz0) * t0];
    const poly = [X(a[0], a[1]), Z(a[0], a[1]), ...pts, X(b[0], b[1]), Z(b[0], b[1])];
    // pts starts at corners[gateEdge+1] (= the end of the gate edge): a → corner(g+1) → … → corner(g) → b
    fences.push(Float64Array.from(poly));
    fenceLength += polyLen(poly);
  }
  // front fence lines (parallel to the road side), long enough for 0.6–2 km in total
  const want = (ranch ? 900 : 600) + rnd(s, 10) * (ranch ? 1100 : 1000);
  const side = Math.max(60, Math.min(560, (want - fenceLength) / 2));
  const fz = YARD_HZ + 10;
  for (const dir of [-1, 1]) {
    const xa = dir * (YARD_HX + 6), xb = dir * (YARD_HX + 6 + side);
    // stop where it would run into water
    let xe = xb;
    for (let k = 1; k <= 8; k++) {
      const xx = xa + ((xb - xa) * k) / 8;
      if (!dry(X(xx, fz), Z(xx, fz), 40, seed)) {
        xe = xa + ((xb - xa) * (k - 1)) / 8;
        break;
      }
    }
    if (Math.abs(xe - xa) < 20) continue;
    const poly = [X(xa, fz), Z(xa, fz), X(xe, fz), Z(xe, fz)];
    fences.push(Float64Array.from(poly));
    fenceLength += Math.abs(xe - xa);
  }
  // hay bales: drifts across the wheat / fallow fields 95–290 m out (ranches: a few by the corrals)
  const want2 = ranch ? 18 + Math.floor(rnd(s, 11) * 16) : 40 + Math.floor(rnd(s, 12) * 81);
  const bales: number[] = [];
  const fw = BIOMES[biomeIndexOfKey(s.biome)]?.farmland?.farm ?? 1;
  for (let tries = 0; tries < 60 && bales.length < want2 * 3; tries++) {
    // a drift: a point in a stubble field, then a row along the field's long axis
    const a = rnd(s, 20, tries) * Math.PI * 2;
    const d = 95 + rnd(s, 21, tries) * 195;
    const px = s.ax + Math.cos(a) * d, pz = s.az + Math.sin(a) * d;
    if (!ranch) {
      if (farmMaskW(px, pz, seed, fw) < 0.5) continue;
      const f = fieldAt(px, pz, seed);
      if ((f.crop !== CROP_WHEAT && f.crop !== CROP_FALLOW) || f.edge < 6) continue;
    }
    if (!dry(px, pz, 40, seed) || inPens(pens, px, pz, 6)) continue;
    const f = fieldAt(px, pz, seed);
    const ux = f.block.cos, uz = f.block.sin; // the field's u axis (rows run along it)
    const n = 3 + Math.floor(rnd(s, 22, tries) * 6);
    const step = 11 + rnd(s, 23, tries) * 8;
    for (let k = 0; k < n && bales.length < want2 * 3; k++) {
      const bx = px + ux * step * k + (rnd(s, 24, tries * 16 + k) - 0.5) * 3;
      const bz = pz + uz * step * k + (rnd(s, 25, tries * 16 + k) - 0.5) * 3;
      if (!ranch) {
        const g = fieldAt(bx, bz, seed);
        if ((g.crop !== CROP_WHEAT && g.crop !== CROP_FALLOW) || g.edge < 3) break;
      }
      if (inYard(s, bx, bz, 4) || inPens(pens, bx, bz, 4)) continue;
      bales.push(bx, bz, Math.atan2(ux, uz) + Math.PI / 2 + (rnd(s, 26, tries * 16 + k) - 0.5) * 0.5);
    }
  }
  return {
    site: s, kind: s.kind, ax: s.ax, ay: s.ay, az: s.az, yaw: s.yaw, cs, sn,
    barn, silos, house, shed, windmill, troughs, lamps, coops, machines,
    bales: Float64Array.from(bales), fences, fenceLength, pens,
    barnColor: BARN_COLORS[Math.floor(rnd(s, 30) * BARN_COLORS.length)],
    roofColor: ROOF_COLORS[Math.floor(rnd(s, 31) * ROOF_COLORS.length)],
  };
}

function herdSize(sp: Species, r: number, ranch: boolean): number {
  const R: Record<Species, [number, number]> = { cow: [8, 20], pig: [6, 12], sheep: [10, 30], chicken: [12, 24], horse: ranch ? [5, 8] : [3, 8] };
  const [a, b] = R[sp];
  return a + Math.floor(r * (b - a + 1));
}

function polyLen(p: number[]): number {
  let L = 0;
  for (let k = 2; k < p.length; k += 2) L += len(p[k] - p[k - 2], p[k + 1] - p[k - 1]);
  return L;
}

function inPens(pens: FarmPen[], x: number, z: number, m: number): boolean {
  for (const p of pens) {
    const dx = x - p.x, dz = z - p.z;
    const c = Math.cos(p.yaw), sn = Math.sin(p.yaw);
    const u = dx * c - dz * sn, v = dx * sn + dz * c;
    if (Math.abs(u) < p.hx + m && Math.abs(v) < p.hz + m) return true;
  }
  return false;
}

/** Inside the yard pad (+ margin m)? */
export function inYard(s: { ax: number; az: number; yaw: number }, x: number, z: number, m = 0): boolean {
  const dx = x - s.ax, dz = z - s.az;
  const c = Math.cos(s.yaw), sn = Math.sin(s.yaw);
  const u = dx * c - dz * sn, v = dx * sn + dz * c;
  return Math.abs(u) < YARD_HX + m && Math.abs(v) < YARD_HZ + m;
}

let biomeKeys: Map<string, number> | null = null;
function biomeIndexOfKey(key: string): number {
  if (!biomeKeys || biomeKeys.size !== BIOMES.length) {
    biomeKeys = new Map();
    for (let k = 0; k < BIOMES.length; k++) biomeKeys.set(BIOMES[k]?.key ?? '', k);
  }
  return biomeKeys.get(key) ?? -1;
}
