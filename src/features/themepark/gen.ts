import type { CorridorSegment } from '../../core/genTypes';
import { CONFIG } from '../../config';
import { countryEdgesNearRect, nodeAny } from '../../highway/net/country';
import { edgesNearRect, getNode, nearHome } from '../../highway/net/lattice';
import { hash2 } from '../../terrain/gen/noise';
import { nameOf, registerStructureType, sitesInRect } from '../structures/lattice';
import type { StructureProbe, StructureSite } from '../structures/types';

/**
 * S10 · Theme park: the PURE part (worker-safe: no three.js, no DOM, no main-thread state).
 *  - the S01 lattice type `place.themepark` (rings 0–2, one per ~30 km, one guaranteed 3.5–13 km from the start), its
 *    `accept` (dry, level enough, clear of every road chord, a country road within 1.6 km: parks sit on the edge of the
 *    towns that live on those roads) and a road gate (R01-c spur to the car park);
 *  - `parkPadSegments`: the footprint as level 'road' corridor strips (terrain workers cut / fill a flat pad, no trees);
 *  - the fixed layout (site frame, metres; gate at +Z) and the roller-coaster centre line: centripetal Catmull–Rom
 *    through hand-placed control points with a vertical loop and a 1.5-turn helix module, arc-length resampled every
 *    metre, banked from the energy speed, frames transported through the loop (`coasterPath`, memoized).
 * Every thread that carves terrain imports this file (highway/net/siteGates.ts + corridors.ts) so workers and the main
 * thread see the same parks. ABSOLUTE metres; site frame: local +X → (cos yaw, −sin yaw), local +Z → (sin yaw, cos yaw).
 */

export const PARK_TYPE = 'place.themepark';

/** Footprint half extents (site frame) incl. the car park, terrain tolerance and road clearances. */
export const PARK_SIZE = { hx: 175, hz: 180, maxRange: 16, hwClear: 150, cClear: 45, roadNear: 1600 } as const;

/** The pad sits this far under the park floor (my floor collider + ground mesh sit on top). */
export const PAD_SINK = 0.15;

// ─────────────────────────────── accept ───────────────────────────────
function chordClear(ax: number, az: number, cs: number, sn: number, hx: number, hz: number, x0: number, z0: number, x1: number, z1: number, clear: number): boolean {
  const L = Math.sqrt((x1 - x0) * (x1 - x0) + (z1 - z0) * (z1 - z0));
  const n = Math.min(24, Math.max(2, Math.ceil(L / 60)));
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const dx = x0 + (x1 - x0) * t - ax, dz = z0 + (z1 - z0) * t - az;
    const u = dx * cs - dz * sn, v = dx * sn + dz * cs;
    if (Math.abs(u) < hx + clear && Math.abs(v) < hz + clear) return false;
  }
  return true;
}

/** Distance (m) from a point to a segment. */
function segDist(px: number, pz: number, x0: number, z0: number, x1: number, z1: number): number {
  const dx = x1 - x0, dz = z1 - z0;
  const L2 = dx * dx + dz * dz;
  const t = L2 > 1e-9 ? Math.max(0, Math.min(1, ((px - x0) * dx + (pz - z0) * dz) / L2)) : 0;
  const ex = x0 + dx * t - px, ez = z0 + dz * t - pz;
  return Math.sqrt(ex * ex + ez * ez);
}

/** No road chord crosses the footprint (+ clearances) and a country road passes within `roadNear` m. */
function roadsOk(ax: number, az: number, yaw: number): boolean {
  const S = PARK_SIZE;
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  const R = Math.sqrt(S.hx * S.hx + S.hz * S.hz);
  try {
    const RH = R + S.hwClear + 200;
    for (const e of edgesNearRect(ax - RH, az - RH, ax + RH, az + RH, 0)) {
      const A = getNode(e.a), B = getNode(e.b);
      if (A && B && !chordClear(ax, az, cs, sn, S.hx, S.hz, A.x, A.z, B.x, B.z, S.hwClear)) return false;
    }
    const RC = R + S.roadNear;
    let near = false;
    for (const e of countryEdgesNearRect(ax - RC, az - RC, ax + RC, az + RC, 0)) {
      const A = nodeAny(e.a), B = nodeAny(e.b);
      if (!A || !B) continue;
      if (!chordClear(ax, az, cs, sn, S.hx, S.hz, A.x, A.z, B.x, B.z, S.cClear)) return false;
      if (!near && segDist(ax, az, A.x, A.z, B.x, B.z) < R + S.roadNear) near = true;
    }
    return near;
  } catch {
    return false;
  }
}

