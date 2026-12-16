import * as THREE from 'three';
import { CONFIG } from '../config';
import { CamPose, smoothDamp, smoothDampVec3, smooth01, type SpringState } from '../camera/camMath';
import { groundAt, OrbitShot, ShotScene, sight, TrackShot, WitnessShot, type Shot } from '../camera/director/Shots';
import { clamp, len2 } from '../core/math';
import type { GameContext } from '../game/contracts';
import { S_CUT, type Tape, type TapeEvent } from './Tracks';

/**
 * F12 · Replay 2.0, the auto edit (T2): the key moment of a tape, the clip around it, the shot list, and the replay
 * lenses. Auto = Chase (behind the subject) → Ground (a lens 1 m above the ground near the impact, looking up, the
 * slow-motion moment) → Top (40–80 m straight down, slow spin, the ghost trail). Alternate angles reuse F03's shot
 * library (src/camera/director/Shots.ts): Side = the bumper-height track, Orbit, Witness (a bystander's phone).
 * "Closer" = the impact a third time from 4 m (double NEXT in the ground shot). All lenses run on REAL time.
 */

export type Angle = 'auto' | 'chase' | 'ground' | 'top' | 'side' | 'orbit' | 'witness';
export const ANGLES: readonly Angle[] = ['auto', 'chase', 'ground', 'top', 'side', 'orbit', 'witness'];
/** NEXT cycles these (C / pad CAM / the NEXT button). */
export const NEXT_CYCLE: readonly Angle[] = ['auto', 'side', 'orbit', 'witness'];
export type SegKind = 'chase' | 'ground' | 'top' | 'side' | 'orbit' | 'witness' | 'closer';
export interface Seg {
  kind: SegKind;
  from: number;
  to: number;
}

export const SEG_LABEL: Record<SegKind, string> = {
  chase: 'CHASE', ground: 'GROUND', top: 'TOP', side: 'SIDE', orbit: 'ORBIT', witness: 'WITNESS', closer: 'CLOSER',
};

/** The best moment of the tape (highest score, the later one on ties), or the best one near `at` (LOCAL). */
export function pickKey(tape: Tape, at?: THREE.Vector3 | null): TapeEvent | null {
  if (tape.count < 20) return null;
  const t0 = tape.first + 0.3, t1 = tape.last;
  let best: TapeEvent | null = null;
  let bestS = 0;
  for (const e of tape.events) {
    if (e.t < t0 || e.t > t1) continue;
    let s = e.score;
    if (at) s *= clamp(1.4 - e.pos.distanceTo(at) / 60, 0.1, 1.4);
    if (s >= bestS) {
      bestS = s;
      best = e;
    }
  }
  return best;
}

/** The clip around tK: [tK − lead, tK + tail] inside the tape, never across a cut (reset / teleport / Become). */
export function clipAround(tape: Tape, tK: number, lead: number, tail: number): [number, number] {
  let t0 = Math.max(tape.first, tK - lead);
  let t1 = Math.min(tape.last, tK + tail);
  const B = tape.buf;
  for (let i = 1; i < tape.count; i++) {
    if (B[tape.off(i) + S_CUT] < 0.5) continue;
    const ti = tape.time(i);
    if (ti <= tK) t0 = Math.max(t0, ti);
    else {
      t1 = Math.min(t1, tape.time(i - 1));
      break;
    }
  }
  return [t0, t1];
}

/** The shot list of an angle over [t0, t1] with the key moment at tK. */
export function buildSegs(angle: Angle, t0: number, tK: number, t1: number, out: Seg[]): Seg[] {
  out.length = 0;
  const R = CONFIG.replay;
  if (angle !== 'auto') {
    out.push({ kind: angle, from: t0, to: t1 });
    return out;
  }
  const g0 = Math.max(t0, tK - R.shotChase), g1 = Math.min(t1, tK + R.shotGround);
  if (g0 - t0 > 0.6) out.push({ kind: 'chase', from: t0, to: g0 });
  out.push({ kind: 'ground', from: out.length ? g0 : t0, to: g1 });
  if (t1 - g1 > 0.5) out.push({ kind: 'top', from: g1, to: t1 });
  else out[out.length - 1].to = t1;
  return out;
}

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _up = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const DEG = Math.PI / 180;

