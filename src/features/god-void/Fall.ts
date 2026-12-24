import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { VC } from './config';
import { VOID_HOOK } from './hook';
import type { VoidShape } from './Shapes';
import type { Debris } from './Debris';

/**
 * T2-N16 · what falls into the void. A body whose centre is inside a void (10 Hz broadphase AABB scan per void) is
 * swallowed: its colliders lose the G.WORLD filter bit (the sinkhole trick, F13: it no longer meets the ground,
 * roads, terrain, buildings), the player car goes `vehicle.groundless`, fleet wheel rays skip WORLD (VOID_HOOK.falling).
 * Under `freeFall` m it loses its damping; a body drifting out under the rim is steered back into the shaft. Under
 * `depth` m: Sky return → out of the sky mouth (velocity and spin kept, WORLD back), else it is disabled (the player
 * resets). Heal: a body ≤ popDepth under the closing ground pops up; a body that leaves the shape above ground is
 * released. Handles live in Float64Arrays (Rapier handles are bit-cast f64s).
 */

const MAXB = 128;
const MAXC = 1024;

const _t = new THREE.Vector3();
const _v = { x: 0, y: 0, z: 0 };
const _c = { x: 0, y: 0, z: 0 };
const _h = { x: 0, y: 0, z: 0 };
const _p = new THREE.Vector3();
const _lv = new THREE.Vector3();
const _w = { x: 0, y: 0, z: 0 };
function set3(x: number, y: number, z: number): { x: number; y: number; z: number } {
  _w.x = x;
  _w.y = y;
  _w.z = z;
  return _w;
}

// scan scratch (the broadphase callback)
const CAND = 256;
const qH = new Float64Array(CAND);
let qN = 0;
const qK = new Float64Array(32);
let qKN = 0;
function qVisit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (!b) return true;
  if (b.isDynamic()) {
    const h = b.handle;
    for (let i = 0; i < qN; i++) if (qH[i] === h) return true;
    if (qN < CAND) qH[qN++] = h;
  } else if (b.isKinematic() && qKN < qK.length) qK[qKN++] = col.handle;
  return qN < CAND;
}

export interface FallEvents {
  /** A body was swallowed (LOCAL position). */
  swallowed(v: VoidShape, player: boolean, at: THREE.Vector3, mass: number): void;
  /** A body came out of the sky mouth (LOCAL position). */
  returned(v: VoidShape | null, player: boolean, at: THREE.Vector3): void;
  /** A body popped back up through healed ground (LOCAL). */
  popped(at: THREE.Vector3): void;
}

export class Fall {
  private readonly bH = new Float64Array(MAXB);
  private readonly bV = new Int32Array(MAXB);
  private readonly bRim = new Float64Array(MAXB);
  private readonly bLD = new Float32Array(MAXB);
  private readonly bAD = new Float32Array(MAXB);
  private readonly bFree = new Uint8Array(MAXB);
  private readonly bPl = new Uint8Array(MAXB);
  private readonly bC0 = new Int32Array(MAXB);
  private readonly bCN = new Int32Array(MAXB);
  /** Sky mouth for this body (ABSOLUTE x/z, y) and its radius. */
  private readonly bMx = new Float64Array(MAXB);
  private readonly bMz = new Float64Array(MAXB);
  private readonly bMy = new Float64Array(MAXB);
  private readonly bMr = new Float32Array(MAXB);
  private readonly cH = new Float64Array(MAXC);
  private readonly cG = new Float64Array(MAXC);
  private cN = 0;
  bN = 0;
  /** Totals (agent state). */
  swallowedTotal = 0;
  returnedTotal = 0;

  constructor(private readonly ctx: GameContext, private readonly on: FallEvents) {}

  get falling(): number {
    return this.bN;
  }

  /** Is the player's body falling right now? */
  playerFalling(): boolean {
    for (let i = 0; i < this.bN; i++) if (this.bPl[i]) return true;
    return false;
  }

  private indexOf(h: number): number {
    for (let i = 0; i < this.bN; i++) if (this.bH[i] === h) return i;
    return -1;
  }

