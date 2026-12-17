import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { BOULDER } from './config';
import type { HeightFn } from './peak';

export type BoulderMode = 'pending' | 'waiting' | 'rolling' | 'air' | 'water' | 'rest';

/** Step result bits. */
export const EV_LAND = 1;
export const EV_WATER = 2;
export const EV_REST = 4;
export const EV_LAUNCH = 8;

const _dq = new THREE.Quaternion();
const _ax = new THREE.Vector3();

/**
 * Y03 · one giant boulder: custom rigid rolling on the analytic ground (NOT a Rapier body: terrain colliders only exist
 * near the player). State in ABSOLUTE doubles; the system converts to LOCAL for the mesh and the kinematic collider.
 *  - rolling: a = g · 5/7 · sinθ downhill (solid sphere), rolling resistance, air drag, speed cap; the centre rides the
 *    ground constraint y = max(h0 + R, h_k + √(R² − d²)) over 5 samples (never sinks), vy = Δy / dt.
 *  - ballistic when the ground falls away faster than the trajectory; landings reflect the normal speed (restitution).
 *  - water: heavy drag, it rolls on along the bed and sinks; rest: slow on a gentle slope for a few seconds.
 */
export class Boulder {
  mode: BoulderMode = 'pending';
  /** ABSOLUTE centre + velocity (m, m/s). */
  px = 0;
  py = 0;
  pz = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  /** Previous fixed step (interpolation). */
  ox = 0;
  oy = 0;
  oz = 0;
  readonly q = new THREE.Quaternion();
  readonly oq = new THREE.Quaternion();
  /** Angular velocity (rad/s, world axes). */
  wx = 0;
  wy = 0;
  wz = 0;
  /** Ground normal under it (last sample). */
  nx = 0;
  ny = 1;
  nz = 0;
  /** Last landing: normal impact speed (m/s) and the drop from the top of the arc (m). */
  impact = 0;
  drop = 0;
  airTop = 0;
  restT = 0;
  travelled = 0;
  topSpeed = 0;
  strikes = 0;
  trees = 0;
  cars = 0;
  bounces = 0;
  /** Water level when it entered (NaN = dry). */
  waterY = NaN;
  /** Real-time stamps (s). */
  spawnedAt = 0;
  releasedAt = -1;
  /** Release as soon as it is placed (`boulder peak; boulder release` while the search runs). */
  releaseOnPlace = false;
  /** Timers (game s) and distances for effects. */
  dmgT = 0;
  dustT = 0;
  shedT = 0;
  treeD = 0;
  markD = 0;
  wetN = 0;
  glow = 0;
  /** Downhill preview (ABSOLUTE x, h, z triples) + where it started. */
  preview: number[] = [];
  readonly massKg: number;
  readonly massT: number;
  name = 'boulder';
  mesh: THREE.Mesh | null = null;
  material: THREE.MeshStandardMaterial | null = null;
  body: RAPIER.RigidBody | null = null;
  /** Scratch LOCAL position for the spawn handle. */
  readonly local = new THREE.Vector3();
  private stepN = 0;
  /** The first heave off a summit: a push along (hx, hz) until the slope takes over (s left). */
  heaveT = 0;
  private hx = 0;
  private hz = 0;

  constructor(
    readonly id: number,
    readonly R: number,
  ) {
    this.massKg = BOULDER.density * (4 / 3) * Math.PI * R * R * R;
    this.massT = this.massKg / 1000;
  }

  get speed(): number {
    return Math.sqrt(this.vx * this.vx + this.vy * this.vy + this.vz * this.vz);
  }

  get moving(): boolean {
    return this.mode === 'rolling' || this.mode === 'air' || this.mode === 'water';
  }

