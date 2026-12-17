import * as THREE from 'three';
import RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { CharacterHandle } from '../characters/types';
import { GB } from './config';

/** NpcSystem bits we use (T8-owned, duck-typed so the feature works without them). */
interface NpcPeople {
  peopleNear?(x: number, z: number, r: number, max: number, out: Float64Array): number;
  personFeet?(ref: number, out: THREE.Vector3): number;
  personYaw?(ref: number): number;
  personRemove?(ref: number): void;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _ml = new THREE.Matrix4();
const _sp = new THREE.Vector3();
const _s1 = new THREE.Vector3(1, 1, 1);
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _bt = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const UP = new THREE.Vector3(0, 1, 0);

const P_COWER = 0, P_FLAIL = 1, P_FILM = 2, P_RUN = 3, P_GONE = 4;

/**
 * T8-N04 · what rides the slab: cars (their own bodies set kinematic and carried with the slab frame) and people (C01
 * pool handles posed in the slab frame; the NPCs they were are removed). Every fixed step riders may SLIP (tilt above
 * slipTilt, or the spin's centrifugal pull): a car becomes dynamic again with the slab's velocity at that point, a
 * person becomes a C03 ragdoll (conscious: they wave on the way down). SoA, allocation-free per step.
 */
export class Riders {
  private readonly carCap: number;
  private readonly pCap: number;
  /** Car body handles (bit-cast f64: plain Float64Array) + slab-local pose (x y z qx qy qz qw). */
  private readonly carH: Float64Array;
  private readonly carL: Float32Array;
  carN = 0;
  private readonly ppl: (CharacterHandle | null)[] = [];
  /** Slab-local feet x y z yaw. */
  private readonly pL: Float32Array;
  private readonly pS: Uint8Array;
  pN = 0;
  private readonly refs = new Float64Array(96);
  private ball: RAPIER_T.Ball | null = null;
  private qx = 0;
  private qz = 0;
  private qr = 0;
  private readonly found = new Float64Array(64);
  private nFound = 0;
  stats = { slipped: 0, jumped: 0 };

  constructor(private ctx: GameContext, phone: boolean) {
    this.carCap = phone ? GB.carsPhone : GB.carsMax;
    this.pCap = phone ? GB.peoplePhone : GB.peopleMax;
    this.carH = new Float64Array(this.carCap);
    this.carL = new Float32Array(this.carCap * 7);
    this.pL = new Float32Array(this.pCap * 4);
    this.pS = new Uint8Array(this.pCap);
  }

  get count(): number {
    return this.carN + this.livePeople();
  }

  livePeople(): number {
    let n = 0;
    for (let i = 0; i < this.pN; i++) if (this.pS[i] !== P_GONE) n++;
    return n;
  }

  private readonly carFn = (col: RAPIER_T.Collider): boolean => {
    if (this.nFound >= this.found.length) return false;
    const tag = this.ctx.physics.tagOf(col.handle);
    if (tag?.kind !== 'parkedCar') return true;
    const t = col.translation();
    if (len2(t.x - this.qx, t.z - this.qz) > this.qr) return true;
    this.found[this.nFound++] = col.handle;
    return true;
  };

