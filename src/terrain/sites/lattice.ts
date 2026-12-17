import { CONFIG } from '../../config';
import { insideAirportPad } from '../../features/airports/gen';
import type { StructureProbe } from '../../features/structures/types';
import { BIOMES } from '../biomes/registry';
import { fetchCorridors } from '../gen/carve';
import { newBiomeMix, sampleBiome } from '../gen/field';
import { baseHeight, coastDistance, lakeLevelAt, newInfo, rectDist, sampleTerrain, SHORE_Z } from '../gen/height';
import { hash2 } from '../gen/noise';
import { PAD_STATE } from '../../features/airports/padHook';
import { LM_PAD } from './padHook';
import { ropeBridgeAt, ropeBridgeCell } from '../gen/jungleSites';
import { installJungleSites } from '../gen/jungleSitesSampler';
import { archAt, gardenAt, VSITES } from '../gen/violetSites';
import { BOAT_CELL, LIFT_CELL, liftBridgeInCell, riverboatInCell } from '../../features/biome-swamp/sites';
import { installVioletSites } from '../gen/violetSitesSampler';
import { cellOfSite, GREC, giantRules, giantsInRect, registerExtraSites, ruleOfSite, siteIdOf } from '../giants/gen';
import { LANDMARK_MODELS } from './models';
import { BIOME_LANDMARKS, FALLBACK_LAND, FALLBACK_WATER, LANDMARK_ALIASES, LANDMARK_INDEX, LANDMARK_TYPES, RING_LANDMARKS, landmarkName, typeHeight } from './landmarkTypes';
import type { LandmarkSite, LandmarkType } from './types';

/**
 * W05 · Landmark density guarantee (PURE: the terrain workers run it inside the W04 'giants' job; the main thread for
 * one-off queries). Every 3 × 3 km ABSOLUTE cell (i, j) = [iL, (i+1)L) holds exactly one landmark, chosen by the
 * dominant biome at a jittered point (salt 4500): the def's `landmarks` (known ids) + the per-biome table, filtered by
 * the type's rings, weighted hash pick, and a different type than the RAW picks of (i−1, j) / (i, j−1) in the same
 * biome (raw picks don't recurse → order-independent). Placement: ≤ 8 tries on a golden spiral (≤ 0.35 L), every try
 * kept `inset` m inside its cell (no two sites closer than 600 m), off the city / airport flats, the sea / lakes
 * (unless the type stands in water), rivers (unless it spans them), too steep ground, highway corridors (footprint +
 * 20 m), airport pads and W04 giants. All tries fail → the biome's fallback (any ground / any water, still clear of
 * roads, pads and giants). Cells whose centre is within 1.5 km of the city / home airport rectangles are skipped.
 * GUARANTEE: every other cell has exactly one site (unless a giant or a pad fills all eight tries).
 *
 * Records ride the W04 giants runtime (registerExtraSites): rule stand-ins appended after the biome rules, site id =
 * siteIdOf(base + typeIndex, i, j). Higher tiers decided on the main thread (S01 wonders / S05 towns / S03 farms
 * suppress the landmark of their cell: src/features/landmarks), not here: their lattices are not worker-safe.
 */

const INFO = newInfo();
const MIX = newBiomeMix();
const NMIX = newBiomeMix();
const GOLDEN = 2.399963229728653;

// ─────────────────────────────── probe (S01 shape) ───────────────────────────────
let probeSeed = CONFIG.game.seed;
export const LM_PROBE: StructureProbe = {
  height: (ax, az) => baseHeight(ax, az, probeSeed),
  coast: (ax, az) => coastDistance(ax, az, probeSeed),
  lake: (ax, az) => lakeLevelAt(ax, az, probeSeed),
  ring: (ax, az) => sampleBiome(ax, az, probeSeed, NMIX).ring,
  dry: (ax, az, margin = 120) => {
    if (coastDistance(ax, az, probeSeed) < margin) return false;
    const l = lakeLevelAt(ax, az, probeSeed);
    return !(l === l);
  },
};

// ─────────────────────────────── candidates ───────────────────────────────

/** Candidate list per (biome index, ring): type indices + cumulative weights. */
interface Cands {
  t: number[];
  cum: number[];
  total: number;
}
const CANDS = new Map<number, Cands>();

function candidates(b: number, ring: number): Cands {
  const key = b * 8 + ring;
  const hit = CANDS.get(key);
  if (hit) return hit;
  const def = BIOMES[b];
  const w = new Map<number, number>();
  const add = (id: string, weight: number) => {
    const ti = LANDMARK_INDEX.get(LANDMARK_ALIASES[id] ?? id);
    if (ti === undefined || !(weight > 0)) return;
    const t = LANDMARK_TYPES[ti];
    if (ring < t.rings[0] || ring > t.rings[1] || t.waterOnly) return;
    w.set(ti, (w.get(ti) ?? 0) + weight);
  };
  for (const e of def?.landmarks ?? []) add(e.type, e.weight);
  for (const [id, weight] of (def && BIOME_LANDMARKS[def.key]) ?? []) add(id, weight);
  if (!w.size) for (const [id, weight] of RING_LANDMARKS[Math.max(0, Math.min(4, ring))]) add(id, weight);
  if (!w.size) add('stele', 1);
  const t = Array.from(w.keys()).sort((a, b2) => a - b2);
  const cum: number[] = [];
  let total = 0;
  for (const ti of t) {
    total += w.get(ti)!;
    cum.push(total);
  }
  const c = { t, cum, total };
  CANDS.set(key, c);
  return c;
}

