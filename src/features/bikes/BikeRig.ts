import * as THREE from 'three';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { BIKES } from './config';
import type { BikeSpec } from './defs';

const DEG = Math.PI / 180;
const G = 9.81;
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _f = new THREE.Vector3();
const _u = new THREE.Vector3();
const _l = new THREE.Vector3();
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _fg = new THREE.Vector3();
const _a = new THREE.Vector3();
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };
const _rw = { x: 0, y: 0, z: 0 };
const _rn = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const approach = (v: number, t: number, d: number) => (v < t ? Math.min(t, v + d) : Math.max(t, v - d));

/** What the rider asks for this step (BikeSystem fills it from the input / the agent). */
export interface BikeInput {
  /** −1..1: W / stick forward (negative: brake, then reverse when nearly stopped). */
  throttle: number;
  /** 0..1 front brake (S / LT) and rear brake (Space / pad B). */
  front: number;
  rear: number;
  /** −1..1, + = right. */
  steer: number;
  boost: boolean;
  /** Q / SPECIAL1 (wheelie, backflip) and E / SPECIAL2 (stoppie, frontflip). */
  back: boolean;
  fwd: boolean;
}

export type EjectReason = 'crash' | 'bail' | 'explode' | 'loop' | 'land';

export interface RigHost {
  read(out: BikeInput): void;
  eject(reason: EjectReason, vel: THREE.Vector3): void;
  landed(clean: boolean, back: number, fwd: number, rolls: number, airT: number): void;
  /** Riderless and hit something hard: it blows. */
  boom(): void;
}

/**
 * V06 · The ride: a servo on the bike's V01 fleet body, run inside FleetVehicle.fixedUpdate (driveHook) right before
 * the raycast controller updates. Two-wheelers stand on 4 rays at a tyre's width (two half tyres per axle) and an
 * upright PD holds the body's roll on the ground (it cannot fall over by itself); the drawn bike leans
 * atan(v·yawRate / g) about its contact line instead (FleetVehicle.visualRoll). Drive and brakes are traction-capped
 * impulses at the centre of mass along the ground, steering is the controller's (angle limited by speed so the asked
 * lateral grip stays ≤ latAcc), wheelie / stoppie are pitch PDs with gravity feed-forward, air control drives the
 * pitch / roll rates, flips are counted by integrating them. Impacts above eject.dv (one step, horizontal), a bad
 * landing, a loop-out or going over the bars call host.eject. Riderless: no input, upright for fallAfter s, then it
 * tips over and slides. Quad: no upright PD (it rolls for real), rolled over = ejected.
 */
export class BikeRig {
  readonly inp: BikeInput = { throttle: 0, front: 0, rear: 0, steer: 0, boost: false, back: false, fwd: false };
  rider = true;
  /** T6-N11 Clingtread: the "up" the rolled-over / impact / air checks use (world up unless gripping a wall). */
  readonly up = new THREE.Vector3(0, 1, 0);
  /** Riderless seconds (game). */
  riderlessT = 0;
  speed = 0;
  airborne = false;
  airT = 0;
  /** Drawn lean (rad, + = right). */
  lean = 0;
  /** Pitch (deg, nose up +) of the body against the ground / horizon, the wheelie seconds of the current one. */
  pitchDeg = 0;
  wheelieT = 0;
  /** Rotation of the current jump (deg): pitch (+ = back), roll. */
  pitchAcc = 0;
  rollAcc = 0;
  /** Riderless, lying on its side and sliding: 0..1 (sparks). */
  scrape = 0;
  /** Brake lamp. */
  braking = false;
  /** A queued upward kick (m/s) for the next grounded step (`bike flip` from the ground). */
  hop = 0;
  /** Seconds the quad has been rolled over. */
  private rollT = 0;
  private steerCur = 0;
  private fallSide = 1;
  private readonly vPrev = new THREE.Vector3();
  private hasPrev = false;
  readonly quad: boolean;
  private readonly wb: number;
  private iRoll = 1;
  private iPitch = 1;
  private attached = false;

