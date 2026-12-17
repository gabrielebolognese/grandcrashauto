import { CONFIG } from '../../config';
import { hash32 } from '../../core/rng';
import type { EdgeRoute } from './route';

/**
 * T5-N07 · Sea Tubes (PURE, worker-safe, ABSOLUTE coordinates). A lattice highway edge whose chord crosses too much
 * open water for a bridge (lattice.ts `tubeRoll` → `EdgeRef.tube`) goes UNDER the water: cut-and-cover ramps dive from
 * each junction side, the road runs `minDepth`–`maxDepth` m under the surface (≥ `cover` m under the natural sea floor;
 * the corridor carves a trench there, see route.ts buildSegments), straight segments of ~`segLen` m, a glass gallery
 * of two segments where the water is shallowest near the middle, a vent island per `ventEvery` m of water.
 * route.ts calls `tubeProfile` + `tubeKinds` (no runtime import of route.ts here: route.ts imports this file);
 * chunkBuild asks `tubeLiningRow` (the feature draws the bores' lining, lights and glass, chunkBuild the road).
 */

// (must match route.ts K_ROAD / K_BRIDGE / K_TUNNEL)
const K_ROAD = 0;
const K_BRIDGE = 1;
const K_TUNNEL = 2;

const T = () => CONFIG.highway.tube;

/** The water surface a tube runs under (highest sea / lake level along it). */
function surfOf(n: number, wl: Float32Array, wk: Uint8Array): number {
  let s = -Infinity;
  for (let i = 0; i <= n; i++) if (wk[i] === 1 && wl[i] > s) s = wl[i];
  return s === -Infinity ? CONFIG.world.waterLevel : s;
}

function boxSmooth(y: Float64Array, hw: number): void {
  const n = y.length - 1;
  const pre = new Float64Array(n + 2);
  for (let i = 0; i <= n; i++) pre[i + 1] = pre[i] + y[i];
  for (let i = 0; i <= n; i++) {
    const a = Math.max(0, i - hw), b = Math.min(n, i + hw);
    y[i] = (pre[b + 1] - pre[a]) / (b - a + 1);
  }
}

/**
 * The tube's vertical profile (in place into `y`): on land the road follows the smoothed ground; over sea / lake
 * water it must stay under min(floor − cover, surf − minDepth) (just under the surface within 260 m of a shore), never
 * deeper than surf − maxDepth; |grade| ≤ `grade` by a Lipschitz min-envelope, then the junction ends are pinned
 * (linear zones) with a steeper cone if the ramps do not fit.
 */
export function tubeProfile(
  n: number, ds: number, g: Float32Array, wl: Float32Array, wk: Uint8Array,
  ya: number, yb: number, gA: number, gB: number, linA: number, linB: number, y: Float64Array,
): void {
  const C = T();
  const surf = surfOf(n, wl, wk);
  // distance (m) of each wet sample to the nearest dry one
  const dSh = new Float64Array(n + 1);
  let d = 1e9;
  for (let i = 0; i <= n; i++) {
    d = wk[i] === 1 ? d + ds : 0;
    dSh[i] = d;
  }
  d = 1e9;
  for (let i = n; i >= 0; i--) {
    d = wk[i] === 1 ? d + ds : 0;
    dSh[i] = Math.min(dSh[i], d);
  }
  const hw = Math.max(1, Math.round(60 / ds));
  const gs = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) gs[i] = g[i];
  boxSmooth(gs, hw);
  const t = new Float64Array(n + 1);
  for (let i = 0; i <= n; i++) {
    if (wk[i] === 1) {
      const deep = Math.max(surf - C.maxDepth, Math.min(g[i] - C.cover, surf - C.minDepth));
      t[i] = dSh[i] < 260 ? Math.min(deep + 30, surf - 4) : deep;
    } else if (wk[i] === 2) t[i] = Math.max(gs[i], wl[i] + 7); // a river on the approach: bridge it
    else t[i] = Math.max(gs[i], 2.5);
  }
  for (let i = 0; i <= n; i++) {
    const s = i * ds, r = (n - i) * ds;
    if (s <= linA) t[i] = ya + gA * s;
    if (r <= linB) t[i] = yb + gB * r;
  }
  // grade-limited min-envelope (≤ every target, |Δy| ≤ G·ds)
  const G = C.grade * ds;
  for (let i = 0; i <= n; i++) y[i] = t[i];
  for (let i = 1; i <= n; i++) y[i] = Math.min(y[i], y[i - 1] + G);
  for (let i = n - 1; i >= 0; i--) y[i] = Math.min(y[i], y[i + 1] + G);
  boxSmooth(y, Math.max(1, Math.round(45 / ds)));
  boxSmooth(y, Math.max(1, Math.round(45 / ds)));
  // pin the junction ends (two-sided cones at a steeper grade when the ramps were too short)
  const G2 = Math.max(C.grade * 1.5, 0.075);
  for (let i = 0; i <= n; i++) {
    const s = i * ds, r = L(n, ds) - s;
    const ca = ya + gA * Math.min(s, linA), ea = G2 * Math.max(0, s - linA);
    let v = Math.min(ca + ea, Math.max(ca - ea, y[i]));
    const cb = yb + gB * Math.min(r, linB), eb = G2 * Math.max(0, r - linB);
    v = Math.min(cb + eb, Math.max(cb - eb, v));
    y[i] = Math.max(v, surf - C.maxDepth - 2);
  }
}
const L = (n: number, ds: number) => n * ds;