/** The jittered point of a cell (ABSOLUTE). */
function jitterOf(i: number, j: number, seed: number, out: { x: number; z: number }): void {
  const S = CONFIG.terrain.sites;
  const L = S.cell;
  out.x = (i + 0.5 + S.jitter * (hash2(seed, i, j, S.salt + 1) - 0.5)) * L;
  out.z = (j + 0.5 + S.jitter * (hash2(seed, i, j, S.salt + 2) - 0.5)) * L;
}

const JP = { x: 0, z: 0 };

/** Raw (weighted hash) pick of a cell: list position, its biome. No neighbour rule (no recursion). */
function rawPick(i: number, j: number, seed: number): { pos: number; b: number; c: Cands } {
  jitterOf(i, j, seed, JP);
  const m = sampleBiome(JP.x, JP.z, seed, NMIX);
  const c = candidates(m.a, m.ring);
  return { pos: pickPos(c, i, j, seed), b: m.a, c };
}

/** Weighted hash pick (list position) of a cell from its candidate list. */
function pickPos(c: Cands, i: number, j: number, seed: number): number {
  const r = hash2(seed, i, j, CONFIG.terrain.sites.salt + 3) * c.total;
  let pos = 0;
  while (pos < c.cum.length - 1 && r >= c.cum[pos]) pos++;
  return pos;
}

// ─────────────────────────────── placement ───────────────────────────────
const AP: number[] = [];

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

/**
 * Lanes nothing tall may block: the home airport's west climb-out (runway 09/27 at z −300), and for water types B01's
 * due-south ferry line + the city's sea front (the start view keeps the env's own scenery islands).
 */
function blocksLane(x: number, z: number, R: number, water: boolean): boolean {
  if (segDist(x, z, -11350, -300, -3350, -300) < 900 + R) return true;
  if (!water) return false;
  const fx = CONFIG.terrain.seaWallEndX + 130;
  return segDist(x, z, fx, 400, fx, 36500) < 450 + R || segDist(x, z, -4500, SHORE_Z, 8500, SHORE_Z) < 2000;
}

/** Footprint clear of highway corridors, airport pads and W04 giants? */
function clearOf(x: number, z: number, R: number, seed: number): boolean {
  const S = CONFIG.terrain.sites;
  const pad = R + S.roadClear;
  const segs = fetchCorridors(x - pad, z - pad, x + pad, z + pad);
  for (const g of segs) {
    const dx = g.bx - g.ax;
    const dz = g.bz - g.az;
    const l2 = dx * dx + dz * dz;
    let t = l2 > 1e-9 ? ((x - g.ax) * dx + (z - g.az) * dz) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = g.ax + dx * t - x;
    const qz = g.az + dz * t - z;
    if (Math.sqrt(qx * qx + qz * qz) - g.halfWidth < pad) return false;
  }
  if (insideAirportPad(x, z, R + 200)) return false;
  if (!structureClear(x, z, R, seed)) return false;
  // W04 giants (their own lattices: memoized per cell; the landmark stand-ins are skipped there)
  AP.length = 0;
  const reach = R + 700;
  const n = giantsInRect(x - reach, z - reach, x + reach, z + reach, seed, AP);
  if (n) {
    const rules = giantRules();
    for (let k = 0; k < n; k++) {
      const o = k * GREC;
      const ref = rules[AP[o + 1]];
      const gr = (ref?.radius ?? 100) * AP[o + 6];
      const dx = AP[o + 2] - x;
      const dz = AP[o + 4] - z;
      if (dx * dx + dz * dz < (R + gr + 60) * (R + gr + 60)) return false;
    }
  }
  return true;
}

/**
 * Settle type t at (x, z): base height or NaN. `loose` = fallback (any ground, any water; still off the flats, roads,
 * pads and giants). `wet` reports whether it stands in water.
 */
