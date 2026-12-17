import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { CamPose, camGround, noise1, smooth01, smoothDamp, smoothDampVec3, type SpringState } from '../camMath';
import { castSolid, Occluder } from '../Occluder';
import { len2 } from '../../core/math';

/**
 * F03 · Director camera: the shot library (T2). Every shot is a lens with a grammar: where it stands, what it looks
 * at, how it moves. All of it runs on REAL time (the world may crawl at 25 % while the lens keeps moving) and writes a
 * CamPose in LOCAL coordinates. Shots read a shared ShotScene (the moment, the subject, the line of action) that the
 * director keeps current and shifts on the floating origin. Reused by F12's auto-edited replays.
 *
 *  anticipation  pre-placed lens near the impact, low, looking back at what is coming (plane, meteor, landing car)
 *  track         bumper-height lens racing alongside the subject (1.2 m above the ground, 6–12 m to the side)
 *  orbit         swing round the blast (radius 2.5R, height 0.4R, 0.6–1.2 rad/s, 4° dutch)
 *  flyby         lens 300 m ahead on the subject's path, 30 m to the side: it pans as the thing roars past
 *  wide          establishing: 3–6R away, 0.8R up, a slow dolly in
 *  top           60 m straight down, slow spin
 *  witness       a bystander's phone: head height, handheld, startled, pinch-zoom (the overlay adds the 9:16 frame)
 *
 * W04 giants (kilometre-scale subjects; they read ShotScene.g*, only the director's giant sequence uses them):
 *  timber        the felled giant in profile, side-on to its fall, ~1 H away (low, or a high 3/4 every other take)
 *  worm          at its foot, looking straight up the trunk as it goes over (ultra wide, handheld)
 *  crown         a lens in the drop zone looking up at the crown coming down out of the sky at it
 *  trunk         after the landing: low at the crown end looking back down the trunk, craning up into a 3/4 aerial
 */

export type ShotKind = 'anticipation' | 'track' | 'orbit' | 'flyby' | 'wide' | 'top' | 'witness' | 'timber' | 'worm' | 'crown' | 'trunk';
/** The shots a command may force (the giant shots need a falling giant: `director giant`). */
export const SHOT_KINDS: readonly ShotKind[] = ['anticipation', 'track', 'orbit', 'flyby', 'wide', 'top', 'witness'];

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _up = new THREE.Vector3();
const _sd = new THREE.Vector3();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _q = new THREE.Quaternion();
const DEG = Math.PI / 180;
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** What the shots frame. The director owns it (fills it at the take-over, keeps the subject live, shifts it). */
export class ShotScene {
  /** The moment's point: blast centre, predicted impact, watched point (LOCAL). */
  readonly impact = new THREE.Vector3();
  /** Size of the moment (m): blast radius, crash size. */
  radius = 10;
  /** The live subject (smoothed, LOCAL) and its on-screen velocity (m per REAL second: slow in slow-mo). */
  readonly subject = new THREE.Vector3();
  readonly subjectVel = new THREE.Vector3();
  hasSubject = false;
  /** Subject length (m): car 4.5, jumbo 70. */
  subjectSize = 4.5;
  /** The subject flies (plane, hero): no bumper-height lenses. */
  flying = false;
  /** Line of action (horizontal unit vector) and the side of it every lens stays on (180° rule). */
  readonly line = new THREE.Vector3(0, 0, 1);
  side: 1 | -1 = 1;
  /** Real seconds to the predicted impact (< 0 = unknown or passed). */
  eta = -1;
  /** The impact happened (real seconds since, < 0 = not yet). */
  sinceImpact = -1;
  /** A bystander's spot near the impact (LOCAL, on the ground), when there is one. */
  readonly witness = new THREE.Vector3();
  hasWitness = false;
  /** 'side' requests (D03 collapses): the wide shot goes exactly side-on. */
  sideOn = false;
  /** Sight checks (≈ raycasts) still allowed this frame; the director refills it every frame. */
  budget = 4;
  /**
   * W04 giants (giant shots only): base on the ground (LOCAL), unit horizontal fall direction, height (m) and the live
   * tip / crown (LOCAL). The director fills them for its giant sequence (`impact` = the predicted crown landing).
   */
  readonly gBase = new THREE.Vector3();
  readonly gDir = new THREE.Vector3(1, 0, 0);
  readonly gTip = new THREE.Vector3();
  gH = 0;

  shift(dx: number, dz: number): void {
    for (const v of [this.impact, this.subject, this.witness, this.gBase, this.gTip]) {
      v.x -= dx;
      v.z -= dz;
    }
  }

  /** Horizontal unit vector from the line of action toward the lens side. */
  sideDir(out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.line.z * this.side, 0, -this.line.x * this.side);
  }
}

