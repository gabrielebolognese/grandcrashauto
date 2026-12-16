import { CONFIG } from '../../config';
import { Rng, hash32 } from '../../core/rng';
import { seaDepthAbs, shippingInRect, type Anchorage, type ShipLane } from '../../terrain/gen/water';
import { lakeLayout } from '../biome-lakecity/gen';
import { SHIP_SPECS } from './config';
import type { ShipTypeId } from './types';
import { len2 } from '../../core/math';

/**
 * SH01 · sea lanes → ship loops (pure, ABSOLUTE metres, deterministic from the seed).
 * O01's `shippingInRect` is the single source of lanes and anchorages (SPEC-PART4 §8). Each lane becomes a stadium
 * loop: the lane line itself out, a half turn, a parallel return leg 2R to the side that stays deep, a half turn back
 * (right-hand traffic: opposing ships pass port to port). Ships on one lane share its speed (never meet); a lane carries
 * one type (open sea: container / tanker / liner, near coasts: ferry / yacht / trawler / speedboat), 1–2 ships (dense: ×2)
 * at even phases. Anchorages carry a carrier (O01's "carrier in 1 of 3 cells"); the superyacht rides at anchor off the
 * Lake City marina.
 */

export interface LoopPath {
  /** leg-1 start (ABSOLUTE), unit direction, side normal (toward the return leg) */
  x0: number;
  z0: number;
  ux: number;
  uz: number;
  nx: number;
  nz: number;
  /** straight leg length, turn radius, whole loop length (m) */
  Ls: number;
  R: number;
  P: number;
}

export interface PathPoint {
  x: number;
  z: number;
  /** rad, 0 = +Z */
  yaw: number;
}

/** Position + heading at loop parameter s (m, wrapped). */
export function loopPos(L: LoopPath, s: number, out: PathPoint): PathPoint {
  const P = L.P;
  s = ((s % P) + P) % P;
  const { x0, z0, ux, uz, nx, nz, Ls, R } = L;
  const half = Math.PI * R;
  let dx: number;
  let dz: number;
  if (s < Ls) {
    out.x = x0 + ux * s;
    out.z = z0 + uz * s;
    dx = ux;
    dz = uz;
  } else if (s < Ls + half) {
    const th = (s - Ls) / R;
    const cx = x0 + ux * Ls + nx * R;
    const cz = z0 + uz * Ls + nz * R;
    const c = Math.cos(th);
    const sn = Math.sin(th);
    out.x = cx + R * (-nx * c + ux * sn);
    out.z = cz + R * (-nz * c + uz * sn);
    dx = nx * sn + ux * c;
    dz = nz * sn + uz * c;
  } else if (s < 2 * Ls + half) {
    const t = s - Ls - half;
    out.x = x0 + ux * (Ls - t) + nx * 2 * R;
    out.z = z0 + uz * (Ls - t) + nz * 2 * R;
    dx = -ux;
    dz = -uz;
  } else {
    const th = (s - 2 * Ls - half) / R;
    const cx = x0 + nx * R;
    const cz = z0 + nz * R;
    const c = Math.cos(th);
    const sn = Math.sin(th);
    out.x = cx + R * (nx * c - ux * sn);
    out.z = cz + R * (nz * c - uz * sn);
    dx = -nx * sn - ux * c;
    dz = -nz * sn - uz * c;
  }
  out.yaw = Math.atan2(dx, dz);
  return out;
}

const OPEN: [ShipTypeId, number][] = [['container', 0.4], ['tanker', 0.33], ['liner', 0.27]];
const COASTAL: [ShipTypeId, number][] = [['ferry', 0.3], ['trawler', 0.3], ['yacht', 0.2], ['speedboat', 0.2]];
/** Depth a type needs under it on a lane (spec: big ships T + 4, small ones 3 m). */
export function laneDepthFor(type: ShipTypeId): number {
  const T = SHIP_SPECS[type].T;
  return T > 6 ? T + 4 : Math.max(3, T + 2);
}