function settle(t: LandmarkType, x: number, z: number, yaw: number, sc: number, loose: boolean, seed: number, wetOut: { wet: boolean }): number {
  const S = CONFIG.terrain.sites;
  const R = t.radius * sc;
  const h = sampleTerrain(x, z, INFO, seed);
  if (INFO.flat < S.cityClear + R) return NaN;
  const coast = INFO.coast;
  const lake = INFO.lake;
  const inLake = lake === lake && h < lake + 2;
  const sea = coast < Math.min(60, R * 0.4) || h < 0.5;
  const river = INFO.river < R * 0.4 + 30;
  let ay: number;
  wetOut.wet = false;
  if (t.waterOnly) {
    if (sea && coast < -(R + 30) && h < -6) ay = 0;
    else if (inLake && h < lake - 4) ay = lake;
    else return NaN;
    wetOut.wet = true;
  } else {
    if ((sea || inLake) && !loose) return NaN;
    if (river && !t.spans && !loose) return NaN;
    if (sea || inLake) return NaN; // a land fallback never stands in water (the water fallback does)
    // footprint: 4 samples around the body; sink the base to the lowest (nothing floats)
    const rr = Math.max(20, (LANDMARK_MODELS[t.model]?.radius ?? 20) * sc * 0.8);
    let lo = h;
    let hi = h;
    for (let k = 0; k < 4; k++) {
      const a = k * 1.5708 + 0.4;
      const hk = sampleTerrain(x + Math.cos(a) * rr, z + Math.sin(a) * rr, INFO, seed);
      if (hk < lo) lo = hk;
      if (hk > hi) hi = hk;
    }
    if (!loose && !t.spans && (hi - lo) / (2 * rr) > (t.slope ?? 0.3)) return NaN;
    ay = lo - Math.min(8, rr * 0.08);
    if (t.pad && !loose) {
      // W05-b: a padded landmark stands on its levelled pad (cut and fill to the mean of 5 samples across it)
      const pr = t.pad * sc * 0.7;
      let sum = h;
      for (let k = 0; k < 4; k++) {
        const a = k * 1.5708 + 0.4;
        sum += sampleTerrain(x + Math.cos(a) * pr, z + Math.sin(a) * pr, INFO, seed);
      }
      ay = sum / 5 - PAD_SINK;
    }
    if (t.accept && !loose) {
      probeSeed = seed;
      ay = t.accept(x, z, yaw, LM_PROBE);
      if (!(ay === ay)) return NaN;
    }
  }
  if (blocksLane(x, z, R, wetOut.wet) || !clearOf(x, z, R, seed)) return NaN;
  return ay;
}

// ─────────────────────────────── W05-b · biome structure sites (proxies) ───────────────────────────────

let samplers = false;
/** The violet / jungle site samplers (idempotent; their modules install them too). Lazily: the registry must be up. */
function ensureSamplers(): void {
  if (samplers) return;
  samplers = true;
  installVioletSites();
  installJungleSites();
}

/** Visit the cells (of size C) overlapping an ABSOLUTE rect. */
function eachCell(C: number, x0: number, z0: number, x1: number, z1: number, fn: (ci: number, cj: number) => boolean | void): void {
  for (let ci = Math.floor(x0 / C); ci <= Math.floor(x1 / C); ci++) for (let cj = Math.floor(z0 / C); cj <= Math.floor(z1 / C); cj++) if (fn(ci, cj)) return;
}

/** A normal landmark keeps clear of violet arches / pillar gardens and jungle rope bridges (their footprints + 60 m). */
function structureClear(x: number, z: number, R: number, seed: number): boolean {
  ensureSamplers();
  const r = R + 400;
  let ok = true;
  const near = (sx: number, sz: number, sr: number) => {
    const dx = sx - x;
    const dz = sz - z;
    if (dx * dx + dz * dz < (R + sr + 60) * (R + sr + 60)) ok = false;
    return !ok;
  };
  eachCell(VSITES.arch.cell, x - r, z - r, x + r, z + r, (ci, cj) => {
    const a = archAt(ci, cj, seed);
    return a ? near(a.x, a.z, a.span * 0.5 + 30) : false;
  });
  if (ok)
    eachCell(VSITES.garden.cell, x - r, z - r, x + r, z + r, (ci, cj) => {
      const g = gardenAt(ci, cj, seed);
      return g ? near(g.x, g.z, g.R) : false;
    });
  if (ok)
    eachCell(ropeBridgeCell(), x - r, z - r, x + r, z + r, (ci, cj) => {
      const b = ropeBridgeAt(ci, cj, seed);
      return b ? near(b.x, b.z, b.span * 0.5 + 20) : false;
    });
  return ok;
}

/**
 * The cell's landmark when it holds a biome structure site: a Lavender Arch (always), else a Pillar Garden (always),
 * else a jungle rope bridge (in `bridgeShare` of the cells: the temple pyramids keep the rest). Site centre in the
 * cell; base on the lower end / foot. Pure (the sites are pure + memoized), null = none.
 */
