import * as THREE from 'three';
import { RAPIER, G, groups } from '../../core/Physics';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { CLING } from './config';

/**
 * T6-N11 · The grip model, shared by the player's vehicle, convoy followers and Become machines. One Clinger per
 * gripping body. Each fixed step (before the vehicle steps): read the raycast wheels' contacts (previous update),
 * replace world gravity by a stick acceleration along −n (n = the smoothed contact normal), take new faces with a
 * "virtual quarter pipe": a concave face ahead (forward probe) or a convex edge (front wheels off, wrap probe down and
 * back) starts an ARC: the body's velocity and orientation turn together about n × m at v / R until the car stands on
 * the new face. Coyote time, let go, wall flips. No allocations per step.
 */

export type SurfaceKind = 'floor' | 'wall' | 'ceiling';

const UP = new THREE.Vector3(0, 1, 0);
const RAY_GROUPS = groups(G.ALL, G.WORLD | G.PARKED);
const _q = new THREE.Quaternion();
const _qa = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _m = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
let ray: RAPIER.Ray | null = null;

export interface ClingHost {
  body: RAPIER.RigidBody;
  controller: RAPIER.DynamicRayCastVehicleController | null;
}

export interface WheelContact {
  on: boolean;
  /** LOCAL contact point and normal (valid while on). */
  p: THREE.Vector3;
  n: THREE.Vector3;
  /** Collider handle under the wheel (−1 none), refreshed every few steps. */
  col: number;
}

export class Clinger {
  /** Clingtread switched on for this body. */
  on = false;
  /** Stick acceleration applied (gravity replaced). */
  gripping = false;
  /** Smoothed surface normal (unit, world): the stick pulls along −n. */
  readonly n = new THREE.Vector3(0, 1, 0);
  readonly pos = new THREE.Vector3();
  /** Centre of mass (world): the arcs and probes are measured from it (the body origin sits on the ground). */
  readonly com = new THREE.Vector3();
  private readonly localCom = new THREE.Vector3();
  private comT = 0;
  readonly quat = new THREE.Quaternion();
  readonly fwd = new THREE.Vector3(0, 0, 1);
  readonly vel = new THREE.Vector3();
  readonly wheels: WheelContact[] = [];
  contacts = 0;
  vF = 0;
  /** Seconds since any wheel touched (while gripping). */
  noContact = 0;
  /** Grip blocked (let go) for this long. */
  block = 0;
  /** Stick multiplier (god menu "Grip strength", `cling grip`). */
  grip = 1;
  /** Surface kind of n. */
  surface: SurfaceKind = 'floor';
  /** Arc (taking a new face). */
  arcLeft = 0;
  arcKind: 'climb' | 'wrap' | null = null;
  private arcRate = 0;
  private readonly arcAxis = new THREE.Vector3();
  private readonly arcTarget = new THREE.Vector3();
  private cool = 0;
  /** Wall flip (hop off and back): seconds left, roll left (rad), roll direction. */
  flipT = 0;
  private flipLeft = 0;
  private gsZero = false;
  private body: RAPIER.RigidBody | null = null;
  private halfLen = 2.2;
  private frontZ = 1.3;
  private rearZ = -1.3;
  private nW = 0;
  private front = 0;
  private rear = 0;
  private colT = 0;
  /** Set by the owner: a new face was taken / grip started (kind). */
  onGrip: ((kind: SurfaceKind, arc: boolean) => void) | null = null;

  constructor(private ctx: GameContext) {}

  get steepDeg(): number {
    return (Math.acos(THREE.MathUtils.clamp(this.n.y, -1, 1)) * 180) / Math.PI;
  }