/** The park floor height (m), or NaN. */
function acceptPark(ax: number, az: number, yaw: number, p: StructureProbe): number {
  const S = PARK_SIZE;
  const R = Math.sqrt(S.hx * S.hx + S.hz * S.hz);
  if (nearHome(ax, az, R + 900)) return NaN;
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  let lo = Infinity, hi = -Infinity, sum = 0, n = 0;
  for (let a = -1; a <= 1; a++)
    for (let b = -1; b <= 1; b++) {
      const u = a * S.hx, v = b * S.hz;
      const x = ax + u * cs + v * sn, z = az - u * sn + v * cs;
      if (!p.dry(x, z, 120)) return NaN;
      const h = p.height(x, z);
      if (!(h > 1.5)) return NaN;
      if (h < lo) lo = h;
      if (h > hi) hi = h;
      sum += h;
      n++;
      if (hi - lo > S.maxRange) return NaN;
    }
  if (!roadsOk(ax, az, yaw)) return NaN;
  return Math.round((sum / n) * 10) / 10;
}

const SUFFIX = ['Funland', 'Fun Park', 'Pleasure Gardens', 'Adventure Park', 'Wonderland', 'Thrill Park', 'Fairground', 'Joyland'];
export function parkName(seed: number): string {
  return `${nameOf(seed, 5)} ${SUFFIX[Math.floor(hash2(seed, 7, 3, 71) * SUFFIX.length)]}`;
}

registerStructureType({
  id: PARK_TYPE, family: 'place', rings: [0, 2], weight: 0.7, spacing: 30000, radius: 260, priority: 10,
  gate: { dist: PARK_SIZE.hz + 40 }, guarantee: { minR: 3500, maxR: 13000 },
  accept: (ax, az, yaw, p) => acceptPark(ax, az, yaw, p),
  name: parkName,
});

// ─────────────────────────────── terrain pads ───────────────────────────────
const SCRATCH: StructureSite[] = [];
const PAD_MARGIN = 16;
let busy = false;
const TYPES = [PARK_TYPE];

/** Parks as flat formation strips (corridorsInRect, terrain workers): level to the floor − PAD_SINK, no trees. */
export function parkPadSegments(minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[], cachedOnly = false): void {
  if (busy) return;
  busy = true;
  try {
    const reach = 300;
    const list = sitesInRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, CONFIG.game.seed, SCRATCH, TYPES, cachedOnly);
    for (const s of list) {
      const hx = PARK_SIZE.hx + PAD_MARGIN, hz = PARK_SIZE.hz + PAD_MARGIN;
      const r = Math.sqrt(hx * hx + hz * hz);
      if (s.ax + r < minX || s.ax - r > maxX || s.az + r < minZ || s.az - r > maxZ) continue;
      const cs = Math.cos(s.yaw), sn = Math.sin(s.yaw);
      const N = Math.max(1, Math.ceil(hz / 45));
      const hs = hz / N;
      const u = hx - hs;
      const y = s.ay - PAD_SINK;
      for (let q = 0; q < N; q++) {
        const v = -hz + hs * (2 * q + 1);
        out.push({
          ax: s.ax - u * cs + v * sn, az: s.az + u * sn + v * cs,
          bx: s.ax + u * cs + v * sn, bz: s.az - u * sn + v * cs,
          ya: y, yb: y, halfWidth: hs, kind: 'road',
        });
      }
    }
  } catch {
    /* never break terrain generation */
  } finally {
    busy = false;
  }
}

/** Park sites in an ABSOLUTE rect (cachedOnly: never places a cell). */
export function parkSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: StructureSite[] = [], cachedOnly = false): StructureSite[] {
  return sitesInRect(minX, minZ, maxX, maxZ, CONFIG.game.seed, out, TYPES, cachedOnly);
}

