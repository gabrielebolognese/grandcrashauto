import * as THREE from 'three';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { HEAVY } from './config';
import type { MachineKind } from './types';

const DEG = Math.PI / 180;
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _up = new THREE.Vector3();
const _f = new THREE.Vector3();
const _l = new THREE.Vector3();
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };
const _rw = { x: 0, y: 0, z: 0 };
const _rn = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const approach = (v: number, t: number, d: number) => (v < t ? Math.min(t, v + d) : Math.max(t, v - d));

export interface DriveInput {
  /** −1..1 (W / S, left stick Y). */
  throttle: number;
  /** −1..1, + = turn right (D, left stick X). */
  steer: number;
  brake: boolean;
  boost: boolean;
}

/**
 * V04 · Skid-steer drive for tracked machines (and the tractor): the machine's V01 fleet body keeps its raycast wheels
 * for suspension only (side friction off while driven), and this servo plays the tracks. Each track runs at a commanded
 * surface speed (throttle ± steer, the skid-steer kinematics): the hull's forward speed and yaw rate are pulled toward
 * them with impulses capped by the traction of the wheels on the ground (grip × g × share of wheels in contact),
 * sideways slip is killed within the side grip. Result: pivot turns at standstill, no sliding sideways, the tracks hold
 * on slopes, a wall stops the hull but the tracks keep pushing (the dozer's push), blasts still shove it.
 */
export class TrackedRig {
  /** Commanded forward speed (m/s) and yaw rate (rad/s, + = left), ramped. */
  vCmd = 0;
  wCmd = 0;
  /** Forward speed, yaw rate, wheels on the ground (0..1) this step. */
  speed = 0;
  yawRate = 0;
  grounded = 0;
  /** The commanded push is blocked (pushing a wall / a heavy thing): 0..1 smoothed. */
  blocked = 0;
  /** Track surface speeds (left, right), wheel spin. */
  readonly tracks = new Float32Array(2);
  /** Top-speed factor (the plough's drag: 0.42 while it bites). */
  dragK = 1;
  /** Wheeled steering (the tractor): the yaw rate follows the speed (no pivot turns), the front wheels steer. */
  wheeled = false;
  private halfTrack: number;

  constructor(
    readonly kind: MachineKind,
    readonly fv: FleetVehicle,
  ) {
    const ax = fv.def.axles[0];
    this.halfTrack = (ax?.halfTrack ?? 1.2) * fv.scale;
  }

  /** Take over: side friction off (the servo grips sideways), road wheels spin per track. */
  /** T6-N11 Clingtread: the stick (g) pressing the tracks onto a wall / ceiling (0 = world gravity only). */
  clingG = 0;

  attach(): void {
    const c = this.fv.controller;
    if (c) for (let i = 0; i < c.numWheels(); i++) c.setWheelSideFrictionStiffness(i, 0);
    this.fv.trackSpeed = this.tracks;
    this.vCmd = this.wCmd = 0;
  }

  /** Parked again: the def's side grip back. */
  detach(): void {
    const c = this.fv.controller;
    const h = this.fv.def.handling;
    if (c) for (let i = 0; i < c.numWheels(); i++) c.setWheelSideFrictionStiffness(i, i < 2 ? h.sideF : h.sideR);
    this.fv.trackSpeed = null;
    this.tracks.fill(0);
  }