  constructor(
    readonly spec: BikeSpec,
    readonly fv: FleetVehicle,
    private host: RigHost,
  ) {
    this.quad = spec.track > 0;
    this.wb = spec.zF - spec.zR;
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    const fv = this.fv;
    const m = fv.mass;
    const w = fv.half.x * 2, h = fv.half.y * 2, l = fv.half.z * 2;
    // FleetVehicle.applyMass: principal inertia from its half extents (x = pitch, z = roll)
    this.iPitch = (m / 12) * (h * h + l * l);
    this.iRoll = (m / 12) * (w * w + h * h);
    this.rider = true;
    this.riderlessT = 0;
    this.hasPrev = false;
    this.airT = 0;
    this.pitchAcc = this.rollAcc = 0;
    this.steerCur = 0;
    this.lean = 0;
    fv.driveHook = this.step;
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    const fv = this.fv;
    fv.driveHook = null;
    fv.visualRoll = 0;
    const c = fv.controller;
    if (c) {
      for (let i = 0; i < c.numWheels(); i++) {
        c.setWheelEngineForce(i, 0);
        c.setWheelSteering(i, 0);
        c.setWheelBrake(i, 0);
      }
    }
  }

  /** Teleported / respawned: no impact read across the jump, a fresh ride. */
  resetMotion(): void {
    this.hasPrev = false;
    this.airT = 0;
    this.airborne = false;
    this.pitchAcc = this.rollAcc = 0;
    this.rollT = 0;
    this.wheelieT = 0;
    this.lean = 0;
    this.steerCur = 0;
    this.hop = 0;
    this.fv.visualRoll = 0;
  }

  /** The rider is gone (crash, bail, explosion): the bike runs on by itself. */
  letGo(): void {
    this.rider = false;
    this.riderlessT = 0;
    this.fallSide = this.lean !== 0 ? Math.sign(this.lean) : Math.random() < 0.5 ? -1 : 1;
  }

  /** Back on (R / respawn). */
  takeBack(): void {
    this.rider = true;
    this.riderlessT = 0;
    this.scrape = 0;
    this.resetMotion();
  }

