import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { BodyInterpolator, G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo, waterInfoAbs } from '../../terrain/gen/water';
import { AB } from './config';
import type { SubKind } from './types';

/**
 * T7-N04 · depth physics. `SubSim` is the pure model (the player's boat AND the AI hunters use it): throttle bands,
 * rudder (turn rate ∝ speed), dive planes (pitch rate ∝ speed², ±30°), ballast at rest (1.5 m/s), neutral buoyancy
 * under the water, a float line on the surface (waves heave it), the seabed from the water query (scrape), test depth
 * (creaks, then the crush), flooding (heavy, nose down), the EMERGENCY BLOW (+8 m/s² for 6 s with quadratic drag;
 * ≥ 12 m/s at the surface = the BREACH: ballistic, gravity brings the bow back down, a huge splash).
 * `PlayerSub` adds the Rapier body: dynamic, 3 capsules, rotations locked, the velocity written every fixed step (so
 * ships / piers / terrain colliders still stop it), the pose read back in postStep (interpolated in update).
 */

const DEG = Math.PI / 180;
const WI = newWaterInfo();
const _v = { x: 0, y: 0, z: 0 };
const _e = new THREE.Euler(0, 0, 0, 'YXZ');

export interface SubSpec {
  kind: SubKind;
  L: number;
  D: number;
  /** m/s */
  vSub: number;
  vSurf: number;
  test: number;
  massT: number;
}

export function subSpec(kind: SubKind): SubSpec {
  return kind === 'kraken'
    ? { kind, L: 170, D: 13, vSub: AB.krakenSub / 3.6, vSurf: AB.krakenSurf / 3.6, test: AB.krakenTest, massT: 18000 }
    : { kind, L: 110, D: 10, vSub: AB.marlinSub / 3.6, vSurf: AB.marlinSurf / 3.6, test: AB.marlinTest, massT: 7000 };
}

export const BANDS = [AB.bandBack, 0, 1 / 3, 2 / 3, 1] as const;
export const BAND_NAMES = ['BACK', 'STOP', '⅓', '⅔', 'FLANK'] as const;

export interface SubControl {
  /** 0..4 (BANDS) */
  band: number;
  boost: boolean;
  /** −1..1, + = turn right */
  rudder: number;
  /** −1..1, + = nose up / rise */
  planes: number;
}

export type SubEvent = 'scrape' | 'creak' | 'crush' | 'breach' | 'splashdown' | 'surfaced' | 'dived';

export class SubSim {
  readonly spec: SubSpec;
  /** LOCAL axis-centre position */
  readonly pos = new THREE.Vector3();
  /** LOCAL velocity (m/s) written by step() */
  readonly vel = new THREE.Vector3();
  yaw = 0;
  pitch = 0;
  roll = 0;
  /** forward speed along the axis (m/s) */
  speed = 0;
  /** extra vertical speed (ballast / blow / flooding / float) */
  vyX = 0;
  /** water level and ground under the boat (NaN level = dry) */
  level = 0;
  ground = -100;
  /** depth of the axis below the still level (m) */
  depth = 0;
  /** hold this depth (NaN = none): commands / AI */
  depthHold = NaN;
  /** a course to hold (rad, NaN = none) */
  courseHold = NaN;
  blowT = 0;
  blowUsed = false;
  breach = false;
  /** 0..1 flooding (1 = sinking) */
  flood = 0;
  crushT = 0;
  crushed = false;
  surfaced = true;
  /** seconds since the last scrape event */
  private scrapeT = 9;
  private creakT = 0;
  private sampleT = 0;
  /** dt-free events for the owner (consumed each frame) */
  events: SubEvent[] = [];
  /** last scrape: LOCAL point (seabed) */
  readonly scrapeAt = new THREE.Vector3();
  scrapeV = 0;
  private hullY = 0;

  constructor(
    private ctx: GameContext,
    kind: SubKind,
  ) {
    this.spec = subSpec(kind);
  }

  get R(): number {
    return this.spec.D / 2;
  }

  /** The float line of the axis (surfaced): most of the hull under, the deck awash. */
  get floatY(): number {
    return this.level - this.R * 0.3;
  }

  /** Top speed now (submerged / surfaced). */
  get vTop(): number {
    return this.surfaced ? this.spec.vSurf : this.spec.vSub;
  }

  fwd(out: THREE.Vector3): THREE.Vector3 {
    const cp = Math.cos(this.pitch);
    return out.set(Math.sin(this.yaw) * cp, Math.sin(this.pitch), Math.cos(this.yaw) * cp);
  }

  quat(out: THREE.Quaternion): THREE.Quaternion {
    // camera-style YXZ: yaw about Y, then pitch about X (nose up = −x rotation for a +Z-forward body), roll about Z
    _e.set(-this.pitch, this.yaw, this.roll, 'YXZ');
    return out.setFromEuler(_e);
  }