  /**
   * Gather at lift time. Frame = the slab pose at that moment (P = top centre LOCAL, Q). `topAt(lx, lz)` = the slab
   * top height (slab-local) under a point.
   */
  gather(P: THREE.Vector3, Q: THREE.Quaternion, r: number, topAt: (lx: number, lz: number) => number): void {
    this.clear(false);
    _qi.copy(Q).invert();
    const ctx = this.ctx;
    const world = ctx.physics.world;
    // ── cars ──
    if (world) {
      if (!this.ball) this.ball = new RAPIER.Ball(r);
      else this.ball.radius = r;
      this.qx = P.x;
      this.qz = P.z;
      this.qr = r * 0.9;
      this.nFound = 0;
      _bt.x = P.x;
      _bt.y = P.y + 1;
      _bt.z = P.z;
      try {
        world.intersectionsWithShape(_bt, _rot, this.ball, this.carFn, undefined, groups(G.ALL, G.PARKED));
      } catch {
        this.nFound = 0;
      }
      for (let i = 0; i < this.nFound && this.carN < this.carCap; i++) {
        const ch = this.found[i];
        let col = world.getCollider(ch);
        let body = col?.parent() ?? null;
        if (body && !body.isDynamic()) {
          try {
            ctx.features.traffic?.wake(ch);
          } catch {
            /* traffic */
          }
          col = world.getCollider(ch);
          body = col?.parent() ?? null;
        }
        if (!body || !body.isDynamic()) continue;
        let dup = false;
        for (let k = 0; k < this.carN; k++) if (this.carH[k] === body.handle) dup = true;
        if (dup) continue;
        const t = body.translation();
        const q = body.rotation();
        _v.set(t.x - P.x, t.y - P.y, t.z - P.z).applyQuaternion(_qi);
        _q.set(q.x, q.y, q.z, q.w).premultiply(_qi);
        try {
          body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
        } catch {
          continue;
        }
        const o = this.carN * 7;
        this.carL[o] = _v.x;
        this.carL[o + 1] = _v.y;
        this.carL[o + 2] = _v.z;
        this.carL[o + 3] = _q.x;
        this.carL[o + 4] = _q.y;
        this.carL[o + 5] = _q.z;
        this.carL[o + 6] = _q.w;
        this.carH[this.carN++] = body.handle;
      }
    }
    // ── people ──
    const chars = ctx.characters;
    if (!chars) return;
    const npcs = ctx.npcs as unknown as NpcPeople;
    let n = 0;
    try {
      n = npcs.peopleNear?.(P.x, P.z, r * 0.9, Math.min(this.refs.length, this.pCap), this.refs) ?? 0;
    } catch {
      n = 0;
    }
    for (let i = 0; i < n && this.pN < this.pCap; i++) {
      const ref = this.refs[i];
      if (!npcs.personFeet || npcs.personFeet(ref, _p) < 0) continue;
      const yaw = npcs.personYaw?.(ref) ?? 0;
      npcs.personRemove?.(ref);
      this.addPerson(_p.x - P.x, _p.z - P.z, yaw, (ref * 7919) | 0, topAt, r);
    }
    // a lively slab: a few bystanders were standing on it too
    const extra = Math.max(0, Math.min(6, Math.round(r / 12)) - this.pN);
    for (let i = 0; i < extra && this.pN < this.pCap; i++) {
      const a = Math.random() * Math.PI * 2, d = r * (0.25 + 0.6 * Math.random());
      this.addPerson(Math.sin(a) * d, Math.cos(a) * d, Math.random() * 6.28, (Math.random() * 1e9) | 0, topAt, r);
    }
  }

  private addPerson(lx: number, lz: number, yaw: number, seed: number, topAt: (lx: number, lz: number) => number, r: number): void {
    const chars = this.ctx.characters;
    if (!chars) return;
    const rim = len2(lx, lz) / r;
    const kind = Math.random() < 0.1 ? P_FILM : rim > 0.75 ? P_FLAIL : P_COWER;
    let h: CharacterHandle;
    try {
      h = chars.create({ look: 'random', seed, clip: kind === P_FILM ? 'phoneFilm' : kind === P_FLAIL ? 'flail' : 'cower', rubberneck: false });
    } catch {
      return;
    }
    const i = this.pN++;
    this.ppl[i] = h;
    this.pL[i * 4] = lx;
    this.pL[i * 4 + 1] = topAt(lx, lz);
    this.pL[i * 4 + 2] = lz;
    this.pL[i * 4 + 3] = yaw;
    this.pS[i] = kind;
  }

  /**
   * Fixed step: cars follow the slab (kinematic targets), slips. P / Q = the slab pose after this step, v / w = its
   * linear / angular velocity. `slip` false = no slipping (the lift).
   */
  carry(P: THREE.Vector3, Q: THREE.Quaternion, v: THREE.Vector3, w: THREE.Vector3, dt: number, slip: boolean): void {
    const world = this.ctx.physics.world;
    // tilt + spin → slip rates
    _v.copy(UP).applyQuaternion(Q);
    const tilt = Math.acos(Math.max(-1, Math.min(1, _v.y)));
    const tiltRate = slip ? GB.slipK * Math.max(0, tilt - GB.slipTilt) : 0;
    const w2 = w.lengthSq();
    for (let i = 0; i < this.carN; i++) {
      const body = world?.getRigidBody(this.carH[i]) ?? null;
      if (!body) {
        this.dropCar(i--);
        continue;
      }
      const o = i * 7;
      _p.set(this.carL[o], this.carL[o + 1], this.carL[o + 2]).applyQuaternion(Q).add(P);
      if (slip) {
        const d = len2(this.carL[o], this.carL[o + 2]);
        const rate = tiltRate + Math.max(0, (w2 * d - 7) / 9);
        if (rate > 0 && Math.random() < 1 - Math.exp(-rate * dt)) {
          this.releaseCar(i--, P, v, w, 0);
          this.stats.slipped++;
          continue;
        }
      }
      _q.set(this.carL[o + 3], this.carL[o + 4], this.carL[o + 5], this.carL[o + 6]).premultiply(Q);
      _t.x = _p.x;
      _t.y = _p.y;
      _t.z = _p.z;
      _r.x = _q.x;
      _r.y = _q.y;
      _r.z = _q.z;
      _r.w = _q.w;
      try {
        body.setNextKinematicTranslation(_t);
        body.setNextKinematicRotation(_r);
      } catch {
        /* removed */
      }
    }
    if (!slip) return;
    for (let i = 0; i < this.pN; i++) {
      const s = this.pS[i];
      if (s === P_GONE) continue;
      const o = i * 4;
      const d = len2(this.pL[o], this.pL[o + 2]);
      const rate = tiltRate * 1.4 + Math.max(0, (w2 * d - 5) / 7);
      if (rate > 0 && Math.random() < 1 - Math.exp(-rate * dt)) {
        this.launchPerson(i, P, Q, v, w, 1.5, 0);
        this.stats.slipped++;
      }
    }
  }

