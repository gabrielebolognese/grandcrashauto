import { CONFIG } from '../../config';
import { Rng } from '../../core/rng';
import { lakeCityHarbour } from '../../features/biome-lakecity/gen';
import { halcyonSea, newSeaInfo, seasNear, seaSigned } from './geo';
import { harbourOfCellSteps, type Berth, type HarbourSite } from './harbour';
import { baseHeight, lakeAt, lakesInRect, type Lake } from './height';
import { hash2 } from './noise';
import { islandHarboursInRectSteps } from './islands';
import { newRiverInfo, riverAt, riverNear } from './river';
import { len2 } from '../../core/math';
import { newBiomeMix, sampleBiome } from './field';
import { waterLavaAny, waterLavaOf, wetlandAny } from './waterGlow';
import { wetlandAt } from './wetland';

export type { Berth, HarbourSite } from './harbour';

/**
 * O01 · Seas, lakes & rivers: WHERE water is and how it is QUERIED. PURE + worker-safe, ABSOLUTE coordinates.
 *
 * W01 decides the shapes (geo.ts seas, height.ts lakes, river.ts channels); this file classifies a point:
 *  - sea: inside any sea (signed sea distance c < 0, or the low beach / delta flats within 150 m of it), level 0;
 *  - lake: inside a lake's wobbled shoreline (lakes sit at any height, 4 m … CONFIG.terrain.lake.maxLevel);
 *  - river: inside a river channel (W01's `riverAt`, per-sample level ≤ ~8 m, flowing toward the sea at 2–6 m/s).
 * Body ids: 'sea' (every sea shares level 0, so one ocean grid draws them all), 'lake.<key>', 'river'.
 * Slice B adds the shipping data (lanes, harbours, anchorages) below.
 */

export type WaterKind = 'sea' | 'lake' | 'river';

export interface WaterInfo {
  /** still-water level (m, absolute y); NaN when dry */
  level: number;
  /** level − ground (m); 0 when dry */
  depth: number;
  kind: WaterKind | 'none';
  /** surface current (m/s, XZ): rivers flow downstream, seas and lakes are still */
  flowX: number;
  flowZ: number;
  /** '' when dry · 'sea' · 'lake.<key>' · 'river' */
  bodyId: string;
  /** ground height used for the depth (m) */
  ground: number;
  /**
   * B09: lava surface level (m, absolute y) when the point lies in a LAVA river (a `water.lava` biome's rivers:
   * molten rock, so `kind` is 'none' there: no buoyancy, no splash), else NaN / absent.
   */
  lava?: number;
}

export function newWaterInfo(): WaterInfo {
  return { level: NaN, depth: 0, kind: 'none', flowX: 0, flowZ: 0, bodyId: '', ground: 0, lava: NaN };
}

const SEA = newSeaInfo();
const RIV = newRiverInfo();
const LMIX = newBiomeMix();

/** Highest water level a river can have (W01's level = a low envelope ≤ 1 + 1.2 + envHill · 87 m). */
export function riverMaxLevel(): number {
  return 2.8 + CONFIG.terrain.river.envHill * 90;
}

/** Surface current of a river (m/s): narrow mountain rivers run at 6 m/s, wide lowland ones at 2. */
export function riverSpeed(halfWidth: number): number {
  const R = CONFIG.terrain.river;
  const t = (halfWidth - R.widthInland) / Math.max(1, R.widthMouth - R.widthInland);
  return 6 - 4 * (t < 0 ? 0 : t > 1 ? 1 : t);
}

/** 'lake.<key>' (cached on the Lake object). */
export function lakeId(L: Lake): string {
  return L.id ?? (L.id = `lake.${L.key}`);
}

const LAKE_A = ['Mirror', 'Heron', 'Cold', 'Silver', 'Bluebell', 'Willow', 'Pine', 'Glass', 'Echo', 'Hollow', 'Moon', 'Kestrel', 'Otter', 'Fern', 'Lantern', 'Cloud', 'Quiet', 'Amber', 'Ash', 'Bell', 'Larkspur', 'Thimble', 'Raven', 'Clover'];