  /** The body this clinger drives changed (spawn / Become): measure it, drop any arc. */
  attach(h: ClingHost | null): void {
    const b = h?.body ?? null;
    if (b === this.body) return;
    if (this.body && this.gsZero) this.restoreGravity();
    this.body = b;
    this.arcLeft = 0;
    this.arcKind = null;
    this.flipT = 0;
    this.gripping = false;
    this.gsZero = false;
    this.n.copy(UP);
    if (!b) return;
    let hl = 0;
    try {
      for (let i = 0; i < b.numColliders(); i++) {
        const c = b.collider(i);
        const he = c.halfExtents?.();
        if (!he) continue;
        const t = c.translation();
        const bt = b.translation();
        // body-space centre ≈ (collider − body) rotated back; extent along +Z of the car box
        _v.set(t.x - bt.x, t.y - bt.y, t.z - bt.z);
        const r = b.rotation();
        _qa.set(r.x, r.y, r.z, r.w).invert();
        _v.applyQuaternion(_qa);
        hl = Math.max(hl, Math.abs(_v.z) + he.z);
      }
    } catch {
      hl = 0;
    }
    this.halfLen = hl > 0.5 ? hl : 2.2;
    try {
      const lc = b.localCom();
      this.localCom.set(lc.x, lc.y, lc.z);
    } catch {
      this.localCom.set(0, 0.5, 0);
    }
    const c = h?.controller;
    this.frontZ = this.halfLen * 0.6;
    this.rearZ = -this.halfLen * 0.6;
    if (c) {
      let fz = -Infinity, rz = Infinity;
      for (let i = 0; i < c.numWheels(); i++) {
        const p = c.wheelChassisConnectionPointCs(i, _rv);
        if (!p) continue;
        fz = Math.max(fz, p.z);
        rz = Math.min(rz, p.z);
      }
      if (fz > rz) {
        this.frontZ = fz;
        this.rearZ = rz;
      }
    }
  }

  private restoreGravity(): void {
    const b = this.body;
    this.gsZero = false;
    if (!b) return;
    try {
      if (this.ctx.physics.world.bodies.contains(b.handle)) b.setGravityScale(1, true);
    } catch {
      /* body gone */
    }
  }

  /** Normal gravity again (let go, no contact, off). */
  release(block = 0): void {
    this.gripping = false;
    this.arcLeft = 0;
    this.arcKind = null;
    this.flipT = 0;
    this.noContact = 0;
    this.block = Math.max(this.block, block);
    if (this.gsZero) this.restoreGravity();
  }

  /** Read pose + wheel contacts (call before step). */
  private sense(h: ClingHost): void {
    const b = h.body;
    const t = b.translation(_rv);
    this.pos.set(t.x, t.y, t.z);
    const r = b.rotation(_rq);
    this.quat.set(r.x, r.y, r.z, r.w);
    this.fwd.set(0, 0, 1).applyQuaternion(this.quat);
    if ((this.comT = (this.comT + 1) % 60) === 0) {
      const lc = b.localCom(); // mass props change after spawn (PlayerVehicle sets them on its first step)
      this.localCom.set(lc.x, lc.y, lc.z);
    }
    this.com.copy(this.localCom).applyQuaternion(this.quat).add(this.pos);
    const lv = b.linvel(_rv);
    this.vel.set(lv.x, lv.y, lv.z);
    this.vF = this.vel.dot(this.fwd);
    const c = h.controller;
    const nW = c ? c.numWheels() : 0;
    this.nW = nW;
    while (this.wheels.length < nW) this.wheels.push({ on: false, p: new THREE.Vector3(), n: new THREE.Vector3(0, 1, 0), col: -1 });
    this.contacts = 0;
    this.front = 0;
    this.rear = 0;
    const refreshCol = (this.colT = (this.colT + 1) % 6) === 0;
    for (let i = 0; i < nW; i++) {
      const w = this.wheels[i];
      w.on = !!c && c.wheelIsInContact(i);
      if (!w.on) continue;
      const n = c!.wheelContactNormal(i, _rv);
      if (n) w.n.set(n.x, n.y, n.z);
      const p = c!.wheelContactPoint(i, _rv);
      if (p) w.p.set(p.x, p.y, p.z);
      if (refreshCol) {
        const g = c!.wheelGroundObject(i);
        w.col = g ? g.handle : -1;
      }
      this.contacts++;
      const cp = c!.wheelChassisConnectionPointCs(i, _rv);
      if (cp && cp.z > 0) this.front++;
      else this.rear++;
    }
  }