/** Drivable / walkable surface or water, whichever is higher (LOCAL). */
export function groundAt(ctx: GameContext, x: number, z: number): number {
  let g = NaN;
  try {
    g = camGround(ctx, x, z);
  } catch {
    /* world not ready */
  }
  const w = CONFIG.world.waterLevel;
  return Number.isFinite(g) ? Math.max(g, w) : w;
}

/**
 * Where the static world blocks the segment a→b (distance from a), or Infinity when the lens sees b. One castSolid
 * near the player (buildings, terrain colliders) + a coarse height profile for far hills (terrain colliders only exist
 * near the player). Costs one unit of the scene's per-frame budget; without budget it answers "clear".
 */
export function sight(ctx: GameContext, sc: ShotScene, a: THREE.Vector3, b: THREE.Vector3, slack = 2): number {
  if (sc.budget <= 0) return Infinity;
  sc.budget--;
  const dir = _sd.subVectors(b, a);
  const len = dir.length();
  if (len < 0.5) return Infinity;
  dir.divideScalar(len);
  const hit = castSolid(ctx, a, dir, Math.max(0.1, len - slack));
  if (hit !== null) return hit;
  for (let i = 1; i <= 5; i++) {
    const k = i / 6;
    if (groundAt(ctx, a.x + dir.x * len * k, a.z + dir.z * len * k) > a.y + dir.y * len * k + 0.5) return len * k;
  }
  return Infinity;
}

/** Rotate a horizontal vector about +Y (radians, + = toward +X from +Z). */
function yawRotate(v: THREE.Vector3, a: number, out: THREE.Vector3): THREE.Vector3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  return out.set(v.x * c + v.z * s, 0, -v.x * s + v.z * c);
}

export abstract class Shot {
  abstract readonly kind: ShotKind;
  readonly pose = new CamPose();
  /** Real seconds since begin(). */
  t = 0;
  /** Preferred length (s); the director holds pre-shots until the impact and may cut any shot early. */
  length = 3;
  /** Finished by itself (a flyby that has passed). */
  done = false;
  /** Every cached world-space point (floating origin). */
  protected readonly pts: THREE.Vector3[] = [this.pose.pos];
  private readonly seed = Math.random() * 100;

  protected keep(v: THREE.Vector3): THREE.Vector3 {
    this.pts.push(v);
    return v;
  }

  begin(ctx: GameContext, sc: ShotScene): void {
    this.t = 0;
    this.done = false;
    this.place(ctx, sc);
    this.frame(ctx, sc, 0);
  }

  step(ctx: GameContext, sc: ShotScene, dt: number): CamPose {
    this.t += dt;
    this.frame(ctx, sc, dt);
    return this.pose;
  }

  shift(dx: number, dz: number): void {
    for (const p of this.pts) {
      p.x -= dx;
      p.z -= dz;
    }
  }

  /** Smooth per-shot noise in [-1, 1]. */
  protected n(t: number, k: number): number {
    return noise1(t, this.seed + k * 13.7);
  }

  protected abstract place(ctx: GameContext, sc: ShotScene): void;
  protected abstract frame(ctx: GameContext, sc: ShotScene, dt: number): void;
}

// ─────────────────────────────── anticipation ───────────────────────────────
/** A lens waiting at the impact point, low, looking back at what is coming: you see it arrive. */
export class AnticipationShot extends Shot {
  readonly kind = 'anticipation' as const;
  private readonly aim = this.keep(new THREE.Vector3());
  private readonly aimVel = new THREE.Vector3();
  private readonly fovS: SpringState = { v: 0 };
  // the impact's dolly zoom (vertigo): lens backs away while the lens narrows, the fireball keeps its size
  private readonly lens0 = this.keep(new THREE.Vector3());
  private readonly back = new THREE.Vector3();
  private zoomFrom = -1;
  private dist0 = 0;
  private dolly = 0;

  protected place(ctx: GameContext, sc: ShotScene): void {
    this.zoomFrom = -1;
    // incoming direction: from the impact toward the subject (else back along the line of action)
    if (sc.hasSubject) _a.subVectors(sc.subject, sc.impact).setY(0);
    else _a.set(0, 0, 0);
    if (_a.lengthSq() < 1) _a.copy(sc.line).negate();
    _a.normalize();
    const R = sc.radius;
    const gy = groundAt(ctx, sc.impact.x, sc.impact.z);
    const agl = Math.max(0, sc.impact.y - gy);
    // 25–60 m for ground impacts; a spire top 150 m up needs the lens further back for a sane angle up
    const dist = clamp(Math.max(25 + R * 1.2, agl * 0.75), 25, 260);
    const h = clamp(2 + R * 0.15, 2, 8);
    _c.copy(sc.impact).setY(sc.impact.y + Math.min(2, R * 0.2));
    let bestD = -1;
    const p = this.pose.pos;
    for (const deg of [35, 55, 18]) {
      // beyond the impact, a 3/4 view on our side: the target in the foreground, the subject coming at it (and at us)
      yawRotate(_a, sc.side * deg * DEG, _b);
      _d.copy(sc.impact).addScaledVector(_b, -dist);
      _d.y = groundAt(ctx, _d.x, _d.z) + h;
      const blocked = sight(ctx, sc, _d, _c);
      if (blocked === Infinity) {
        p.copy(_d);
        bestD = Infinity;
        break;
      }
      if (blocked > bestD) {
        bestD = blocked;
        p.copy(_d);
      }
    }
    this.target(sc, this.aim);
    this.aimVel.set(0, 0, 0);
    this.pose.fov = this.wantFov(sc);
    this.fovS.v = 0;
  }