function pick(rng: Rng, table: [ShipTypeId, number][], depth: number): ShipTypeId | null {
  const ok = table.filter(([t]) => laneDepthFor(t) <= depth);
  if (!ok.length) return null;
  let sum = 0;
  for (const [, w] of ok) sum += w;
  let r = rng.next() * sum;
  for (const [t, w] of ok) {
    r -= w;
    if (r <= 0) return t;
  }
  return ok[ok.length - 1][0];
}

export interface LanePlan {
  lane: ShipLane;
  type: ShipTypeId;
  loop: LoopPath;
  /** cruise speed (m/s) shared by the lane's ships */
  speed: number;
  /** phases (m along the loop at t = 0) */
  phases: number[];
}

/** The deterministic plan of one lane (type, loop on the deep side, speed, phases); null = nothing fits. */
export function planLane(lane: ShipLane, density: number, seed = CONFIG.game.seed): LanePlan | null {
  const k = Number(lane.id.slice(lane.id.lastIndexOf('.') + 1)) || 0;
  const rng = Rng.from(seed, lane.ci, lane.cj, k, 0x5417);
  const type = pick(rng, lane.class === 'open' ? OPEN : COASTAL, lane.minDepth);
  if (!type) return null;
  const spec = SHIP_SPECS[type];
  const dx = lane.ax1 - lane.ax0;
  const dz = lane.az1 - lane.az0;
  const len = Math.sqrt(dx * dx + dz * dz) || 1;
  const ux = dx / len;
  const uz = dz / len;
  const need = laneDepthFor(type);
  let R = Math.min(spec.turnDia / 2, Math.max(60, spec.L * 0.3 + 40));
  // port side of the lane direction first (opposing traffic passes port to port), else starboard, else a tighter turn
  let found: LoopPath | null = null;
  for (let attempt = 0; attempt < 3 && !found; attempt++) {
    for (const side of [1, -1]) {
      const nx = uz * side;
      const nz = -ux * side;
      const m = Math.min(len * 0.25, R + spec.L * 0.5);
      const Ls = len - 2 * m;
      if (Ls < 200) continue;
      const x0 = lane.ax0 + ux * m;
      const z0 = lane.az0 + uz * m;
      let ok = true;
      for (let i = 0; i <= 6 && ok; i++) {
        const t = (i / 6) * Ls;
        if (seaDepthAbs(x0 + ux * t + nx * 2 * R, z0 + uz * t + nz * 2 * R, seed) < need) ok = false;
      }
      // turn apexes
      if (ok && seaDepthAbs(x0 + ux * (Ls + R) + nx * R, z0 + uz * (Ls + R) + nz * R, seed) < need) ok = false;
      if (ok && seaDepthAbs(x0 - ux * R + nx * R, z0 - uz * R + nz * R, seed) < need) ok = false;
      if (ok) found = { x0, z0, ux, uz, nx, nz, Ls, R, P: 2 * Ls + 2 * Math.PI * R };
      if (found) break;
    }
    R = Math.max(30, R * 0.5);
  }
  if (!found) return null;
  const base = density >= 2 ? (len > 5000 ? 4 : 3) : len > 6000 ? 2 : 1;
  const n = Math.max(1, base);
  const speed = (spec.topSpeed / 3.6) * rng.range(SHIP_SPEED_MIN, SHIP_SPEED_MAX);
  const phases: number[] = [];
  const j0 = rng.next();
  for (let i = 0; i < n; i++) phases.push(((i + j0 * 0.6) / n) * found.P);
  return { lane, type, loop: found, speed, phases };
}

let SHIP_SPEED_MIN = 0.7;
let SHIP_SPEED_MAX = 0.9;
/** Live config hook (CONFIG.features.ships.laneSpeedMin / Max). */
export function setLaneSpeeds(a: number, b: number): void {
  SHIP_SPEED_MIN = a;
  SHIP_SPEED_MAX = Math.max(a, b);
}

/** Anchored carrier heading (rad) for an anchorage (deterministic). */
export function anchorYaw(a: Anchorage, seed = CONFIG.game.seed): number {
  return ((hash32(seed, Math.round(a.ax), Math.round(a.az), 0x5a) >>> 0) / 4294967296) * Math.PI * 2;
}