/** Seeded lake name ("Lake Heron", "Moon Tarn", "Cold Glacier Lake"…). */
export function lakeName(L: Lake, seed = CONFIG.game.seed): string {
  if (L.name) return L.name;
  const a = LAKE_A[Math.floor(hash2(seed, L.key, 7, 881) * LAKE_A.length)];
  const k = hash2(seed, L.key, 7, 882);
  let n: string;
  if (L.level > 1100) n = k < 0.5 ? `${a} Glacier Lake` : `${a} Tarn`;
  else if (L.R < 150) n = `${a} Pond`;
  else n = k < 0.4 ? `Lake ${a}` : k < 0.7 ? `${a} Mere` : `${a} Water`;
  L.name = n;
  return n;
}

/**
 * Water at an ABSOLUTE point. `ground` = the ground height there when the caller knows it (live terrain with highway
 * carving); NaN → the natural height (`baseHeight`, ~5–15 µs). Cheap early-outs: one sea-distance lookup, a lake cell
 * lookup inland, the river field only where the ground is low enough for a river (< ~8 m).
 */
export function waterInfoAbs(ax: number, az: number, out: WaterInfo, seed = CONFIG.game.seed, ground = NaN): WaterInfo {
  out.kind = 'none';
  if (out.lava !== undefined) out.lava = NaN;
  out.level = NaN;
  out.depth = 0;
  out.flowX = 0;
  out.flowZ = 0;
  out.bodyId = '';
  const wl = CONFIG.world.waterLevel;
  const c = seaSigned(ax, az, seed, SEA).c;
  let h = ground;
  if (c < 0) {
    if (h !== h) h = baseHeight(ax, az, seed);
    out.ground = h;
    if (h < wl) setWater(out, 'sea', 'sea', wl, h);
    return out; // islets stay dry
  }
  if (c > 1000) {
    const L = lakeAt(ax, az, seed);
    if (L) {
      if (h !== h) h = baseHeight(ax, az, seed);
      out.ground = h;
      if (h < L.level) {
        setWater(out, 'lake', lakeId(L), L.level, h);
        return out;
      }
    }
  }
  if (h !== h) h = baseHeight(ax, az, seed);
  out.ground = h;
  if (h < riverMaxLevel()) {
    riverAt(ax, az, seed, RIV);
    if (RIV.d < RIV.halfWidth * 1.02 && RIV.weight > 0.3 && h < RIV.level) {
      // B09: a lava biome's river is molten rock: dry for the water physics, `lava` = its surface
      if (waterLavaAny()) {
        const m = sampleBiome(ax, az, seed, LMIX);
        if (waterLavaOf(m.a, m.b, m.c, m.t, m.u) > 0.5) {
          out.lava = RIV.level;
          return out;
        }
      }
      setWater(out, 'river', 'river', RIV.level, h);
      const v = riverSpeed(RIV.halfWidth) * Math.min(1, RIV.weight * 1.4);
      out.flowX = RIV.flowX * v;
      out.flowZ = RIV.flowZ * v;
      return out;
    }
  }
  // low beach / delta flats next to a sea (the city beach, river mouths)
  if (c < 150 && h < wl) setWater(out, 'sea', 'sea', wl, h);
  // B10: a wetland's low ground is sea-level water (swamp ponds, bayous, the flooded cypress forest)
  else if (h < wl && wetlandAny() && wetlandAt(ax, az, seed)) setWater(out, 'sea', 'sea', wl, h);
  return out;
}

function setWater(out: WaterInfo, kind: WaterKind, id: string, level: number, h: number): void {
  out.kind = kind;
  out.bodyId = id;
  out.level = level;
  out.depth = level - h;
}

const WI = newWaterInfo();

/** Water level at an ABSOLUTE point (m), NaN on land — the pure query SH01 / SH02 / E04 use. */
export function waterLevelAbs(ax: number, az: number, seed = CONFIG.game.seed): number {
  return waterInfoAbs(ax, az, WI, seed).level;
}

/** Water depth at an ABSOLUTE point (m, natural ground), 0 on land. */
export function waterDepthAbs(ax: number, az: number, seed = CONFIG.game.seed): number {
  return waterInfoAbs(ax, az, WI, seed).depth;
}

// ─────────────────────────────── bodies ───────────────────────────────