  /** What the lens looks at: between the incoming subject and the impact, the fireball once it hits. */
  private target(sc: ShotScene, out: THREE.Vector3): THREE.Vector3 {
    const R = sc.radius;
    if (sc.sinceImpact >= 0) {
      out.copy(sc.impact).y += Math.min(R * 0.3, 12);
    } else if (sc.hasSubject) {
      // both read, converging on the impact as the subject arrives
      out.lerpVectors(sc.impact, sc.subject, sc.eta > 0 ? clamp(sc.eta / 3, 0.25, 0.62) : 0.2);
    } else {
      // nothing to see yet (a meteor's sky, a watched point): look up over the point, down as it arrives
      out.copy(sc.impact).y += 2 + (40 + R * 2) * (sc.eta > 0 ? clamp(sc.eta / 4, 0, 1) : 0.35);
    }
    return out;
  }

  private wantFov(sc: ShotScene): number {
    if (!sc.hasSubject || sc.sinceImpact >= 0) return 52;
    // wide enough to hold the incoming subject AND the impact point
    _a.subVectors(sc.subject, this.pose.pos).normalize();
    _b.subVectors(sc.impact, this.pose.pos).normalize();
    const ang = Math.acos(clamp(_a.dot(_b), -1, 1)) / DEG;
    return clamp(ang * 1.35 + 24, 32, 74);
  }

  protected frame(ctx: GameContext, sc: ShotScene, dt: number): void {
    smoothDampVec3(this.aim, this.target(sc, _c), this.aimVel, sc.sinceImpact >= 0 ? 0.18 : 0.32, dt);
    if (sc.sinceImpact >= 0) this.vertigo(ctx, sc);
    else this.pose.fov = smoothDamp(this.pose.fov, this.wantFov(sc), this.fovS, 0.45, dt);
    // a breath of handheld: the lens is somebody's, on a tripod in the wind
    this.pose.lookAt(this.aim, this.n(this.t * 0.4, 1) * 0.012);
  }

  /** The hit: zoom in 16° while dollying back so the fireball keeps its size and the world behind it stretches. */
  private vertigo(ctx: GameContext, sc: ShotScene): void {
    const p = this.pose.pos;
    if (this.zoomFrom < 0) {
      this.zoomFrom = this.pose.fov;
      this.lens0.copy(p);
      this.back.subVectors(p, sc.impact).setY(0);
      const h = this.back.length();
      if (h < 0.5) this.back.set(0, 0, 1);
      else this.back.divideScalar(h);
      this.dist0 = Math.max(5, p.distanceTo(sc.impact));
      const f1 = Math.max(12, this.zoomFrom - 16);
      const want = this.dist0 * (Math.tan((this.zoomFrom * DEG) / 2) / Math.tan((f1 * DEG) / 2) - 1);
      // never back through a wall
      _d.copy(p).addScaledVector(this.back, want + 1);
      const hit = sight(ctx, sc, p, _d, 0);
      this.dolly = hit === Infinity ? want : Math.max(0, hit - 1);
    }
    const k = smooth01(sc.sinceImpact / 1.1);
    const f = Math.max(12, this.zoomFrom - 16 * k);
    const d = this.dist0 * (Math.tan((this.zoomFrom * DEG) / 2) / Math.tan((f * DEG) / 2) - 1);
    p.copy(this.lens0).addScaledVector(this.back, Math.min(this.dolly, d));
    const g = groundAt(ctx, p.x, p.z) + 1;
    if (p.y < g) p.y = g;
    this.pose.fov = f;
  }
}

// ─────────────────────────────── low track ───────────────────────────────
/** Bumper-height tracking lens alongside the subject, matching its speed (24–35 mm look). */
export class TrackShot extends Shot {
  readonly kind = 'track' as const;
  private readonly vel = new THREE.Vector3();
  private readonly aim = this.keep(new THREE.Vector3());
  private readonly aimVel = new THREE.Vector3();
  private readonly yS: SpringState = { v: 0 };
  private off = 8;

  protected place(ctx: GameContext, sc: ShotScene): void {
    this.off = clamp(6 + sc.subjectSize * 0.6, 6, 12);
    this.desired(ctx, sc, this.pose.pos);
    this.vel.set(0, 0, 0);
    this.yS.v = 0;
    this.aim.copy(sc.subject);
    this.aimVel.set(0, 0, 0);
  }