function proxyOf(i: number, j: number, seed: number): LandmarkSite | null {
  ensureSamplers();
  const S = CONFIG.terrain.sites;
  const L = S.cell;
  const x0 = i * L;
  const z0 = j * L;
  const x1 = x0 + L - 1e-6;
  const z1 = z0 + L - 1e-6;
  const inCell = (x: number, z: number) => x >= x0 && x < x0 + L && z >= z0 && z < z0 + L;
  let out: LandmarkSite | null = null;
  eachCell(VSITES.arch.cell, x0, z0, x1, z1, (ci, cj) => {
    const a = archAt(ci, cj, seed);
    if (!a || !inCell(a.x, a.z)) return false;
    const ux = Math.cos(a.yaw);
    const uz = -Math.sin(a.yaw);
    const h = a.span * 0.5;
    const ay = Math.min(sampleTerrain(a.x - ux * h, a.z - uz * h, INFO, seed), sampleTerrain(a.x + ux * h, a.z + uz * h, INFO, seed)) - 1;
    out = proxySite(i, j, 'violetArch', a.x, ay, a.z, a.yaw, a.span / 220, seed);
    return true;
  });
  if (out) return out;
  eachCell(VSITES.garden.cell, x0, z0, x1, z1, (ci, cj) => {
    const g = gardenAt(ci, cj, seed);
    if (!g || !inCell(g.x, g.z)) return false;
    out = proxySite(i, j, 'violetGarden', g.x, sampleTerrain(g.x, g.z, INFO, seed) - 2, g.z, hash2(seed, ci, cj, S.salt + 8) * Math.PI * 2, g.R / 170, seed);
    return true;
  });
  if (out) return out;
  // B10-b: the swamp's sunken riverboats and bayou lift bridges (src/features/biome-swamp builds them near)
  eachCell(BOAT_CELL, x0, z0, x1, z1, (ci, cj) => {
    const b = riverboatInCell(ci, cj, seed);
    if (!b || !inCell(b.x, b.z)) return false;
    out = proxySite(i, j, 'swampRiverboat', b.x, CONFIG.world.waterLevel - 3.4, b.z, b.yaw, 1, seed);
    return true;
  });
  if (out) return out;
  eachCell(LIFT_CELL, x0, z0, x1, z1, (ci, cj) => {
    const b = liftBridgeInCell(ci, cj, seed);
    if (!b || !inCell(b.x, b.z)) return false;
    const cx = b.x + Math.cos(b.yaw) * b.off;
    const cz = b.z - Math.sin(b.yaw) * b.off;
    out = proxySite(i, j, 'liftBridge', cx, CONFIG.world.waterLevel, cz, b.yaw, Math.max(0.6, Math.min(2.2, (b.gap + 8) / 80)), seed);
    return true;
  });
  if (out || hash2(seed, i, j, S.salt + 7) >= S.bridgeShare) return out;
  eachCell(ropeBridgeCell(), x0, z0, x1, z1, (ci, cj) => {
    const b = ropeBridgeAt(ci, cj, seed);
    if (!b || !inCell(b.x, b.z)) return false;
    out = proxySite(i, j, 'ropeBridge', b.x, Math.min(b.ay, b.by), b.z, Math.atan2(-(b.bz - b.az), b.bx - b.ax), b.span / 160, seed);
    return true;
  });
  return out;
}

function proxySite(i: number, j: number, id: string, x: number, y: number, z: number, yaw: number, sc: number, seed: number): LandmarkSite | null {
  const ti = LANDMARK_INDEX.get(id);
  if (ti === undefined || !(y === y)) return null;
  // the pick biome / ring of the cell's jittered point (what landmarkMetaOf reads: the same name everywhere)
  jitterOf(i, j, seed, JP);
  const m = sampleBiome(JP.x, JP.z, seed, MIX);
  return make(i, j, ti, x, y, z, yaw, sc, m.ring, m.a, false, false, seed);
}

// ─────────────────────────────── the lattice ───────────────────────────────

const MEMO = new Map<number, LandmarkSite | null>();
let memoSeed = NaN;
const cellKey = (i: number, j: number) => (i + 1048576) * 2097152 + (j + 1048576);
export const LATTICE_STATS = { cells: 0, sites: 0, fallbacks: 0, skipped: 0, ms: 0 };
const WET = { wet: false };

function checkSeed(seed: number): void {
  if (seed !== memoSeed || MEMO.size > 60000) {
    MEMO.clear();
    memoSeed = seed;
  }
}

/** Forget every memo (forced biome / restore of the config). */
export function resetLandmarkCaches(): void {
  MEMO.clear();
  CANDS.clear();
  padGen++;
}
let padGen = 0;

/** The cell is next to the city / home airport (the city is the landmark there). */
export function landmarkCellSkipped(i: number, j: number): boolean {
  const S = CONFIG.terrain.sites;
  const W = CONFIG.world;
  const cx = (i + 0.5) * S.cell;
  const cz = (j + 0.5) * S.cell;
  return rectDist(cx, cz, W.cityBounds) < S.cityClear || rectDist(cx, cz, W.airportBounds) < S.cityClear;
}

/** The landmark of cell (i, j) (memoized), null when the cell is skipped / filled by a giant or a pad. */
export function landmarkAtCell(i: number, j: number, seed = CONFIG.game.seed): LandmarkSite | null {
  checkSeed(seed);
  const key = cellKey(i, j);
  const hit = MEMO.get(key);
  if (hit !== undefined) return hit;
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
  // W05-b: placement reads the NATURAL terrain (no landmark pads, nested calls included)
  LM_PAD.off++;
  let site: LandmarkSite | null;
  try {
    site = computeCell(i, j, seed);
  } finally {
    LM_PAD.off--;
  }
  MEMO.set(key, site);
  LATTICE_STATS.cells++;
  if (site) {
    LATTICE_STATS.sites++;
    if (site.fallback) LATTICE_STATS.fallbacks++;
  } else LATTICE_STATS.skipped++;
  if (t0) LATTICE_STATS.ms += performance.now() - t0;
  return site;
}