// ─────────────────────────────── layout (site frame, floor y = 0, gate at +Z) ───────────────────────────────
export const LAYOUT = {
  gate: { x: 0, z: 142 },
  plaza: { z0: 96, z1: 150 },
  carPark: { x0: -120, x1: 120, z0: 150, z1: 176 },
  carousel: { x: 0, z: 62, r: 10, h: 7.5 },
  wheel: { x: -75, z: 80, R: 35, hubY: 39, thick: 6, gondolas: 24 },
  tower: { x: 82, z: 70, h: 90, w: 3.6, sections: 6 },
  station: { x0: -12, x1: 30, z: -20 },
  /** Stalls: x, z, facing (THREE yaw), colour index. */
  stalls: [
    [-30, 104, Math.PI / 2, 0], [30, 104, -Math.PI / 2, 1], [-38, 82, Math.PI / 2, 2], [38, 82, -Math.PI / 2, 3],
    [-22, 124, Math.PI / 2, 4], [22, 124, -Math.PI / 2, 5], [52, 30, Math.PI, 2], [-30, 18, 0, 1],
  ] as [number, number, number, number][],
  /** Mascots: anchor x / z, body size (m), float height of the centre (m), kind. */
  mascots: [
    { name: 'Bloop', kind: 'blob', x: 28, z: 22, size: 20, float: 30, color: 0x4aa8ff },
    { name: 'Sunny', kind: 'sun', x: 112, z: -40, size: 26, float: 38, color: 0xffc83a },
    { name: 'Pip', kind: 'cat', x: -26, z: 104, size: 18, float: 32, color: 0xf4f1ff },
  ],
} as const;

// ─────────────────────────────── coaster ───────────────────────────────
const F_STATION = 1, F_CHAIN = 2, F_LOOP = 4, F_BRAKE = 8;
export const COASTER_FLAGS = { station: F_STATION, chain: F_CHAIN, loop: F_LOOP, brake: F_BRAKE } as const;

/** Control points: x, y (rail height above the floor), z, flags of the segment that STARTS here. */
function controlPoints(): [number, number, number, number][] {
  const P: [number, number, number, number][] = [];
  const add = (x: number, y: number, z: number, f = 0) => P.push([x, y, z, f]);
  // station (heading +X)
  add(-10, 1.5, -20, F_STATION);
  add(10, 1.5, -20, F_STATION);
  add(30, 1.5, -20);
  add(44, 1.6, -24);
  add(52, 2.5, -36, F_CHAIN);
  // lift hill (heading −Z, ~38°)
  add(54, 8, -50, F_CHAIN);
  add(55, 26, -74, F_CHAIN);
  add(55, 44, -98, F_CHAIN);
  add(55, 58, -117, F_CHAIN);
  add(52, 61.5, -131);
  // over the top, turning to −X, then the first drop
  add(42, 61, -140);
  add(28, 59.5, -141);
  add(16, 44, -140);
  add(6, 20, -138);
  add(-6, 5, -136);
  add(-20, 3, -134);
  add(-34, 3, -132);
  // vertical loop (r 14, drifting 7 m sideways)
  const cx = -50, r = 14;
  for (let k = 0; k <= 8; k++) {
    const ph = (k / 8) * Math.PI * 2;
    add(cx - r * Math.sin(ph), 3 + r * (1 - Math.cos(ph)), -132 + (7 * ph) / (Math.PI * 2), k < 8 ? F_LOOP : 0);
  }
  add(-66, 3, -125);
  add(-85, 4, -127);
  add(-110, 6, -136);
  add(-135, 7, -130);
  add(-150, 8, -112);
  // three airtime hills (heading +Z)
  add(-152, 16, -95);
  add(-153, 27, -80);
  add(-153, 15, -65);
  add(-153, 5, -54);
  add(-153, 13, -42);
  add(-153, 22, -30);
  add(-153, 13, -18);
  add(-153, 5, -7);
  add(-153, 10, 4);
  add(-152, 16, 14);
  add(-150, 10, 25);
  add(-146, 4, 36);
  // turnaround past the ferris wheel
  add(-138, 4.5, 52);
  add(-122, 6, 62);
  add(-104, 8, 60);
  add(-92, 10, 46);
  add(-86, 12, 26);
  add(-84, 14, 4);
  add(-83.5, 15, -18);
  // helix: 1.5 turns down, centre (−65, −38), r 18
  for (let k = 0; k <= 12; k++) {
    const a = Math.PI + (k * Math.PI) / 4;
    add(-65 + 18 * Math.cos(a), 15 - (11 * k) / 12, -38 + 18 * Math.sin(a));
  }
  // brake run into the station
  P[P.length - 1][3] = F_BRAKE;
  add(-46, 3, -27, F_BRAKE);
  add(-38, 2, -21.5, F_BRAKE);
  add(-24, 1.5, -20, F_BRAKE);
  return P;
}