  private desired(ctx: GameContext, sc: ShotScene, out: THREE.Vector3): THREE.Vector3 {
    sc.sideDir(_a);
    const speed = len2(sc.subjectVel.x, sc.subjectVel.z);
    out.copy(sc.subject).addScaledVector(_a, this.off).addScaledVector(sc.line, -(2 + speed * 0.06));
    // bumper height, but never so far below a jumping car that it becomes a dot
    out.y = Math.max(groundAt(ctx, out.x, out.z) + 1.2, sc.subject.y - 18);
    return out;
  }

  protected frame(ctx: GameContext, sc: ShotScene, dt: number): void {
    const p = this.pose.pos;
    if (dt > 0) {
      // ride with the subject, settle toward the side offset
      p.x += sc.subjectVel.x * dt;
      p.z += sc.subjectVel.z * dt;
      this.desired(ctx, sc, _b);
      const y = p.y;
      smoothDampVec3(p, _b, this.vel, 0.35, dt);
      p.y = smoothDamp(y, _b.y, this.yS, 0.12, dt);
      const floor = groundAt(ctx, p.x, p.z) + 0.6;
      if (p.y < floor) p.y = floor;
    }
    _c.copy(sc.subject).addScaledVector(sc.subjectVel, 0.12);
    smoothDampVec3(this.aim, _c, this.aimVel, 0.07, dt);
    this.pose.fov = 58 + clamp((sc.subject.y - p.y) / 25, 0, 1) * 12;
    this.pose.lookAt(this.aim, -sc.side * 0.025);
  }
}

// ─────────────────────────────── orbit ───────────────────────────────
/** Swing round the blast: radius 2.5R (min 10 m), height 0.4R, 0.6–1.2 rad/s, 4° dutch. */
export class OrbitShot extends Shot {
  readonly kind = 'orbit' as const;
  private readonly focus = this.keep(new THREE.Vector3());
  private readonly focusVel = new THREE.Vector3();
  private readonly desiredP = this.keep(new THREE.Vector3());
  private readonly occ = new Occluder();
  private a0 = 0;
  private dir = 1;
  private r = 10;
  private h = 3;
  private w = 0.8;

  protected place(ctx: GameContext, sc: ShotScene): void {
    const R = sc.radius;
    this.r = Math.max(10, 2.5 * R);
    this.h = Math.max(2.5, 0.4 * R);
    this.w = clamp(13 / this.r, 0.6, 1.2);
    sc.sideDir(_a);
    // start on our side of the line, a little toward where the action came from (3/4)
    yawRotate(_a, -sc.side * 0.35, _b);
    this.a0 = Math.atan2(_b.x, _b.z);
    // swing toward open space (two sight checks); a tie keeps the side's natural direction
    _c.copy(sc.impact).y += this.h;
    const open = (a: number) => {
      _d.set(sc.impact.x + Math.sin(a) * this.r, sc.impact.y + this.h, sc.impact.z + Math.cos(a) * this.r);
      return sight(ctx, sc, _c, _d, 0.5);
    };
    const l = open(this.a0 + 0.9);
    const r = open(this.a0 - 0.9);
    this.dir = l === r ? sc.side : l > r ? 1 : -1;
    this.focus.copy(sc.impact).y += Math.min(R * 0.35, 12);
    this.focusVel.set(0, 0, 0);
    this.occ.reset();
  }

  protected frame(ctx: GameContext, sc: ShotScene, dt: number): void {
    const R = sc.radius;
    // frame the fireball; drift toward a wreck flying out of it
    _c.copy(sc.impact).y += Math.min(R * 0.35, 12);
    if (sc.hasSubject && sc.subject.distanceToSquared(sc.impact) < 9 * R * R + 400) _c.lerp(sc.subject, 0.35);
    smoothDampVec3(this.focus, _c, this.focusVel, 0.3, dt);
    const a = this.a0 + this.dir * this.w * this.t;
    const d = this.desiredP.set(sc.impact.x + Math.sin(a) * this.r, sc.impact.y + this.h, sc.impact.z + Math.cos(a) * this.r);
    const floor = groundAt(ctx, d.x, d.z) + 1.2;
    if (d.y < floor) d.y = floor;
    if (sc.budget > 0) {
      sc.budget--;
      this.occ.apply(ctx, this.focus, d, dt, this.pose.pos);
    } else this.pose.pos.copy(d);
    const f2 = groundAt(ctx, this.pose.pos.x, this.pose.pos.z) + 0.5;
    if (this.pose.pos.y < f2) this.pose.pos.y = f2;
    const roll = this.dir * 4 * DEG * smooth01(this.t / 0.6);
    this.pose.fov = lerp(56, 49, smooth01(this.t / Math.max(1, this.length)));
    this.pose.lookAt(this.focus, roll);
  }
}

