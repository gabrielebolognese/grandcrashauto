import * as THREE from 'three';
import { CONFIG } from '../../config';
import { RAPIER } from '../../core/Physics';
import type { GameContext, TrailHandle } from '../../game/contracts';
import { PL } from './config';

/** A gravity source (LOCAL centre): surface acceleration g at radius R, falling off as (R / r)². */
export interface Source {
  c: THREE.Vector3;
  R: number;
  g: number;
}

interface Tag {
  /** Seconds tagged as orbiting. */
  t: number;
  /** A fire trail while it re-enters (pooled dummy). */
  trail: TrailHandle | null;
  dummy: THREE.Object3D | null;
  /** Last speed (impact detection on re-entry). */
  v: number;
  seen: boolean;
}

const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _trailOff = new THREE.Vector3();

/**
 * T2-N14 · radial gravity. World gravity is off (`CONFIG.physics.gravityOff`, T2 hook in core Physics.step); every
 * fixed step each AWAKE dynamic body gets one impulse m × Σ g(r) × gravityScale × dt toward each source (impulses, not
 * forces: other features' forces stay untouched). Sleeping / frozen bodies rest where they are. Beyond `tether` m from
 * every source a drag pulls them back slowly (nothing is lost in space).
 * Debris ring: bodies flying at ≈ circular speed whose path does not hit the ground within 1 s are tagged "orbiting":
 * their motion is nudged into the ring plane (a cloud flattens into a ring), a little drag makes it decay over minutes,
 * and on re-entry (r < 1.15 R, fast) they get a fire trail and a small blast where they land.
 */
export class Gravity {
  readonly sources: Source[] = [];
  /** Ring plane normal (unit, planet frame). */
  readonly ringN = new THREE.Vector3(0.28, 0.96, 0.05).normalize();
  /** The player's chassis handle (skipped by the ring tagging), set by the feature. */
  playerHandle = -1;
  count = 0;
  orbiting = 0;
  private tags = new Map<number, Tag>();
  private dummies: THREE.Object3D[] = [];
  private trails = 0;
  private dt = 1 / 60;
  private gs = 1;
  private readonly imp = { x: 0, y: 0, z: 0 };
  private readonly tv = new THREE.Vector3();
  private readonly lv = new THREE.Vector3();
  private readonly visit: (b: RAPIER.RigidBody) => void;

  constructor(private ctx: GameContext) {
    this.visit = (b) => this.pull(b);
  }

  /** G09's gravity scale (1 = Earth's arcade gravity). */
  private scale(): number {
    const ps = (this.ctx.features as { physicsSliders?: { values?: { gravity?: number } } }).physicsSliders;
    const v = ps?.values?.gravity;
    return typeof v === 'number' && Number.isFinite(v) ? v : 1;
  }

  /** Acceleration (m/s², × gravityScale 1) at a LOCAL point, into `out`; returns the dominant source index. */
  accel(p: THREE.Vector3, out: THREE.Vector3): number {
    out.set(0, 0, 0);
    let best = -1;
    let bestA = -1;
    const k = this.scale();
    for (let i = 0; i < this.sources.length; i++) {
      const s = this.sources[i];
      const dx = s.c.x - p.x, dy = s.c.y - p.y, dz = s.c.z - p.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const r = Math.max(d, s.R * 0.25);
      const a = (s.g * k * s.R * s.R) / (r * r);
      if (d > 1e-3) out.x += (dx / d) * a, out.y += (dy / d) * a, out.z += (dz / d) * a;
      if (a > bestA) {
        bestA = a;
        best = i;
      }
    }
    return best;
  }

  /** Circular orbit speed around source i at distance r. */
  circular(i: number, r: number): number {
    const s = this.sources[i];
    if (!s) return 0;
    return Math.sqrt((s.g * this.scale() * s.R * s.R) / Math.max(1, r));
  }

  step(dt: number): void {
    if (!this.sources.length) return;
    const world = this.ctx.physics.world;
    this.dt = dt;
    this.gs = this.scale();
    this.count = 0;
    for (const t of this.tags.values()) t.seen = false;
    world.forEachActiveRigidBody(this.visit);
    // tags of bodies that went to sleep / were removed: drop them (their trail stops)
    if (this.tags.size) {
      let o = 0;
      for (const [h, t] of this.tags) {
        if (!t.seen) this.untag(h, t, false);
        else o++;
      }
      this.orbiting = o;
    } else this.orbiting = 0;
  }

  private pull(b: RAPIER.RigidBody): void {
    if (this.count >= PL.maxBodies) return;
    if (b.bodyType() !== RAPIER.RigidBodyType.Dynamic) return;
    const m = b.mass();
    const gsc = b.gravityScale();
    if (!(m > 0) || gsc === 0) return;
    this.count++;
    const t = b.translation(this.tv);
    const dt = this.dt;
    let ax = 0, ay = 0, az = 0;
    let minD = Infinity;
    let d0 = 0;
    for (let i = 0; i < this.sources.length; i++) {
      const s = this.sources[i];
      const dx = s.c.x - t.x, dy = s.c.y - t.y, dz = s.c.z - t.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (i === 0) d0 = d;
      if (d < minD) minD = d;
      if (d < 1e-3) continue;
      const r = Math.max(d, s.R * 0.25);
      const a = (s.g * this.gs * gsc * s.R * s.R) / (r * r) / d;
      ax += dx * a;
      ay += dy * a;
      az += dz * a;
    }
    const im = this.imp;
    im.x = ax * m * dt;
    im.y = ay * m * dt;
    im.z = az * m * dt;
    if (minD > PL.tether) {
      const v = b.linvel(this.lv);
      const k = PL.tetherDamping * m * dt;
      im.x -= v.x * k;
      im.y -= v.y * k;
      im.z -= v.z * k;
    }
    const s0 = this.sources[0];
    if (s0 && b.handle !== this.playerHandle) this.ring(b, t, d0, s0, m, im);
    b.applyImpulse(im, true);
  }