export interface CoasterPath {
  /** Samples every `ds` m (closed loop): site-frame position (rail centre), tangent, up, speed (m/s), flags. */
  n: number;
  ds: number;
  length: number;
  px: Float32Array;
  py: Float32Array;
  pz: Float32Array;
  tx: Float32Array;
  ty: Float32Array;
  tz: Float32Array;
  ux: Float32Array;
  uy: Float32Array;
  uz: Float32Array;
  v: Float32Array;
  flags: Uint8Array;
  /** Where the train stops in the station (arc length of the lead car), the loop entry, the lift crest. */
  sStop: number;
  sLoop: number;
  sCrest: number;
  hCrest: number;
}

let memo: CoasterPath | null = null;

function cr3(P: [number, number, number, number][], i: number, t: number, out: number[]): void {
  const m = P.length;
  const p0 = P[(i - 1 + m) % m], p1 = P[i], p2 = P[(i + 1) % m], p3 = P[(i + 2) % m];
  const k = (a: number[], b: number[]) => Math.pow(Math.max(1e-6, Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2)), 0.5);
  const t0 = 0, t1 = t0 + k(p0, p1), t2 = t1 + k(p1, p2), t3 = t2 + k(p2, p3);
  const tt = t1 + (t2 - t1) * t;
  for (let c = 0; c < 3; c++) {
    const a1 = ((t1 - tt) * p0[c] + (tt - t0) * p1[c]) / (t1 - t0);
    const a2 = ((t2 - tt) * p1[c] + (tt - t1) * p2[c]) / (t2 - t1);
    const a3 = ((t3 - tt) * p2[c] + (tt - t2) * p3[c]) / (t3 - t2);
    const b1 = ((t2 - tt) * a1 + (tt - t0) * a2) / (t2 - t0);
    const b2 = ((t3 - tt) * a2 + (tt - t1) * a3) / (t3 - t1);
    out[c] = ((t2 - tt) * b1 + (tt - t1) * b2) / (t2 - t1);
  }
}

/**
 * The coaster centre line (memoized, the same for every park). Speed from energy: chain 4 m/s up the lift, then
 * v² = v_lift² + 2g(h_crest − h) − 2·μ·g·(s − s_crest) (μ = friction), the brake run eases to 3 m/s, the station
 * crawls at 3 m/s (the train dwells at `sStop`).
 */