// ─────────────────────────────── flyby ───────────────────────────────
/** A lens planted ahead on the path, to the side: zoomed in on the approach, whip-panning as it passes. */
export class FlybyShot extends Shot {
  readonly kind = 'flyby' as const;
  private readonly aim = this.keep(new THREE.Vector3());
  private readonly aimVel = new THREE.Vector3();
  private readonly fovS: SpringState = { v: 0 };
  private readonly dir3 = new THREE.Vector3();
  private passT = 3;

  protected place(ctx: GameContext, sc: ShotScene): void {
    const v = sc.subjectVel;
    const speed = v.length();
    if (speed > 5) this.dir3.copy(v).divideScalar(speed);
    else this.dir3.copy(sc.line);
    const ahead = clamp(Math.max(speed, 20) * 3.2, 60, 300);
    sc.sideDir(_a);
    const p = this.pose.pos.copy(sc.subject).addScaledVector(this.dir3, ahead).addScaledVector(_a, 30 + sc.subjectSize * 0.3);
    const g = groundAt(ctx, p.x, p.z);
    p.y = sc.flying ? Math.max(p.y - 6, g + 4) : g + 2.5;
    this.passT = ahead / Math.max(speed, 20);
    this.length = clamp(this.passT + 1.3, 1.2, 6);
    this.aim.copy(sc.subject);
    this.aimVel.set(0, 0, 0);
    this.fovS.v = 0;
    this.pose.fov = this.wantFov(sc);
  }

  private wantFov(sc: ShotScene): number {
    const d = Math.max(1, sc.subject.distanceTo(this.pose.pos));
    return clamp((2 * Math.atan((sc.subjectSize * 1.4) / d)) / DEG, 14, 62);
  }

  protected frame(_ctx: GameContext, sc: ShotScene, dt: number): void {
    smoothDampVec3(this.aim, sc.subject, this.aimVel, 0.05, dt);
    this.pose.fov = smoothDamp(this.pose.fov, this.wantFov(sc), this.fovS, 0.15, dt);
    this.pose.lookAt(this.aim, this.n(this.t * 0.7, 2) * 0.01);
    if (this.t > this.passT + 1.2) this.done = true;
  }
}

// ─────────────────────────────── wide ───────────────────────────────
/** Establishing: 3–6R away, 0.8R up, a slow dolly in. Side-on for collapse requests. */
export class WideShot extends Shot {
  readonly kind = 'wide' as const;
  private readonly base = this.keep(new THREE.Vector3());
  private readonly aim = this.keep(new THREE.Vector3());
  private readonly aimVel = new THREE.Vector3();

  protected place(ctx: GameContext, sc: ShotScene): void {
    const R = sc.radius;
    const dist = sc.sideOn ? clamp(2.8 * R, 25, 600) : clamp(4.5 * R, 28, 900);
    const h = sc.sideOn ? Math.max(4, 0.5 * R) : Math.max(6, 0.8 * R);
    sc.sideDir(_a);
    if (!sc.sideOn) _a.multiplyScalar(0.8).addScaledVector(sc.line, -0.6).normalize(); // 3/4 from behind the action
    _c.copy(sc.impact).y += Math.max(2, 0.4 * R);
    let bestD = -1;
    for (const deg of sc.sideOn ? [0, 12, -12] : [0, 25, -25]) {
      yawRotate(_a, deg * DEG, _b);
      for (let lift = 0; lift < 2; lift++) {
        _d.copy(sc.impact).addScaledVector(_b, dist);
        _d.y = Math.max(groundAt(ctx, _d.x, _d.z) + 3, sc.impact.y + h * (lift ? 2.2 : 1));
        const blocked = sight(ctx, sc, _d, _c);
        if (blocked > bestD) {
          bestD = blocked;
          this.base.copy(_d);
        }
        if (blocked === Infinity) break;
      }
      if (bestD === Infinity) break;
    }
    if (bestD < 0) this.base.copy(sc.impact).addScaledVector(_a, dist).setY(sc.impact.y + h);
    this.aim.copy(_c);
    this.aimVel.set(0, 0, 0);
  }

  protected frame(ctx: GameContext, sc: ShotScene, dt: number): void {
    const R = sc.radius;
    // slow dolly in (2 %/s) with a drifting crane
    const p = this.pose.pos.lerpVectors(this.base, sc.impact, Math.min(0.25, 0.02 * this.t));
    p.y += this.n(this.t * 0.25, 3) * 0.6;
    const g = groundAt(ctx, p.x, p.z) + 1.5;
    if (p.y < g) p.y = g;
    _c.copy(sc.impact).y += Math.max(2, 0.4 * R);
    smoothDampVec3(this.aim, _c, this.aimVel, 0.4, dt);
    this.pose.fov = lerp(50, 44, smooth01(this.t / Math.max(1, this.length)));
    this.pose.lookAt(this.aim, 0);
  }
}

// ─────────────────────────────── top ───────────────────────────────
/** Straight down from 60 m (more for huge moments), turning slowly: the debris field reads like a map. */
export class TopShot extends Shot {
  readonly kind = 'top' as const;
  private h = 60;
  private a0 = 0;