  /** Water + ground under a LOCAL point (fills WI). */
  private water(x: number, z: number): typeof WI {
    const t = this.ctx.terrain as { waterInfo?: (x: number, z: number, out?: typeof WI) => typeof WI } | undefined;
    if (t?.waterInfo) return t.waterInfo(x, z, WI);
    const o = this.ctx.origin.offset;
    return waterInfoAbs(x + o.x, z + o.z, WI);
  }

  /** Sample water at the boat (every step for the player, 10 Hz for AI: `every` s). */
  sample(every = 0): void {
    this.sampleT -= 1 / 60;
    if (every > 0 && this.sampleT > 0) return;
    this.sampleT = every;
    const I = this.water(this.pos.x, this.pos.z);
    this.level = I.kind === 'none' ? NaN : I.level;
    this.ground = Number.isFinite(I.ground) ? I.ground : -1e4;
    const env = this.ctx.env as unknown as { waveHeightAt?: (x: number, z: number, l?: number) => number };
    this.wave = this.level === this.level && env.waveHeightAt ? env.waveHeightAt(this.pos.x, this.pos.z, this.level) : 0;
  }
  /** wave height over the boat (m) */
  wave = 0;

  /** Lowest hull clearance over the seabed (bow tip, middle, stern tip), < 0 = in the ground. */
  private clearance(): number {
    const L2 = this.spec.L * 0.45;
    const sx = Math.sin(this.yaw), sz = Math.cos(this.yaw);
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    let worst = this.pos.y - this.R - this.ground;
    for (let s = -1; s <= 1; s += 2) {
      const x = this.pos.x + sx * cp * L2 * s;
      const z = this.pos.z + sz * cp * L2 * s;
      const y = this.pos.y + sp * L2 * s - this.R * 0.45;
      const I = this.water(x, z);
      const g = Number.isFinite(I.ground) ? I.ground : -1e4;
      const c = y - g;
      if (c < worst) worst = c;
    }
    return worst;
  }