export interface WaterBody {
  /** 'sea.<id>' · 'lake.<key>' · 'river' */
  id: string;
  kind: WaterKind;
  name: string;
  /** still-water level (m) */
  level: number;
  /** rough extent (ABSOLUTE) */
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  /** reference point (ABSOLUTE): sea = its shore nearest to the query point, lake = centre, river = centreline */
  x: number;
  z: number;
  /** from the query point to the water (m, 0 = on it) */
  dist: number;
  /** rough size across (m) */
  size: number;
}

/** Lake → body descriptor (distance from (ax, az) to its shoreline). */
export function lakeBody(L: Lake, ax: number, az: number, seed = CONFIG.game.seed): WaterBody {
  const ext = (L.R + 0.5 * L.W) * 1.25;
  return {
    id: lakeId(L), kind: 'lake', name: lakeName(L, seed), level: L.level,
    minX: L.x - ext, minZ: L.z - ext, maxX: L.x + ext, maxZ: L.z + ext,
    x: L.x, z: L.z, dist: Math.max(0, len2(L.x - ax, L.z - az) - L.R), size: 2 * L.R,
  };
}

/** Lakes whose shoreline lies within `radius` of an ABSOLUTE point, nearest first (lake cells are cached). */
export function lakesNear(ax: number, az: number, radius = 20000, seed = CONFIG.game.seed): WaterBody[] {
  const out: WaterBody[] = [];
  for (const L of lakesInRect(ax - radius, az - radius, ax + radius, az + radius, seed)) {
    const b = lakeBody(L, ax, az, seed);
    if (b.dist <= radius) out.push(b);
  }
  return out.sort((a, b) => a.dist - b.dist);
}

/** Every water body around an ABSOLUTE point: seas (shore distance), lakes and the nearest river; nearest first. */
export function waterBodiesNear(ax: number, az: number, radius = 20000, seed = CONFIG.game.seed): WaterBody[] {
  const out: WaterBody[] = [];
  const S = seaSigned(ax, az, seed, SEA);
  for (const s of seasNear(ax, az, Math.max(radius, 30000), 4, seed)) {
    const half = s.size / 2;
    out.push({
      id: `sea.${s.id}`, kind: 'sea', name: s.name, level: CONFIG.world.waterLevel,
      minX: s.cx - half, minZ: s.cz - half, maxX: s.cx + half, maxZ: s.cz + half,
      x: s.shoreX, z: s.shoreZ, dist: S.c < 0 && out.length === 0 ? 0 : s.dist, size: s.size,
    });
  }
  out.push(...lakesNear(ax, az, radius, seed));
  const r = riverNear(ax, az, Math.min(radius, 12000), seed);
  if (r) {
    const w = r.info.halfWidth;
    out.push({ id: 'river', kind: 'river', name: 'River', level: r.info.level, minX: r.x - w, minZ: r.z - w, maxX: r.x + w, maxZ: r.z + w, x: r.x, z: r.z, dist: r.dist, size: 2 * w });
  }
  return out.sort((a, b) => a.dist - b.dist);
}

export interface ActiveBody {
  /** 'sea' or 'lake.<key>' */
  id: string;
  kind: 'sea' | 'lake';
  level: number;
  lake: Lake | null;
}

const ACTIVE_SEA: ActiveBody = { id: 'sea', kind: 'sea', level: 0, lake: null };
/** The sea as the active body (REUSED). */
export function seaBody(): ActiveBody {
  ACTIVE_SEA.level = CONFIG.world.waterLevel;
  return ACTIVE_SEA;
}
const ACTIVE_LAKE: ActiveBody = { id: '', kind: 'lake', level: 0, lake: null };

/**
 * The body the ocean grid should show around an ABSOLUTE point: a sea within `radius` (seas first), else the
 * largest lake whose shoreline is within `radius`, else the sea (default level). REUSED result.
 */
export function activeBodyAt(ax: number, az: number, radius = 3000, seed = CONFIG.game.seed): ActiveBody {
  ACTIVE_SEA.level = CONFIG.world.waterLevel;
  const c = seaSigned(ax, az, seed, SEA).c;
  if (c < radius) return ACTIVE_SEA;
  let best: Lake | null = null;
  for (const L of lakesInRect(ax - radius, az - radius, ax + radius, az + radius, seed, LAKES)) {
    const d = len2(L.x - ax, L.z - az) - L.R;
    if (d > radius) continue;
    if (!best || L.R > best.R) best = L;
  }
  LAKES.length = 0;
  if (!best) return ACTIVE_SEA;
  ACTIVE_LAKE.id = lakeId(best);
  ACTIVE_LAKE.level = best.level;
  ACTIVE_LAKE.lake = best;
  return ACTIVE_LAKE;
}
const LAKES: Lake[] = [];

