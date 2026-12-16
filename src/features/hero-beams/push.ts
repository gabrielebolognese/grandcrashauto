import * as THREE from 'three';
import RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { len3 } from '../../npc/nogc';

const UP = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion();
const _d = new THREE.Vector3();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _cp = { x: 0, y: 0, z: 0 };
const _bt = { x: 0, y: 0, z: 0 };
const _bv = { x: 0, y: 0, z: 0 };
const _bw = { x: 0, y: 0, z: 0 };

/**
 * H02 · physics pushes for ki blasts, the Nova Beam and the ground pound (allocation-free: one ball / one capsule shape
 * reused, callbacks bound once). Radial = outward + up + a roll about the horizontal axis across the push (cars flip
 * like pancakes); along = the beam's direction + up. Kinematic traffic close by wakes up first (R04 `traffic.wake`).
 * Bodies are deduped per query (a car has several colliders); `max` bodies per query.
 */
export class BodyPush {
  private ball: RAPIER_T.Ball | null = null;
  private cap: RAPIER_T.Capsule | null = null;
  private mode = 0;
  private cx = 0;
  private cy = 0;
  private cz = 0;
  private r = 1;
  private dx = 0;
  private dy = 0;
  private dz = 1;
  private len = 0;
  private dv = 0;
  private up = 0;
  private spin = 0;
  private cap2 = 40;
  private max = 24;
  private n = 0;
  /** Cars thrown by the last query (≥ 3 = the acceptance's "cars airborne"). */
  cars = 0;
  private readonly seen = new Float64Array(64); // T1 hook (HEALTH-257): body handles are bit-cast f64s (Int32Array = 0)
  private readonly filter = groups(G.ALL, G.PARKED | G.PROP | G.DEBRIS);

  private readonly fn = (col: RAPIER_T.Collider): boolean => {
    if (this.n >= this.max) return false;
    const ctx = this.ctx;
    const tag = ctx.physics.tagOf(col.handle);
    let body = col.parent();
    if (!body) return true;
    if (!body.isDynamic()) {
      // kinematic traffic becomes physical first (only cars: static props stay)
      if (tag?.kind !== 'parkedCar' || !ctx.features.traffic?.wake(col.handle)) return true;
      body = col.parent();
      if (!body || !body.isDynamic()) return true;
    }
    const h = body.handle;
    for (let i = 0; i < this.n; i++) if (this.seen[i] === h) return true;
    const p = body.translation(_bt);
    const car = tag?.kind === 'parkedCar';
    const m = body.mass();
    let fall: number;
    let ix: number, iy: number, iz: number;
    if (this.mode === 0) {
      const ex = p.x - this.cx, ey = p.y - this.cy, ez = p.z - this.cz;
      const d = len3(ex, ey, ez) || 0.001;
      fall = Math.max(0, 1 - d / this.r);
      if (fall <= 0) return true;
      const hl = Math.sqrt(ex * ex + ez * ez) || 0.001;
      const ox = ex / hl, oz = ez / hl;
      const dv = this.dv * (0.35 + 0.65 * fall);
      ix = ox * dv;
      iz = oz * dv;
      iy = this.up * (0.7 + 0.3 * fall) + Math.max(0, ey / d) * dv * 0.3;
      body.wakeUp();
      body.applyImpulse({ x: ix * m, y: iy * m, z: iz * m }, true);
      // flip: roll about the horizontal axis across the push
      const w = body.angvel(_bw);
      const s = this.spin * (0.4 + 0.6 * fall) * (car ? 1 : 0.5);
      body.setAngvel({ x: w.x + oz * s, y: w.y + (Math.random() - 0.5) * 1.5, z: w.z - ox * s }, true);
    } else {
      // along the beam: only what the capsule really holds (distance to the segment), no runaway speeds
      const t = Math.max(0, Math.min(this.len, (p.x - this.cx) * this.dx + (p.y - this.cy) * this.dy + (p.z - this.cz) * this.dz));
      const fx = this.cx + this.dx * t - p.x, fy = this.cy + this.dy * t - p.y, fz = this.cz + this.dz * t - p.z;
      const d = len3(fx, fy, fz);
      fall = Math.max(0, 1 - d / (this.r * 1.6));
      if (fall <= 0) return true;
      const v = body.linvel(_bv);
      const along = v.x * this.dx + v.y * this.dy + v.z * this.dz;
      if (along > this.cap2) return true;
      const dv = this.dv * (0.5 + 0.5 * fall);
      ix = this.dx * dv;
      iy = this.dy * dv + (v.y < this.up * 2 ? this.up * fall : 0);
      iz = this.dz * dv;
      body.wakeUp();
      body.applyImpulse({ x: ix * m, y: iy * m, z: iz * m }, true);
      const w = body.angvel(_bw);
      const s = this.spin * fall * (car ? 1 : 0.5);
      body.setAngvel({ x: w.x + this.dz * s, y: w.y + (Math.random() - 0.5) * 2, z: w.z - this.dx * s }, true);
    }
    this.seen[this.n++] = h;
    if (car) this.cars++;
    return true;
  };