  /** One fixed step of the model: updates speed / attitude / vel and integrates pos (the player's body overrides). */
  step(dt: number, c: SubControl, full = true): void {
    const S = this.spec;
    const dry = this.level !== this.level;
    const lvl = dry ? this.ground + this.R : this.level;
    this.depth = lvl - this.pos.y;
    const wasSurf = this.surfaced;
    this.surfaced = !dry && this.depth < this.R * 0.9;
    if (wasSurf && !this.surfaced) this.events.push('dived');
    else if (!wasSurf && this.surfaced && !this.breach) this.events.push('surfaced');

    // ── breach: ballistic until the bow is back in the water ──
    if (this.breach) {
      this.vel.y -= 9.81 * dt;
      this.pos.addScaledVector(this.vel, dt);
      const h = Math.sqrt(this.vel.x * this.vel.x + this.vel.z * this.vel.z);
      this.pitch = THREE.MathUtils.clamp(Math.atan2(this.vel.y, h), -40 * DEG, 50 * DEG);
      if (this.vel.y < 0 && this.pos.y < (dry ? lvl : this.floatY)) {
        this.breach = false;
        this.speed = h;
        this.vyX = this.vel.y * 0.25;
        this.events.push('splashdown');
      }
      return;
    }

    // ── engine: throttle bands toward a target speed ──
    const vTop = this.vTop * (c.boost && c.band >= 4 ? AB.boostK : 1);
    const want = BANDS[Math.max(0, Math.min(4, c.band | 0))] * vTop * (1 - 0.6 * this.flood) * (this.crushed ? 0 : 1);
    const tau = Math.max(1.5, (AB.speedTau * S.L) / 100);
    this.speed += (want - this.speed) * (1 - Math.exp(-dt / tau));
    if (dry) this.speed *= 1 - Math.min(1, dt * 1.5);
    const vN = Math.abs(this.speed) / Math.max(1, S.vSub);

    // ── rudder ──
    let rud = c.rudder;
    if (this.courseHold === this.courseHold) {
      let err = this.courseHold - this.yaw;
      err = Math.atan2(Math.sin(err), Math.cos(err));
      rud = THREE.MathUtils.clamp(-err * 3, -1, 1);
    }
    const turn = (AB.turnRestDeg + (AB.turnDeg - AB.turnRestDeg) * Math.min(1.3, vN)) * DEG * (110 / S.L) ** 0.5;
    this.yaw -= rud * turn * dt * Math.sign(this.speed || 1);
    this.roll += (rud * 6 * DEG * Math.min(1, vN) * (this.surfaced ? 0.4 : 1) - this.roll) * (1 - Math.exp(-dt / 1.5));

    // ── dive planes / ballast / depth hold ──
    let planes = c.planes;
    let ballast = 0;
    if (this.depthHold === this.depthHold && Math.abs(c.planes) < 0.05) {
      const vyWant = THREE.MathUtils.clamp((this.depth - this.depthHold) * 0.25, -5, 5);
      if (Math.abs(this.speed) > 2) {
        const pWant = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(vyWant / Math.abs(this.speed), -0.5, 0.5)), -20 * DEG, 20 * DEG);
        planes = THREE.MathUtils.clamp((pWant - this.pitch) * 4, -1, 1);
      } else ballast = THREE.MathUtils.clamp(vyWant / AB.ballastV, -1, 1);
    } else if (Math.abs(c.planes) >= 0.05) this.depthHold = NaN;
    const auth = THREE.MathUtils.clamp(vN * vN, 0.06, 1.5);
    const maxP = AB.maxPitch * DEG;
    if (Math.abs(planes) > 0.02) this.pitch += planes * AB.planeDegS * DEG * auth * dt;
    else this.pitch -= this.pitch * Math.min(1, dt * 0.35); // trims back to level
    // at rest the planes do nothing: ballast moves her straight up / down
    if (!ballast) ballast = planes * (1 - Math.min(1, vN / 0.3));
    // flooding: nose down, heavy
    if (this.flood > 0.05) this.pitch -= this.flood * 6 * DEG * dt;
    // surfaced: the bow can't climb out (float), she can still nose down to dive
    if (this.surfaced && this.blowT <= 0) this.pitch = Math.min(this.pitch, 3 * DEG);
    this.pitch = THREE.MathUtils.clamp(this.pitch, -maxP, maxP);

    // ── vertical: neutral below, float on the surface, blow, flood ──
    let vyT = ballast * AB.ballastV - this.flood * 2.2;
    if (this.blowT > 0) {
      this.blowT -= dt;
      this.pitch += (25 * DEG - this.pitch) * Math.min(1, dt * 0.8);
      this.vyX += AB.blowAcc * dt - 0.04 * this.vyX * Math.abs(this.vyX) * dt;
    } else {
      // float spring on the surface (with the swell), unless she is diving (planes down / ballast flooding)
      const diving = planes < -0.05 || ballast < -0.05;
      if (!dry && this.surfaced && this.flood < 0.6 && !diving) vyT += (this.floatY + this.wave - this.pos.y) * 1.2;
      this.vyX += (vyT - this.vyX) * (1 - Math.exp(-dt / 1.2));
    }
    if (dry) this.vyX -= 9.81 * dt;
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    this.vel.set(Math.sin(this.yaw) * cp * this.speed, sp * this.speed + this.vyX, Math.cos(this.yaw) * cp * this.speed);

    // the breach: a blow through the surface fast enough
    if (!dry && this.blowT > -1 && this.vel.y >= AB.breachV && this.pos.y > this.floatY - 2) {
      this.breach = true;
      this.blowT = 0;
      this.vel.y = Math.max(this.vel.y, AB.breachV + 4);
      this.events.push('breach');
      return;
    }
    // never above the float line unless blowing through it (no flying subs)
    if (!dry && this.blowT <= 0 && this.pos.y + this.vel.y * dt > this.floatY + 0.6 && this.vel.y > 0) this.vel.y = Math.max(0, (this.floatY - this.pos.y) / dt);

    if (full) this.pos.addScaledVector(this.vel, dt);
    this.terrain(dt);

    // ── test depth: creaks, then the crush ──
    if (!this.crushed && this.depth > S.test) {
      this.crushT += dt;
      this.creakT -= dt;
      if (this.creakT <= 0) {
        this.creakT = 0.7 + Math.random() * 0.8;
        this.events.push('creak');
      }
      if (this.crushT > AB.crushS) {
        this.crushed = true;
        this.flood = 1;
        this.events.push('crush');
      }
    } else this.crushT = Math.max(0, this.crushT - dt);
    this.scrapeT += dt;
  }

  /** Seabed contact: lift out of the ground, scrape events, speed loss. */
  private terrain(_dt: number): void {
    const c = this.clearance();
    if (c >= 0) return;
    const sink = -this.vel.y;
    this.pos.y -= c;
    if (this.vel.y < 0) this.vel.y = 0;
    this.vyX = Math.max(0, this.vyX);
    if (this.pitch < 0) this.pitch *= 0.9;
    this.speed *= 0.985;
    const v = Math.max(sink, Math.abs(this.speed) * 0.25);
    if (this.scrapeT > 0.25 && v > 0.6) {
      this.scrapeT = 0;
      this.scrapeV = v;
      this.scrapeAt.set(this.pos.x, this.pos.y - this.R, this.pos.z);
      this.events.push('scrape');
    }
  }

  blow(): boolean {
    if (this.crushed) return false;
    if (this.flood > 0.6) {
      if (this.blowUsed) return false;
      this.blowUsed = true;
      this.flood = 0.55;
    }
    this.blowT = AB.blowS;
    this.depthHold = NaN;
    return true;
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.scrapeAt.x -= dx;
    this.scrapeAt.z -= dz;
  }

  resetState(): void {
    this.speed = 0;
    this.vyX = 0;
    this.pitch = 0;
    this.roll = 0;
    this.blowT = 0;
    this.blowUsed = false;
    this.breach = false;
    this.flood = 0;
    this.crushT = 0;
    this.crushed = false;
    this.depthHold = NaN;
    this.courseHold = NaN;
    this.events.length = 0;
    this.vel.set(0, 0, 0);
  }
}