// ─────────────────────────────── shipping (Slice B: SH01–SH05 import this) ───────────────────────────────

export interface ShipLane {
  /** 'lane.<ci>_<cj>.<k>' */
  id: string;
  /** 'open' = ≥ 2.5 km offshore at its middle (container ships, tankers, liners), else 'coastal' (ferries, yachts…) */
  class: 'open' | 'coastal';
  /** straight run (ABSOLUTE) */
  ax0: number;
  az0: number;
  ax1: number;
  az1: number;
  length: number;
  /** shallowest depth sampled every 100 m along it (m): big ships need ≥ draft + 4 */
  minDepth: number;
  /** the 8 km sea cell it belongs to */
  ci: number;
  cj: number;
}

export interface Anchorage {
  /** 'anchorage.<ci>_<cj>' or 'anchorage.halcyon' */
  id: string;
  name: string;
  ax: number;
  az: number;
  depth: number;
  /** metres from the nearest shore */
  offshore: number;
  /** the carrier hook: SH01's "carrier in 1 of 3 cells" and SH04's supercarrier spawn here */
  carrier: boolean;
}

export interface Shipping {
  lanes: ShipLane[];
  harbours: HarbourSite[];
  anchorages: Anchorage[];
}

interface CellShipping {
  lanes: ShipLane[];
  anchorage: Anchorage | null;
  /** share of the 8 × 8 samples deeper than CONFIG.terrain.shipping.deep */
  deepFrac: number;
}

const shipCells = new Map<number, CellShipping>();
let shipSeed = NaN;

/** Sea depth at an ABSOLUTE point (natural seabed, dredges included); 0 on land, lakes and rivers. */
export function seaDepthAbs(ax: number, az: number, seed = CONFIG.game.seed): number {
  if (seaSigned(ax, az, seed, SEA).c >= 0) return 0;
  const d = CONFIG.world.waterLevel - baseHeight(ax, az, seed);
  return d > 0 ? d : 0;
}

/**
 * ASK-T1-mxr54yp3 (Z09-h): one 8 km sea cell as steps. A cold cell far from home is up to ~0.5 s of `seaDepthAbs`
 * (full terrain samples: islands, biome field, relief) — it yields every few depth samples. Its scratch is local:
 * two searches stepping at once (or a sync call between yields) must not share DEEP_X / DEEP_Z.
 */