export function coasterPath(friction = 0.02, vLift = 4): CoasterPath {
  if (memo) return memo;
  const P = controlPoints();
  const m = P.length;
  const dx: number[] = [], dy: number[] = [], dz: number[] = [], df: number[] = [];
  const tmp = [0, 0, 0];
  const SUB = 30;
  for (let i = 0; i < m; i++) {
    for (let k = 0; k < SUB; k++) {
      cr3(P, i, k / SUB, tmp);
      dx.push(tmp[0]);
      dy.push(tmp[1]);
      dz.push(tmp[2]);
      df.push(P[i][3]);
    }
  }
  const dn = dx.length;
  const cum = new Float64Array(dn + 1);
  for (let i = 0; i < dn; i++) {
    const j = (i + 1) % dn;
    cum[i + 1] = cum[i] + Math.sqrt((dx[j] - dx[i]) ** 2 + (dy[j] - dy[i]) ** 2 + (dz[j] - dz[i]) ** 2);
  }
  const length = cum[dn];
  const n = Math.round(length);
  const ds = length / n;
  const px = new Float32Array(n), py = new Float32Array(n), pz = new Float32Array(n);
  const flags = new Uint8Array(n);
  let seg = 0;
  for (let k = 0; k < n; k++) {
    const s = k * ds;
    while (seg < dn - 1 && cum[seg + 1] < s) seg++;
    const j = (seg + 1) % dn;
    const t = (s - cum[seg]) / Math.max(1e-9, cum[seg + 1] - cum[seg]);
    px[k] = dx[seg] + (dx[j] - dx[seg]) * t;
    py[k] = dy[seg] + (dy[j] - dy[seg]) * t;
    pz[k] = dz[seg] + (dz[j] - dz[seg]) * t;
    flags[k] = df[seg];
  }
  // tangents
  const tx = new Float32Array(n), ty = new Float32Array(n), tz = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const a = (k - 1 + n) % n, b = (k + 1) % n;
    let x = px[b] - px[a], y = py[b] - py[a], z = pz[b] - pz[a];
    const L = Math.sqrt(x * x + y * y + z * z) || 1;
    x /= L;
    y /= L;
    z /= L;
    tx[k] = x;
    ty[k] = y;
    tz[k] = z;
  }
  // speed from energy (crest = the highest chain-end sample)
  let crest = 0;
  for (let k = 0; k < n; k++) if (py[k] > py[crest]) crest = k;
  const g = 9.81;
  const hC = py[crest];
  const v = new Float32Array(n);
  let sStop = 0;
  for (let k = 0; k < n; k++) {
    if (flags[k] & F_CHAIN) v[k] = vLift;
    else if (flags[k] & F_STATION) v[k] = 3;
  }
  for (let q = 0; q < n; q++) {
    const k = (crest + q) % n;
    if (flags[k] & (F_STATION | F_CHAIN)) {
      if (flags[k] & F_STATION) break;
      continue;
    }
    const e = vLift * vLift + 2 * g * (hC - py[k]) - 2 * friction * g * q * ds;
    v[k] = Math.max(3, Math.sqrt(Math.max(0, e)));
  }
  // gaps between station and chain (the launch tyres) crawl at 3–4 m/s
  for (let k = 0; k < n; k++) if (v[k] <= 0) v[k] = 3.5;
  // brake run: a linear ease from its entry speed to 3 m/s at the station
  let b0 = -1, b1 = -1;
  for (let k = 0; k < n; k++) {
    if (flags[k] & F_BRAKE) {
      if (b0 < 0) b0 = k;
      b1 = k;
    }
  }
  if (b0 >= 0) {
    const v0 = v[b0];
    for (let k = b0; k <= b1; k++) v[k] = v0 + (3 - v0) * ((k - b0) / Math.max(1, b1 - b0));
  }
  for (let k = 0; k < n; k++) if (flags[k] & F_STATION) {
    sStop = (k + 10) * ds;
    break;
  }
  // frames: world-up projected + bank from the horizontal curvature at speed; transported through the loop
  const ux = new Float32Array(n), uy = new Float32Array(n), uz = new Float32Array(n);
  const bank = new Float32Array(n);
  const W = 3;
  for (let k = 0; k < n; k++) {
    if (flags[k] & F_LOOP) continue;
    const a = (k - W + n) % n, b = (k + W) % n;
    const h0 = Math.atan2(tx[a], tz[a]), h1 = Math.atan2(tx[b], tz[b]);
    let d = h1 - h0;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    const horiz = Math.sqrt(tx[k] * tx[k] + tz[k] * tz[k]);
    const kap = horiz > 0.3 ? d / (2 * W * ds) : 0;
    // + = turning left (toward +X of the travel frame): bank into the turn (roll left)
    bank[k] = Math.max(-1.15, Math.min(1.15, Math.atan((v[k] * v[k] * kap) / g)));
  }
  // smooth the bank
  const sb = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    let s = 0;
    for (let q = -6; q <= 6; q++) s += bank[(k + q + n) % n];
    sb[k] = s / 13;
  }
  let pux = 0, puy = 1, puz = 0;
  let sinceLoop = 99;
  for (let k = 0; k < n; k++) {
    const x = tx[k], y = ty[k], z = tz[k];
    // transported previous up (projected onto the plane ⟂ T)
    let d = pux * x + puy * y + puz * z;
    let qx = pux - x * d, qy = puy - y * d, qz = puz - z * d;
    let L = Math.sqrt(qx * qx + qy * qy + qz * qz) || 1;
    qx /= L;
    qy /= L;
    qz /= L;
    if (flags[k] & F_LOOP) {
      sinceLoop = 0;
      ux[k] = qx;
      uy[k] = qy;
      uz[k] = qz;
    } else {
      sinceLoop++;
      // world up ⟂ T, rolled by the bank about T
      d = y;
      let wx = -x * d, wy = 1 - y * d, wz = -z * d;
      L = Math.sqrt(wx * wx + wy * wy + wz * wz) || 1;
      wx /= L;
      wy /= L;
      wz /= L;
      // right = T × W; rolled up = W cos b − right sin b (a left bank tips the up toward the left = −right)
      const rx = y * wz - z * wy, ry = z * wx - x * wz, rz = x * wy - y * wx;
      const c = Math.cos(sb[k]), s = Math.sin(sb[k]);
      let ex = wx * c - rx * s, ey = wy * c - ry * s, ez = wz * c - rz * s;
      if (sinceLoop < 14) {
        const f = sinceLoop / 14;
        ex = qx + (ex - qx) * f;
        ey = qy + (ey - qy) * f;
        ez = qz + (ez - qz) * f;
        L = Math.sqrt(ex * ex + ey * ey + ez * ez) || 1;
        ex /= L;
        ey /= L;
        ez /= L;
      }
      ux[k] = ex;
      uy[k] = ey;
      uz[k] = ez;
    }
    pux = ux[k];
    puy = uy[k];
    puz = uz[k];
  }
  let sLoop = 0;
  for (let k = 0; k < n; k++) if (flags[k] & F_LOOP) {
    sLoop = k * ds;
    break;
  }
  memo = { n, ds, length, px, py, pz, tx, ty, tz, ux, uy, uz, v, flags, sStop, sLoop, sCrest: crest * ds, hCrest: hC };
  return memo;
}