  /** Ground constraint at (ax, az): the lowest centre height that doesn't cut the ground; fills the normal. */
  restY(H: HeightFn, ax: number, az: number): number {
    const R = this.R;
    const d = R * BOULDER.sampleK;
    const c = Math.sqrt(R * R - d * d);
    const h0 = H(ax, az);
    const hx1 = H(ax + d, az), hx0 = H(ax - d, az), hz1 = H(ax, az + d), hz0 = H(ax, az - d);
    let gx = (hx1 - hx0) / (2 * d), gz = (hz1 - hz0) / (2 * d);
    if (!Number.isFinite(gx)) gx = 0;
    if (!Number.isFinite(gz)) gz = 0;
    const l = Math.sqrt(gx * gx + 1 + gz * gz);
    this.nx = -gx / l;
    this.ny = 1 / l;
    this.nz = -gz / l;
    let y = h0 + R;
    const m = Math.max(hx1, hx0, hz1, hz0) + c;
    if (m > y) y = m;
    return Number.isFinite(y) ? y : this.py;
  }

  /** Put it at rest on the ground at (ax, az). */
  place(H: HeightFn, ax: number, az: number): void {
    this.px = this.ox = ax;
    this.pz = this.oz = az;
    this.py = this.oy = this.restY(H, ax, az);
    this.vx = this.vy = this.vz = 0;
    this.wx = this.wy = this.wz = 0;
    this.mode = 'waiting';
  }

  /** Start the run: a nudge downhill (along the preview when there is one). */
  release(now: number): void {
    if (this.mode !== 'waiting') return;
    let ux = this.nx, uz = this.nz;
    const P = this.preview;
    if (P.length >= 6) {
      // aim ~60 m down the preview (the first samples wobble on a flat summit)
      const k = Math.min(P.length / 3 - 1, 4) * 3;
      ux = P[k] - this.px;
      uz = P[k + 2] - this.pz;
    }
    const l = Math.sqrt(ux * ux + uz * uz);
    if (l > 1e-6) {
      this.hx = ux / l;
      this.hz = uz / l;
    } else {
      this.hx = 1;
      this.hz = 0;
    }
    this.vx = this.hx * 1.2;
    this.vz = this.hz * 1.2;
    this.heaveT = 10;
    this.mode = 'rolling';
    this.releasedAt = now;
    this.restT = 0;
  }