/** The replay lenses: one CamPose per frame for the current segment. */
export class ReplayCam {
  readonly sc = new ShotScene();
  readonly pose = new CamPose();
  kind: SegKind = 'chase';
  /** Real seconds in the segment. */
  t = 0;
  private readonly side = new TrackShot();
  private readonly orbit = new OrbitShot();
  private readonly witness = new WitnessShot();
  private cur: Shot | null = null;
  private readonly vel = new THREE.Vector3();
  private readonly aim = new THREE.Vector3();
  private readonly aimVel = new THREE.Vector3();
  private readonly fovS: SpringState = { v: 0 };
  private readonly yS: SpringState = { v: 0 };
  private readonly anchor = new THREE.Vector3();
  private readonly lensDir = new THREE.Vector3(1, 0, 0);
  private readonly chaseDir = new THREE.Vector3(0, 0, 1);
  private readonly centre = new THREE.Vector3();
  private readonly centreVel = new THREE.Vector3();
  private a0 = 0;
  private fresh = true;

  /** Start a segment (the scene must be current). */
  begin(ctx: GameContext, kind: SegKind): void {
    this.kind = kind;
    this.t = 0;
    this.fresh = true;
    this.cur = null;
    const sc = this.sc;
    sc.budget = 4;
    if (kind === 'side' || kind === 'orbit' || kind === 'witness') {
      this.cur = kind === 'side' ? this.side : kind === 'orbit' ? this.orbit : this.witness;
      this.cur.length = 8;
      this.cur.begin(ctx, sc);
      return;
    }
    if (kind === 'ground' || kind === 'closer') this.placeGround(ctx, kind === 'closer');
    if (kind === 'top') {
      this.a0 = Math.atan2(sc.line.x, sc.line.z);
      this.centre.copy(sc.impact).lerp(sc.subject, 0.5);
      this.centreVel.set(0, 0, 0);
    }
    if (kind === 'chase') {
      _a.copy(sc.subjectVel).setY(0);
      if (_a.lengthSq() > 1) this.chaseDir.copy(_a.normalize());
      else this.chaseDir.copy(sc.line);
    }
    this.vel.set(0, 0, 0);
    this.aimVel.set(0, 0, 0);
    this.fovS.v = 0;
    this.yS.v = 0;
  }

  /** The ground lens: 1 m above the ground, 12–30 m from the impact, a clear line to it (closer: 4 m). */
  private placeGround(ctx: GameContext, closer: boolean): void {
    const sc = this.sc;
    const R = clamp(sc.radius, 2, 40);
    _c.copy(sc.impact).y += 1.5;
    if (!closer) {
      const dist = clamp(12 + R * 0.8, 12, 30);
      sc.sideDir(_a);
      // a 3/4 from the side the subject came from, then the other offsets
      let bestD = -1;
      for (const deg of [-25, 20, -60, 55, 0]) {
        const c = Math.cos(deg * DEG), s = Math.sin(deg * DEG);
        _b.set(_a.x * c + _a.z * s, 0, -_a.x * s + _a.z * c);
        _up.copy(sc.impact).addScaledVector(_b, dist);
        _up.y = groundAt(ctx, _up.x, _up.z) + 1;
        const blocked = sight(ctx, sc, _up, _c);
        if (blocked > bestD) {
          bestD = blocked;
          this.anchor.copy(_up);
          this.lensDir.copy(_b);
        }
        if (blocked === Infinity) break;
      }
    } else {
      this.anchor.copy(sc.impact).addScaledVector(this.lensDir, 4);
      this.anchor.y = groundAt(ctx, this.anchor.x, this.anchor.z) + 0.8;
    }
    this.pose.pos.copy(this.anchor);
    this.target(this.aim);
  }

  /** Ground / closer lens target: between the incoming subject and the impact, the fireball after it. */
  private target(out: THREE.Vector3): THREE.Vector3 {
    const sc = this.sc;
    const R = clamp(sc.radius, 2, 60);
    if (sc.sinceImpact < 0) return out.copy(sc.impact).lerp(sc.subject, 0.55).addScaledVector(UP, 0.8);
    out.copy(sc.impact).addScaledVector(UP, Math.min(R * 0.35, 6));
    if (sc.subject.distanceToSquared(sc.impact) < 900) out.lerp(sc.subject, 0.3);
    return out;
  }