/**
 * ASK-T1-mxrac92h: cheap pre-check for searches of a few types (no settle, no terrain): false = the cell's landmark is
 * surely none of `typeIds` (its biome / ring candidates exclude them; memoized cells answer exactly). Proxy and
 * fallback sites are never searched-for biome types, so a false here never hides one.
 */
export function landmarkCellMayBe(i: number, j: number, typeIds: readonly string[], seed = CONFIG.game.seed): boolean {
  checkSeed(seed);
  const hit = MEMO.get(cellKey(i, j));
  if (hit !== undefined) return !!hit && typeIds.includes(hit.type.id);
  if (!CONFIG.terrain.sites.on || landmarkCellSkipped(i, j)) return false;
  jitterOf(i, j, seed, JP);
  const m = sampleBiome(JP.x, JP.z, seed, NMIX);
  const c = candidates(m.a, m.ring);
  for (const ti of c.t) if (typeIds.includes(LANDMARK_TYPES[ti].id)) return true;
  return false;
}

function computeCell(i: number, j: number, seed: number): LandmarkSite | null {
  if (!CONFIG.terrain.sites.on || landmarkCellSkipped(i, j)) return null;
  // W05-b: a biome structure site (violet arch / pillar garden, jungle rope bridge) is the cell's landmark
  const prox = proxyOf(i, j, seed);
  if (prox) return prox;
  const S = CONFIG.terrain.sites;
  const L = S.cell;
  // T1 hook (Z09-n): the pick lives in pickType (padPossible reads the same pick without placing anything)
  const ti = pickType(i, j, seed, PK);
  const px = PK.px;
  const pz = PK.pz;
  const b = PK.b;
  const ring = PK.ring;
  const yaw0 = hash2(seed, i, j, S.salt + 4) * Math.PI * 2;
  const x0 = i * L + S.inset;
  const x1 = (i + 1) * L - S.inset;
  const z0 = j * L + S.inset;
  const z1 = (j + 1) * L - S.inset;
  const a0 = hash2(seed, i, j, S.salt + 5) * Math.PI * 2;
  const tries = Math.max(1, S.tries);
  const tryPoint = (k: number, out: { x: number; z: number }) => {
    const r = k === 0 ? 0 : S.spiral * L * Math.sqrt(k / (tries - 1));
    const a = a0 + k * GOLDEN;
    const x = px + Math.sin(a) * r;
    const z = pz + Math.cos(a) * r;
    out.x = x < x0 ? x0 : x > x1 ? x1 : x;
    out.z = z < z0 ? z0 : z > z1 ? z1 : z;
  };
  const TP = { x: 0, z: 0 };
  const t = LANDMARK_TYPES[ti];
  const sc0 = t.scale ?? [0.9, 1.15];
  const sc = sc0[0] + (sc0[1] - sc0[0]) * hash2(seed, i, j, S.salt + 6);
  for (let k = 0; k < tries; k++) {
    tryPoint(k, TP);
    for (let y = 0; y < (t.spans ? 2 : 1); y++) {
      const yaw = yaw0 + y * Math.PI * 0.5;
      const ay = settle(t, TP.x, TP.z, yaw, sc, false, seed, WET);
      if (ay === ay) return make(i, j, ti, TP.x, ay, TP.z, yaw, sc, ring, b, false, WET.wet, seed);
    }
  }
  // fallback: the water one where the try stands in water, else the land one (never the same as a side neighbour)
  const k3 = (((i + 2 * j) % 3) + 3) % 3;
  const landSet = FALLBACK_LAND[Math.max(0, Math.min(4, ring))];
  for (let k = 0; k < tries; k++) {
    tryPoint(k, TP);
    for (const id of [FALLBACK_WATER[k3], landSet[k3]]) {
      const fi = LANDMARK_INDEX.get(id);
      if (fi === undefined) continue;
      const ft = LANDMARK_TYPES[fi];
      const ay = settle(ft, TP.x, TP.z, yaw0, 1, true, seed, WET);
      if (ay === ay) return make(i, j, fi, TP.x, ay, TP.z, yaw0, 1, ring, b, true, WET.wet, seed);
    }
  }
  return null;
}

/** T1 hook (Z09-n): a cell's type pick (moved out of computeCell unchanged): jittered point, biome / ring, weighted
 * hash pick + the neighbour rule (raw picks of (i−1, j) and (i, j−1) in the same biome). */
const PK = { px: 0, pz: 0, b: 0, ring: 0 };
const PK2 = { px: 0, pz: 0, b: 0, ring: 0 };
function pickType(i: number, j: number, seed: number, out: typeof PK): number {
  jitterOf(i, j, seed, JP);
  out.px = JP.x;
  out.pz = JP.z;
  const m = sampleBiome(out.px, out.pz, seed, MIX);
  const b = (out.b = m.a);
  const c = candidates(b, (out.ring = m.ring));
  const own = pickPos(c, i, j, seed);
  const nA = rawPick(i - 1, j, seed);
  const avoidA = nA.b === b ? nA.c.t[nA.pos] : -1;
  const nB = rawPick(i, j - 1, seed);
  const avoidB = nB.b === b ? nB.c.t[nB.pos] : -1;
  let pos = own;
  for (let k = 0; k < c.t.length; k++) {
    const p = (own + k) % c.t.length;
    if (c.t[p] !== avoidA && c.t[p] !== avoidB) {
      pos = p;
      break;
    }
  }
  return c.t[pos];
}