  /** The lift: people clinging at the rim lose their grip one by one (screaming). rate = per person per second. */
  rimDrop(dt: number, P: THREE.Vector3, Q: THREE.Quaternion, v: THREE.Vector3, w: THREE.Vector3, rate: number, rimAt: (lx: number, lz: number) => number): number {
    let n = 0;
    for (let i = 0; i < this.pN; i++) {
      if (this.pS[i] !== P_FLAIL) continue;
      const o = i * 4;
      const lx = this.pL[o], lz = this.pL[o + 2];
      if (len2(lx, lz) < rimAt(lx, lz) * 0.78) continue;
      if (Math.random() < 1 - Math.exp(-rate * dt)) {
        this.launchPerson(i, P, Q, v, w, 1.2, 0.5);
        this.stats.slipped++;
        n++;
      }
    }
    return n;
  }

  /** Surfing: people run for the rim (radially), then jump off waving. rimAt(lx, lz) = the rim radius there. */
  flee(dt: number, P: THREE.Vector3, Q: THREE.Quaternion, v: THREE.Vector3, w: THREE.Vector3, rimAt: (lx: number, lz: number) => number, topAt: (lx: number, lz: number) => number): void {
    for (let i = 0; i < this.pN; i++) {
      const s = this.pS[i];
      if (s === P_GONE) continue;
      const o = i * 4;
      const lx = this.pL[o], lz = this.pL[o + 2];
      const d = len2(lx, lz);
      const rim = rimAt(lx, lz);
      if (s !== P_RUN) {
        // a staggered start: everyone panics within ~2 s
        if (Math.random() < dt * 0.8) {
          this.pS[i] = P_RUN;
          this.ppl[i]?.play('run', 0.2, 1.15);
          this.pL[o + 3] = d > 0.1 ? Math.atan2(lx, lz) : Math.random() * 6.28;
        }
        continue;
      }
      if (d >= rim * 0.95) {
        this.launchPerson(i, P, Q, v, w, 4, 3);
        this.stats.jumped++;
        continue;
      }
      const ux = d > 0.1 ? lx / d : Math.sin(this.pL[o + 3]), uz = d > 0.1 ? lz / d : Math.cos(this.pL[o + 3]);
      const nx = lx + ux * GB.fleeSpeed * dt, nz = lz + uz * GB.fleeSpeed * dt;
      this.pL[o] = nx;
      this.pL[o + 2] = nz;
      this.pL[o + 1] = topAt(nx, nz);
    }
  }

  /** Per frame: pose the people with the slab's RENDER frame (P, Q). */
  render(P: THREE.Vector3, Q: THREE.Quaternion): void {
    for (let i = 0; i < this.pN; i++) {
      const h = this.ppl[i];
      if (!h || this.pS[i] === P_GONE) continue;
      const o = i * 4;
      _ml.compose(_v.set(this.pL[o], this.pL[o + 1], this.pL[o + 2]), _q.setFromAxisAngle(UP, this.pL[o + 3]), _s1);
      _m.compose(P, Q, _s1).multiply(_ml);
      h.setMatrix(_m);
    }
  }