function* shipCellSteps(ci: number, cj: number, seed: number): Generator<void, CellShipping, void> {
  if (shipSeed !== seed || shipCells.size > 3000) {
    shipCells.clear();
    shipSeed = seed;
  }
  const key = ci * 1048583 + cj;
  const hit = shipCells.get(key);
  if (hit) return hit;
  const P = CONFIG.terrain.shipping;
  const cell = P.cell;
  const N = 8;
  const step = cell / N;
  const DEEP_X: number[] = [];
  const DEEP_Z: number[] = [];
  let bestOff = 0;
  let ancX = 0;
  let ancZ = 0;
  let ancD = 0;
  for (let j = 0; j < N; j++) {
    yield;
    for (let i = 0; i < N; i++) {
      const x = ci * cell + (i + 0.5) * step;
      const z = cj * cell + (j + 0.5) * step;
      const c = seaSigned(x, z, seed, SEA).c;
      if (c >= 0) continue;
      const d = seaDepthAbs(x, z, seed);
      if (d > P.deep) {
        DEEP_X.push(x);
        DEEP_Z.push(z);
      }
      if (-c > bestOff && -c >= P.anchorOffshore && d >= P.anchorDepth) {
        bestOff = -c;
        ancX = x;
        ancZ = z;
        ancD = d;
      }
    }
  }
  const res: CellShipping = { lanes: [], anchorage: null, deepFrac: DEEP_X.length / (N * N) };
  if (res.deepFrac >= P.deepFrac) {
    const rng = Rng.from(seed, ci, cj, 0x5a1e);
    const n = rng.int(1, 3);
    for (let k = 0; k < n; k++) {
      for (let attempt = 0; attempt < 5; attempt++) {
        yield;
        const pick = Math.floor(rng.next() * DEEP_X.length);
        const px = DEEP_X[pick] + rng.range(-300, 300);
        const pz = DEEP_Z[pick] + rng.range(-300, 300);
        const ang = rng.next() * Math.PI;
        const dx = Math.cos(ang);
        const dz = Math.sin(ang);
        let minD = seaDepthAbs(px, pz, seed);
        if (minD < P.laneDepth) continue;
        const half = P.laneMax / 2;
        let a = 0;
        let b = 0;
        for (let s = 100; s <= half; s += 100) {
          if (s % 1500 === 0) yield;
          const dd = seaDepthAbs(px + dx * s, pz + dz * s, seed);
          if (dd < P.laneDepth) break;
          if (dd < minD) minD = dd;
          b = s;
        }
        for (let s = 100; s <= half; s += 100) {
          if (s % 1500 === 0) yield;
          const dd = seaDepthAbs(px - dx * s, pz - dz * s, seed);
          if (dd < P.laneDepth) break;
          if (dd < minD) minD = dd;
          a = s;
        }
        if (a + b < P.laneMin) continue;
        const mx = px + dx * (b - a) * 0.5;
        const mz = pz + dz * (b - a) * 0.5;
        const open = seaSigned(mx, mz, seed, SEA).c < -2500;
        res.lanes.push({
          id: `lane.${ci}_${cj}.${k + 1}`,
          class: open ? 'open' : 'coastal',
          ax0: px - dx * a,
          az0: pz - dz * a,
          ax1: px + dx * b,
          az1: pz + dz * b,
          length: a + b,
          minDepth: Math.round(minD * 10) / 10,
          ci,
          cj,
        });
        break;
      }
    }
  }
  if (bestOff > 0 && hash2(seed, ci, cj, 641) < P.anchorChance) {
    res.anchorage = {
      id: `anchorage.${ci}_${cj}`,
      name: `Anchorage ${1 + Math.floor(hash2(seed, ci, cj, 642) * 89)}`,
      ax: ancX,
      az: ancZ,
      depth: Math.round(ancD),
      offshore: Math.round(bestOff),
      carrier: true,
    };
  }
  shipCells.set(key, res);
  return res;
}

let halcyonAnc: Anchorage | null = null;
let halcyonAncSeed = NaN;
/** The guaranteed anchorage of the Halcyon Sea (the most offshore deep point on a spiral around its centre). */
export function halcyonAnchorage(seed = CONFIG.game.seed): Anchorage | null {
  if (halcyonAncSeed === seed) return halcyonAnc;
  halcyonAncSeed = seed;
  halcyonAnc = null;
  const H = halcyonSea(seed);
  const P = CONFIG.terrain.shipping;
  let best = 0;
  for (let k = 0; k < 120; k++) {
    const r = 400 * Math.sqrt(k);
    const a = k * 2.39996;
    const x = H.cx + Math.cos(a) * r;
    const z = H.cz + Math.sin(a) * r;
    const c = seaSigned(x, z, seed, SEA).c;
    if (-c <= best || -c < P.anchorOffshore) continue;
    const d = seaDepthAbs(x, z, seed);
    if (d < P.anchorDepth) continue;
    best = -c;
    halcyonAnc = { id: 'anchorage.halcyon', name: 'Halcyon Anchorage', ax: x, az: z, depth: Math.round(d), offshore: Math.round(-c), carrier: true };
  }
  return halcyonAnc;
}

/** Lake City's harbour (B01 builds its quay, cranes and containers) as a harbour record. */
export function lakeCityHarbourSite(seed = CONFIG.game.seed): HarbourSite {
  const L = lakeCityHarbour(seed);
  const berths: Berth[] = L.berths.map((b) => ({ id: b.id, ax: b.ax, az: b.az, yaw: b.yaw, len: b.len, depth: b.depth }));
  return {
    id: 'harbour.lakecity', name: L.name, ax: L.ax, az: L.az, yaw: 0, nx: 0, nz: 1, tx: 1, tz: 0, quayLen: 240, depth: L.depth,
    berths, cranes: [], stacks: [], basin: { cx: L.ax, cz: L.az + 75, halfL: 150, halfW: 75, floor: -L.depth, blend: 70 },
  };
}

