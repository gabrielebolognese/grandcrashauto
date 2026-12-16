import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { len2, len3 } from '../../core/math';
import { CamPose, noise1, smoothDamp, type SpringState } from '../camMath';
import { groundAt } from '../director/Shots';
import { castSolid } from '../Occluder';
import { FEEDS } from '../../features/livefeeds/config';

/**
 * T2-N02 · The feed's camera operator: one subject, one of three framings, smoothed like a person on a tripod.
 *  - tele: a news camera on a hill, 400–1200 m from the subject on the line between you and it (a little to the side)
 *  - ground: a low shot 120 m away, side-on to that line
 *  - chase: sky subjects (a plane going down), 80 m behind and above its velocity
 * Lens 18–40° sized to the subject, 0.4 s smoothing, a slow handheld drift; every 0.25 s three sight lines (centre,
 * top, side) to the subject: blocked twice in a row → the operator climbs (tele) or swaps framing. Allocation-free.
 */

export type Framing = 'tele' | 'ground' | 'chase' | 'orbit' | 'sky';

/** What a feed looks at. Positions are LOCAL (shifted on originShift by the owner). */
export interface FeedSubject {
  /** 'plane' | 'blast' | 'meteor' | 'giant' | 'collapse' | 'tornado' | 'chaos' | 'disaster' | 'you' | 'place' … */
  kind: string;
  /** Lower-third headline ('PLANE DOWN'). */
  title: string;
  /** '2.4 km N · Halcyon Airport' (refreshed by the owner). */
  label: string;
  /** Live position (LOCAL). */
  readonly pos: THREE.Vector3;
  /** Size of the moment (m): frames the lens. */
  size: number;
  /** Trigger score (size × proximity × offscreen). */
  score: number;
  /** Airborne (chase framing). */
  sky: boolean;
  /** Followed object (its world position is read every frame), or null. */
  obj: THREE.Object3D | null;
  /** P04 sky plane id (followed through ctx.skyTraffic), or -1. */
  skyId: number;
  /** Feed clock (real s) it started / its subject ended (< 0 = still going). */
  born: number;
  deadAt: number;
  /** Life of the feed (real s). */
  life: number;
  /** Forced by a command / the wall (no cooldown, no on-screen check). */
  forced: boolean;
}

export function makeSubject(): FeedSubject {
  return { kind: 'place', title: 'LIVE', label: '', pos: new THREE.Vector3(), size: 30, score: 0, sky: false, obj: null, skyId: -1, born: 0, deadAt: -1, life: 8, forced: false };
}

const _dir = new THREE.Vector3();
const _side = new THREE.Vector3();
const _tgt = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _vel = new THREE.Vector3();

/** Where the static world blocks a → b: one castSolid near the player + a coarse far terrain profile. */
export function blocked(ctx: GameContext, a: THREE.Vector3, b: THREE.Vector3): boolean {
  const dir = _b.subVectors(b, a);
  const len = dir.length();
  if (len < 1) return false;
  dir.divideScalar(len);
  if (castSolid(ctx, a, dir, Math.max(0.1, len - 3)) !== null) return true;
  for (let i = 1; i <= 5; i++) {
    const k = i / 6;
    if (groundAt(ctx, a.x + dir.x * len * k, a.z + dir.z * len * k) > a.y + dir.y * len * k + 1) return true;
  }
  return false;
}

export class Operator {
  /** The pose the inset shows (smoothed + handheld). */
  readonly pose = new CamPose();
  framing: Framing = 'tele';
  private readonly anchor = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private readonly lookV = new THREE.Vector3();
  private readonly posV = new THREE.Vector3();
  private readonly fovS: SpringState = { v: 0 };
  private readonly target = new THREE.Vector3();
  private side = 1;
  private t = 0;
  private losT = 0;
  private misses = 0;
  private climbs = 0;
  private fresh = true;
  private readonly seed = Math.random() * 50;
  /** The orbit framing's angle (drone on you). */
  private orbitA = 0;

  constructor(private readonly ctx: GameContext) {}

  /** Choose a framing for a new subject (`from` = the player, LOCAL) and cut to it on the next step. */
  begin(s: FeedSubject, from: THREE.Vector3, prefer?: Framing): void {
    this.t = 0;
    this.losT = 0;
    this.misses = 0;
    this.climbs = 0;
    this.fresh = true;
    this.side = Math.random() < 0.5 ? -1 : 1;
    this.orbitA = Math.random() * Math.PI * 2;
    if (prefer) this.framing = prefer;
    else if (s.sky) this.framing = 'chase';
    else if (s.size >= 60 || len2(s.pos.x - from.x, s.pos.z - from.z) > 1500) this.framing = 'tele';
    else this.framing = Math.random() < 0.6 ? 'tele' : 'ground';
    this.place(s, from);
  }

