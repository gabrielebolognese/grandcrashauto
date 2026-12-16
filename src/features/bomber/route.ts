import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { kinematicStep, type SkyPlane } from '../../missiles/AirTraffic';
import type { SkyCtrl } from '../../missiles/skyTraffic';

/**
 * P06 · ROUTE CONTROLLER for `skyTraffic.control` (reusable: P08 dogfights, Y11 formations). Flies a sky plane along
 * ABSOLUTE waypoints (x, z, alt = absolute y) with cross-track correction on each leg (it stays ON the line, not just
 * heading for the next point), turn ≤ `turnMax` rad/s, climb ≤ `climbMax` m/s, at `speed` m/s (changeable). Fires
 * `onWaypoint(i)` when it passes point i. After the last point it holds the last leg's heading. `bankExtra` = a
 * cosmetic bank added on top (a bank-away). No allocation per step.
 */
export class RouteCtrl {
  readonly px: number[] = [];
  readonly pz: number[] = [];
  readonly pa: number[] = [];
  /** Index of the point it flies toward (1..n−1; n = done: holds the last heading). */
  i = 1;
  speed: number;
  turnMax: number;
  climbMax: number;
  bankExtra = 0;
  /** Altitude offset on top of the waypoints' (the climb-out after a run). */
  altAdd = 0;
  onWaypoint: ((i: number) => void) | null = null;
  /** Along-leg distance where it is (m from point i−1), the cross-track error (m, + = right of the leg). */
  along = 0;
  cross = 0;
  /** ABSOLUTE position + LOCAL velocity of the last step (readers: run logic, cameras). */
  readonly abs = new THREE.Vector3();
  readonly fn: SkyCtrl;

  constructor(private ctx: GameContext, pts: { ax: number; az: number; alt: number }[], speed: number, turnMaxDeg = 3, climbMax = 8) {
    for (const p of pts) {
      this.px.push(p.ax);
      this.pz.push(p.az);
      this.pa.push(p.alt);
    }
    this.speed = speed;
    this.turnMax = (turnMaxDeg * Math.PI) / 180;
    this.climbMax = climbMax;
    this.fn = (p, b, dt) => this.step(p, b, dt);
  }

  get done(): boolean {
    return this.i >= this.px.length;
  }

  private step(p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    const off = this.ctx.origin.offset;
    const t = b.translation(_t);
    const ax = t.x + off.x, az = t.z + off.z;
    this.abs.set(ax, t.y, az);
    const n = this.px.length;
    // passed the point we fly toward (along its leg)?
    while (this.i < n) {
      const i = this.i;
      const lx = this.px[i] - this.px[i - 1], lz = this.pz[i] - this.pz[i - 1];
      const L = Math.sqrt(lx * lx + lz * lz) || 1;
      const al = ((ax - this.px[i - 1]) * lx + (az - this.pz[i - 1]) * lz) / L;
      if (al < L) break;
      this.i++;
      this.onWaypoint?.(i);
    }
    const i = Math.min(this.i, n - 1);
    const lx = this.px[i] - this.px[i - 1], lz = this.pz[i] - this.pz[i - 1];
    const L = Math.sqrt(lx * lx + lz * lz) || 1;
    const ux = lx / L, uz = lz / L;
    const rx = -uz, rz = ux; // right of the leg (compass right, looking along it from above: (−dz, dx))
    const relx = ax - this.px[i - 1], relz = az - this.pz[i - 1];
    this.along = relx * ux + relz * uz;
    this.cross = relx * rx + relz * rz;
    // wanted heading: the leg's, corrected back onto it (60° max intercept, gentle inside 500 m)
    const legYaw = Math.atan2(ux, uz);
    const corr = this.done ? 0 : THREE.MathUtils.clamp(-Math.atan(this.cross / 500), -1.05, 1.05);
    // yaw convention: forward = (sin yaw, cos yaw), right = (−cos yaw, sin yaw); a positive yaw step turns LEFT. Right
    // of the line (cross > 0) → steer left (want > legYaw)
    const want = legYaw - corr;
    let err = want - p.yaw;
    err = Math.atan2(Math.sin(err), Math.cos(err));
    const turn = THREE.MathUtils.clamp(err * 0.6, -this.turnMax, this.turnMax);
    // altitude: interpolated along the leg
    const f = THREE.MathUtils.clamp(this.along / L, 0, 1);
    const alt = this.pa[i - 1] + (this.pa[i] - this.pa[i - 1]) * f + this.altAdd;
    kinematicStep(p, b, turn, alt, this.speed, dt, this.climbMax, this.bankExtra);
  }
}

/**
 * Formation follower (escorts): holds a slot beside a leader sky plane (right / up / back offsets, m, in the leader's
 * level frame), matching its velocity and closing on the slot. Kinematic like the route controller.
 */
export class SlotFollower {
  readonly fn: SkyCtrl;
  constructor(private lead: () => SkyPlane | null, private right: number, private up: number, private back: number) {
    this.fn = (p, b, dt) => this.step(p, b, dt);
  }

  private step(p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    const L = this.lead();
    const t = b.translation(_t2);
    if (!L || L.gone || L.hit) {
      // the leader is gone: carry on straight, level
      kinematicStep(p, b, 0, t.y, p.speed, dt, 8, 0);
      return;
    }
    const fx = Math.sin(L.yaw), fz = Math.cos(L.yaw);
    // compass right of the leader: (−fz, fx) when looking along (fx, fz)… in this game's frame right = (−cos yaw, sin yaw)
    const rx = -Math.cos(L.yaw), rz = Math.sin(L.yaw);
    const sx = L.pos.x + rx * this.right - fx * this.back;
    const sz = L.pos.z + rz * this.right - fz * this.back;
    const sy = L.pos.y + this.up;
    // close on the slot in ~2 s on top of the leader's velocity
    _v.set(L.vel.x + (sx - t.x) * 0.5, L.vel.y + (sy - t.y) * 0.5, L.vel.z + (sz - t.z) * 0.5);
    if (_v.lengthSq() > 640000) _v.setLength(800);
    b.setLinvel(_v, true);
    const sp = _v.length() || 1;
    const yaw = Math.atan2(_v.x, _v.z);
    let dy = yaw - p.yaw;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    p.yaw = yaw;
    p.turn = dt > 0 ? dy / dt : 0;
    p.bank += (L.bank - p.bank) * Math.min(1, dt * 2);
    const pitch = Math.asin(THREE.MathUtils.clamp(_v.y / sp, -0.4, 0.4));
    _e.set(-pitch, yaw, p.bank);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    b.setAngvel(_z, true);
    p.vel.copy(_v);
    p.speed = sp;
  }
}

const _t: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _t2: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _z: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