  protected place(_ctx: GameContext, sc: ShotScene): void {
    this.h = clamp(Math.max(60, 2.6 * sc.radius), 60, 900);
    this.a0 = Math.atan2(sc.line.x, sc.line.z);
  }

  protected frame(ctx: GameContext, sc: ShotScene, _dt: number): void {
    const a = this.a0 + 0.12 * this.t;
    const p = this.pose.pos.copy(sc.impact);
    p.y = Math.max(sc.impact.y, groundAt(ctx, p.x, p.z)) + this.h + 1.5 * this.t;
    _up.set(Math.sin(a), 0, Math.cos(a));
    this.pose.fov = 52;
    this.pose.lookAt(sc.impact, 0, _up);
  }
}

// ─────────────────────────────── witness ───────────────────────────────
/** Somebody in the crowd filmed it on their phone: head height, handheld, startled, a pinch-zoom. */
export class WitnessShot extends Shot {
  readonly kind = 'witness' as const;
  private readonly head = this.keep(new THREE.Vector3());
  private readonly aim = this.keep(new THREE.Vector3());
  private readonly aimVel = new THREE.Vector3();

  protected place(ctx: GameContext, sc: ShotScene): void {
    if (sc.hasWitness) _a.copy(sc.witness);
    else _a.copy(sc.impact).addScaledVector(sc.sideDir(_b), 32);
    // 22–45 m from the impact (closer and the phone would be in the fireball)
    _b.subVectors(_a, sc.impact).setY(0);
    const d = _b.length();
    if (d < 1) sc.sideDir(_b);
    else _b.divideScalar(d);
    const dist = clamp(d, 22 + sc.radius * 0.6, 45 + sc.radius);
    this.head.copy(sc.impact).addScaledVector(_b, dist);
    this.head.y = groundAt(ctx, this.head.x, this.head.z) + 1.62;
    this.aim.copy(sc.impact).y += Math.max(1, sc.radius * 0.4);
    this.aimVel.set(0, 0, 0);
  }

  protected frame(_ctx: GameContext, sc: ShotScene, dt: number): void {
    const t = this.t;
    // startled at the boom, then the shaky hold of somebody who can't believe it
    const jolt = t < 0.5 ? (1 - t / 0.5) * 0.14 : 0;
    const p = this.pose.pos.copy(this.head);
    p.x += this.n(t * 0.9, 4) * 0.05 + this.n(t * 9, 5) * jolt;
    p.y += this.n(t * 1.1, 6) * 0.04 + this.n(t * 8.5, 7) * jolt;
    p.z += this.n(t * 0.8, 8) * 0.05 + this.n(t * 9.5, 9) * jolt;
    _c.copy(sc.impact).y += clamp(sc.radius * 0.5, 1, 40);
    smoothDampVec3(this.aim, _c, this.aimVel, 0.35, dt);
    // pinch-zoom after a second
    this.pose.fov = lerp(66, 48, smooth01((t - 0.9) / 0.5));
    this.pose.lookAt(this.aim, this.n(t * 0.6, 10) * 0.035);
    _e.set(this.n(t * 1.7, 11) * 0.012 + this.n(t * 11, 12) * jolt * 0.12, this.n(t * 1.5, 13) * 0.014, 0, 'YXZ');
    this.pose.quat.multiply(_q.setFromEuler(_e));
  }
}


// ─────────────────────────────── W04 giants ───────────────────────────────
/** Centre of the arc the falling trunk sweeps (LOCAL). */
function arcCentre(sc: ShotScene, out: THREE.Vector3): THREE.Vector3 {
  const H = sc.gH;
  out.copy(sc.gBase).addScaledVector(sc.gDir, 0.4 * H);
  out.y = sc.gBase.y + 0.4 * H;
  return out;
}

/** The felled giant in profile: side-on to its fall, ~1 H out, low on the ground (every other take: a high 3/4). */
export class TimberShot extends Shot {
  readonly kind = 'timber' as const;
  private readonly from = this.keep(new THREE.Vector3());
  private readonly aim = this.keep(new THREE.Vector3());
  private readonly aimVel = new THREE.Vector3();
  /** Horizontal unit dolly direction (a direction, not a point: no origin shift). */
  private readonly push = new THREE.Vector3();
  private dist = 1000;
  private fov0 = 55;
  private high = false;
  private takes = 0;

  /** A new giant: its first profile is the low one. */
  newSequence(): void {
    this.takes = 0;
  }