  /** Ride height: body centre above the surface along n (m). */
  private rideH(): number {
    let s = 0, k = 0;
    for (let i = 0; i < this.nW; i++) {
      const w = this.wheels[i];
      if (!w.on) continue;
      s += _v.subVectors(this.com, w.p).dot(this.n);
      k++;
    }
    return k ? s / k : 0.6;
  }

  /** One fixed step. `wallTop` m/s (0 = no cap). Returns false when not gripping. */
  step(dt: number, h: ClingHost | null, wallTop: number): boolean {
    if (!h || !this.on) {
      if (this.gripping || this.gsZero) this.release();
      return false;
    }
    this.attach(h);
    const b = h.body;
    if (!this.ctx.physics.world.bodies.contains(b.handle)) return false;
    this.sense(h);
    if (this.cool > 0) this.cool -= dt;
    if (this.block > 0) this.block -= dt;
    // ── an arc in progress owns the body
    if (this.arcLeft > 0) {
      this.stepArc(dt, b);
      return true;
    }
    // ── contacts → normal
    if (this.contacts > 0 && this.block <= 0) {
      _m.set(0, 0, 0);
      for (let i = 0; i < this.nW; i++) if (this.wheels[i].on) _m.add(this.wheels[i].n);
      if (_m.lengthSq() > 1e-6) {
        _m.normalize();
        if (!this.gripping) {
          this.gripping = true;
          this.n.copy(_m);
          this.surface = kindOf(this.n);
          this.onGrip?.(this.surface, false);
        } else {
          const k = 1 - Math.exp(-dt / Math.max(0.01, CLING.normalEase));
          this.n.lerp(_m, k).normalize();
        }
      }
      this.noContact = 0;
    } else if (this.gripping) {
      this.noContact += dt;
      if (this.flipT <= 0 && this.noContact > CLING.coyote) {
        this.release();
        return false;
      }
    }
    if (!this.gripping) {
      if (this.gsZero) this.restoreGravity();
      return false;
    }
    const prev = this.surface;
    this.surface = kindOf(this.n);
    if (prev !== this.surface) this.onGrip?.(this.surface, false);
    // ── stick (gravity replaced)
    if (!this.gsZero) {
      b.setGravityScale(0, true);
      this.gsZero = true;
    }
    const g = Math.abs(CONFIG.physics.gravity);
    const steep = THREE.MathUtils.clamp((0.94 - this.n.y) / 0.3, 0, 1);
    const stick = THREE.MathUtils.lerp(1, CLING.stick * this.grip, steep);
    const m = b.mass();
    const k = -g * stick * m * dt;
    _imp.x = this.n.x * k;
    _imp.y = this.n.y * k;
    _imp.z = this.n.z * k;
    b.applyImpulse(_imp, true);
    // ── wall speed cap
    if (wallTop > 0 && steep > 0.5) {
      const sp = this.vel.length();
      if (sp > wallTop) {
        const cut = Math.min(sp - wallTop, 8 * dt * 9.81) * m;
        _imp.x = (-this.vel.x / sp) * cut;
        _imp.y = (-this.vel.y / sp) * cut;
        _imp.z = (-this.vel.z / sp) * cut;
        b.applyImpulse(_imp, true);
      }
    }
    // ── wall flip in progress: keep the roll going
    if (this.flipT > 0) {
      this.stepFlip(dt, b);
      return true;
    }
    if (this.cool > 0) return true;
    // ── concave face ahead: climb
    if (this.contacts >= 2 && this.vF > CLING.climbMinSpeed && this.probeClimb(b)) return true;
    // ── convex edge: wrap
    if (this.front === 0 && this.rear >= 1 && this.vF > 2 && this.vF < CLING.flyOffSpeed) this.probeWrap(b);
    return true;
  }

