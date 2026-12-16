import * as THREE from 'three';
import type { LiveBuilding } from '../citydamage/LiveBuilding';
import type { LotRec } from '../citydamage/lots';
import type { Collapse } from './Collapse';
import { COLLAPSE } from './config';
import type { BlockSink, Toppler } from './Toppler';
import { len2, len3 } from '../../core/math';

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const boxes = new Float64Array(16 * 6);
const bal = { sx: 0, sz: 0, cx: 0, cy: 0, cz: 0, n: 0 };

/** Commands force a direction on a lot for the next failure (collapse topple … toward …). */
const forced = new Map<LotRec, { dx: number; dz: number; until: number }>();

export function forceTopple(sys: Collapse, lot: LotRec, dx: number, dz: number): void {
  const l = len2(dx, dz) || 1;
  forced.set(lot, { dx: dx / l, dz: dz / l, until: sys.clock + 2 });
}

/** A D02 building's falling stack (the chunks above the failed slab), moved by D03. */
class BuildingSink implements BlockSink {
  readonly kind = 'building';
  readonly look = 'concrete' as const;
  readonly color: number;
  constructor(private sys: Collapse, private b: LiveBuilding, private gen: number, readonly ref: LotRec) {
    this.color = ref.wall;
  }

  alive(): boolean {
    return this.b.gen === this.gen && this.b.toppling;
  }

  setBlock(Q: THREE.Quaternion, T: THREE.Vector3): void {
    this.b.setExternalBlock(Q, T);
  }

  /** Landed: rubble along the fall line, the stack shatters into flying facade pieces (or just drops: cancelled). */
  landed(t: Toppler, cancelled: boolean): void {
    if (!this.alive()) return;
    this.b.setExternalBlock(t.Qc, t.Tc);
    if (cancelled) {
      this.b.cancelTopple();
      return;
    }
    const ctx = this.sys.ctx;
    const dmg = ctx.damage;
    const C = COLLAPSE.buildings;
    const ax = t.pivot.x, az = t.pivot.z, bx = t.tip.x, bz = t.tip.z;
    const len = Math.max(4, len2(bx - ax, bz - az) + t.boxSize(t.tipBox));
    // lateral half-width of the stack: the widest box across the fall line
    let hw = 3;
    for (let k = 0; k < t.nb; k++) hw = Math.max(hw, Math.min(t.bh[k * 3], t.bh[k * 3 + 2]));
    const n = Math.max(1, Math.min(Math.max(1, C.rubbleMax), Math.round(len / 24)));
    const yaw = Math.atan2(t.dir.x, t.dir.z);
    if (dmg) {
      for (let k = 0; k < n; k++) {
        const u = (k + 0.5) / n;
        const x = ax + t.dir.x * len * u, z = az + t.dir.z * len * u;
        try {
          dmg.rubble.addPile({
            center: _v.set(x, this.sys.groundAt(x, z), z), halfX: hw * 1.05, halfZ: (len / n) * 0.62, height: Math.max(2.5, Math.min(12, hw * 0.45)),
            yaw, look: 'concrete', color: this.color, smoke: 14,
          });
        } catch {
          /* rubble budget */
        }
      }
    }
    const lvl = ctx.quality?.level ?? 'medium';
    const pieces = (C.pieces as Record<string, number>)[lvl] ?? 24;
    this.b.shatterTopple(t.dir.x, t.dir.z, Math.max(6, Math.min(30, t.tipSpeed * 0.5)), pieces);
  }
}

/**
 * D02 hand-off: slab k of a live building failed. Topple (true: D03 drives the stack now) when the remaining support
 * is off-centre (mass centroid vs support centroid > toppleOffset × the footprint half-width) and the stack is tall
 * enough, when a command forced a direction, or when a falling block just hit it (a domino: it falls on in the same
 * direction). Else false: D02 pancakes it.
 */