  step(dt: number, inp: DriveInput): void {
    const fv = this.fv;
    const b = fv.body, c = fv.controller;
    if (!b || !c || fv.dead) return;
    const D = HEAVY.drive[this.kind] ?? HEAVY.drive.tank;
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    const lv = b.linvel(_rv);
    _v.set(lv.x, lv.y, lv.z);
    const av = b.angvel(_rw);
    _w.set(av.x, av.y, av.z);
    // wheels on the ground and the mean ground normal
    const nW = c.numWheels();
    let n = 0;
    _up.set(0, 0, 0);
    for (let i = 0; i < nW; i++) {
      if (!c.wheelIsInContact(i)) continue;
      n++;
      const cn = c.wheelContactNormal(i, _rn);
      if (cn) _up.x += cn.x, _up.y += cn.y, _up.z += cn.z;
    }
    _f.set(0, 0, 1).applyQuaternion(_q);
    const frac = nW ? n / nW : 0;
    this.grounded = frac;
    if (n === 0 || _up.lengthSq() < 1e-6) {
      // airborne: the command follows the hull (no lurch on landing)
      this.speed = _v.dot(_f);
      this.vCmd = this.speed;
      this.wCmd = _w.y;
      this.tracks[0] = this.tracks[1] = this.vCmd;
      return;
    }
    _up.normalize();
    // ground-plane axes: forward along the hull, left = up × forward
    _f.addScaledVector(_up, -_f.dot(_up));
    if (_f.lengthSq() < 1e-6) return;
    _f.normalize();
    _l.crossVectors(_up, _f);
    const vF = _v.dot(_f);
    const vL = _v.dot(_l);
    const om = _w.dot(_up);
    this.speed = vF;
    this.yawRate = om;
    // targets: track speeds (throttle ± steer) → hull speed + yaw rate
    const top = (D.top / 3.6) * (inp.boost ? D.boost : 1) * this.dragK;
    const thr = clamp(inp.throttle, -1, 1);
    const vT = thr >= 0 ? thr * top : thr * top * D.reverse;
    const turnK = 1 - (1 - D.turnAtTop) * Math.min(1, Math.abs(vF) / Math.max(1, D.top / 3.6));
    let wT = -clamp(inp.steer, -1, 1) * D.turn * DEG * turnK;
    if (this.wheeled) {
      // a car's turn: yaw rate = v / R (R ≈ 3.8 m at full lock), reversing turns the other way
      wT = -clamp(inp.steer, -1, 1) * Math.min(D.turn * DEG, Math.abs(vF) / 3.8) * (vF < -0.2 ? -1 : 1);
      const sa = -clamp(inp.steer, -1, 1) * 0.55;
      c.setWheelSteering(0, sa);
      if (nW > 1) c.setWheelSteering(1, sa);
    }
    const want = inp.brake ? 0 : vT;
    let rate: number;
    if (inp.brake) rate = D.brake;
    else if (Math.abs(want) > Math.abs(this.vCmd) && want * this.vCmd >= 0) rate = D.accel;
    else rate = thr === 0 ? D.coast : D.brake;
    this.vCmd = approach(this.vCmd, want, rate * dt);
    this.wCmd = approach(this.wCmd, inp.brake && thr === 0 && inp.steer === 0 ? 0 : wT, D.turnAccel * DEG * dt);
    // traction-capped impulses (gravity along a slope is part of what the servo corrects)
    const gN = 9.81 * frac * Math.max(0.35, _up.y, this.clingG); // T6-N11: Clingtread grips walls / ceilings
    const m = fv.mass;
    const dvF = clamp(this.vCmd - vF, -D.grip * gN * dt, D.grip * gN * dt);
    const dvL = clamp(-vL, -D.side * gN * dt, D.side * gN * dt);
    // blocked: the servo pushes at its cap while the hull doesn't follow (a wall, a heavy load)
    const pushing = Math.abs(this.vCmd) > 0.5 && Math.abs(this.vCmd - vF) > 1.2 && Math.sign(this.vCmd) === Math.sign(this.vCmd - vF);
    this.blocked += ((pushing ? 1 : 0) - this.blocked) * Math.min(1, dt * 6);
    _imp.x = (_f.x * dvF + _l.x * dvL) * m;
    _imp.y = (_f.y * dvF + _l.y * dvL) * m;
    _imp.z = (_f.z * dvF + _l.z * dvL) * m;
    b.applyImpulse(_imp, true);
    // yaw: angular impulse about the ground normal (inertia of the chassis box about its up axis)
    const hx = fv.half.x * 2, hz = fv.half.z * 2;
    const I = (m / 12) * (hx * hx + hz * hz);
    const dw = clamp(this.wCmd - om, -3.2 * frac * dt, 3.2 * frac * dt);
    _imp.x = _up.x * dw * I;
    _imp.y = _up.y * dw * I;
    _imp.z = _up.z * dw * I;
    b.applyTorqueImpulse(_imp, true);
    // track surface speeds (+ = forward): turning left (om > 0) runs the right track faster
    this.tracks[0] = vF - om * this.halfTrack;
    this.tracks[1] = vF + om * this.halfTrack;
  }
}
