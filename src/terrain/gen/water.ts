import { CONFIG } from '../../config';
import { newSeaInfo, seasNear, seaSigned } from './geo';
import { baseHeight, lakeAt, lakesInRect, type Lake } from './height';
import { hash2 } from './noise';
import { newRiverInfo, riverAt, riverNear } from './river';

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
}

export function newWaterInfo(): WaterInfo {
  return { level: NaN, depth: 0, kind: 'none', flowX: 0, flowZ: 0, bodyId: '', ground: 0 };
}

const SEA = newSeaInfo();
const RIV = newRiverInfo();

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
      setWater(out, 'river', 'river', RIV.level, h);
      const v = riverSpeed(RIV.halfWidth) * Math.min(1, RIV.weight * 1.4);
      out.flowX = RIV.flowX * v;
      out.flowZ = RIV.flowZ * v;
      return out;
    }
  }
  // low beach / delta flats next to a sea (the city beach, river mouths)
  if (c < 150 && h < wl) setWater(out, 'sea', 'sea', wl, h);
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
    x: L.x, z: L.z, dist: Math.max(0, Math.hypot(L.x - ax, L.z - az) - L.R), size: 2 * L.R,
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
    const d = Math.hypot(L.x - ax, L.z - az) - L.R;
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