export function toppleBuilding(sys: Collapse, b: LiveBuilding, k: number): boolean {
  const C = COLLAPSE.buildings;
  if (!C.on || b.toppling) return false;
  const ctx = sys.ctx;
  const lot = b.lot;
  const o = ctx.origin.offset;
  const ns = lot.nSlabs;
  k = Math.max(0, Math.min(ns - 1, k));
  const stackH = lot.top - lot.slabY[k];
  if (stackH < Math.max(4, C.minStack)) return false;
  let dx = 0, dz = 0, force = false, chain = -1;
  const f = forced.get(lot);
  if (f) {
    forced.delete(lot);
    if (f.until >= sys.clock) {
      dx = f.dx;
      dz = f.dz;
      force = true;
    }
  }
  _v.set(lot.ax - o.x, lot.y + lot.slabY[k], lot.az - o.z);
  // pushed by a falling block (a domino): it goes on in that block's direction
  chain = sys.dominoFind(_v, 0.5 * len2(lot.w, lot.d) + 6, Math.max(0.5, C.pushS));
  if (!force && chain >= 0) {
    sys.dominoDir(chain, _d);
    const l = len2(_d.x, _d.z);
    if (l > 0.3) {
      dx = _d.x / l;
      dz = _d.z / l;
      force = true;
    }
  }
  if (!force) {
    b.balance(k, bal);
    // the pure rule (D07's demolition preview runs the same function)
    if (!toppleDecision(lot, k, bal, dirOut)) return false;
    dx = dirOut.dx;
    dz = dirOut.dz;
  }
  if (sys.activeCount >= 48) return false;
  const nb = b.stackBoxes(k, 12, boxes);
  if (!nb) return false;
  const t = sys.newToppler();
  t.sink = new BuildingSink(sys, b, b.gen, lot);
  t.dir.set(dx, 0, dz);
  _q.setFromAxisAngle(UP, lot.yaw);
  const cxL = lot.ax - o.x, czL = lot.az - o.z;
  const c = lot.cos, s = lot.sin;
  let M = 0, mx = 0, my = 0, mz = 0, far = -Infinity;
  const dens = Math.max(50, C.density);
  for (let j = 0; j < nb; j++) {
    const q = j * 6;
    const lx = (boxes[q] + boxes[q + 1]) / 2, lz = (boxes[q + 4] + boxes[q + 5]) / 2, y = (boxes[q + 2] + boxes[q + 3]) / 2;
    const hx = (boxes[q + 1] - boxes[q]) / 2, hy = (boxes[q + 3] - boxes[q + 2]) / 2, hz = (boxes[q + 5] - boxes[q + 4]) / 2;
    // lot frame → LOCAL (world = (c lx + s lz, −s lx + c lz))
    const wx = cxL + c * lx + s * lz, wz = czL - s * lx + c * lz;
    const mass = 8 * hx * hy * hz * dens;
    t.addBox(wx, y, wz, hx, hy, hz, _q, mass);
    M += mass;
    mx += wx * mass;
    my += y * mass;
    mz += wz * mass;
    // how far its corners reach toward the fall side (from the lot centre)
    for (let e = 0; e < 4; e++) {
      const ex = lx + (e & 1 ? hx : -hx), ez = lz + (e & 2 ? hz : -hz);
      const px = c * ex + s * ez, pz = -s * ex + c * ez;
      const along = px * dx + pz * dz;
      if (along > far) far = along;
    }
  }
  if (!(M > 0) || !Number.isFinite(far)) {
    sys.recycle(t);
    return false;
  }
  mx /= M;
  my /= M;
  mz /= M;
  t.mass = M;
  // hinge: the footprint's fall-side edge at the failed floor (the block tips over it, nothing to dig into)
  t.pivot.set(cxL + dx * far, lot.y + lot.slabY[k], czL + dz * far);
  const hx = (mx - t.pivot.x) * dx + (mz - t.pivot.z) * dz, vy = my - t.pivot.y;
  const lever = Math.max(0.5, len2(hx, vy));
  t.phiRaw = Math.atan2(hx, vy);
  t.phi0 = Math.max(0, t.phiRaw);
  t.L = 2 * lever;
  let tipR = 1;
  for (let j = 0; j < t.nb; j++) {
    const r = len3(t.bx[j] - t.pivot.x, t.by[j] - t.pivot.y, t.bz[j] - t.pivot.z) + t.boxSize(j);
    if (r > tipR) tipR = r;
  }
  t.tipR = tipR;
  t.height = stackH;
  t.gap = 0;
  // D02's own clock (its lights / paper timers run on it)
  const cdClock = (ctx.cityDamage as unknown as { clock?: number } | undefined)?.clock;
  b.startTopple(k, typeof cdClock === 'number' ? cdClock : sys.clock);
  const tilt0 = (COLLAPSE.tilt0Deg * Math.PI) / 180;
  t.setup(tilt0, COLLAPSE.omega0 + (force ? C.pushOmega : 0));
  t.chainN = chain >= 0 ? sys.dominoCount(chain, _v) : 1;
  sys.lastToppled = lot;
  sys.activate(t, 'building', 'auto');
  return true;
}

const dirOut = { dx: 0, dz: 0 };

/** What toppleDecision reads of a lot (LotRec has it). */
export interface ToppleLot {
  top: number;
  slabY: ArrayLike<number>;
  w: number;
  d: number;
  cos: number;
  sin: number;
}

/**
 * D03's topple rule for a D02 building whose slab k failed, PURE (toppleBuilding and D07's demolition preview call it):
 * `bal` = support centroid (sx, sz) of what is left of slab k and the mass centroid (cx, cz) of everything from k up
 * (same frame, LOCAL or ABSOLUTE), n = support chunks left. True = it topples toward out.dx / dz (unit, from the
 * support centroid toward the mass: it falls toward the missing side about the supported edge); false = D02 pancakes
 * it (short building, short stack, nothing left holding it, offset ≤ toppleOffset × the half-width, or a squat stack).
 */
export function toppleDecision(lot: ToppleLot, k: number, bal: { sx: number; sz: number; cx: number; cz: number; n: number }, out: { dx: number; dz: number }): boolean {
  const C = COLLAPSE.buildings;
  if (!C.on) return false;
  const stackH = lot.top - lot.slabY[k];
  if (stackH < Math.max(4, C.minStack)) return false;
  if (lot.top < C.minH) return false;
  if (bal.n === 0) return false; // nothing holds it: a straight pancake
  const ox = bal.cx - bal.sx, oz = bal.cz - bal.sz;
  const off = len2(ox, oz);
  if (off < 1e-3) return false;
  const ux = ox / off, uz = oz / off;
  const hw = halfAlong(lot, ux, uz);
  if (off <= COLLAPSE.toppleOffset * hw) return false;
  if (stackH < C.minAspect * 2 * hw) return false;
  out.dx = ux;
  out.dz = uz;
  return true;
}

/** Half-extent of the lot box along the unit direction (ux, uz). */
export function halfAlong(lot: { cos: number; sin: number; w: number; d: number }, ux: number, uz: number): number {
  // lot local X axis in world = (cos, −sin), Z axis = (sin, cos)
  return Math.abs(ux * lot.cos - uz * lot.sin) * lot.w * 0.5 + Math.abs(ux * lot.sin + uz * lot.cos) * lot.d * 0.5;
}