let yachtSpot: { ax: number; az: number; yaw: number } | null = null;
let yachtSeed = NaN;
/** The superyacht anchorage off the Lake City marina (ABSOLUTE; ~250 m past where the sea gets 12 m deep). */
export function superyachtAnchorage(seed = CONFIG.game.seed): { ax: number; az: number; yaw: number } | null {
  if (yachtSeed === seed) return yachtSpot;
  yachtSeed = seed;
  yachtSpot = null;
  try {
    const M = lakeLayout(seed).marina;
    const x = (M.x0 + M.x1) / 2 + 120;
    for (let z = M.walkZ; z < M.walkZ + 4000; z += 40) {
      if (seaDepthAbs(x, z, seed) >= 12) {
        const zz = z + 260;
        if (seaDepthAbs(x, zz, seed) >= 9) yachtSpot = { ax: x, az: zz, yaw: Math.PI / 2 };
        break;
      }
    }
  } catch {
    yachtSpot = null;
  }
  return yachtSpot;
}

/**
 * Lanes + anchorages around the camera, gathered one 8 km cell per ctx.tasks slice (O01 caches cells; a new cell is
 * 1–3 ms). `sweep()` restarts when the camera moved > 1.5 km; `lanes` / `anchorages` = everything seen within reach.
 */
export class LaneGatherer {
  readonly lanes = new Map<string, ShipLane>();
  readonly anchorages = new Map<string, Anchorage>();
  private queue: [number, number][] = [];
  private seen = new Set<string>();
  private seenAnc = new Set<string>();
  private cx = NaN;
  private cz = NaN;
  private radius = 0;
  /** bumps when a sweep finished (the lane set may have changed) */
  version = 0;
  busy = false;

  /** Start a new sweep if the camera moved (ABSOLUTE) or the radius changed. */
  want(ax: number, az: number, radius: number, force = false): void {
    const d = len2(ax - this.cx, az - this.cz);
    if (!force && this.busy) return;
    if (!force && d < 1500 && Math.abs(radius - this.radius) < 1) return;
    this.cx = ax;
    this.cz = az;
    this.radius = radius;
    const cell = CONFIG.terrain.shipping.cell;
    const i0 = Math.floor((ax - radius) / cell);
    const i1 = Math.floor((ax + radius) / cell);
    const j0 = Math.floor((az - radius) / cell);
    const j1 = Math.floor((az + radius) / cell);
    const ci = Math.floor(ax / cell);
    const cj = Math.floor(az / cell);
    const q: [number, number][] = [];
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) q.push([i, j]);
    q.sort((a, b) => Math.max(Math.abs(a[0] - ci), Math.abs(a[1] - cj)) - Math.max(Math.abs(b[0] - ci), Math.abs(b[1] - cj)));
    this.queue = q;
    this.seen.clear();
    this.seenAnc.clear();
    this.busy = true;
  }

  /** One cell; true when the sweep is complete. */
  step(seed = CONFIG.game.seed): boolean {
    const c = this.queue.shift();
    if (c) {
      const cell = CONFIG.terrain.shipping.cell;
      const x0 = c[0] * cell;
      const z0 = c[1] * cell;
      const S = shippingInRect(x0, z0, x0 + cell, z0 + cell, seed);
      const r = this.radius + 2000;
      for (const L of S.lanes) {
        if (segDist(this.cx, this.cz, L.ax0, L.az0, L.ax1, L.az1) > r) continue;
        this.seen.add(L.id);
        if (!this.lanes.has(L.id)) this.lanes.set(L.id, L);
      }
      for (const A of S.anchorages) {
        if (len2(A.ax - this.cx, A.az - this.cz) > r) continue;
        this.seenAnc.add(A.id);
        if (!this.anchorages.has(A.id)) this.anchorages.set(A.id, A);
      }
    }
    if (this.queue.length) return false;
    for (const id of [...this.lanes.keys()]) if (!this.seen.has(id)) this.lanes.delete(id);
    for (const id of [...this.anchorages.keys()]) if (!this.seenAnc.has(id)) this.anchorages.delete(id);
    this.busy = false;
    this.version++;
    return true;
  }
}

function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2));
  const x = ax + dx * t - px;
  const z = az + dz * t - pz;
  return Math.sqrt(x * x + z * z);
}
