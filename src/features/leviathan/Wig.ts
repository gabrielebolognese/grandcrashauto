import * as THREE from 'three';
import { LCFG } from './config';
import { DIMS } from './model';
import type { WigState } from './types';

/**
 * T7-N07 · the ground-effect flight model (pure: player and AI Leviathans run the same sim; quality-independent).
 * State = position / velocity (LOCAL) + yaw / pitch / roll angles (pitch + = nose up, roll + = right wing down).
 * Forces each fixed step:
 *  - lift L = ½ρv²·S·CL(α)·(1 + kGE·g(h/b)), g(x) = (1 − x)² below one span b, h = the wingtip floats' mean height
 *    over the surface (water + waves, or ground) → a soft spring: it settles where lift = weight (≈ 4 m at cruise);
 *  - thrust of the eight fans along the nose, swung down by the PAR blow (nacelles 0–35°): the deflected part lifts,
 *    and in the cushion it is amplified (the blown air is trapped under the wings) until ~250 km/h;
 *  - drag polar (parasite + induced / ground effect) + a soft top-speed wall, water drag + buoyancy while the hull is
 *    in the water, the lateral bite of the hull / the air (the velocity follows the heading).
 * The attitude is flown by a rate-limited autopilot: in the cushion it trims for the cushion height (2 m slow, 4 m at
 * cruise) unless Space (climb) / Ctrl (dive) command a pitch; out of the cushion every rate drops (heavy, sluggish)
 * and turns are coordinated (g·tanφ / v). Contacts: skipping stone, cartwheel triggers, landfall → slide, beached.
 */

const DEG = Math.PI / 180;
const G = 9.81;
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _p = new THREE.Vector3();

export interface WigSampler {
  /** Surface height (m, LOCAL y) at LOCAL x/z: water surface (+ waves) over water, the ground elsewhere. Sets `wet`. */
  surface(x: number, z: number): number;
  /** The last surface() call was over water. */
  wet: boolean;
  /** Ground material under the hull (slide friction), refreshed by the caller. */
  hard: boolean;
  /** Sea state 0..1 (env storm + wind), refreshed by the caller. */
  sea: number;
}

export interface WigControl {
  /** 0..1 throttle command */
  throttle: number;
  /** −1..1 (+ = right) */
  turn: number;
  /** 0..1 Space / pad A / CLIMB */
  climb: number;
  /** 0..1 Ctrl / pad B / DIVE */
  dive: number;
  blow: boolean;
  /** autopilot cushion / air height (m over the surface), NaN = off */
  hHold: number;
}

export type WigEvent = 'skip' | 'cartwheel' | 'ashore' | 'beached' | 'touch' | 'slam' | 'liftoff' | 'refloat';

export class WigSim {
  readonly pos = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  yaw = 0;
  pitch = 0;
  roll = 0;
  yawRate = 0;
  /** engine spool 0..1, PAR nacelle tilt 0..1 */
  spool = 0;
  blow = 0;
  /** cushion height (m, floats over the surface), ground-effect strength g(h/b) 0..1, hull keel clearance (m) */
  h = 3;
  cushion = 0;
  clear = 2;
  wet = true;
  surfY = 0;
  state: WigState = 'water';
  /** bounces in the current skip series, seconds since the last bounce, forced series (command / AI) */
  skipN = 0;
  skipT = 99;
  forceSkip = false;
  /** slide: seconds and metres on land */
  slideT = 0;
  slideM = 0;
  /** what broke it up ('' while whole) */
  why = '';
  readonly events: WigEvent[] = [];
  /** the contact point of the last event (LOCAL) and its vertical speed */
  readonly at = new THREE.Vector3();
  atVy = 0;
  /** previous / current physics poses for render interpolation */
  readonly prevP = new THREE.Vector3();
  readonly prevQ = new THREE.Quaternion();
  readonly curQ = new THREE.Quaternion();
  private wasClear = 2;
  private slamT = 2;
  private tipLc = 3;
  private tipRc = 3;
  private noseC = 3;
  readonly mass = LCFG.massT * 1000;