  /** Orbit tagging, ring flattening, re-entry trails (planet source only). */
  private ring(b: RAPIER.RigidBody, t: { x: number; y: number; z: number }, d: number, s: Source, m: number, im: { x: number; y: number; z: number }): void {
    const R = s.R;
    const h = b.handle;
    let tag = this.tags.get(h);
    if (d < R * 1.02 && !tag) return;
    const v = b.linvel(this.lv);
    const sp = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    const vc = Math.sqrt((s.g * this.gs * R * R) / Math.max(1, d));
    const ux = (t.x - s.c.x) / d, uy = (t.y - s.c.y) / d, uz = (t.z - s.c.z) / d;
    const vr = v.x * ux + v.y * uy + v.z * uz;
    if (!tag) {
      if (d < R * 1.05 || Math.abs(sp - vc) > vc * PL.ring.band) return;
      // falling into the ground within a second: not an orbit
      if (vr < 0 && d + vr < R * 1.03) return;
      if (this.tags.size >= PL.ring.tagMax) return;
      tag = { t: 0, trail: null, dummy: null, v: sp, seen: true };
      this.tags.set(h, tag);
    }
    tag.seen = true;
    tag.t += this.dt;
    // flatten into the ring plane (the velocity's normal component bleeds off) + a slow decay
    const n = this.ringN;
    const vn = v.x * n.x + v.y * n.y + v.z * n.z;
    const kf = PL.ring.flatten * m * this.dt;
    const kd = PL.ring.drag * m * this.dt;
    im.x -= n.x * vn * kf + v.x * kd;
    im.y -= n.y * vn * kf + v.y * kd;
    im.z -= n.z * vn * kf + v.z * kd;
    // re-entry: low and fast = a burning streak; a sudden stop = it hit something
    const low = d < R * PL.ring.reentryR;
    if (low && sp > PL.ring.reentrySpeed && !tag.trail) this.ignite(tag, t);
    if (tag.trail && tag.dummy) tag.dummy.position.set(t.x, t.y, t.z);
    if (tag.trail && tag.v - sp > 18 && low) {
      _p.set(t.x, t.y, t.z);
      try {
        this.ctx.fx.explosionEx?.({ position: _p, radius: 3.5, kind: 'impact', nearSurface: 'ground' });
      } catch {
        /* fx */
      }
      this.untag(h, tag, true);
      return;
    }
    tag.v = sp;
    if (d > PL.tether) this.untag(h, tag, true);
  }

  private ignite(tag: Tag, t: { x: number; y: number; z: number }): void {
    const fx = this.ctx.fx;
    if (!fx.attachTrail || this.trails >= PL.ring.trails) return;
    const dm = this.dummies.pop() ?? new THREE.Object3D();
    dm.userData.owner = 'planetoid';
    dm.position.set(t.x, t.y, t.z);
    if (!dm.parent) this.ctx.engine.scene.add(dm);
    try {
      tag.trail = fx.attachTrail(dm, _trailOff, { fire: 1, smoke: 0.7, size: 1.6, cap: 1 });
      tag.dummy = dm;
      this.trails++;
    } catch {
      this.dummies.push(dm);
    }
  }

  private untag(h: number, tag: Tag, keepTrailFade: boolean): void {
    void keepTrailFade;
    if (tag.trail) {
      try {
        tag.trail.stop();
      } catch {
        /* fx */
      }
      this.trails = Math.max(0, this.trails - 1);
    }
    if (tag.dummy) this.dummies.push(tag.dummy);
    tag.trail = null;
    tag.dummy = null;
    this.tags.delete(h);
  }

  /** The origin moved: sources are re-set by the feature; trail dummies are scene children (core shifts them). */
  clear(): void {
    for (const [h, t] of this.tags) this.untag(h, t, false);
    this.tags.clear();
    for (const d of this.dummies) d.removeFromParent();
    this.dummies.length = 0;
    this.trails = 0;
    this.orbiting = 0;
    this.count = 0;
  }

  /** Normal of the ring plane (for the fragment pool) and a helper for the up of a point. */
  upAt(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const i = this.accel(p, _n);
    const s = this.sources[i];
    if (!s) return out.set(0, 1, 0);
    _v.subVectors(p, s.c);
    return _v.lengthSq() > 1e-6 ? out.copy(_v).normalize() : out.set(0, 1, 0);
  }

  /** CONFIG world gravity magnitude (arcade, for reference in reports). */
  static earthG(): number {
    return Math.abs(CONFIG.physics.gravity);
  }
}