/** The player's boat: SubSim + a dynamic Rapier body (velocity-driven, rotations locked). */
export class PlayerSub {
  readonly sim: SubSim;
  body: RAPIER_T.RigidBody | null = null;
  readonly interp = new BodyInterpolator();
  private readonly tmpQ = new THREE.Quaternion();

  constructor(
    private ctx: GameContext,
    readonly kind: SubKind,
  ) {
    this.sim = new SubSim(ctx, kind);
  }

  create(): void {
    const w = this.ctx.physics.world;
    const s = this.sim;
    const S = s.spec;
    const R = S.D / 2;
    const p = s.pos;
    const body = w.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(p.x, p.y, p.z).setGravityScale(0).lockRotations().setCcdEnabled(true).setCanSleep(false));
    // density from the displacement over the hull volume (≈ 0.8 t/m³ for three capsules)
    const vol = Math.PI * R * R * S.L;
    const rho = (S.massT * 1000) / vol;
    s.quat(this.tmpQ);
    const rotZ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
    const mk = (r: number, half: number, z: number) => {
      const d = RAPIER.ColliderDesc.capsule(half, r).setTranslation(0, 0, z).setRotation({ x: rotZ.x, y: rotZ.y, z: rotZ.z, w: rotZ.w }).setDensity(rho).setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.4);
      const c = w.createCollider(d, body);
      this.ctx.physics.tag(c, { kind: 'misc', material: 'metal', data: { sub: this.kind } });
    };
    mk(R, S.L * 0.18, 0);
    mk(R * 0.85, S.L * 0.1, S.L * 0.3);
    mk(R * 0.6, S.L * 0.1, -S.L * 0.3);
    body.setRotation(this.tmpQ, true);
    this.body = body;
    (this.ctx as { physicsBudget?: { track(b: RAPIER_T.RigidBody, o: { owner: string; priority?: number }): void } }).physicsBudget?.track(body, { owner: 'abyss', priority: Infinity });
    this.interp.reset(body);
  }

  /** Teleport the body to the sim pose (no interpolation streak). */
  snap(): void {
    const b = this.body;
    if (!b) return;
    const p = this.sim.pos;
    b.setTranslation({ x: p.x, y: p.y, z: p.z }, true);
    b.setRotation(this.sim.quat(this.tmpQ), true);
    b.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.interp.reset(b);
  }

  fixed(dt: number, c: SubControl): void {
    const b = this.body;
    const s = this.sim;
    s.sample();
    s.step(dt, c, !b);
    if (!b) return;
    const v = s.vel;
    if (s.breach) {
      // ballistic: the body follows the sim exactly
      b.setTranslation({ x: s.pos.x, y: s.pos.y, z: s.pos.z }, true);
    } else {
      // the terrain step may have lifted the sim out of the seabed: move the body up with it
      const t = b.translation(_v);
      if (s.pos.y > t.y + 0.01) b.setTranslation({ x: t.x, y: s.pos.y, z: t.z }, true);
    }
    b.setLinvel({ x: v.x, y: v.y, z: v.z }, true);
    b.setRotation(s.quat(this.tmpQ), true);
  }

  post(): void {
    const b = this.body;
    if (!b) return;
    const t = b.translation(_v);
    const s = this.sim;
    if (!s.breach) {
      s.pos.set(t.x, t.y, t.z);
      // a collision ate forward speed: the model follows (no pushing through a pier at full power)
      const lv = b.linvel(_v);
      const sx = Math.sin(s.yaw), sz = Math.cos(s.yaw);
      const fwd = lv.x * sx + lv.z * sz;
      if (s.speed > 1 && fwd < s.speed * 0.6) s.speed = Math.max(0, fwd + 0.5);
    }
    this.interp.capture(b);
  }

  apply(obj: THREE.Object3D, alpha: number): void {
    if (this.body) this.interp.apply(obj, alpha);
    else {
      obj.position.copy(this.sim.pos);
      this.sim.quat(obj.quaternion);
    }
  }

  remove(): void {
    if (this.body) this.ctx.physics.removeBody(this.body);
    this.body = null;
  }
}