/**
 * Structure kinds of a tube route (in place into `kind`): K_TUNNEL wherever the road is under sea / lake water, below
 * the water surface + 1.5 m (an open cut there would flood) or 7 m under the ground; the covered run around the water
 * is made contiguous (ONE tube from portal to portal); bridges over rivers on the approaches; road elsewhere.
 */
export function tubeKinds(n: number, g: Float32Array, wl: Float32Array, wk: Uint8Array, y: Float64Array, kind: Uint8Array, bridgeDrop: number): void {
  const surf = surfOf(n, wl, wk);
  let w0 = -1, w1 = -1;
  for (let i = 0; i <= n; i++) {
    const wet = wk[i] === 1;
    if (wet) {
      if (w0 < 0) w0 = i;
      w1 = i;
    }
    if (wet || y[i] < surf + 1.5 || y[i] < g[i] - 14) kind[i] = K_TUNNEL;
    else if (y[i] - g[i] > bridgeDrop || (wk[i] === 2 && y[i] > wl[i] + 1.5)) kind[i] = K_BRIDGE;
    else kind[i] = K_ROAD;
  }
  if (w0 < 0) return;
  const [c0, c1] = coveredRun(n, wl, wk, y, w0, w1, surf);
  for (let i = c0; i <= c1; i++) kind[i] = K_TUNNEL;
  if (kind[0] === K_TUNNEL) kind[0] = K_ROAD;
  if (kind[n] === K_TUNNEL) kind[n] = K_ROAD;
}

/** The tube proper: the run of samples under water or below its surface + 1.5 m around the wet span [w0, w1]. */
function coveredRun(n: number, wl: Float32Array, wk: Uint8Array | null, y: Float64Array, w0: number, w1: number, surf: number): [number, number] {
  const cov = (i: number) => (wk ? wk[i] === 1 : wl[i] === wl[i]) || y[i] < surf + 1.5;
  let c0 = w0, c1 = w1;
  while (c0 > 1 && cov(c0 - 1)) c0--;
  while (c1 < n - 1 && cov(c1 + 1)) c1++;
  return [c0, c1];
}

