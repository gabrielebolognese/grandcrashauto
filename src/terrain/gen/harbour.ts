import { CONFIG } from '../../config';
import { newSeaInfo, seaSigned } from './geo';
import { hash2 } from './noise';
import { len2 } from '../../core/math';

/**
 * O01 · Harbour sites. PURE + worker-safe, ABSOLUTE. A leaf module (geo + noise only) so the height function can
 * dredge the harbour basins without an import cycle.
 *
 * One candidate per 8 km cell (CONFIG.terrain.harbour.chance ≈ one per ~20 km of shoreline): a straight stretch of
 * open coast found from the sea-distance field alone (no heights), never on the part-3 city coast (Lake City has its
 * own harbour, B01). The quay runs along the waterline facing the sea with 2–6 berths 90 m apart; the basin in front
 * is dredged to `depth` (20 m) so the biggest ships (SH01–SH04) can berth; cranes stand on the quay edge, container
 * stacks behind them (placements for the B01 / S05 owners).
 */

export interface Berth {
  id: string;
  ax: number;
  az: number;
  /** ship heading along the quay (yaw 0 = +Z) */
  yaw: number;
  len: number;
  depth: number;
}

export interface HarbourSite {
  id: string;
  name: string;
  /** quay centre at the waterline (ABSOLUTE) */
  ax: number;
  az: number;
  /** facing the sea (yaw 0 = +Z) */
  yaw: number;
  /** unit normal toward the sea, unit tangent along the quay */
  nx: number;
  nz: number;
  tx: number;
  tz: number;
  quayLen: number;
  /** dredged depth at the berths (m) */
  depth: number;
  berths: Berth[];
  cranes: { ax: number; az: number; yaw: number }[];
  stacks: { ax: number; az: number; yaw: number; w: number; d: number; tiers: number }[];
  /** dredged basin (oriented box in front of the quay) */
  basin: { cx: number; cz: number; halfL: number; halfW: number; floor: number; blend: number };
}

const S = newSeaInfo();
const cache = new Map<number, HarbourSite | null>();
let cacheSeed = NaN;

export function resetHarbourCaches(): void {
  cache.clear();
}

const NAMES = ['Gull', 'Amber', 'Saltmarsh', 'Kestrel', 'Lantern', 'Heron', 'Cobalt', 'Copper', 'Mistral', 'Pebble', 'Juniper', 'Tamsin', 'Wren', 'Sorrel', 'Marigold', 'Opal', 'Larch', 'Thistle'];

function harbourName(seed: number, ci: number, cj: number): string {
  const a = NAMES[Math.floor(hash2(seed, ci, cj, 621) * NAMES.length)];
  const k = hash2(seed, ci, cj, 622);
  return k < 0.4 ? `${a} Harbour` : k < 0.7 ? `Port ${a}` : `${a}haven`;
}

const cellKey = (ci: number, cj: number) => ci * 1048583 + cj;