  // ─────────────────────────────── the fixed step (FleetVehicle.driveHook) ───────────────────────────────
  readonly step = (dt: number): void => {
    const fv = this.fv;
    const b = fv.body, c = fv.controller;
    if (!b || !c) return;
    const inp = this.inp;
    if (this.rider) this.host.read(inp);
    else {
      inp.throttle = inp.front = inp.rear = inp.steer = 0;
      inp.boost = inp.back = inp.fwd = false;
      this.riderlessT += dt;
    }
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    const lv = b.linvel(_rv);
    _v.set(lv.x, lv.y, lv.z);
    const av = b.angvel(_rw);
    _w.set(av.x, av.y, av.z);
    _f.set(0, 0, 1).applyQuaternion(_q);
    _u.set(0, 1, 0).applyQuaternion(_q);
    _l.set(1, 0, 0).applyQuaternion(_q);
    // wheels on the ground (front 0 1, rear 2 3) and the mean ground normal
    let nF = 0, nR = 0;
    _n.set(0, 0, 0);
    const nW = Math.min(4, c.numWheels());
    for (let i = 0; i < nW; i++) {
      if (!c.wheelIsInContact(i)) continue;
      if (i < 2) nF++;
      else nR++;
      const cn = c.wheelContactNormal(i, _rn);
      if (cn) _n.x += cn.x, _n.y += cn.y, _n.z += cn.z;
    }
    const grounded = nF + nR > 0;
    if (grounded && _n.lengthSq() > 1e-6) _n.normalize();
    else _n.set(0, 1, 0);
    const m = fv.mass;
    const E = BIKES.eject;
    // ── impacts: the velocity jumped in one step (horizontal: landings on the wheels are vertical) ──
    if (this.hasPrev) {
      const dx = _v.x - this.vPrev.x, dy = _v.y - this.vPrev.y, dz = _v.z - this.vPrev.z;
      const du = dx * this.up.x + dy * this.up.y + dz * this.up.z;
      const dH = Math.sqrt(Math.max(0, dx * dx + dy * dy + dz * dz - du * du));
      const dAll = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (this.rider) {
        if (dH >= E.dv || (dAll >= E.dv * 1.6 && _u.dot(this.up) < 0.5)) {
          this.hasPrev = false;
          this.host.eject('crash', this.vPrev);
          return;
        }
      } else if (this.riderlessT > 0.25 && dAll >= BIKES.riderless.boomDv) {
        this.hasPrev = false;
        this.host.boom();
        return;
      }
    }
    this.vPrev.copy(_v);
    this.hasPrev = true;
    // ground-plane forward, speed, yaw rate
    _fg.copy(_f).addScaledVector(_n, -_f.dot(_n));
    if (_fg.lengthSq() < 1e-6) _fg.copy(_f);
    _fg.normalize();
    const vF = _v.dot(_fg);
    this.speed = vF;
    const om = _w.dot(_n);
    // body pitch against the ground (nose up +), right axis (nose-up rotation axis) = −left
    const pitch = Math.asin(clamp(_f.dot(_n), -1, 1));
    this.pitchDeg = pitch / DEG;
    _p.copy(_l).negate();
    const wP = _w.dot(_p);
    const wR = _w.dot(_f);
    // ── landing ──
    if (grounded) {
      if (this.airT >= BIKES.landing.minAir) this.land();
      this.airT = 0;
      this.airborne = false;
    } else {
      this.airT += dt;
      if (this.airT > 0.08) this.airborne = true;
    }
    if (!this.rider) {
      this.riderless(dt, c, b, grounded, vF, wR);
      return;
    }
    const thr = clamp(inp.throttle, -1, 1);
    // ── steering (front pair): the angle that asks at most latAcc of lateral grip at this speed ──
    const S = BIKES.steer;
    this.steerCur = approach(this.steerCur, clamp(inp.steer, -1, 1), S.rate * dt);
    const v2 = vF * vF;
    const dMax = Math.min(this.spec.steerMax, v2 > 1 ? (this.wb * S.latAcc) / v2 : this.spec.steerMax);
    const ang = -this.steerCur * dMax * (vF < -0.5 ? 0.6 : 1);
    c.setWheelSteering(0, ang);
    c.setWheelSteering(1, ang);
    for (let i = 0; i < nW; i++) {
      c.setWheelEngineForce(i, 0);
      c.setWheelBrake(i, 0);
    }
    // ── drive + brakes: impulses at the centre of mass along the ground, capped by traction ──
    const front = Math.max(inp.front, thr < 0 && vF > 1 ? -thr : 0, inp.fwd && vF > 3 ? 0.65 : 0);
    const rear = inp.rear;
    this.braking = front > 0.05 || rear > 0.05;
    if (grounded) {
      const top = (this.spec.topKmh / 3.6) * (inp.boost ? BIKES.nitro.top : 1);
      const a0 = (27.78 / this.spec.t100) * 1.32 * (inp.boost ? BIKES.nitro.accel : 1);
      let dv = 0;
      if (thr > 0.02 && nR > 0) {
        const k = 1 - Math.pow(clamp(vF / top, 0, 1.2), 3);
        dv = a0 * thr * Math.max(0, k) * dt;
      } else if (thr < -0.02 && vF < 1.2) {
        dv = vF > -4 ? -3 * -thr * dt : 0; // reverse, walking pace
      }
      // brakes (front only works with the front wheel down, rear only with the rear) + engine braking
      const B = BIKES.brakes;
      let dec = (nF ? front * B.front : 0) + (nR ? rear * B.rear : 0);
      if (Math.abs(thr) < 0.02) dec += B.engine;
      dec *= G * dt;
      if (dec > 0 && Math.abs(vF) > 0.05) dv -= Math.sign(vF) * Math.min(Math.abs(vF), dec);
      const cap = 1.6 * G * dt * ((nF + nR) / 4 + 0.25);
      dv = clamp(dv, -cap, cap);
      if (this.hop > 0) {
        _imp.x = _n.x * this.hop * m;
        _imp.y = _n.y * this.hop * m;
        _imp.z = _n.z * this.hop * m;
        b.applyImpulse(_imp, true);
        this.hop = 0;
      }
      _imp.x = _fg.x * dv * m;
      _imp.y = _fg.y * dv * m;
      _imp.z = _fg.z * dv * m;
      b.applyImpulse(_imp, true);
    }
    // ── upright (two-wheelers on the ground): PD on the roll about the forward axis ──
    const U = BIKES.upright;
    if (!this.quad && grounded) {
      _a.crossVectors(_u, _n);
      const err = Math.asin(clamp(_a.dot(_f), -1, 1));
      const alpha = U.freq * U.freq * err - 2 * U.zeta * U.freq * wR;
      this.torque(b, _f, this.iRoll * alpha * dt);
    }
    // ── wheelie / stoppie ──
    const W = BIKES.wheelie;
    const wn = W.freq;
    if (grounded && inp.back && nR > 0 && vF > 1.5) {
      const target = (W.base + W.perThrottle * Math.max(0, thr) + (inp.boost ? W.nitro : 0)) * DEG;
      const ff = nF === 0 ? (m * G * -this.spec.zR * Math.cos(pitch)) / this.iPitch : 0;
      const alpha = wn * wn * (target - pitch) - 2 * wn * wP + ff;
      this.torque(b, _p, this.iPitch * alpha * dt);
      if (nF === 0) this.wheelieT += dt;
    } else if (grounded && inp.fwd && nF > 0 && vF > 3) {
      const target = -(W.stoppieBase + W.stoppiePerBrake * Math.max(front, 0.5)) * DEG;
      const ff = nR === 0 ? (-m * G * this.spec.zF * Math.cos(pitch)) / this.iPitch : 0;
      const alpha = wn * wn * (target - pitch) - 2 * wn * wP + ff;
      this.torque(b, _p, this.iPitch * alpha * dt);
    } else {
      if (nF > 0) this.wheelieT = 0;
      // coming down off a wheelie / stoppie: soften the touch-down
      if (grounded && (nF === 0 || nR === 0)) this.torque(b, _p, this.iPitch * -wn * wP * dt);
    }
    if (pitch > W.loopDeg * DEG && grounded) {
      this.hasPrev = false;
      this.host.eject('loop', _v);
      return;
    }
    if (pitch < -W.overBarsDeg * DEG && grounded) {
      this.hasPrev = false;
      this.host.eject('crash', _v);
      return;
    }
    // ── air control: pitch (Q back / E fwd) and roll (A / D) rates; no input = level to the flight path ──
    if (!grounded && this.airT > 0.08) {
      const A = BIKES.air;
      let tP: number;
      if (inp.back || inp.fwd) tP = ((inp.back ? 1 : 0) - (inp.fwd ? 1 : 0)) * A.pitchRate * DEG;
      else {
        const sp = _v.length();
        const gamma = sp > 2 ? clamp(Math.asin(clamp(_v.dot(this.up) / sp, -1, 1)), -0.6, 0.6) : 0;
        const bp = Math.asin(clamp(_f.dot(this.up), -1, 1));
        // mid-flip (upside down) keep rotating the way it goes; otherwise ease to the flight path
        tP = _u.dot(this.up) < 0.2 ? Math.sign(wP || 1) * A.pitchRate * DEG * 0.5 : clamp(A.levelK * (gamma - bp), -1.5, 1.5);
      }
      const roll = Math.asin(clamp(_l.dot(this.up), -1, 1));
      const tR = Math.abs(inp.steer) > 0.1 ? inp.steer * A.rollRate * DEG : _u.dot(this.up) > 0.2 ? -A.levelK * roll : wR;
      const cap = A.accel * DEG * dt;
      this.torque(b, _p, this.iPitch * clamp(tP - wP, -cap, cap));
      this.torque(b, _f, this.iRoll * clamp(tR - wR, -cap, cap));
      this.pitchAcc += (wP * dt) / DEG;
      this.rollAcc += (wR * dt) / DEG;
    }
    // ── the drawn lean (two-wheelers): into the turn, about the contact line ──
    const L = BIKES.upright.maxLeanDeg * DEG;
    let leanT = 0;
    if (!this.quad && grounded && Math.abs(vF) > 1.5) leanT = clamp(-Math.atan((vF * om) / G), -L, L);
    this.lean += (leanT - this.lean) * (1 - Math.exp(-dt * (grounded ? 9 : 3)));
    fv.visualRoll = this.quad ? 0 : this.lean;
    // ── rolled over / lying on its side with the rider still on ──
    if (_u.dot(this.up) < 0.3 && (grounded || this.quad || this.airT < 0.05)) this.rollT += dt;
    else this.rollT = 0;
    if (this.rollT > (this.quad ? 0.4 : 0.25)) {
      this.rollT = 0;
      this.hasPrev = false;
      this.host.eject('crash', _v);
    }
  };