/** 1 = a proxy type (violet arch / garden, rope bridge) has a pad → padPossible can't rule a cell out by its pick. */
let PROXY_PADS = -1;
/**
 * T1 hook (Z09-n): can cell (i, j) hold a PADDED, non-fallback site (what the pad buckets keep)? Exact pre-filter (a
 * few hashes + 3 biome samples, no placement): a placed site is the cell's pick (pickType) or a fallback (not kept)
 * or a proxy (no pad). 27 of 36 types have no pad, so most cells skip their 100–700 ms cold placement in the pad
 * buckets (genbench --chunk: a cold collider chunk 1.1–2.1 s, 65–95 % of it lattice cells computed only for pads).
 */
function padPossible(i: number, j: number, seed: number, x0: number, z0: number, x1: number, z1: number): boolean {
  if (!CONFIG.terrain.sites.on || landmarkCellSkipped(i, j)) return false;
  checkSeed(seed);
  const hit = MEMO.get(cellKey(i, j));
  if (hit !== undefined) return !!(hit && hit.type.pad && !hit.fallback);
  if (PROXY_PADS < 0) PROXY_PADS = LANDMARK_TYPES.some((t) => t.proxy && t.pad) ? 1 : 0;
  if (PROXY_PADS) return true;
  if (!LANDMARK_TYPES[pickType(i, j, seed, PK2)]?.pad) return false;
  // the placement tries spiral ≤ spiral × cell from the jittered point, clamped inside the inset cell
  const S = CONFIG.terrain.sites;
  const r = S.spiral * S.cell + 1;
  const sx0 = Math.max(PK2.px - r, i * S.cell + S.inset - 1);
  const sx1 = Math.min(PK2.px + r, (i + 1) * S.cell - S.inset + 1);
  const sz0 = Math.max(PK2.pz - r, j * S.cell + S.inset - 1);
  const sz1 = Math.min(PK2.pz + r, (j + 1) * S.cell - S.inset + 1);
  return sx1 > x0 && sx0 < x1 && sz1 > z0 && sz0 < z1;
}

function make(i: number, j: number, ti: number, ax: number, ay: number, az: number, yaw: number, sc: number, ring: number, b: number, fallback: boolean, wet: boolean, seed: number): LandmarkSite {
  const t = LANDMARK_TYPES[ti];
  const key = BIOMES[b]?.key ?? '';
  const base = extraBase();
  return {
    key: `lm-${i}_${j}`,
    id: siteIdOf(base + ti, i, j),
    type: t,
    typeIndex: ti,
    i,
    j,
    ax,
    ay,
    az,
    yaw,
    scale: sc,
    height: typeHeight(t) * sc,
    ring,
    biome: b,
    biomeKey: key,
    name: landmarkName(i, j, ring, key, b, t.noun, seed),
    fallback,
    wet,
  };
}

let BASE = -1;
function extraBase(): number {
  if (BASE < 0) {
    const r = giantRules();
    BASE = r.findIndex((x) => x.extra);
    if (BASE < 0) BASE = r.length;
  }
  return BASE;
}

/** Every landmark whose cell overlaps the ABSOLUTE rect and whose base lies inside it, appended to `out`. */
export function landmarksInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed, out: LandmarkSite[] = []): LandmarkSite[] {
  const L = CONFIG.terrain.sites.cell;
  for (let i = Math.floor(minX / L); i <= Math.floor(maxX / L); i++) {
    for (let j = Math.floor(minZ / L); j <= Math.floor(maxZ / L); j++) {
      const s = landmarkAtCell(i, j, seed);
      if (s && s.ax >= minX && s.ax <= maxX && s.az >= minZ && s.az <= maxZ) out.push(s);
    }
  }
  return out;
}

/** The n landmarks nearest to an ABSOLUTE point (searches outward ring by ring of cells; ≤ maxR m). */
export function nearestLandmarks(ax: number, az: number, n: number, seed = CONFIG.game.seed, maxR = 30000): LandmarkSite[] {
  const L = CONFIG.terrain.sites.cell;
  const ci = Math.floor(ax / L);
  const cj = Math.floor(az / L);
  const out: { s: LandmarkSite; d: number }[] = [];
  const maxK = Math.ceil(maxR / L);
  for (let k = 0; k <= maxK; k++) {
    for (let i = ci - k; i <= ci + k; i++) {
      for (let j = cj - k; j <= cj + k; j++) {
        if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== k) continue;
        const s = landmarkAtCell(i, j, seed);
        if (!s) continue;
        const dx = s.ax - ax;
        const dz = s.az - az;
        out.push({ s, d: Math.sqrt(dx * dx + dz * dz) });
      }
    }
    // every site of a cell ring k + 1 is ≥ k·L away: stop once n sites are closer than that
    if (out.length >= n) {
      out.sort((a, b) => a.d - b.d);
      if (out[n - 1].d <= k * L) break;
    }
  }
  out.sort((a, b) => a.d - b.d);
  return out.slice(0, n).map((o) => o.s);
}