  step(ctx: GameContext, dt: number): CamPose {
    this.t += dt;
    const sc = this.sc;
    sc.budget = 4;
    const p = this.pose.pos;
    if (this.cur) {
      const pose = this.cur.step(ctx, sc, dt);
      this.pose.copy(pose);
      this.fresh = false;
      return this.pose;
    }
    switch (this.kind) {
      case 'chase': {
        _a.copy(sc.subjectVel).setY(0);
        if (_a.lengthSq() > 0.5) this.chaseDir.lerp(_a.normalize(), 1 - Math.exp(-dt * 2.2)).normalize();
        const S = sc.subjectSize;
        _b.copy(sc.subject).addScaledVector(this.chaseDir, -(6.5 + S)).addScaledVector(UP, 2 + S * 0.25);
        if (this.fresh) {
          p.copy(_b);
          this.aim.copy(sc.subject);
        } else {
          const y = p.y;
          smoothDampVec3(p, _b, this.vel, 0.16, dt);
          p.y = smoothDamp(y, _b.y, this.yS, 0.3, dt);
        }
        const floor = groundAt(ctx, p.x, p.z) + 0.8;
        if (p.y < floor) p.y = floor;
        _c.copy(sc.subject).addScaledVector(this.chaseDir, 2.5).addScaledVector(UP, 0.6);
        if (this.fresh) this.aim.copy(_c);
        else smoothDampVec3(this.aim, _c, this.aimVel, 0.08, dt);
        const spd = len2(sc.subjectVel.x, sc.subjectVel.z);
        this.pose.fov = 60 + clamp(spd / 40, 0, 1) * 8;
        this.pose.lookAt(this.aim, 0);
        break;
      }
      case 'ground':
      case 'closer': {
        // planted lens; a jolt at the impact, the long lens keeps both the subject and the impact in frame
        p.copy(this.anchor);
        const since = sc.sinceImpact;
        if (since >= 0 && since < 0.5) {
          const k = (1 - since / 0.5) * (this.kind === 'closer' ? 0.12 : 0.07);
          p.x += Math.sin(this.t * 61) * k;
          p.y += Math.sin(this.t * 53 + 1) * k;
        }
        this.target(_c);
        if (this.fresh) this.aim.copy(_c);
        else smoothDampVec3(this.aim, _c, this.aimVel, 0.12, dt);
        let fov = 64;
        if (this.kind === 'ground' && since < 0) {
          _a.subVectors(sc.subject, p).normalize();
          _b.subVectors(sc.impact, p).normalize();
          fov = clamp((Math.acos(clamp(_a.dot(_b), -1, 1)) / DEG) * 1.3 + 22, 36, 76);
        } else if (this.kind === 'closer') fov = 74;
        this.pose.fov = this.fresh ? fov : smoothDamp(this.pose.fov, fov, this.fovS, 0.2, dt);
        this.pose.lookAt(this.aim, this.kind === 'closer' ? 0.06 : 0.02);
        break;
      }
      case 'top': {
        // the debris field like a map: over the impact and the subject, rising, turning slowly
        _c.copy(sc.impact).lerp(sc.subject, 0.5);
        if (this.fresh) this.centre.copy(_c);
        else smoothDampVec3(this.centre, _c, this.centreVel, 0.5, dt);
        const h = clamp(40 + sc.radius * 1.5, 40, 80) + 1.2 * this.t;
        const a = this.a0 + 0.12 * this.t;
        p.copy(this.centre);
        p.y = Math.max(this.centre.y, groundAt(ctx, p.x, p.z)) + h;
        _up.set(Math.sin(a), 0, Math.cos(a));
        this.pose.fov = 50 - 4 * smooth01(this.t / 4);
        this.pose.lookAt(this.centre, 0, _up);
        break;
      }
    }
    this.fresh = false;
    return this.pose;
  }

  shift(dx: number, dz: number): void {
    this.sc.shift(dx, dz);
    for (const s of [this.side, this.orbit, this.witness]) s.shift(dx, dz);
    for (const v of [this.pose.pos, this.aim, this.anchor, this.centre]) {
      v.x -= dx;
      v.z -= dz;
    }
  }
}