  /** One fixed step (game seconds). Returns EV_* bits. water(ax, az) = water level or NaN (checked every 6 steps). */
  step(dt: number, H: HeightFn, water: (ax: number, az: number) => number): number {
    this.ox = this.px;
    this.oy = this.py;
    this.oz = this.pz;
    this.oq.copy(this.q);
    if (!this.moving) return 0;
    const C = BOULDER;
    const g = C.gravity;
    const R = this.R;
    let ev = 0;
    // air drag (negligible for a mountain, kept honest): ½ ρ Cd π R² v² / m
    const sp = this.speed;
    const drag = (0.5 * C.airRho * C.cd * Math.PI * R * R * sp * sp) / this.massKg;
    if (this.mode === 'air') {
      this.vy -= g * dt;
      if (sp > 1e-3) {
        const k = Math.max(0, 1 - (drag * dt) / sp);
        this.vx *= k;
        this.vy *= k;
        this.vz *= k;
      }
      if (this.waterY === this.waterY && this.py < this.waterY + R && this.vy < -C.sinkSpeed) this.vy = -C.sinkSpeed;
      this.px += this.vx * dt;
      this.py += this.vy * dt;
      this.pz += this.vz * dt;
      if (this.py > this.airTop) this.airTop = this.py;
      const yr = this.restY(H, this.px, this.pz);
      if (this.py <= yr) {
        this.py = yr;
        const vn = this.vx * this.nx + this.vy * this.ny + this.vz * this.nz;
        this.impact = vn < 0 ? -vn : 0;
        this.drop = Math.max(0, this.airTop - yr);
        if (vn < 0) {
          const k = 1 + C.restitution;
          this.vx -= k * vn * this.nx;
          this.vy -= k * vn * this.ny;
          this.vz -= k * vn * this.nz;
        }
        const vn2 = this.vx * this.nx + this.vy * this.ny + this.vz * this.nz;
        if (vn2 < C.rollOnBelow) {
          this.mode = this.waterY === this.waterY ? 'water' : 'rolling';
          this.vy = 0;
        } else this.airTop = this.py;
        this.bounces++;
        ev |= EV_LAND;
      }
    } else {
      // rolling / water: horizontal dynamics, the centre follows the ground constraint
      this.restY(H, this.px, this.pz);
      const a = (5 / 7) * g * this.ny;
      this.vx += a * this.nx * dt;
      this.vz += a * this.nz * dt;
      let vh = Math.sqrt(this.vx * this.vx + this.vz * this.vz);
      let dec = C.rollRes * g + drag;
      if (this.heaveT > 0) {
        // shoved off the summit: a steady push, no rolling resistance, until the slope is steep enough (or 10 s)
        this.heaveT -= dt;
        this.vx += this.hx * 1.4 * dt;
        this.vz += this.hz * 1.4 * dt;
        dec = drag;
        if (this.ny < 0.985) this.heaveT = 0;
      }
      if (this.mode === 'water') dec += C.waterDrag * vh;
      if (vh > 1e-6) {
        const nv = Math.max(0, vh - dec * dt);
        this.vx *= nv / vh;
        this.vz *= nv / vh;
        vh = nv;
      }
      if (vh > C.maxSpeed) {
        this.vx *= C.maxSpeed / vh;
        this.vz *= C.maxSpeed / vh;
        vh = C.maxSpeed;
      }
      const nxp = this.px + this.vx * dt, nzp = this.pz + this.vz * dt;
      const yr = this.restY(H, nxp, nzp);
      const ball = this.py + this.vy * dt - 0.5 * g * dt * dt;
      this.px = nxp;
      this.pz = nzp;
      if (yr < ball - 0.05 && this.mode === 'rolling') {
        // the ground falls away faster than it would fall: airborne (over a crest, off a cliff)
        this.py = ball;
        this.vy -= g * dt;
        this.airTop = this.py;
        this.mode = 'air';
        ev |= EV_LAUNCH;
      } else {
        const rise = yr - this.py;
        const easy = (vh * 1.1 + 2) * dt;
        if (rise > easy && vh > 0.1) {
          // a step / wall in one tick: pay for the climb (energy), what's left keeps going
          const k = Math.sqrt(Math.max(0.05, 1 - (2 * g * (rise - easy) * 1.4) / (vh * vh + 1)));
          this.vx *= k;
          this.vz *= k;
        }
        let vy = (yr - this.py) / dt;
        if (vy > vh + 5) vy = vh + 5;
        if (this.mode === 'water' && vy < -C.sinkSpeed * 2) vy = -C.sinkSpeed * 2;
        this.vy = vy;
        this.py = yr;
      }
    }
    // water (every 6 steps)
    if (++this.stepN % 6 === 0 && this.waterY !== this.waterY) {
      const wl = water(this.px, this.pz);
      if (wl === wl && this.py - R * 0.25 < wl) {
        this.waterY = wl;
        if (this.mode === 'rolling') this.mode = 'water';
        ev |= EV_WATER;
      }
    }
    // spin: rolling ω = (up × v) / R; in the air it keeps spinning
    if (this.mode !== 'air') {
      this.wx = this.vz / R;
      this.wy = 0;
      this.wz = -this.vx / R;
    }
    const w = Math.sqrt(this.wx * this.wx + this.wy * this.wy + this.wz * this.wz);
    if (w > 1e-6) {
      _dq.setFromAxisAngle(_ax.set(this.wx / w, this.wy / w, this.wz / w), w * dt);
      this.q.premultiply(_dq).normalize();
    }
    const s = this.speed;
    this.travelled += Math.sqrt((this.px - this.ox) ** 2 + (this.pz - this.oz) ** 2);
    if (s > this.topSpeed) this.topSpeed = s;
    // rest: slow on a gentle slope (or anywhere in water) for a few seconds
    if (this.mode !== 'air' && this.heaveT <= 0 && s < C.restSpeed && (this.mode === 'water' || this.ny > Math.cos((C.restSlope * Math.PI) / 180))) {
      this.restT += dt;
      if (this.restT > C.restS) {
        this.mode = 'rest';
        this.vx = this.vy = this.vz = 0;
        this.wx = this.wy = this.wz = 0;
        ev |= EV_REST;
      }
    } else this.restT = 0;
    return ev;
  }
}