  private cast(o: THREE.Vector3, d: THREE.Vector3, len: number, b: RAPIER.RigidBody): RAPIER.RayColliderIntersection | null {
    if (!ray) ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    ray.origin.x = o.x;
    ray.origin.y = o.y;
    ray.origin.z = o.z;
    ray.dir.x = d.x;
    ray.dir.y = d.y;
    ray.dir.z = d.z;
    try {
      return this.ctx.physics.world.castRayAndGetNormal(ray, len, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, RAY_GROUPS, undefined, b);
    } catch {
      return null;
    }
  }

  /** Water / lava never grip. */
  private slippery(hit: RAPIER.RayColliderIntersection): boolean {
    const tag = this.ctx.physics.tagOf(hit.collider.handle);
    return !!tag && (tag.kind === 'water' || tag.material === 'water');
  }

  private probeClimb(b: RAPIER.RigidBody): boolean {
    const wb = Math.max(1, this.frontZ - this.rearZ);
    const len = CLING.probeWheelbase * wb + this.vF * CLING.probeLead;
    _o.copy(this.com).addScaledVector(this.fwd, this.halfLen - 0.25);
    const hit = this.cast(_o, this.fwd, len, b);
    if (!hit) return false;
    const nn = hit.normal;
    _m.set(nn.x, nn.y, nn.z);
    const cosA = _m.dot(this.n);
    if (cosA > Math.cos((CLING.climbAngle * Math.PI) / 180) || _m.dot(this.fwd) > -0.25) return false;
    if (this.slippery(hit)) return false;
    const theta = Math.acos(THREE.MathUtils.clamp(cosA, -1, 1));
    // hit point → distance of the body centre to the new plane; arc radius that ends at the ride height
    _w.copy(_o).addScaledVector(this.fwd, hit.timeOfImpact);
    const d0 = _v.subVectors(this.com, _w).dot(_m);
    const h = this.rideH();
    const R = (d0 - h) / Math.max(0.05, 1 - Math.cos(theta));
    const want = Math.max(CLING.climbMinRadius, (this.vF * CLING.climbTime) / theta);
    if (R > want) return false;
    // a face, not a kerb or a car's flank: the same face is still there 1.2 m further up
    _d.copy(_o).addScaledVector(this.n, CLING.faceMin);
    const hit2 = this.cast(_d, this.fwd, len + 1.5, b);
    if (!hit2 || hit2.normal.x * _m.x + hit2.normal.y * _m.y + hit2.normal.z * _m.z < 0.85) return false;
    this.startArc('climb', _m, theta, this.vF / Math.max(CLING.climbMinRadius * 0.6, R));
    return true;
  }

  private probeWrap(b: RAPIER.RigidBody): void {
    const s = Math.sin(Math.PI / 3), c = Math.cos(Math.PI / 3);
    _o.copy(this.com).addScaledVector(this.fwd, this.frontZ);
    _d.copy(this.n).multiplyScalar(-c).addScaledVector(this.fwd, -s).normalize();
    const h = this.rideH();
    const hit = this.cast(_o, _d, CLING.wrapProbe + h, b);
    if (!hit) return;
    const nn = hit.normal;
    _m.set(nn.x, nn.y, nn.z);
    const cosA = _m.dot(this.n);
    if (cosA > Math.cos((CLING.climbAngle * Math.PI) / 180) || _m.dot(this.fwd) < 0.1) return;
    // a real edge: the face goes on below the surface (a kerb drop does not)
    _w.copy(_o).addScaledVector(_d, hit.timeOfImpact);
    if (_v.subVectors(this.com, _w).dot(this.n) - h < CLING.wrapDepth) return;
    if (this.slippery(hit)) return;
    const theta = Math.acos(THREE.MathUtils.clamp(cosA, -1, 1));
    const R = Math.max(h + CLING.wrapMinRadius, (this.vF * CLING.wrapTime) / theta);
    this.startArc('wrap', _m, theta, this.vF / R);
  }