  // ─────────────────────────────── scan ───────────────────────────────
  /** One void: wake what is over it, swallow every dynamic body whose centre is inside. */
  scan(v: VoidShape, ground: (x: number, z: number) => number, playerHandle: number): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const o = ctx.origin.offset;
    const r = v.maxCur();
    if (r < 1) return;
    const cx = v.cx - o.x, cz = v.cz - o.z;
    const top = Number.isFinite(v.rimMax) ? v.rimMax : ground(cx, cz);
    const bot = Number.isFinite(v.rimMin) ? v.rimMin : top;
    const hx = (v.maxX - v.minX) * 0.5 + 2, hz = (v.maxZ - v.minZ) * 0.5 + 2;
    _c.x = cx;
    _c.y = (top + VC.lift + bot - 6) * 0.5;
    _c.z = cz;
    _h.x = hx;
    _h.y = (top + VC.lift - (bot - 6)) * 0.5;
    _h.z = hz;
    // settled (frozen = Fixed) bodies over a hole that is still opening / eating wake up first
    if (v.glow > 0.5) {
      try {
        ctx.physicsBudget.thawNear(cx, _c.y, cz, Math.min(400, Math.max(hx, hz)), 24);
      } catch {
        /* budget */
      }
    }
    qN = qKN = 0;
    try {
      world.collidersWithAabbIntersectingAabb(_c, _h, qVisit);
    } catch {
      return;
    }
    // kinematic traffic over the hole turns physical (its next scan swallows it)
    const tr = ctx.features.traffic;
    for (let i = 0; i < qKN && i < 8; i++) {
      try {
        tr?.wake(qK[i]);
      } catch {
        /* traffic */
      }
    }
    let n = 0;
    for (let i = 0; i < qN && n < VC.perScan; i++) {
      if (this.bN >= Math.min(MAXB, VC.bodiesMax)) return;
      const h = qH[i];
      if (this.indexOf(h) >= 0) continue;
      const b = world.getRigidBody(h);
      if (!b || !b.isDynamic() || !b.isEnabled()) continue;
      const t = b.translation(_t);
      const ax = t.x + o.x, az = t.z + o.z;
      if (v.sdf(ax, az) > -VC.inside) continue;
      const g = ground(t.x, t.z);
      if (t.y > g + VC.lift || t.y < g - 4) continue;
      this.swallow(v, b, h === playerHandle, g);
      n++;
    }
  }

  private swallow(v: VoidShape, b: RAPIER_T.RigidBody, player: boolean, rimY: number): void {
    const nc = b.numColliders();
    if (!player && this.cN + nc > MAXC) return;
    const i = this.bN++;
    this.bH[i] = b.handle;
    this.bV[i] = v.id;
    this.bRim[i] = rimY;
    this.bFree[i] = 0;
    this.bPl[i] = player ? 1 : 0;
    this.bC0[i] = this.cN;
    this.bCN[i] = 0;
    this.bMx[i] = v.mouthX;
    this.bMz[i] = v.mouthZ;
    this.bMy[i] = v.mouthY;
    this.bMr[i] = v.mouthR;
    if (player) this.ctx.vehicle.groundless?.(true);
    else {
      for (let k = 0; k < nc && this.cN < MAXC; k++) {
        const col = b.collider(k);
        if (!col) continue;
        const g = col.collisionGroups();
        this.cH[this.cN] = col.handle;
        this.cG[this.cN] = g;
        this.cN++;
        this.bCN[i]++;
        col.setCollisionGroups(g & ~G.WORLD);
      }
    }
    VOID_HOOK.falling.add(b.handle);
    b.wakeUp();
    // a nudge over the lip: down and a little spin
    const m = b.mass();
    _v.x = 0;
    _v.y = -1.5 * m;
    _v.z = 0;
    b.applyImpulse(_v, true);
    _v.x = (Math.random() - 0.5) * m * 0.8;
    _v.y = (Math.random() - 0.5) * m * 0.4;
    _v.z = (Math.random() - 0.5) * m * 0.8;
    b.applyTorqueImpulse(_v, true);
    v.swallowed++;
    this.swallowedTotal++;
    const t = b.translation(_t);
    this.on.swallowed(v, player, _p.set(t.x, t.y, t.z), m);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  tick(voids: readonly VoidShape[], ground: (x: number, z: number) => number): void {
    if (!this.bN) return;
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const o = ctx.origin.offset;
    for (let i = this.bN - 1; i >= 0; i--) {
      const b = world.getRigidBody(this.bH[i]);
      if (!b || !b.isEnabled()) {
        this.drop(i, false);
        continue;
      }
      const player = this.bPl[i] === 1;
      if (player && (ctx.game.mode !== 'car' || ctx.vehicle.chassis?.handle !== this.bH[i])) {
        // you left the car (Become, foot): it falls on as a plain body
        ctx.vehicle.groundless?.(false);
        this.bPl[i] = 0;
      }
      const t = b.translation(_t);
      const rim = this.bRim[i];
      const depth = rim - t.y;
      const v = this.byId(voids, this.bV[i]);
      const ax = t.x + o.x, az = t.z + o.z;
      const sd = v ? v.sdf(ax, az) : Infinity;
      if (b.isSleeping()) b.wakeUp();
      // out of the shape near the surface: released (above) or popped up through healed ground (just under)
      if (sd > 0.3 && depth < VC.popDepth) {
        if (depth > -0.2) {
          const g = ground(t.x, t.z);
          b.setTranslation(set3(t.x, Math.max(t.y, g) + 1.2, t.z), true);
          const lv = b.linvel(_lv);
          b.setLinvel(set3(lv.x * 0.5, Math.max(lv.y, VC.popSpeed), lv.z * 0.5), true);
          this.on.popped(_p.set(t.x, g, t.z));
        }
        this.drop(i, true);
        continue;
      }
      if (depth > VC.freeFall && !this.bFree[i]) {
        this.bFree[i] = 1;
        this.bLD[i] = b.linearDamping();
        this.bAD[i] = b.angularDamping();
        b.setLinearDamping(0);
        b.setAngularDamping(0.05);
      }
      // drifting out under the rim: back into the shaft (the walls are only paint)
      if (v && v.state === 'open' && depth > 1.5 && sd > -1.5) {
        const e = 1.5;
        const gx = v.sdf(ax + e, az) - v.sdf(ax - e, az);
        const gz = v.sdf(ax, az + e) - v.sdf(ax, az - e);
        const gl = Math.sqrt(gx * gx + gz * gz);
        if (gl > 1e-6 && Number.isFinite(gl)) {
          const lv = b.linvel(_lv);
          const along = (lv.x * gx + lv.z * gz) / gl;
          if (along > -3) b.setLinvel(set3(lv.x - (gx / gl) * (along + 3), lv.y, lv.z - (gz / gl) * (along + 3)), true);
        }
      }
      if (depth > VC.depth + 5) {
        if (VC.skyReturn && Number.isFinite(this.bMy[i])) this.skyOut(i, b, v);
        else this.remove(i, b);
      }
    }
  }

  private byId(voids: readonly VoidShape[], id: number): VoidShape | null {
    for (let k = 0; k < voids.length; k++) if (voids[k].id === id) return voids[k];
    return null;
  }

  /** Out of the sky mouth: a random point within the mouth, velocity and spin kept. */
  private skyOut(i: number, b: RAPIER_T.RigidBody, v: VoidShape | null): void {
    const o = this.ctx.origin.offset;
    const a = Math.random() * Math.PI * 2;
    const rr = Math.sqrt(Math.random()) * Math.min(VC.mouthSpread, this.bMr[i] * 0.85);
    const x = this.bMx[i] - o.x + Math.cos(a) * rr;
    const z = this.bMz[i] - o.z + Math.sin(a) * rr;
    const y = this.bMy[i] - 6;
    const player = this.bPl[i] === 1;
    try {
      this.ctx.physicsBudget?.thawNear?.(x, y, z, 4, 4);
    } catch {
      /* budget */
    }
    b.setTranslation(set3(x, y, z), true);
    const lv = b.linvel(_lv);
    // keep the fall, cap it a little (it still has 1 km to go)
    b.setLinvel(set3(lv.x * 0.6, Math.max(lv.y, -90), lv.z * 0.6), true);
    this.drop(i, true);
    if (player) this.ctx.cameraRig.snap();
    if (v) v.mouthT = v.age;
    this.returnedTotal++;
    this.on.returned(v, player, _p.set(x, y, z));
  }

  /** Sky return off: the player resets, everything else is switched off where it is (its owner cleans it up). */
  private remove(i: number, b: RAPIER_T.RigidBody): void {
    if (this.bPl[i]) {
      this.drop(i, false);
      this.ctx.game.requestReset({ keepScene: true }); // T4 hook (FR-0019)
      return;
    }
    this.drop(i, false);
    try {
      b.setLinvel(set3(0, 0, 0), false);
      b.setEnabled(false);
    } catch {
      /* gone */
    }
  }

  /** Forget body i; restore = WORLD bit + damping back (it lives on in the world). */
  private drop(i: number, restore: boolean): void {
    const world = this.ctx.physics.world;
    if (this.bPl[i]) this.ctx.vehicle.groundless?.(false);
    VOID_HOOK.falling.delete(this.bH[i]);
    if (restore) {
      for (let k = 0; k < this.bCN[i]; k++) {
        const c = world.getCollider(this.cH[this.bC0[i] + k]);
        if (c) c.setCollisionGroups(this.cG[this.bC0[i] + k]);
      }
      if (this.bFree[i]) {
        const b = world.getRigidBody(this.bH[i]);
        if (b) {
          b.setLinearDamping(this.bLD[i]);
          b.setAngularDamping(this.bAD[i]);
        }
      }
    }
    // compact: move the last slot into i (collider runs re-packed below)
    const last = this.bN - 1;
    const c0 = this.bC0[i], cn = this.bCN[i];
    if (cn) {
      // close the collider gap
      this.cH.copyWithin(c0, c0 + cn, this.cN);
      this.cG.copyWithin(c0, c0 + cn, this.cN);
      this.cN -= cn;
      for (let k = 0; k < this.bN; k++) if (this.bC0[k] > c0) this.bC0[k] -= cn;
    }
    if (i !== last) {
      this.bH[i] = this.bH[last];
      this.bV[i] = this.bV[last];
      this.bRim[i] = this.bRim[last];
      this.bLD[i] = this.bLD[last];
      this.bAD[i] = this.bAD[last];
      this.bFree[i] = this.bFree[last];
      this.bPl[i] = this.bPl[last];
      this.bC0[i] = this.bC0[last];
      this.bCN[i] = this.bCN[last];
      this.bMx[i] = this.bMx[last];
      this.bMz[i] = this.bMz[last];
      this.bMy[i] = this.bMy[last];
      this.bMr[i] = this.bMr[last];
    }
    this.bN--;
  }

  /** The player's car was reset (R / Sky return off): forget it without touching its groups (reset did). */
  forgetPlayer(): void {
    for (let i = this.bN - 1; i >= 0; i--) if (this.bPl[i]) {
      this.bPl[i] = 0;
      this.drop(i, false);
    }
  }

  /** Everything back (cleanup, dispose): every body gets its WORLD bit and damping back where it is. */
  releaseAll(): void {
    while (this.bN > 0) this.drop(this.bN - 1, true);
    VOID_HOOK.falling.clear();
  }

  /** Streaks behind every body in free fall. */
  drawTrails(d: Debris): void {
    d.beginTrails();
    const world = this.ctx.physics.world;
    for (let i = 0; i < this.bN; i++) {
      const b = world.getRigidBody(this.bH[i]);
      if (!b) continue;
      d.trail(b, this.bRim[i] - b.translation(_t).y);
    }
    d.endTrails();
  }

  /** Floating origin: nothing cached in LOCAL space (rim heights are y, mouths ABSOLUTE). */
  count(vId: number): number {
    let n = 0;
    for (let i = 0; i < this.bN; i++) if (this.bV[i] === vId) n++;
    return n;
  }
}
