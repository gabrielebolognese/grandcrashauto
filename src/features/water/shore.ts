import { CONFIG } from '../../config';
import { seasNear } from '../../terrain/gen/geo';
import { baseHeight, type Lake, lakesInRect, lakeWobble, NO_PADS } from '../../terrain/gen/height';
import { noiseFor } from '../../terrain/gen/noise';
import { riverNear, riverNearSteps } from '../../terrain/gen/river';
import { lakeName, newWaterInfo, waterInfoAbs } from '../../terrain/gen/water';
import { len2 } from '../../core/math';

/**
 * O01 · shore poses (ABSOLUTE) for `shore sea|lake|river`, the Teleport places and the Codex TRY IT: a land point a
 * little back from the water, facing it, chosen for a good launch (higher bank → the car flies off it).
 */

export interface ShorePose {
  /** launch point on land (ABSOLUTE) */
  x: number;
  z: number;
  /** facing the water: unit direction + compass heading (deg, 0 = north / −Z) */
  dx: number;
  dz: number;
  heading: number;
  /** the water: name, level, distance from the launch point to the waterline (m), bank height over the water */
  name: string;
  level: number;
  run: number;
  drop: number;
  kind: 'sea' | 'lake' | 'river';
  id: string;
}

const WI = newWaterInfo();
const headingOf = (dx: number, dz: number) => ((((Math.atan2(dx, -dz) * 180) / Math.PI) % 360) + 360) % 360;

const lakeShores = new Map<number, ShorePose | null>();

/**
 * ASK-T1-mxrh7snv (Z09-r: 'water' 330–660 ms frames after far hops): every height probe here skips the airport +
 * W05 landmark pads (`NO_PADS`): a cold landmark-pad cell is 0.5–1.4 s on the main thread, and a launch-bank score /
 * a "drop" figure doesn't need pad-exact heights (the teleport lands on the real ground anyway).
 */
function coarseHeight(ax: number, az: number): number {
  NO_PADS.n++;
  try {
    return baseHeight(ax, az);
  } finally {
    NO_PADS.n--;
  }
}

/**
 * The best launch bank of a lake: 16 bearings, the waterline from the lake's own wobbled radius (re = 1, two
 * fixed-point steps), the highest bank `back` m behind it wins (a steady downhill run). Cached per lake (~0.5 ms).
 */
export function lakeShore(L: Lake, back = 70): ShorePose | null {
  const hit = lakeShores.get(L.key);
  if (hit !== undefined) return hit;
  const g = lakeShoreSteps(L, back);
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/** ASK-T1-mxrh7snv: `lakeShore` as steps (yields after every bearing; pad-free probes), cached once complete. */
export function* lakeShoreSteps(L: Lake, back = 70): Generator<void, ShorePose | null, void> {
  const hit = lakeShores.get(L.key);
  if (hit !== undefined) return hit;
  const n = noiseFor(CONFIG.game.seed);
  let best: ShorePose | null = null;
  let bestScore = -Infinity;
  for (let k = 0; k < 16; k++) {
    if (k > 0) yield;
    const a = (k / 16) * Math.PI * 2;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    let r = L.R;
    for (let it = 0; it < 2; it++) r = L.R * lakeWobble(n, L, L.x + dx * r, L.z + dz * r);
    const s = r + 6;
    const px = L.x + dx * (s + back);
    const pz = L.z + dz * (s + back);
    let g: number;
    let mid: number;
    NO_PADS.n++;
    try {
      // WI is shared: read its fields before the next yield
      if (waterInfoAbs(px, pz, WI).kind !== 'none') continue;
      g = WI.ground;
      mid = baseHeight(L.x + dx * (s + back * 0.5), L.z + dz * (s + back * 0.5));
    } finally {
      NO_PADS.n--;
    }
    const drop = g - L.level;
    // a steady downhill run to the water: high bank, no hump in between
    const hump = Math.max(0, mid - (g + L.level) / 2 - 2);
    const score = Math.min(drop, 40) - hump * 2 - Math.max(0, -drop) * 3;
    if (score > bestScore) {
      bestScore = score;
      best = { x: px, z: pz, dx: -dx, dz: -dz, heading: headingOf(-dx, -dz), name: lakeName(L), level: L.level, run: back + 6, drop, kind: 'lake', id: `lake.${L.key}` };
    }
  }
  if (lakeShores.size > 400) lakeShores.clear();
  lakeShores.set(L.key, best);
  return best;
}

/** Lakes near an ABSOLUTE point, preferring high ones (≥ minLevel) — nearest in the best tier. */
export function pickLake(ax: number, az: number, minLevel = 300): Lake | null {
  for (const radius of [15000, 30000]) {
    const lakes = lakesInRect(ax - radius, az - radius, ax + radius, az + radius);
    let best: Lake | null = null;
    let bestTier = -1;
    let bestD = Infinity;
    for (const L of lakes) {
      const d = len2(L.x - ax, L.z - az);
      if (d > radius) continue;
      const tier = L.level >= minLevel ? 2 : L.level >= 100 ? 1 : 0;
      if (tier > bestTier || (tier === bestTier && d < bestD)) {
        best = L;
        bestTier = tier;
        bestD = d;
      }
    }
    if (best && (bestTier === 2 || radius >= 30000)) return best;
  }
  return null;
}

/** The nearest sea shore: the shore point W01 gives (land, 25 m from the water), moved `back` m inland. */
export function seaShore(ax: number, az: number, back = 60): ShorePose | null {
  const s = seasNear(ax, az, 60000, 1)[0];
  if (!s) return null;
  // shoreYaw faces the water (yaw 0 = +Z): direction (sin yaw, cos yaw)
  const dx = Math.sin(s.shoreYaw);
  const dz = Math.cos(s.shoreYaw);
  const x = s.shoreX - dx * back;
  const z = s.shoreZ - dz * back;
  return { x, z, dx, dz, heading: headingOf(dx, dz), name: s.name, level: CONFIG.world.waterLevel, run: back + 25, drop: coarseHeight(x, z), kind: 'sea', id: `sea.${s.id}` };
}

const riverCache = new Map<string, ReturnType<typeof riverNear>>();

/** The nearest river bank: `back` m from the water's edge, facing across the river (search cached per 2 km cell). */
export function riverShore(ax: number, az: number, back = 50): ShorePose | null {
  const g = riverShoreSteps(ax, az, back);
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/** ASK-T1-mxr54yp3: `riverShore` as steps (the cold 12 km river search yields per scan row) for the lazy places. */
export function* riverShoreSteps(ax: number, az: number, back = 50): Generator<void, ShorePose | null, void> {
  const key = `${Math.floor(ax / 2000)},${Math.floor(az / 2000)}`;
  let r = riverCache.get(key);
  if (r === undefined) {
    r = yield* riverNearSteps(ax, az, 12000);
    if (riverCache.size > 64) riverCache.clear();
    riverCache.set(key, r);
  }
  if (!r) return null;
  const I = r.info;
  // the bank on the side of the query point
  let px = -I.flowZ;
  let pz = I.flowX;
  if ((ax - r.x) * px + (az - r.z) * pz < 0) {
    px = -px;
    pz = -pz;
  }
  const edge = I.halfWidth;
  const x = r.x + px * (edge + back);
  const z = r.z + pz * (edge + back);
  return { x, z, dx: -px, dz: -pz, heading: headingOf(-px, -pz), name: 'River', level: I.level, run: back, drop: coarseHeight(x, z) - I.level, kind: 'river', id: 'river' };
}