/** The harbour of an 8 km cell (null for most cells). Cached; ~1 ms the first time a coastal cell is asked. */
export function harbourOfCell(ci: number, cj: number, seed = CONFIG.game.seed): HarbourSite | null {
  // hot path (harbourDredge, every sea sample in the workers): a cache hit allocates no generator
  if (cacheSeed === seed) {
    const hit = cache.get(cellKey(ci, cj));
    if (hit !== undefined) return hit;
  }
  const g = harbourOfCellSteps(ci, cj, seed);
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

/**
 * ASK-T1-mxr54yp3 (Z09-h): `harbourOfCell` as steps (yields between its 36 candidate points: a cold cell far from
 * home is up to ~120 ms of sea-lattice work) for lazy place searches. Cached once complete.
 */
export function* harbourOfCellSteps(ci: number, cj: number, seed = CONFIG.game.seed): Generator<void, HarbourSite | null, void> {
  if (cacheSeed !== seed || cache.size > 4000) {
    cache.clear();
    cacheSeed = seed;
  }
  const key = cellKey(ci, cj);
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let res: HarbourSite | null;
  try {
    res = yield* computeSite(ci, cj, seed);
  } catch (err) {
    cache.set(key, null); // a throw caches "no harbour" (as before); an abandoned search (return()) caches nothing
    throw err;
  }
  cache.set(key, res);
  return res;
}

function* computeSite(ci: number, cj: number, seed: number): Generator<void, HarbourSite | null, void> {
  const H = CONFIG.terrain.harbour;
  const cell = H.cell;
  if (hash2(seed, ci, cj, 611) >= H.chance) return null;
  const x0 = ci * cell;
  const z0 = cj * cell;
  const margin = 900; // the basin + blend stay inside this cell (the dredge only looks at its own cell)
  const N = 6;
  const start = Math.floor(hash2(seed, ci, cj, 612) * N * N);
  const berths = H.berthsMin + Math.floor(hash2(seed, ci, cj, 613) * (H.berthsMax - H.berthsMin + 1));
  const quayLen = berths * H.berthLen;
  for (let k = 0; k < N * N; k++) {
    if (k > 0) yield;
    const idx = (start + k * 7) % (N * N);
    const px = x0 + margin + ((idx % N) + 0.5) * ((cell - 2 * margin) / N);
    const pz = z0 + margin + (Math.floor(idx / N) + 0.5) * ((cell - 2 * margin) / N);
    seaSigned(px, pz, seed, S);
    if (S.c >= 0 || S.c < -2500 || S.old > 0.001) continue;
    // walk onto the waterline (Newton on c along its gradient)
    let x = px;
    let z = pz;
    let ok = false;
    let gx = 0;
    let gz = 0;
    for (let it = 0; it < 8; it++) {
      const c = seaSigned(x, z, seed, S).c;
      const e = 20;
      gx = (seaSigned(x + e, z, seed, S).c - seaSigned(x - e, z, seed, S).c) / (2 * e);
      gz = (seaSigned(x, z + e, seed, S).c - seaSigned(x, z - e, seed, S).c) / (2 * e);
      const g = len2(gx, gz);
      if (g < 0.2) break;
      if (Math.abs(c) < 3) {
        ok = true;
        break;
      }
      x -= (gx / g) * (c / g);
      z -= (gz / g) * (c / g);
    }
    if (!ok) continue;
    const g = len2(gx, gz);
    const nx = -gx / g; // toward the sea (c decreases)
    const nz = -gz / g;
    const tx = -nz;
    const tz = nx;
    // inside the cell (with the basin) and away from the start city
    if (x < x0 + margin || x > x0 + cell - margin || z < z0 + margin || z > z0 + cell - margin) continue;
    if (len2(x, z) < H.cityClear) continue;
    // a straight coast along the quay, open water in front (no narrow inlet), dry land behind
    const half = quayLen / 2 + 40;
    const ca = seaSigned(x + tx * half, z + tz * half, seed, S).c;
    const cb = seaSigned(x - tx * half, z - tz * half, seed, S).c;
    if (Math.abs(ca) > 45 || Math.abs(cb) > 45) continue;
    if (seaSigned(x + nx * 450, z + nz * 450, seed, S).c > -300) continue;
    if (seaSigned(x - nx * 160, z - nz * 160, seed, S).c < 100) continue;
    const yaw = Math.atan2(nx, nz);
    const shipYaw = Math.atan2(tx, tz);
    const face = 6; // quay face just off the waterline
    const site: HarbourSite = {
      id: `harbour.${ci}_${cj}`,
      name: harbourName(seed, ci, cj),
      ax: x,
      az: z,
      yaw,
      nx,
      nz,
      tx,
      tz,
      quayLen,
      depth: H.depth,
      berths: [],
      cranes: [],
      stacks: [],
      basin: { cx: x + nx * (face + 110), cz: z + nz * (face + 110), halfL: quayLen / 2 + 60, halfW: 110, floor: -H.depth, blend: 90 },
    };
    for (let b = 0; b < berths; b++) {
      const s = (b + 0.5) * H.berthLen - quayLen / 2;
      const bx = x + tx * s + nx * (face + 22);
      const bz = z + tz * s + nz * (face + 22);
      site.berths.push({ id: `${site.id}.b${b + 1}`, ax: bx, az: bz, yaw: shipYaw, len: H.berthLen - 8, depth: H.depth });
      site.cranes.push({ ax: x + tx * s - nx * 8, az: z + tz * s - nz * 8, yaw });
      site.stacks.push({ ax: x + tx * s - nx * 55, az: z + tz * s - nz * 55, yaw, w: H.berthLen * 0.7, d: 36, tiers: 2 + Math.floor(hash2(seed, ci * 7 + b, cj, 614) * 4) });
    }
    return site;
  }
  return null;
}

/**
 * Dredge the harbour basin of the sample's cell (sea points only, c < −5): lowered toward the floor (never raised),
 * faded over `blend` outside the basin and over the first 30 m offshore. One Map lookup per sea sample.
 */
export function harbourDredge(ax: number, az: number, h: number, c: number, seed: number): number {
  if (c > -5) return h;
  const cell = CONFIG.terrain.harbour.cell;
  const site = harbourOfCell(Math.floor(ax / cell), Math.floor(az / cell), seed);
  if (!site) return h;
  const B = site.basin;
  if (h <= B.floor) return h;
  const dx = ax - B.cx;
  const dz = az - B.cz;
  const along = Math.abs(dx * site.tx + dz * site.tz) - B.halfL;
  const across = Math.abs(dx * site.nx + dz * site.nz) - B.halfW;
  const ox = along > 0 ? along : 0;
  const oz = across > 0 ? across : 0;
  const dist = Math.sqrt(ox * ox + oz * oz);
  if (dist >= B.blend) return h;
  const t = dist / B.blend;
  const shore = c < -30 ? 1 : (-5 - c) / 25;
  const k = (1 - t * t * (3 - 2 * t)) * shore * shore * (3 - 2 * shore);
  return h + k * (B.floor - h);
}