// ───────────────────────────── the tube model of a route ─────────────────────────────
export interface SeaTube {
  key: string;
  id: string;
  name: string;
  route: EdgeRoute;
  /** water surface over the tube */
  surf: number;
  /** covered span (portal to portal) and the wet span, stations (m) */
  c0: number;
  c1: number;
  w0: number;
  w1: number;
  /** segment joints c0 … c1 (nSeg + 1 stations) */
  joints: Float64Array;
  nSeg: number;
  /** gallery: segments galSeg, galSeg + 1 → stations [gal0, gal1] */
  galSeg: number;
  gal0: number;
  gal1: number;
  /** vent island joints (joint index) */
  vents: number[];
  /** deepest road (m under the surface) */
  depth: number;
  /** ABSOLUTE middle of the covered span */
  cx: number;
  cz: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

const tubeMemo = new WeakMap<EdgeRoute, SeaTube | null>();

/** The Sea Tube of a route (memo per route object; null for every other route). */
export function tubeOf(r: EdgeRoute): SeaTube | null {
  const ref = r.desc.ref.tube;
  if (!ref) return null;
  const c = tubeMemo.get(r);
  if (c !== undefined) return c;
  let res: SeaTube | null = null;
  try {
    res = buildTube(r);
  } catch {
    res = null;
  }
  tubeMemo.set(r, res);
  return res;
}

function buildTube(r: EdgeRoute): SeaTube | null {
  const ref = r.desc.ref.tube!;
  const C = T();
  const n = r.n, ds = r.ds;
  let w0 = -1, w1 = -1;
  for (let i = 0; i <= n; i++) if (r.wl[i] === r.wl[i] && r.kind[i] === K_TUNNEL && r.g[i] < r.wl[i]) {
    if (w0 < 0) w0 = i;
    w1 = i;
  }
  if (w0 < 0) return null;
  let surf = -Infinity, minY = Infinity;
  for (let i = w0; i <= w1; i++) {
    if (r.wl[i] === r.wl[i] && r.wl[i] > surf) surf = r.wl[i];
    if (r.y[i] < minY) minY = r.y[i];
  }
  const [c0, c1] = coveredRun(n, r.wl, null, r.y, w0, w1, surf);
  const s0 = c0 * ds, s1 = c1 * ds;
  if (s1 - s0 < 400) return null;
  const nSeg = Math.max(3, Math.round((s1 - s0) / C.segLen));
  const joints = new Float64Array(nSeg + 1);
  for (let k = 0; k <= nSeg; k++) joints[k] = s0 + ((s1 - s0) * k) / nSeg;
  const sw0 = w0 * ds, sw1 = w1 * ds;
  const yAt = (s: number) => {
    const f = Math.max(0, Math.min(n - 1e-6, s / ds)), i = Math.floor(f), u = f - i;
    return r.y[i] + (r.y[i + 1] - r.y[i]) * u;
  };
  // gallery: the 2 segments nearest the middle of the water with the shallowest road
  const mid = (sw0 + sw1) / 2;
  let galSeg = -1, best = Infinity;
  for (let k = 1; k + 2 < nSeg; k++) {
    const a = joints[k], b = joints[k + 2];
    if (a < sw0 + 150 || b > sw1 - 150) continue;
    const m = (a + b) / 2;
    const score = surf - yAt(m) + 0.006 * Math.abs(m - mid);
    if (score < best) {
      best = score;
      galSeg = k;
    }
  }
  if (galSeg < 0) galSeg = Math.max(1, Math.min(nSeg - 3, Math.floor(nSeg / 2) - 1));
  // vent islands: one per ventEvery m of water (≥ 1 over 1.5 km), on joints off the gallery
  const vents: number[] = [];
  const wet = sw1 - sw0;
  const nv = wet >= 1500 ? Math.max(1, Math.floor(wet / C.ventEvery)) : 0;
  for (let v = 0; v < nv; v++) {
    const want = sw0 + ((v + 0.5) * wet) / nv;
    let k = Math.round((want - s0) / ((s1 - s0) / nSeg));
    k = Math.max(1, Math.min(nSeg - 1, k));
    if (k >= galSeg - 1 && k <= galSeg + 3) k = want < (joints[galSeg] + joints[galSeg + 2]) / 2 ? galSeg - 2 : galSeg + 4;
    if (k < 1 || k > nSeg - 1 || joints[k] < sw0 + 120 || joints[k] > sw1 - 120 || vents.includes(k)) continue;
    vents.push(k);
  }
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let i = c0; i <= c1; i++) {
    minX = Math.min(minX, r.x[i]);
    maxX = Math.max(maxX, r.x[i]);
    minZ = Math.min(minZ, r.z[i]);
    maxZ = Math.max(maxZ, r.z[i]);
  }
  const im = Math.round((c0 + c1) / 2);
  return {
    key: r.key, id: ref.id, name: ref.name, route: r, surf, c0: s0, c1: s1, w0: sw0, w1: sw1, joints, nSeg,
    galSeg, gal0: joints[galSeg], gal1: joints[galSeg + 2], vents, depth: surf - minY,
    cx: r.x[im], cz: r.z[im], minX: minX - 40, minZ: minZ - 40, maxX: maxX + 40, maxZ: maxZ + 40,
  };
}

/** chunkBuild: true when row i of route r is inside a Sea Tube's covered span (the feature draws the lining there). */
export function tubeLiningRow(r: EdgeRoute, i: number): boolean {
  if (!r.desc.ref.tube) return false;
  const t = tubeOf(r);
  if (!t) return false;
  const s = i * r.ds;
  return s >= t.c0 - 0.5 && s <= t.c1 + 0.5;
}

/** Point on a tube route at station s, lateral l (+ = right of travel), ABSOLUTE; y = road centreline height. */
export interface TubePt {
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
}
export function tubePointAt(r: EdgeRoute, s: number, l: number, out: TubePt): TubePt {
  const f = Math.max(0, Math.min(r.n - 1e-6, s / r.ds));
  const i = Math.floor(f), u = f - i;
  let tx = r.tx[i] + (r.tx[i + 1] - r.tx[i]) * u, tz = r.tz[i] + (r.tz[i + 1] - r.tz[i]) * u;
  const tl = Math.sqrt(tx * tx + tz * tz) || 1;
  tx /= tl;
  tz /= tl;
  out.tx = tx;
  out.tz = tz;
  out.x = r.x[i] + (r.x[i + 1] - r.x[i]) * u - tz * l;
  out.z = r.z[i] + (r.z[i + 1] - r.z[i]) * u + tx * l;
  out.y = r.y[i] + (r.y[i + 1] - r.y[i]) * u;
  return out;
}

/** Seeded per-tube number in [0, 1) (stable across threads). */
export function tubeHash(id: string, salt: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 0x01000193);
  return hash32(h >>> 0, CONFIG.game.seed, salt) / 4294967296;
}