  /** The fixed spot for tele / ground (chase / orbit / sky move with the subject every step). */
  private place(s: FeedSubject, from: THREE.Vector3): void {
    const ctx = this.ctx;
    const cfg = FEEDS;
    // horizontal direction subject → you (the camera stands on your side of it)
    _dir.set(from.x - s.pos.x, 0, from.z - s.pos.z);
    let d = _dir.length();
    if (d < 1) {
      _dir.set(Math.sin(this.orbitA), 0, Math.cos(this.orbitA));
      d = 1;
    } else _dir.divideScalar(d);
    if (this.framing === 'tele') {
      const want = THREE.MathUtils.clamp(s.size * 10, cfg.teleMin, cfg.teleMax);
      const dist = Math.min(want, Math.max(cfg.teleMin * 0.6, d * 0.85));
      const ang = this.side * (0.25 + Math.random() * 0.2);
      const c = Math.cos(ang);
      const sn = Math.sin(ang);
      _side.set(_dir.x * c + _dir.z * sn, 0, -_dir.x * sn + _dir.z * c);
      const x = s.pos.x + _side.x * dist;
      const z = s.pos.z + _side.z * dist;
      this.anchor.set(x, groundAt(ctx, x, z) + 25 + dist * 0.07 + this.climbs * 60, z);
    } else if (this.framing === 'ground') {
      _side.set(-_dir.z * this.side, 0, _dir.x * this.side).multiplyScalar(0.8).addScaledVector(_dir, 0.6).normalize();
      const dist = Math.max(cfg.groundDist, s.size * 2.5);
      const x = s.pos.x + _side.x * dist;
      const z = s.pos.z + _side.z * dist;
      this.anchor.set(x, groundAt(ctx, x, z) + 3 + this.climbs * 25, z);
    }
  }

  /** Advance (real dt). `from` = the player (LOCAL), used by the orbit / sky framings. */
  step(s: FeedSubject, from: THREE.Vector3, dt: number): CamPose {
    const ctx = this.ctx;
    const cfg = FEEDS;
    this.t += dt;
    const tgt = this.target;
    tgt.copy(s.pos);
    tgt.y += s.sky ? 0 : Math.min(s.size * 0.25, 60);
    // where the camera wants to be
    switch (this.framing) {
      case 'chase': {
        let vx = 0;
        let vy = 0;
        let vz = 0;
        if (s.skyId >= 0) {
          const p = ctx.skyTraffic?.byId(s.skyId);
          if (p) {
            vx = p.vel.x;
            vy = p.vel.y;
            vz = p.vel.z;
          }
        }
        const sp = len3(vx, vy, vz);
        if (sp > 5) _vel.set(vx / sp, vy / sp, vz / sp);
        else _vel.set(Math.sin(this.orbitA), -0.2, Math.cos(this.orbitA)).normalize();
        const back = Math.max(cfg.chaseDist, s.size * 1.6);
        _a.copy(s.pos).addScaledVector(_vel, -back);
        _a.y += back * 0.22;
        _a.x += -_vel.z * this.side * back * 0.25;
        _a.z += _vel.x * this.side * back * 0.25;
        const g = groundAt(ctx, _a.x, _a.z) + 4;
        if (_a.y < g) _a.y = g;
        break;
      }
      case 'orbit': {
        // a drone circling the subject (you, on the wall)
        this.orbitA += dt * 0.18;
        const r = Math.max(28, s.size * 3);
        _a.set(s.pos.x + Math.sin(this.orbitA) * r, 0, s.pos.z + Math.cos(this.orbitA) * r);
        _a.y = Math.max(groundAt(ctx, _a.x, _a.z) + 6, s.pos.y + r * 0.45);
        break;
      }
      case 'sky': {
        // straight down from high above (the sky cam), slowly turning
        this.orbitA += dt * 0.05;
        _a.set(s.pos.x + Math.sin(this.orbitA) * 40, s.pos.y + 520, s.pos.z + Math.cos(this.orbitA) * 40);
        break;
      }
      default:
        _a.copy(this.anchor);
    }
    // sight check (4 Hz): blocked twice → climb / reframe
    this.losT -= dt;
    if (this.losT <= 0 && !this.fresh && (this.framing === 'tele' || this.framing === 'ground')) {
      this.losT = 0.25;
      if (this.visible(s, this.pose.pos)) this.misses = 0;
      else if (++this.misses >= 2) {
        this.misses = 0;
        if (this.climbs < 4) this.climbs++;
        if (this.framing === 'ground' && this.climbs >= 2) this.framing = 'tele';
        this.place(s, from);
        _a.copy(this.anchor);
      }
    }
    const dist = Math.max(1, _b.subVectors(tgt, _a).length());
    const fov = THREE.MathUtils.clamp(THREE.MathUtils.radToDeg(2 * Math.atan((s.size * 1.5) / dist)), cfg.fovMin, this.framing === 'orbit' || this.framing === 'sky' ? 60 : cfg.fovMax);
    const p = this.pose;
    if (this.fresh) {
      this.fresh = false;
      p.pos.copy(_a);
      this.look.copy(tgt);
      p.fov = fov;
      this.posV.set(0, 0, 0);
      this.lookV.set(0, 0, 0);
      this.fovS.v = 0;
    } else {
      const k = Math.max(0.05, cfg.smooth);
      smoothVec(p.pos, _a, this.posV, this.framing === 'chase' || this.framing === 'orbit' ? k * 0.6 : k * 2, dt);
      smoothVec(this.look, tgt, this.lookV, k, dt);
      p.fov = smoothDamp(p.fov, fov, this.fovS, k * 1.5, dt);
    }
    p.lookAt(this.look);
    // handheld: a slow drift (a person behind the camera), stronger on the long lens
    const sh = THREE.MathUtils.degToRad(cfg.shake) * (this.framing === 'tele' ? 1 : 0.6);
    if (sh > 0) {
      const t = this.t;
      p.quat.multiply(_q.setFromEuler(_e.set(noise1(t * 0.7, this.seed) * sh, noise1(t * 0.55, this.seed + 7) * sh, noise1(t * 0.4, this.seed + 13) * sh * 0.4, 'YXZ')));
    }
    return p;
  }