  get speed(): number {
    return this.vel.length();
  }

  quat(out: THREE.Quaternion): THREE.Quaternion {
    _e.set(-this.pitch, this.yaw, this.roll, 'YXZ');
    return out.setFromEuler(_e);
  }

  /** Root-space point → LOCAL world (current pose). */
  point(local: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(local).applyQuaternion(this.curQ).add(this.pos);
  }

  fwd(out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, 0, 1).applyQuaternion(this.curQ);
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.prevP.x -= dx;
    this.prevP.z -= dz;
    this.at.x -= dx;
    this.at.z -= dz;
  }

  /** Teleport: pose + speed, state from the surface, no interpolation streak. */
  place(x: number, y: number, z: number, yaw: number, speed: number): void {
    this.pos.set(x, y, z);
    this.yaw = yaw;
    this.pitch = 0;
    this.roll = 0;
    this.yawRate = 0;
    this.vel.set(Math.sin(yaw) * speed, 0, Math.cos(yaw) * speed);
    this.skipN = 0;
    this.skipT = 99;
    this.forceSkip = false;
    this.slideT = 0;
    this.slideM = 0;
    this.why = '';
    this.state = speed > 40 ? 'cushion' : 'water';
    this.quat(this.curQ);
    this.prevQ.copy(this.curQ);
    this.prevP.copy(this.pos);
    this.wasClear = 2;
    this.events.length = 0;
  }

  /** Render pose at alpha between the last two fixed steps. */
  lerp(alpha: number, p: THREE.Vector3, q: THREE.Quaternion): void {
    p.lerpVectors(this.prevP, this.pos, alpha);
    q.slerpQuaternions(this.prevQ, this.curQ, alpha);
  }

  step(dt: number, c: WigControl, S: WigSampler): void {
    this.prevP.copy(this.pos);
    this.prevQ.copy(this.curQ);
    if (this.state === 'wreck') return;
    const C = LCFG;
    const m = this.mass;
    const W = m * G;
    // ── engines: spool + PAR nacelles ──
    const thrCmd = this.state === 'beached' ? 0 : Math.max(0, Math.min(1, c.throttle));
    this.spool += (thrCmd - this.spool) * Math.min(1, dt / C.spoolS);
    const blowCmd = c.blow && this.state !== 'slide' && this.state !== 'beached' ? 1 : 0;
    this.blow += Math.max(-dt / C.blowS, Math.min(dt / C.blowS, blowCmd - this.blow));
    if (this.state === 'beached') {
      this.vel.multiplyScalar(Math.max(0, 1 - dt * 3));
      this.pos.addScaledVector(this.vel, dt);
      this.quat(this.curQ);
      return;
    }
    // ── surface samples (4: two floats, nose keel, the step) ──
    const q = this.curQ;
    this.quat(q);
    this.point(DIMS.tipL, _p);
    const hL = _p.y - S.surface(_p.x, _p.z);
    this.point(DIMS.tipR, _p);
    const hR = _p.y - S.surface(_p.x, _p.z);
    this.point(DIMS.noseKeel, _p);
    const sN = S.surface(_p.x, _p.z);
    const noseC = _p.y - sN;
    this.point(DIMS.step, _p);
    const sC = S.surface(_p.x, _p.z);
    const wet = S.wet;
    this.wet = wet;
    this.surfY = sC;
    const clear = _p.y - sC;
    this.clear = clear;
    this.tipLc = hL;
    this.tipRc = hR;
    this.noseC = noseC;
    const h = Math.max(0, (hL + hR) * 0.5);
    this.h = h;
    const x = h / C.span;
    const g = x < 1 ? (1 - x) * (1 - x) : 0;
    this.cushion = g;
    const ck = Math.max(0, Math.min(1, (C.span - h) / (0.4 * C.span)));
    const V = this.vel.length();
    const vh = Math.sqrt(this.vel.x * this.vel.x + this.vel.z * this.vel.z);
    const vy = this.vel.y;

    // ── slide (on its belly over land) ──
    if (this.state === 'slide') {
      this.slideStep(dt, c, S, sC, sN, hL, hR, wet, vh);
      return;
    }

    // ── contacts: landfall, skips, cartwheels ──
    if (clear < 0.05 && !wet) {
      this.at.copy(_p);
      this.atVy = vy;
      if (vy < -14 || (vh > 60 && (this.pitch < C.cartPitch * DEG || Math.abs(this.roll) > C.cartRoll * DEG))) {
        this.breakUp(vy < -14 ? 'crashed into the ground' : 'dug in on landfall');
        return;
      }
      this.state = 'slide';
      this.slideT = 0;
      this.slideM = 0;
      this.events.push('ashore');
      this.slideStep(dt, c, S, sC, sN, hL, hR, wet, vh);
      return;
    }
    if (wet && this.wasClear > 0.05 && clear <= 0.05) {
      this.at.copy(_p);
      this.atVy = vy;
      if (V > 45 && (this.pitch < C.cartPitch * DEG || Math.abs(this.roll) > C.cartRoll * DEG)) {
        this.breakUp(this.pitch < C.cartPitch * DEG ? 'nosed into the sea' : 'caught a wingtip');
        return;
      }
      if (V > C.skipV && (this.pitch < C.skipPitch * DEG || this.forceSkip)) {
        this.skipN++;
        this.skipT = 0;
        const vyOut = Math.max(Math.abs(vy) * C.skipReflect, C.skipMinVy * Math.pow(0.72, this.skipN - 1));
        this.vel.x *= C.skipKeep;
        this.vel.z *= C.skipKeep;
        this.vel.y = vyOut;
        this.state = 'skip';
        this.events.push('skip');
        if (this.skipN >= 3) this.forceSkip = false;
      } else if (V > 15) this.events.push(vy < -9 ? 'slam' : 'touch');
    }
    if (wet && V > 50 && Math.abs(this.roll) > 10 * DEG && Math.min(hL, hR) < -0.8) {
      this.at.copy(_p);
      this.breakUp('caught a wingtip');
      return;
    }
    if (wet && V > 50 && noseC < -6) {
      this.at.copy(_p);
      this.breakUp('nosed into the sea');
      return;
    }
    this.wasClear = clear;
    this.skipT += dt;

    // ── forces ──
    const vhs = Math.max(1e-3, vh);
    const gamma = V > 3 ? Math.atan2(vy, vhs) : 0;
    const alpha = this.pitch - gamma;
    const ceilK = Math.max(0, Math.min(1, 1 - (h - C.ceilA) / (C.ceilB - C.ceilA)));
    const qd = 0.6125 * V * V;
    const CL = Math.max(C.CLmin, Math.min(C.CLmax, C.CL0 + C.CLa * alpha));
    // over land the cushion leaks away (no trapped air over a beach / a town): she settles onto it
    const ge = 1 + C.kGE * g * (wet ? 1 : 0.15);
    const L = qd * C.area * CL * ge * ceilK;
    let Fy = L * Math.cos(this.roll) - W;
    const top = C.topKmh / 3.6;
    let D = qd * (C.cd0S + (C.area * C.kInd * CL * CL) / ge);
    if (V > top) D += qd * C.cd0S * ((V / top) * (V / top) - 1) * 6;
    // wave drag below 3 m, growing with the sea state; in a storm the hull slams the crests every ~2 s at 1 m
    if (wet && h < 3) {
      D += qd * 9 * (1 - h / 3) * (1 + 2 * S.sea);
      this.slamT -= dt;
      if (S.sea > 0.3 && h < 1.2 && V > 30 && this.slamT <= 0) {
        this.slamT = 1.6 + Math.random() * 0.9;
        this.vel.y += 1.5 + 2.5 * S.sea;
        this.at.copy(_p);
        this.atVy = vy;
        this.events.push('slam');
      }
    }
    // heavy turns out of the cushion burn speed
    D += m * Math.abs(this.yawRate) * V * 0.12 * (1 - ck);
    const T = C.thrust * this.spool;
    const th = this.blow * C.blowDeg * DEG;
    const Tf = T * Math.cos(th);
    Fy += T * Math.sin(th) + T * this.blow * C.blowAug * g * (wet ? 1 : 0.3) * Math.max(0, 1 - V / C.blowFadeV);
    // forward direction (with pitch)
    const fx = Math.sin(this.yaw) * Math.cos(this.pitch), fy = Math.sin(this.pitch), fz = Math.cos(this.yaw) * Math.cos(this.pitch);
    let ax = (Tf * fx) / m, ay = (Tf * fy + Fy) / m, az = (Tf * fz) / m;
    if (V > 0.1) {
      ax -= (D * this.vel.x) / V / m;
      ay -= (D * this.vel.y) / V / m;
      az -= (D * this.vel.z) / V / m;
    }
    // water: buoyancy, damping, drag (the hull in the sea)
    const immersed = wet && clear < 0;
    if (immersed) {
      const d = Math.min(5, -clear);
      const Fb = Math.min(3 * W, (W * d) / C.draft) - d * 6e5 * vy;
      ay += Fb / m;
      const Fw = d * (C.waterLin * vh + C.waterQuad * vh * vh);
      ax -= (Fw * this.vel.x) / vhs / m;
      az -= (Fw * this.vel.z) / vhs / m;
    }
    this.vel.x += ax * dt;
    this.vel.y += ay * dt;
    this.vel.z += az * dt;
    // lateral bite: the velocity follows the heading
    const hx = Math.sin(this.yaw), hz = Math.cos(this.yaw);
    const vf = this.vel.x * hx + this.vel.z * hz;
    let vr = this.vel.x * -hz + this.vel.z * hx;
    const kLat = immersed ? C.waterLat : 0.8 + 0.8 * ck;
    vr *= Math.exp(-kLat * dt);
    this.vel.x = hx * vf - hz * vr;
    this.vel.z = hz * vf + hx * vr;
    this.pos.addScaledVector(this.vel, dt);

    // ── attitude autopilot ──
    const lo = Math.min(1, Math.max(0, (V - 30) / (C.cruiseKmh / 3.6 - 30)));
    let pT: number;
    if (this.state === 'skip' && this.forceSkip && this.skipN < 3) pT = -3.5 * DEG;
    else if (c.dive > 0.05) pT = -C.diveDeg * DEG * c.dive;
    else if (c.climb > 0.05) pT = C.climbDeg * DEG * c.climb;
    else if (c.hHold === c.hHold) pT = trim(c.hHold, h, vy);
    else if (ck > 0) pT = trim(C.hLow + (C.hCruise - C.hLow) * lo, h, vy);
    else pT = Math.max(-4, Math.min(6, 1.5 - 0.5 * vy)) * DEG;
    // the take-off run: nose up to unstick the hull; over land in the cushion: settle onto it (landfall = slide)
    if (immersed) pT = Math.max(pT, Math.min(7, 2 + V * 0.1) * DEG);
    else if (!wet && ck > 0 && c.climb < 0.05 && c.dive < 0.05) pT = -1 * DEG;
    const pr = (C.pitchRateA + (C.pitchRateC - C.pitchRateA) * ck) * DEG * dt;
    this.pitch += Math.max(-pr, Math.min(pr, pT - this.pitch));
    const turn = Math.max(-1, Math.min(1, c.turn));
    const rT = immersed ? turn * 2 * DEG : turn * (C.bankA + (C.bankC - C.bankA) * ck) * DEG;
    const rr = (C.rollRateA + (C.rollRateC - C.rollRateA) * ck) * DEG * dt;
    this.roll += Math.max(-rr, Math.min(rr, rT - this.roll));
    let yr: number;
    if (immersed && V < 30) yr = -turn * C.yawWater * DEG * Math.min(1, V / 6 + 0.3);
    else yr = -(ck * turn * C.yawC * DEG + (1 - ck) * (G * Math.tan(this.roll)) / Math.max(30, V));
    this.yawRate += (yr - this.yawRate) * Math.min(1, dt * 2.5);
    this.yaw += this.yawRate * dt;
    this.quat(this.curQ);

    // ── state ──
    if (this.state === 'skip') {
      if (!this.forceSkip && this.skipT > 2.5) this.state = 'cushion';
    } else {
      const prev = this.state;
      this.state = immersed && V < C.skipV * 0.75 ? 'water' : h > C.span ? 'air' : 'cushion';
      if (prev === 'water' && this.state !== 'water') this.events.push('liftoff');
      this.skipN = 0;
    }
  }

  /** On its belly over land: friction, plough drag, capped thrust, glued to the ground. */
  private slideStep(dt: number, c: WigControl, S: WigSampler, sC: number, sN: number, hL: number, hR: number, wet: boolean, vh: number): void {
    const C = LCFG;
    this.slideT += dt;
    if (wet && this.clear > -0.5) {
      // slid back into the sea: float again
      this.state = 'water';
      this.events.push('refloat');
      this.wasClear = this.clear;
      return;
    }
    const mu = S.hard ? C.muHard : C.muSand;
    const cap = this.slideT > C.slideCapAfter ? C.slideThrustCap : 1;
    const T = (C.thrust * this.spool * cap) / this.mass;
    const hx = Math.sin(this.yaw), hz = Math.cos(this.yaw);
    // friction + plough drag against the horizontal velocity, thrust along the heading
    const dec = mu * G + 0.03 * vh;
    if (vh > 1e-3) {
      const k = Math.min(vh, dec * dt) / vh;
      this.vel.x -= this.vel.x * k;
      this.vel.z -= this.vel.z * k;
    }
    this.vel.x += hx * T * dt;
    this.vel.z += hz * T * dt;
    // the hull bites sideways too
    const vf = this.vel.x * hx + this.vel.z * hz;
    const vr = (this.vel.x * -hz + this.vel.z * hx) * Math.exp(-2.5 * dt);
    this.vel.x = hx * vf - hz * vr;
    this.vel.z = hz * vf + hx * vr;
    this.vel.y = 0;
    const d = Math.sqrt(this.vel.x * this.vel.x + this.vel.z * this.vel.z) * dt;
    this.pos.x += this.vel.x * dt;
    this.pos.z += this.vel.z * dt;
    this.slideM += d;
    // glued to the ground under the step (soft follow: the hull rides over kerbs)
    this.pos.y += -this.clear * Math.min(1, dt * 12);
    // attitude from the ground: nose sample vs the step, the two floats
    const pT = Math.atan2(sN - sC, DIMS.noseKeel.z - DIMS.step.z) + 1.5 * DEG;
    const rT = Math.max(-0.35, Math.min(0.35, -Math.atan2(hL - hR, DIMS.span) * 0.5));
    this.pitch += (pT - this.pitch) * Math.min(1, dt * 4);
    this.roll += (rT - this.roll) * Math.min(1, dt * 3);
    const turn = Math.max(-1, Math.min(1, c.turn));
    this.yawRate = -turn * C.yawC * C.slideYawK * DEG * Math.min(1, vh / 20);
    this.yaw += this.yawRate * dt;
    this.quat(this.curQ);
    if (vh < C.slideStopV && this.slideT > 0.5) {
      this.vel.set(0, 0, 0);
      this.state = 'beached';
      this.events.push('beached');
    }
  }

  /** Cartwheel / breakup: the craft is over (the pieces take it from here). */
  breakUp(why: string): void {
    if (this.state === 'wreck') return;
    this.why = why;
    this.state = 'wreck';
    this.events.push('cartwheel');
  }
}

/** Cushion-height autopilot: pitch (rad) for a wanted height h0 at height h, sink rate vy. */
function trim(h0: number, h: number, vy: number): number {
  const C = LCFG;
  return Math.max(-3, Math.min(8, C.kH * (h0 - h) - C.kV * vy)) * DEG;
}