  constructor(private ctx: GameContext) {}

  /** Outward from `c` within r: Δv `dv` (m/s, falling off), `up` m/s, roll `spin` rad/s. Returns bodies pushed. */
  radial(c: THREE.Vector3, r: number, dv: number, up: number, spin: number, max = 24): number {
    const world = this.ctx.physics.world;
    if (!world || !(r > 0)) return 0;
    if (!this.ball) this.ball = new RAPIER.Ball(r);
    else this.ball.radius = r;
    this.mode = 0;
    this.cx = c.x;
    this.cy = c.y;
    this.cz = c.z;
    this.r = r;
    this.dv = dv;
    this.up = up;
    this.spin = spin;
    this.max = Math.min(64, max);
    this.n = 0;
    this.cars = 0;
    _cp.x = c.x;
    _cp.y = c.y;
    _cp.z = c.z;
    _rot.x = _rot.y = _rot.z = 0;
    _rot.w = 1;
    try {
      world.intersectionsWithShape(_cp, _rot, this.ball, this.fn, undefined, this.filter);
    } catch (err) {
      reportError('[heroBeams] radial push failed', err);
    }
    return this.n;
  }

  /**
   * Along a LOCAL segment s + d·t (d unit, t ∈ [0, len]) within r: Δv `dv` along d + `up` m/s (bodies already faster
   * than `cap` along it are skipped). Returns bodies pushed.
   */
  along(s: THREE.Vector3, d: THREE.Vector3, len: number, r: number, dv: number, up: number, spin: number, cap = 40, max = 30): number {
    const world = this.ctx.physics.world;
    if (!world || !(r > 0) || !(len > 0.5)) return 0;
    const half = len / 2;
    if (!this.cap) this.cap = new RAPIER.Capsule(half, r);
    else {
      this.cap.halfHeight = half;
      this.cap.radius = r;
    }
    this.mode = 1;
    this.cx = s.x;
    this.cy = s.y;
    this.cz = s.z;
    this.dx = d.x;
    this.dy = d.y;
    this.dz = d.z;
    this.len = len;
    this.r = r;
    this.dv = dv;
    this.up = up;
    this.spin = spin;
    this.cap2 = cap;
    this.max = Math.min(64, max);
    this.n = 0;
    this.cars = 0;
    _cp.x = s.x + d.x * half;
    _cp.y = s.y + d.y * half;
    _cp.z = s.z + d.z * half;
    _q.setFromUnitVectors(UP, _d.copy(d));
    _rot.x = _q.x;
    _rot.y = _q.y;
    _rot.z = _q.z;
    _rot.w = _q.w;
    try {
      world.intersectionsWithShape(_cp, _rot, this.cap, this.fn, undefined, this.filter);
    } catch (err) {
      reportError('[heroBeams] beam push failed', err);
    }
    return this.n;
  }
}