/** A site by its key 'lm-<i>_<j>' (or the giant display id / number), or null. */
export function landmarkByKey(key: string, seed = CONFIG.game.seed): LandmarkSite | null {
  const m = /^lm-(-?\d+)_(-?\d+)$/.exec(key.trim().toLowerCase());
  if (!m) return null;
  return landmarkAtCell(parseInt(m[1], 10), parseInt(m[2], 10), seed);
}

/** Per-type draw / placement reach (m): tall ones further. */
export function typeReach(t: LandmarkType): number {
  const S = CONFIG.terrain.sites;
  return Math.max(S.minReach, Math.min(S.reach, typeHeight(t) * S.reachK));
}

function recordOf(s: LandmarkSite): Float64Array {
  const r = new Float64Array(GREC);
  r[0] = s.id;
  r[1] = extraBase() + s.typeIndex;
  r[2] = s.ax;
  r[3] = s.ay;
  r[4] = s.az;
  r[5] = s.yaw;
  r[6] = s.scale;
  r[7] = s.height;
  return r;
}
const RECS = new Map<number, Float64Array>();

/** What a live site id says without placing anything (no terrain): cell, type, pick biome / ring, name. */
export interface LandmarkMeta {
  key: string;
  i: number;
  j: number;
  type: LandmarkType;
  typeIndex: number;
  biome: number;
  biomeKey: string;
  ring: number;
  name: string;
}
const CELL = { i: 0, j: 0 };

/** Meta of a W04 site id when it is a landmark (cheap: one biome sample), else null. */
export function landmarkMetaOf(num: number, seed = CONFIG.game.seed): LandmarkMeta | null {
  const k = ruleOfSite(num) - extraBase();
  if (k < 0 || k >= LANDMARK_TYPES.length) return null;
  cellOfSite(num, CELL);
  const { i, j } = CELL;
  jitterOf(i, j, seed, JP);
  const m = sampleBiome(JP.x, JP.z, seed, NMIX);
  const t = LANDMARK_TYPES[k];
  const bk = BIOMES[m.a]?.key ?? '';
  return { key: `lm-${i}_${j}`, i, j, type: t, typeIndex: k, biome: m.a, biomeKey: bk, ring: m.ring, name: landmarkName(i, j, m.ring, bk, m.a, t.noun, seed) };
}

/** Is this W04 site id a landmark? */
export function isLandmarkId(num: number): boolean {
  const k = ruleOfSite(num) - extraBase();
  return k >= 0 && k < LANDMARK_TYPES.length;
}

// ─────────────────────────────── W04 hand-off ───────────────────────────────
registerExtraSites({
  rules: () =>
    LANDMARK_TYPES.map((t) => {
      const m = LANDMARK_MODELS[t.model];
      return { model: t.model, rule: { ...t.rule, model: t.model }, height: m?.height ?? 150, radius: m?.radius ?? 20, reach: typeReach(t) };
    }),
  around(cx, cz, radius, seed, _base, out) {
    if (!CONFIG.terrain.sites.on) return;
    const R = Math.min(radius, CONFIG.terrain.sites.reach);
    const L = CONFIG.terrain.sites.cell;
    const i0 = Math.floor((cx - R) / L), i1 = Math.floor((cx + R) / L);
    const j0 = Math.floor((cz - R) / L), j1 = Math.floor((cz + R) / L);
    const r2 = (R + L) * (R + L);
    for (let i = i0; i <= i1; i++) {
      const dxc = (i + 0.5) * L - cx;
      for (let j = j0; j <= j1; j++) {
        const dzc = (j + 0.5) * L - cz;
        if (dxc * dxc + dzc * dzc > r2) continue;
        const s = landmarkAtCell(i, j, seed);
        if (!s) continue;
        const reach = Math.min(R, typeReach(s.type));
        const dx = s.ax - cx;
        const dz = s.az - cz;
        if (dx * dx + dz * dz > reach * reach) continue;
        let rec = RECS.get(s.id);
        if (!rec) {
          if (RECS.size > 20000) RECS.clear();
          rec = recordOf(s);
          RECS.set(s.id, rec);
        }
        out.push(rec);
      }
    }
  },
  site(k, i, j, seed) {
    const s = landmarkAtCell(i, j, seed);
    return s && s.typeIndex === k ? recordOf(s) : null;
  },
  reset() {
    resetLandmarkCaches();
    RECS.clear();
    BASE = -1;
  },
});

// ─────────────────────────────── W05-b · terrain pads ───────────────────────────────