/** Sample index at arc length s (wrapped). */
export function sampleAt(p: CoasterPath, s: number): number {
  const L = p.length;
  let w = s % L;
  if (w < 0) w += L;
  return Math.min(p.n - 1, Math.floor(w / p.ds));
}

/** Wrap an arc length into [0, length). */
export function wrapS(p: CoasterPath, s: number): number {
  const L = p.length;
  let w = s % L;
  if (w < 0) w += L;
  return w;
}

/** Track pieces of ~`pieceLen` m: piece k covers samples [start[k], start[k + 1]). */
export function coasterPieces(p: CoasterPath, pieceLen = 30): Int32Array {
  const N = Math.max(8, Math.round(p.length / pieceLen));
  const st = new Int32Array(N + 1);
  for (let k = 0; k <= N; k++) st[k] = Math.round((k * p.n) / N);
  return st;
}

/**
 * Support columns: every ~9 m where the rail is ≥ 3 m up and upright enough, unless other track runs underneath
 * (helix turns, the loop). Returns sample indices.
 */
export function coasterSupports(p: CoasterPath, every = 9): number[] {
  const out: number[] = [];
  const step = Math.max(1, Math.round(every / p.ds));
  for (let k = 0; k < p.n; k += step) {
    if (p.flags[k] & (F_LOOP | F_STATION)) continue;
    if (p.py[k] < 3 || p.uy[k] < 0.45) continue;
    const x = p.px[k], z = p.pz[k], y = p.py[k];
    let blocked = false;
    for (let q = 0; q < p.n; q++) {
      if (Math.abs(q - k) < 6 || Math.abs(q - k) > p.n - 6) continue;
      if (p.py[q] < y - 1.5 && Math.abs(p.px[q] - x) < 2.4 && Math.abs(p.pz[q] - z) < 2.4) {
        blocked = true;
        break;
      }
    }
    if (!blocked) out.push(k);
  }
  return out;
}