  /** Every rider leaves with the slab's motion + an outward kick (m/s) and an upward one: impacts, shatters. */
  releaseAll(P: THREE.Vector3, Q: THREE.Quaternion, v: THREE.Vector3, w: THREE.Vector3, outward: number, up: number): void {
    while (this.carN > 0) this.releaseCar(this.carN - 1, P, v, w, outward);
    for (let i = 0; i < this.pN; i++) if (this.pS[i] !== P_GONE) this.launchPerson(i, P, Q, v, w, outward, up);
    this.pN = 0;
  }

  /** Slam / drop: cars become dynamic again where they are (at rest); people stay on the plateau (handles kept). */
  settle(): CharacterHandle[] {
    const world = this.ctx.physics.world;
    while (this.carN > 0) {
      const i = this.carN - 1;
      const body = world?.getRigidBody(this.carH[i]) ?? null;
      if (body) {
        try {
          body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
          body.setLinvel({ x: 0, y: 0, z: 0 }, true);
          body.setAngvel({ x: 0, y: 0, z: 0 }, true);
        } catch {
          /* gone */
        }
      }
      this.carN--;
    }
    const keep: CharacterHandle[] = [];
    for (let i = 0; i < this.pN; i++) {
      const h = this.ppl[i];
      if (!h || this.pS[i] === P_GONE) continue;
      // they look around, some film the hero, the rest cower
      h.play(this.pS[i] === P_FILM ? 'phoneFilm' : Math.random() < 0.5 ? 'lookAround' : 'cower', 0.4);
      keep.push(h);
      this.ppl[i] = null;
    }
    this.pN = 0;
    return keep;
  }

  private dropCar(i: number): void {
    const last = this.carN - 1;
    if (i !== last) {
      this.carH[i] = this.carH[last];
      for (let k = 0; k < 7; k++) this.carL[i * 7 + k] = this.carL[last * 7 + k];
    }
    this.carN--;
  }

  private releaseCar(i: number, P: THREE.Vector3, v: THREE.Vector3, w: THREE.Vector3, outward: number): void {
    const world = this.ctx.physics.world;
    const body = world?.getRigidBody(this.carH[i]) ?? null;
    if (body) {
      try {
        const t = body.translation();
        _p.set(t.x - P.x, t.y - P.y, t.z - P.z);
        _w.copy(w).cross(_p).add(v);
        const d = len2(_p.x, _p.z);
        if (outward > 0 && d > 0.1) {
          _w.x += (_p.x / d) * outward;
          _w.z += (_p.z / d) * outward;
          _w.y += outward * 0.4;
        }
        body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
        body.setLinvel({ x: _w.x, y: _w.y, z: _w.z }, true);
        body.setAngvel({ x: (Math.random() - 0.5) * 2, y: (Math.random() - 0.5) * 2, z: (Math.random() - 0.5) * 2 }, true);
      } catch {
        /* gone */
      }
    }
    this.dropCar(i);
  }

  private launchPerson(i: number, P: THREE.Vector3, Q: THREE.Quaternion, v: THREE.Vector3, w: THREE.Vector3, outward: number, up: number): void {
    const h = this.ppl[i];
    this.pS[i] = P_GONE;
    this.ppl[i] = null;
    if (!h) return;
    const o = i * 4;
    _ml.compose(_v.set(this.pL[o], this.pL[o + 1], this.pL[o + 2]), _q.setFromAxisAngle(UP, this.pL[o + 3]), _s1);
    _m.compose(P, Q, _s1).multiply(_ml);
    _p.setFromMatrixPosition(_m).sub(P);
    _w.copy(w).cross(_p).add(v);
    const d = len2(_p.x, _p.z);
    if (d > 0.1) {
      _w.x += (_p.x / d) * outward;
      _w.z += (_p.z / d) * outward;
    }
    _w.y += up;
    try {
      this.ctx.ragdolls?.launch({
        look: h.appearance,
        from: { matrix: _m, clip: 'flail' },
        velocity: _w,
        spin: _sp.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(6),
        conscious: true,
        source: 'hero',
      });
    } catch {
      /* ragdolls off */
    }
    h.dispose();
  }

  /** Drop everything (riders released where they are, no velocity unless `fling`). */
  clear(fling: boolean): void {
    const world = this.ctx.physics.world;
    while (this.carN > 0) {
      const body = world?.getRigidBody(this.carH[this.carN - 1]) ?? null;
      try {
        body?.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      } catch {
        /* gone */
      }
      this.carN--;
    }
    for (let i = 0; i < this.pN; i++) {
      const h = this.ppl[i];
      this.ppl[i] = null;
      if (h) h.dispose();
    }
    this.pN = 0;
    void fling;
  }
}