  private torque(b: NonNullable<FleetVehicle['body']>, axis: THREE.Vector3, k: number): void {
    if (!Number.isFinite(k) || k === 0) return;
    _imp.x = axis.x * k;
    _imp.y = axis.y * k;
    _imp.z = axis.z * k;
    b.applyTorqueImpulse(_imp, true);
  }

  private land(): void {
    const A = BIKES.air;
    const L = BIKES.landing;
    const off = Math.acos(clamp(_u.dot(_n), -1, 1)) / DEG;
    const back = Math.floor((Math.max(0, this.pitchAcc) + (360 - A.flipDeg)) / 360);
    const fwd = Math.floor((Math.max(0, -this.pitchAcc) + (360 - A.flipDeg)) / 360);
    const rolls = Math.floor((Math.abs(this.rollAcc) + (360 - A.flipDeg)) / 360);
    const airT = this.airT;
    this.pitchAcc = this.rollAcc = 0;
    if (!this.rider) return;
    if (_u.dot(_n) < 0 || off > L.ejectDeg) {
      this.hasPrev = false;
      this.host.eject('land', _v);
      return;
    }
    this.host.landed(off < L.cleanDeg, back, fwd, rolls, airT);
  }

  private riderless(dt: number, c: NonNullable<FleetVehicle['controller']>, b: NonNullable<FleetVehicle['body']>, grounded: boolean, vF: number, wR: number): void {
    const nW = Math.min(4, c.numWheels());
    for (let i = 0; i < nW; i++) {
      c.setWheelEngineForce(i, 0);
      c.setWheelSteering(i, 0);
      c.setWheelBrake(i, 0);
    }
    this.braking = false;
    const R = BIKES.riderless;
    const U = BIKES.upright;
    this.lean += (0 - this.lean) * (1 - Math.exp(-dt * 4));
    this.fv.visualRoll = this.quad ? 0 : this.lean;
    if (this.quad) {
      this.scrape = 0;
      return;
    }
    if (this.riderlessT < R.fallAfter && grounded) {
      // the empty bike torpedoes on, still upright
      _a.crossVectors(_u, _n);
      const err = Math.asin(clamp(_a.dot(_f), -1, 1));
      this.torque(b, _f, this.iRoll * (U.freq * U.freq * err - 2 * U.zeta * U.freq * wR) * 0.6 * dt);
    } else if (_u.y > 0.3) {
      // tip over to one side (gravity's moment as if the mass sat up at the tank)
      const roll = Math.asin(clamp(_l.y, -1, 1));
      const alpha = 7 * (Math.abs(Math.sin(roll)) + 0.2) * this.fallSide;
      this.torque(b, _f, this.iRoll * alpha * dt);
    }
    // lying down and sliding: sparks (BikeSystem emits them)
    const sp = Math.abs(vF);
    this.scrape = _u.y < 0.55 && sp > 2 ? Math.min(1, sp / 25) : 0;
    if (_u.y < 0.55 && grounded) {
      // a bike on its side slides (no rolling on the rays): kill the wheels' grip
      for (let i = 0; i < nW; i++) c.setWheelBrake(i, 0);
    }
  }
}