  protected place(ctx: GameContext, sc: ShotScene): void {
    const H = Math.max(40, sc.gH);
    this.high = this.takes++ % 2 === 1;
    sc.sideDir(_a);
    arcCentre(sc, _c);
    this.dist = clamp((this.high ? 1.1 : 0.95) * H, 240, 3400);
    const back = (this.high ? 0.3 : 0.12) * H;
    const lift = this.high ? 0.45 * H : clamp(0.02 * H, 2, 60);
    const p = this.from;
    let best = -1;
    for (const deg of this.high ? [0, 22] : [0, 18, -18]) {
      yawRotate(_a, sc.side * deg * DEG, _b);
      _d.copy(_c).addScaledVector(_b, this.dist).addScaledVector(sc.gDir, -back);
      _d.y = groundAt(ctx, _d.x, _d.z) + lift;
      const blocked = sight(ctx, sc, _d, _c);
      if (blocked > best) {
        best = blocked;
        p.copy(_d);
      }
      if (blocked === Infinity) break;
    }
    // a ridge between the low lens and the giant: up onto it
    if (best !== Infinity && !this.high) p.y += 0.12 * H;
    this.push.subVectors(_c, p).setY(0);
    if (this.push.lengthSq() < 1e-6) this.push.copy(sc.gDir);
    this.push.normalize();
    this.aim.copy(_c);
    this.aimVel.set(0, 0, 0);
    this.pose.pos.copy(p);
    this.fov0 = this.fit(sc, p, _c);
    this.pose.fov = this.fov0;
  }

  /** FOV that holds the base, the top and the landing zone around `aim`, seen from `p` (conservative: vertical). */
  private fit(sc: ShotScene, p: THREE.Vector3, aim: THREE.Vector3): number {
    const H = sc.gH;
    _a.subVectors(aim, p).normalize();
    let worst = 0;
    for (let i = 0; i < 3; i++) {
      _b.copy(sc.gBase);
      if (i === 1) _b.y += H;
      else if (i === 2) _b.addScaledVector(sc.gDir, H);
      _b.sub(p).normalize();
      const ang = Math.acos(clamp(_a.dot(_b), -1, 1));
      if (ang > worst) worst = ang;
    }
    return clamp(((2 * worst) / DEG) * 1.1, 36, 80);
  }

  protected frame(ctx: GameContext, sc: ShotScene, dt: number): void {
    const H = sc.gH;
    // the aim drifts with the lean: between the arc's centre and the middle of the trunk
    arcCentre(sc, _d);
    _c.addVectors(sc.gBase, sc.gTip).multiplyScalar(0.5).lerp(_d, 0.45);
    smoothDampVec3(this.aim, _c, this.aimVel, 0.6, dt);
    // a slow push-in and a breath of crane
    const p = this.pose.pos.copy(this.from).addScaledVector(this.push, this.dist * Math.min(0.15, 0.025 * this.t));
    p.y += this.n(this.t * 0.2, 1) * 0.004 * H;
    const g = groundAt(ctx, p.x, p.z) + 1.5;
    if (p.y < g) p.y = g;
    this.pose.fov = this.fov0 - 4 * smooth01(this.t / Math.max(1, this.length));
    this.pose.lookAt(this.aim, this.high ? sc.side * 2.5 * DEG : this.n(this.t * 0.3, 2) * 0.006);
  }
}

/** At the giant's foot, looking up the trunk as it goes over: ultra wide, handheld, the ground shaking. */
export class WormShot extends Shot {
  readonly kind = 'worm' as const;
  private readonly aim = this.keep(new THREE.Vector3());
  private readonly aimVel = new THREE.Vector3();

  protected place(ctx: GameContext, sc: ShotScene): void {
    const H = Math.max(40, sc.gH);
    sc.sideDir(_a);
    // beside the trunk, a little behind the fall: it leans away from us, overhead
    const p = this.pose.pos.copy(sc.gBase).addScaledVector(_a, 0.13 * H + 30).addScaledVector(sc.gDir, -0.05 * H);
    p.y = groundAt(ctx, p.x, p.z) + 1.6;
    this.aim.lerpVectors(sc.gBase, sc.gTip, 0.62);
    this.aimVel.set(0, 0, 0);
    this.pose.fov = 84;
  }

  protected frame(_ctx: GameContext, sc: ShotScene, dt: number): void {
    _c.lerpVectors(sc.gBase, sc.gTip, 0.62);
    smoothDampVec3(this.aim, _c, this.aimVel, 0.3, dt);
    this.pose.fov = lerp(84, 74, smooth01(this.t / Math.max(1, this.length)));
    // handheld in an earthquake
    this.pose.lookAt(this.aim, this.n(this.t * 0.8, 3) * 0.03 + this.n(this.t * 7, 4) * 0.006);
  }
}

/** A lens in the drop zone, low, looking up at the crown coming down at it; at the hit it punches in. */
export class CrownShot extends Shot {
  readonly kind = 'crown' as const;
  private readonly aim = this.keep(new THREE.Vector3());
  private readonly aimVel = new THREE.Vector3();
  private readonly fovS: SpringState = { v: 0 };
  private hitFov = -1;