  /** Can the lens see the subject? 3 sight lines (centre, top, side): 2 blocked = no. */
  visible(s: FeedSubject, from: THREE.Vector3): boolean {
    let miss = 0;
    _tgt.copy(s.pos);
    if (blocked(this.ctx, from, _tgt)) miss++;
    _tgt.y += Math.max(3, s.size * 0.5);
    if (blocked(this.ctx, from, _tgt)) miss++;
    if (miss === 0) return true;
    _tgt.copy(s.pos);
    _tgt.x += Math.max(3, s.size * 0.4);
    if (blocked(this.ctx, from, _tgt)) miss++;
    return miss < 2;
  }

  /** Floating origin. */
  shift(dx: number, dz: number): void {
    for (const v of [this.anchor, this.look, this.target, this.pose.pos]) {
      v.x -= dx;
      v.z -= dz;
    }
  }

  /** A followed sky plane's live position into `out` (null when gone). */
  static skyPos(ctx: GameContext, id: number, out: THREE.Vector3): THREE.Vector3 | null {
    const p = ctx.skyTraffic?.byId(id);
    if (!p) return null;
    const root = p.visual?.root;
    if (root && root.parent) return root.getWorldPosition(out);
    return out.copy(p.pos);
  }
}

const _q = new THREE.Quaternion();
const _e = new THREE.Euler();

/** smoothDampVec3 without per-component getComponent calls. */
function smoothVec(cur: THREE.Vector3, target: THREE.Vector3, vel: THREE.Vector3, smoothTime: number, dt: number): void {
  if (dt <= 0) return;
  const omega = 2 / Math.max(1e-4, smoothTime);
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  let c = cur.x - target.x;
  let t = (vel.x + omega * c) * dt;
  vel.x = (vel.x - omega * t) * exp;
  cur.x = target.x + (c + t) * exp;
  c = cur.y - target.y;
  t = (vel.y + omega * c) * dt;
  vel.y = (vel.y - omega * t) * exp;
  cur.y = target.y + (c + t) * exp;
  c = cur.z - target.z;
  t = (vel.z + omega * c) * dt;
  vel.z = (vel.z - omega * t) * exp;
  cur.z = target.z + (c + t) * exp;
}
