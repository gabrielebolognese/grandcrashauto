import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { WalkerCarrier } from '../../walk/Walker';
import { RAPIER } from '../../core/Physics';
import { CROWD_FRONT, CROWD_BACK, DECK_Z, RAMP_CX, RAMP_X0, RAMP_X1, RAMP_Z0, type Site } from './Site';
import type { Crowd } from './Crowd';

/**
 * T8-N11 · the crowd and other bodies:
 *  - Intruders: a 5 Hz Rapier scan over the field finds up to 24 heavy dynamic bodies (spawned cars, tipped trucks,
 *    thrown wrecks, traffic gone wild); each frame the fast ones sweep through the crowd like you do (it parts, the hit
 *    ones fly). Your own chassis is skipped (the player sweep has it).
 *  - Stage dive (the surprise): on foot, jump off the stage (or jump in the packed front) and the crowd CATCHES you:
 *    the Walker's carrier seam puts you on their hands (bobbing on the beat) and passes you over their heads toward the
 *    stage; walk to steer, it drops you at the barrier or when the crowd thins out.
 */

const CAP = 24;
const _v = new THREE.Vector3();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _hv = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };

export class Intruders {
  private readonly h = new Float64Array(CAP);
  private readonly px = new Float32Array(CAP);
  private readonly pz = new Float32Array(CAP);
  private readonly has = new Uint8Array(CAP);
  private n = 0;
  private scanT = 0;
  private box: RAPIER_T.Cuboid | null = null;
  private readonly found = new Float64Array(64);
  private foundN = 0;
  hits = 0;

  constructor(private readonly ctx: GameContext, private readonly site: Site) {}

  private readonly onCollider = (col: RAPIER_T.Collider): boolean => {
    if (this.foundN >= this.found.length) return false;
    const body = col.parent();
    if (!body) return true;
    const hh = body.handle;
    for (let k = 0; k < this.foundN; k++) if (this.found[k] === hh) return true;
    this.found[this.foundN++] = hh;
    return true;
  };

  private scan(): void {
    const ctx = this.ctx;
    const S = this.site;
    if (!this.box) this.box = new RAPIER.Cuboid(130, 6, 140);
    S.toWorld(0, 2, -30, _v);
    _rot.x = 0;
    _rot.y = Math.sin(S.yaw / 2);
    _rot.z = 0;
    _rot.w = Math.cos(S.yaw / 2);
    this.foundN = 0;
    try {
      ctx.physics.world.intersectionsWithShape(_v, _rot, this.box, this.onCollider, RAPIER.QueryFilterFlags.EXCLUDE_FIXED | RAPIER.QueryFilterFlags.EXCLUDE_SENSORS);
    } catch {
      return;
    }
    const own = ctx.vehicle.active ? ctx.vehicle.chassis : null;
    const ownH = own ? own.handle : -1;
    // keep the slots of bodies still found (their previous positions), fill the rest
    let n = 0;
    for (let k = 0; k < this.foundN && n < CAP; k++) {
      const hh = this.found[k];
      if (hh === ownH) continue;
      const b = ctx.physics.world.getRigidBody(hh);
      if (!b || !b.isDynamic() || b.mass() < 250) continue;
      let prev = -1;
      for (let j = 0; j < this.n; j++) if (this.h[j] === hh) prev = j;
      this.h[n] = hh;
      if (prev >= 0 && prev !== n) {
        this.px[n] = this.px[prev];
        this.pz[n] = this.pz[prev];
        this.has[n] = this.has[prev];
      } else if (prev < 0) this.has[n] = 0;
      n++;
    }
    this.n = n;
  }