/**
 * The single source of shipping data (SPEC-PART4 §8): every lane, harbour and anchorage touching an ABSOLUTE
 * rectangle. Lanes: per 8 km sea cell with ≥ 35 % of its 8 × 8 samples deeper than 25 m, 1–3 straight runs through
 * deep points (≥ 20 m every 100 m, 3–9 km long, `Rng.from(seed, ci, cj, 0x5a1e)`). Harbours: `harbourOfCell` + Lake
 * City's. Anchorages: one per ~3 sea cells (≥ 40 m deep, ≥ 3 km offshore) + the guaranteed Halcyon Anchorage — the
 * carrier hook. Cells are cached; a new 8 km cell costs ~1–3 ms (time-slice big rectangles).
 */
export function shippingInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed): Shipping {
  const g = shippingInRectSteps(minX, minZ, maxX, maxZ, seed);
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/**
 * ASK-T1-mxr54yp3 (Z09-h): `shippingInRect` as steps (yields after every 8 km sea cell, ~10–25 ms cold each: the
 * 32 km search was 0.1–0.65 s in one frame after a far teleport) for lazy place searches.
 */
export function* shippingInRectSteps(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed): Generator<void, Shipping, void> {
  const out: Shipping = { lanes: [], harbours: [], anchorages: [] };
  const cell = CONFIG.terrain.shipping.cell;
  const reach = CONFIG.terrain.shipping.laneMax / 2;
  const i0 = Math.floor((minX - reach) / cell);
  const i1 = Math.floor((maxX + reach) / cell);
  const j0 = Math.floor((minZ - reach) / cell);
  const j1 = Math.floor((maxZ + reach) / cell);
  const inRect = (x: number, z: number) => x >= minX && x <= maxX && z >= minZ && z <= maxZ;
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      if (i > i0 || j > j0) yield;
      const own = i * cell + cell > minX && i * cell < maxX && j * cell + cell > minZ && j * cell < maxZ;
      const C = yield* shipCellSteps(i, j, seed);
      for (const L of C.lanes) {
        if (Math.max(L.ax0, L.ax1) < minX || Math.min(L.ax0, L.ax1) > maxX || Math.max(L.az0, L.az1) < minZ || Math.min(L.az0, L.az1) > maxZ) continue;
        out.lanes.push(L);
      }
      if (!own) continue;
      if (C.anchorage && inRect(C.anchorage.ax, C.anchorage.az)) out.anchorages.push(C.anchorage);
      const hc = CONFIG.terrain.harbour.cell;
      if (hc === cell) {
        const H = yield* harbourOfCellSteps(i, j, seed);
        if (H && inRect(H.ax, H.az)) out.harbours.push(H);
      }
    }
  }
  const hc = CONFIG.terrain.harbour.cell;
  if (hc !== cell) {
    for (let j = Math.floor(minZ / hc); j <= Math.floor(maxZ / hc); j++) {
      for (let i = Math.floor(minX / hc); i <= Math.floor(maxX / hc); i++) {
        yield;
        const H = yield* harbourOfCellSteps(i, j, seed);
        if (H && inRect(H.ax, H.az)) out.harbours.push(H);
      }
    }
  }
  yield;
  yield* islandHarboursInRectSteps(minX, minZ, maxX, maxZ, seed, out.harbours); // O02-b: resort / cliff island ferry quays
  const lc = lakeCityHarbourSite(seed);
  if (inRect(lc.ax, lc.az)) out.harbours.unshift(lc);
  // the Halcyon anchorage lies on a ≤ 4.4 km spiral around the sea's centre (halcyonSea: homeSouth.x, homeSouth.z ×
  // 0.85); its once-per-session search is ~0.4 s cold, so a rect far from home never pays it (ASK-T1-mxr54yp3)
  const G = CONFIG.terrain.geo;
  const hx = G.homeSouth.x;
  const hz = G.homeSouth.z * 0.85;
  if (hx > minX - 4500 && hx < maxX + 4500 && hz > minZ - 4500 && hz < maxZ + 4500) {
    yield;
    const ha = halcyonAnchorage(seed);
    if (ha && inRect(ha.ax, ha.az)) out.anchorages.unshift(ha);
  }
  return out;
}