  private startArc(kind: 'climb' | 'wrap', target: THREE.Vector3, theta: number, rate: number): void {
    this.arcAxis.crossVectors(this.n, target);
    if (this.arcAxis.lengthSq() < 1e-6) return;
    this.arcAxis.normalize();
    this.arcTarget.copy(target);
    this.arcLeft = theta;
    this.arcRate = Math.max(0.5, rate);
    this.arcKind = kind;
  }

  private stepArc(dt: number, b: RAPIER.RigidBody): void {
    if (!this.gsZero) {
      b.setGravityScale(0, true);
      this.gsZero = true;
    }
    const th = Math.min(this.arcLeft, this.arcRate * dt);
    _q.setFromAxisAngle(this.arcAxis, th);
    this.vel.applyQuaternion(_q);
    _rv.x = this.vel.x;
    _rv.y = this.vel.y;
    _rv.z = this.vel.z;
    b.setLinvel(_rv, true);
    const rate = th / Math.max(1e-4, dt);
    _rv.x = this.arcAxis.x * rate;
    _rv.y = this.arcAxis.y * rate;
    _rv.z = this.arcAxis.z * rate;
    b.setAngvel(_rv, true);
    this.n.applyQuaternion(_q).normalize();
    this.arcLeft -= th;
    this.noContact = 0;
    if (this.arcLeft <= 1e-4) {
      this.arcLeft = 0;
      this.n.copy(this.arcTarget);
      _rv.x = _rv.y = _rv.z = 0;
      b.setAngvel(_rv, true);
      this.cool = 0.3;
      this.surface = kindOf(this.n);
      this.onGrip?.(this.surface, true);
      this.arcKind = null;
    }
  }

  /** Wall flip: hop `CLING.flipHop` m off the surface, one full roll (dir ±1), land back on it. False = not on a wall. */
  flip(dir: number): boolean {
    const b = this.body;
    if (!b || !this.gripping || this.arcLeft > 0 || this.flipT > 0 || this.steepDeg < CLING.climbAngle) return false;
    const g = Math.abs(CONFIG.physics.gravity) * CLING.stick * this.grip;
    const v = Math.sqrt(2 * g * CLING.flipHop);
    this.flipT = (2 * v) / g;
    this.flipLeft = Math.PI * 2 * Math.sign(dir || 1);
    const lv = b.linvel(_rv);
    _rv.x = lv.x + this.n.x * v;
    _rv.y = lv.y + this.n.y * v;
    _rv.z = lv.z + this.n.z * v;
    b.setLinvel(_rv, true);
    this.block = 0;
    return true;
  }

  private stepFlip(dt: number, b: RAPIER.RigidBody): void {
    this.flipT -= dt;
    const a = b.angvel(_rv);
    _w.set(a.x, a.y, a.z);
    const along = _w.dot(this.fwd);
    // remaining roll over the remaining hop time (self-correcting against the air assists)
    this.flipLeft -= along * dt;
    const want = this.flipT > 0.05 ? this.flipLeft / this.flipT : 0;
    _w.addScaledVector(this.fwd, want - along);
    _rv.x = _w.x;
    _rv.y = _w.y;
    _rv.z = _w.z;
    b.setAngvel(_rv, true);
    if (this.flipT <= 0) this.flipT = 0;
  }
}

export function kindOf(n: THREE.Vector3): SurfaceKind {
  return n.y > 0.82 ? 'floor' : n.y < -0.5 ? 'ceiling' : 'wall';
}