  update(dt: number, crowd: Crowd): void {
    if (dt <= 0) return;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.2;
      this.scan();
    }
    const S = this.site;
    const W = this.ctx.physics.world;
    for (let k = 0; k < this.n; k++) {
      const b = W.getRigidBody(this.h[k]);
      if (!b) {
        this.has[k] = 0;
        continue;
      }
      const p = b.translation(_rt);
      const x = S.sx(p.x, p.z), z = S.sz(p.x, p.z), y = p.y - S.y0;
      const v = b.linvel(_lv);
      _hv.set(v.x, 0, v.z);
      const vx = _hv.x * S.cos - _hv.z * S.sin, vz = _hv.x * S.sin + _hv.z * S.cos;
      if (this.has[k]) {
        const r = 1.6 + Math.cbrt(Math.max(0.3, b.mass() / 1000)) * 0.9;
        this.hits += crowd.sweep(this.px[k], this.pz[k], x, y, z, vx, vz, r, true);
      }
      this.px[k] = x;
      this.pz[k] = z;
      this.has[k] = 1;
    }
  }

  clear(): void {
    this.n = 0;
  }
}

/** The stage dive: a WalkerCarrier over the packed crowd. */
export class StageDive {
  readonly fn: WalkerCarrier;
  surfing = false;
  /** Seconds surfed (state). */
  time = 0;
  dives = 0;
  energy = 0.35;
  beat = 0;

  constructor(private readonly ctx: GameContext, private readonly site: Site, private readonly crowd: () => Crowd | null) {
    this.fn = (x, z, y, out) => this.carry(x, z, y, out);
  }

  private carry(x: number, z: number, y: number, out: { y: number; vx: number; vz: number }): boolean {
    const C = this.crowd();
    if (!C) return false;
    const S = this.site;
    const sx = S.sx(x, z), sz = S.sz(x, z);
    if (sz < CROWD_BACK + 20 || Math.abs(sx) > 110 || sz > DECK_Z + 0.5) return this.off();
    const g = S.ground(sx, sz) + S.y0;
    const hands = g + 1.95;
    const pit = sz > CROWD_FRONT - 1;
    if (pit) {
      // off the stage, over the pit: the front row reaches over the barrier and pulls you onto the hands
      if (Math.abs(sx) > 60 || (!this.surfing && y < g + 0.75)) return this.off();
      // walking up a ramp is not a dive
      if (sz > RAMP_Z0 - 0.5) for (let k = 0; k < RAMP_CX.length; k++) if (Math.abs(sx - RAMP_CX[k]) < (RAMP_X1 - RAMP_X0) / 2 + 0.6) return this.off();
      this.dir = -1;
    } else {
      if (C.countAt(sx, sz) < 2) return this.off();
      // get on: from above (a stage dive / a jump in the pack), not by walking in
      if (!this.surfing && y < g + 0.75) return false;
      if (!this.surfing) this.dir = sz > CROWD_FRONT - 4 ? -1 : 1;
      if (this.dir > 0 && sz > CROWD_FRONT - 2) return this.off();
    }
    const f = this.beat - Math.floor(this.beat);
    out.y = hands + 0.22 * this.energy * 4 * f * (1 - f);
    // passed over their heads (back from a stage dive, toward the stage otherwise), wobbling across the hands
    const wob = Math.sin(this.time * 1.7) * 0.7;
    S.dirToWorld(wob, pit ? -4 : 1.3 * this.dir, _v);
    out.vx = _v.x;
    out.vz = _v.z;
    if (!this.surfing) {
      this.surfing = true;
      this.dives++;
      this.ctx.audio.cineBassquake?.dropRoar();
    }
    this.time += this.ctx.engine.realDt;
    return true;
  }
  private dir = 1;

  private off(): boolean {
    this.surfing = false;
    return false;
  }

  /** Install on the walker while the festival lives (only if nobody else carries it). */
  sync(on: boolean): void {
    const w = this.ctx.walker;
    if (on && w.active) {
      if (!w.carrier) w.carrier = this.fn;
    } else if (w.carrier === this.fn) {
      w.carrier = null;
      this.surfing = false;
    }
    if (w.carrier === this.fn && !(w as { carried?: boolean }).carried) this.surfing = false;
  }
}