/** The base stands this far into its pad (m). */
const PAD_SINK = 1;
const PAD_BUCKET = 1024;
/** Pad record stride: x, z, level, radius, skirt. */
const PS = 5;
let padKey = NaN;
let padSeed = NaN;
let padN = 0;
let padBuf = new Float64Array(16 * PS);
/** Main thread: pads come from the giants records (no lattice compute there: no hitches), null = workers (compute). */
let livePads: Float64Array | null = null;
let liveN = 0;

function pushPad(s: { ax: number; az: number; ay: number; scale: number; type: LandmarkType }, into: 'bucket' | 'live'): void {
  const R = (s.type.pad ?? 0) * s.scale;
  if (!(R > 0)) return;
  const skirt = Math.max(40, R * 0.45);
  if (into === 'bucket') {
    if ((padN + 1) * PS > padBuf.length) {
      const nb = new Float64Array(padBuf.length * 2);
      nb.set(padBuf);
      padBuf = nb;
    }
    const o = padN++ * PS;
    padBuf[o] = s.ax;
    padBuf[o + 1] = s.az;
    padBuf[o + 2] = s.ay + PAD_SINK;
    padBuf[o + 3] = R;
    padBuf[o + 4] = skirt;
  } else {
    let L = livePads!;
    if ((liveN + 1) * PS > L.length) {
      const nb = new Float64Array(L.length * 2);
      nb.set(L);
      livePads = L = nb;
    }
    const o = liveN++ * PS;
    L[o] = s.ax;
    L[o + 1] = s.az;
    L[o + 2] = s.ay + PAD_SINK;
    L[o + 3] = R;
    L[o + 4] = skirt;
  }
}

/**
 * Main thread (W04 Giants.onBlock): the pads of the landmark records it got from the workers (the same pure sites,
 * so the main thread's heights match the tiles' without computing a cell). `recs` null = switch to live mode, empty.
 */
export function setLivePads(recs: Float64Array | null, n: number): void {
  if (!livePads) livePads = new Float64Array(64 * PS);
  liveN = 0;
  if (!recs) return;
  const base = extraBase();
  for (let k = 0; k < n; k++) {
    const o = k * GREC;
    const ti = recs[o + 1] - base;
    if (ti < 0 || ti >= LANDMARK_TYPES.length) continue;
    const t = LANDMARK_TYPES[ti];
    if (!t.pad) continue;
    pushPad({ ax: recs[o + 2], ay: recs[o + 3], az: recs[o + 4], scale: recs[o + 6], type: t }, 'live');
  }
}

function blendPads(buf: Float64Array, n: number, ax: number, az: number, h: number): number {
  for (let k = 0; k < n; k++) {
    const o = k * PS;
    const dx = ax - buf[o];
    const dz = az - buf[o + 1];
    const R = buf[o + 3];
    const S = buf[o + 4];
    const reach = R + S;
    if (dx * dx + dz * dz >= reach * reach) continue;
    const d = Math.sqrt(dx * dx + dz * dz);
    const target = buf[o + 2];
    if (d <= R) return target;
    const t = (d - R) / S;
    h = target + (h - target) * (t * t * (3 - 2 * t));
  }
  return h;
}

/** The terrain height hook: levelled pads under wide landmarks (natural reads skip it: LM_PAD.off / PAD_STATE.off). */
function landmarkPadBlend(ax: number, az: number, h: number): number {
  if (PAD_STATE.off > 0 || !CONFIG.terrain.sites.on || !CONFIG.terrain.sites.pads) return h;
  if (livePads) return liveN ? blendPads(livePads, liveN, ax, az, h) : h;
  const seed = CONFIG.game.seed;
  const bi = Math.floor(ax / PAD_BUCKET);
  const bj = Math.floor(az / PAD_BUCKET);
  const key = (bi + 4e6) * 8e6 + (bj + 4e6);
  if (key !== padKey || seed !== padSeed || padGen !== padBuiltGen) {
    padKey = NaN; // stays invalid if the rebuild throws
    padN = 0;
    const L = CONFIG.terrain.sites.cell;
    const reach = 400;
    const x0 = bi * PAD_BUCKET - reach;
    const z0 = bj * PAD_BUCKET - reach;
    const x1 = (bi + 1) * PAD_BUCKET + reach;
    const z1 = (bj + 1) * PAD_BUCKET + reach;
    for (let i = Math.floor(x0 / L); i <= Math.floor(x1 / L); i++)
      for (let j = Math.floor(z0 / L); j <= Math.floor(z1 / L); j++) {
        if (!padPossible(i, j, seed, x0, z0, x1, z1)) continue; // T1 hook (Z09-n): no placement for a cell that can't hold a pad
        const s = landmarkAtCell(i, j, seed);
        if (s && s.type.pad && !s.fallback && s.ax > x0 && s.ax < x1 && s.az > z0 && s.az < z1) pushPad(s, 'bucket');
      }
    padKey = key;
    padSeed = seed;
    padBuiltGen = padGen;
  }
  return padN ? blendPads(padBuf, padN, ax, az, h) : h;
}
let padBuiltGen = -1;
LM_PAD.fn = landmarkPadBlend;
// the main thread (a window) never computes cells for pads: it starts in live mode (empty until the first giants block)
if (typeof window !== 'undefined') setLivePads(null, 0);