  protected place(ctx: GameContext, sc: ShotScene): void {
    const H = Math.max(40, sc.gH);
    sc.sideDir(_a);
    const p = this.pose.pos;
    let best = -1;
    // beside the landing zone on our side, a little beyond it: the crown comes down toward the lens
    for (const k of [1, 1.5]) {
      _d.copy(sc.impact).addScaledVector(_a, (0.28 * H + 40) * k).addScaledVector(sc.gDir, 0.1 * H);
      _d.y = groundAt(ctx, _d.x, _d.z) + 2;
      const blocked = sight(ctx, sc, _d, sc.gTip);
      if (blocked > best) {
        best = blocked;
        p.copy(_d);
      }
      if (blocked === Infinity) break;
    }
    this.hitFov = -1;
    this.target(sc, this.aim);
    this.aimVel.set(0, 0, 0);
    this.fovS.v = 0;
    this.pose.fov = this.wantFov(sc);
  }

  private target(sc: ShotScene, out: THREE.Vector3): THREE.Vector3 {
    if (sc.sinceImpact >= 0) {
      out.copy(sc.impact);
      out.y += 0.03 * sc.gH;
      return out;
    }
    return out.lerpVectors(sc.impact, sc.gTip, sc.eta > 0 ? clamp(sc.eta / 4, 0.35, 0.75) : 0.3);
  }

  /** Wide enough to hold the crown and the spot it will hit. */
  private wantFov(sc: ShotScene): number {
    _a.subVectors(sc.gTip, this.pose.pos).normalize();
    _b.subVectors(sc.impact, this.pose.pos).normalize();
    return clamp((Math.acos(clamp(_a.dot(_b), -1, 1)) / DEG) * 1.3 + 22, 40, 88);
  }

  protected frame(_ctx: GameContext, sc: ShotScene, dt: number): void {
    smoothDampVec3(this.aim, this.target(sc, _c), this.aimVel, sc.sinceImpact >= 0 ? 0.2 : 0.35, dt);
    if (sc.sinceImpact >= 0) {
      if (this.hitFov < 0) this.hitFov = this.pose.fov;
      this.pose.fov = Math.max(30, this.hitFov - 14 * smooth01(sc.sinceImpact / 1.2));
    } else this.pose.fov = smoothDamp(this.pose.fov, this.wantFov(sc), this.fovS, 0.5, dt);
    this.pose.lookAt(this.aim, this.n(this.t * 0.5, 5) * 0.015);
  }
}

/** After the landing: low at the crown end looking back down the fallen trunk, craning up into a 3/4 aerial of it. */
export class TrunkShot extends Shot {
  readonly kind = 'trunk' as const;
  private readonly p0 = this.keep(new THREE.Vector3());
  private readonly p1 = this.keep(new THREE.Vector3());
  private readonly a0 = this.keep(new THREE.Vector3());
  private readonly a1 = this.keep(new THREE.Vector3());

  protected place(ctx: GameContext, sc: ShotScene): void {
    const H = Math.max(40, sc.gH);
    sc.sideDir(_a);
    const p0 = this.p0.copy(sc.gBase).addScaledVector(sc.gDir, 1.1 * H).addScaledVector(_a, 0.14 * H);
    p0.y = groundAt(ctx, p0.x, p0.z) + clamp(0.025 * H, 3, 80);
    const a0 = this.a0.copy(sc.gBase).addScaledVector(sc.gDir, 0.35 * H);
    a0.y = groundAt(ctx, a0.x, a0.z) + 0.04 * H;
    const p1 = this.p1.copy(sc.gBase).addScaledVector(sc.gDir, 0.8 * H).addScaledVector(_a, 0.55 * H);
    p1.y = Math.max(groundAt(ctx, p1.x, p1.z) + 20, sc.gBase.y + 0.45 * H);
    const a1 = this.a1.copy(sc.gBase).addScaledVector(sc.gDir, 0.5 * H);
    a1.y = groundAt(ctx, a1.x, a1.z);
  }

  protected frame(ctx: GameContext, sc: ShotScene, _dt: number): void {
    const k = smooth01(this.t / Math.max(1, this.length));
    const p = this.pose.pos.lerpVectors(this.p0, this.p1, k);
    const g = groundAt(ctx, p.x, p.z) + 2;
    if (p.y < g) p.y = g;
    _c.lerpVectors(this.a0, this.a1, k);
    this.pose.fov = lerp(58, 50, k);
    this.pose.lookAt(_c, sc.side * 2 * DEG * (1 - k));
  }
}

/** One instance of every shot (reused; no allocation per take-over). */
export function createShots(): Record<ShotKind, Shot> {
  return {
    anticipation: new AnticipationShot(),
    track: new TrackShot(),
    orbit: new OrbitShot(),
    flyby: new FlybyShot(),
    wide: new WideShot(),
    top: new TopShot(),
    witness: new WitnessShot(),
    timber: new TimberShot(),
    worm: new WormShot(),
    crown: new CrownShot(),
    trunk: new TrunkShot(),
  };
}
