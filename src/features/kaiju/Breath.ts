import * as THREE from 'three';
import { G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { addBeamCaster, type BeamCaster } from '../hero-struggle/registry';
import { KAIJU } from './config';

/** What the breath needs from its kaiju. */
export interface BreathOwner {
  readonly center: THREE.Vector3;
  readonly disposed: boolean;
  /** 0..1 of its health. */
  readonly hpFrac: number;
  /** Lost a beam struggle: reel back from the clash point. */
  reel(dirX: number, dirZ: number): void;
  hurt(points: number, core: boolean): void;
}

const UP = new THREE.Vector3(0, 1, 0);
const COLOR = [0.25, 1, 0.86] as const;
const _v = new THREE.Vector3();
const _e = new THREE.Vector3();
const _o = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);

let geoCyl: THREE.CylinderGeometry | null = null;
let geoBall: THREE.SphereGeometry | null = null;
let mats: { outer: THREE.MeshBasicMaterial; core: THREE.MeshBasicMaterial; glow: THREE.MeshBasicMaterial } | null = null;

export function breathMaterials(): { outer: THREE.MeshBasicMaterial; core: THREE.MeshBasicMaterial; glow: THREE.MeshBasicMaterial } {
  if (!mats) {
    const add = { transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false } as const;
    mats = {
      outer: new THREE.MeshBasicMaterial({ color: 0x2fe8d0, opacity: 0.45, ...add }),
      core: new THREE.MeshBasicMaterial({ color: 0xe8fffb, opacity: 0.95, ...add }),
      glow: new THREE.MeshBasicMaterial({ color: 0x7ffff0, opacity: 0.7, ...add }),
    };
  }
  return mats;
}

export function disposeBreathAssets(): void {
  geoCyl?.dispose();
  geoBall?.dispose();
  geoCyl = null;
  geoBall = null;
  if (mats) {
    mats.outer.dispose();
    mats.core.dispose();
    mats.glow.dispose();
    mats = null;
  }
}

/**
 * Y05 · Tide Breath: a teal beam from Brinehorn's jaws (up to 700 m): D01 'beam' capsule ticks (600 HP/s), F01 medium
 * blasts where it lands, steam where it touches water. A charge ball grows at the mouth first. Registered with H10 as a
 * 'kaiju' caster (mash 9): the hero's Nova Beam can lock with it; losing makes Brinehorn reel and costs it 8 % health.
 * Meshes: beam outer + core + one glow ball (charge / impact), drawn only while needed. LOCAL coordinates.
 */
export class Breath implements BeamCaster {
  readonly id = 'kaiju';
  readonly kind = 'kaiju' as const;
  readonly label = 'Brinehorn';
  readonly body = new THREE.Vector3();
  readonly origin = new THREE.Vector3();
  readonly dir = new THREE.Vector3(0, 0, 1);
  /** Where the beam ends this step (LOCAL). */
  readonly end = new THREE.Vector3();
  private t = 0;
  private len = 0;
  private tick = 0;
  private blastT = 0;
  private locked = false;
  private readonly lockP = new THREE.Vector3();
  /** 0..1 charge ball at the mouth (set by the kaiju). */
  charge = 0;
  onWater = false;
  private readonly group = new THREE.Group();
  private readonly outer: THREE.Mesh;
  private readonly core: THREE.Mesh;
  private readonly ball: THREE.Mesh;
  private readonly remove: () => void;
  private clock = 0;

  constructor(private readonly ctx: GameContext, private readonly owner: BreathOwner) {
    geoCyl ??= new THREE.CylinderGeometry(1, 1, 1, 14, 1, true);
    geoBall ??= new THREE.SphereGeometry(1, 14, 10);
    const m = breathMaterials();
    this.outer = new THREE.Mesh(geoCyl, m.outer);
    this.core = new THREE.Mesh(geoCyl, m.core);
    this.ball = new THREE.Mesh(geoBall, m.glow);
    for (const x of [this.outer, this.core, this.ball]) {
      x.frustumCulled = false;
      x.renderOrder = 5;
    }
    this.group.add(this.outer, this.core);
    this.group.visible = false;
    this.ball.visible = false;
    for (const x of [this.group, this.ball]) {
      x.userData.noOriginShift = true;
      x.userData.owner = 'kaiju';
      ctx.engine.scene.add(x);
    }
    this.remove = addBeamCaster(this);
  }

  /** Start (or extend) the beam for `seconds`. */
  fire(seconds: number): void {
    this.t = Math.max(this.t, seconds);
  }

  stop(): void {
    this.t = 0;
    this.locked = false;
  }

  get active(): boolean {
    return this.t > 0;
  }

  /** Fixed step: origin (mouth, LOCAL) and the wanted direction (unit) from the kaiju. */
  step(dt: number, origin: THREE.Vector3, want: THREE.Vector3): void {
    this.clock += dt;
    this.origin.copy(origin);
    this.body.copy(this.owner.center);
    if (this.t <= 0) return;
    if (!this.locked) this.t -= dt;
    else this.t = Math.max(this.t, 0.3);
    const B = KAIJU.attacks.breath;
    if (this.locked) {
      _v.subVectors(this.lockP, origin);
      const d = _v.length();
      if (d > 1) this.dir.copy(_v.multiplyScalar(1 / d));
      this.len = d;
      this.end.copy(this.lockP);
      this.onWater = false;
    } else {
      this.dir.lerp(want, Math.min(1, dt * 4)).normalize();
      this.tick -= dt;
      if (this.tick <= 0) this.trace(B.range);
    }
    if (this.tick <= 0) {
      this.tick = 0.1;
      this.ctx.damage?.apply({
        position: this.origin, dir: this.dir, length: this.len, radius: B.radius, kind: 'beam', impulse: 30,
        damage: B.dps * 0.1, source: 'kaiju.breath', sourceRef: this.owner, noDedupe: true,
      });
    }
    this.blastT -= dt;
    if (this.blastT <= 0 && !this.locked && this.len < B.range - 1) {
      this.blastT = B.blastEvery;
      const ctx = this.ctx;
      _e.copy(this.end);
      if (this.onWater) {
        ctx.fx.waterImpact?.({ position: _e, velocity: _vel.set(this.dir.x * 20, -30, this.dir.z * 20), size: 18, cls: 'big', hot: true, source: 'kaiju.breath', events: false });
      } else {
        ctx.fx.blast?.({ position: _e, tier: 'medium', radius: 22, source: 'kaiju.breath', sourceRef: this.owner, camera: false, chunks: true, fires: true });
        if (ctx.quality.level !== 'low') ctx.features.craters?.mark(_e, 9, 'scorch', 240);
      }
    }
    if (this.t <= 0) this.locked = false;
  }

  /** Find where the beam ends: physics ray (own capsules skipped), cut short where it dips under water. */
  private trace(range: number): void {
    const ctx = this.ctx;
    let from = 14;
    let dist = range;
    for (let k = 0; k < 4; k++) {
      _o.copy(this.origin).addScaledVector(this.dir, from);
      const hit = ctx.physics.raycast(_o, this.dir, range - from, groups(G.ALL, G.WORLD | G.PLANE | G.PARKED | G.PLAYER));
      if (!hit) break;
      const tag = hit.tag?.data as { kaiju?: number } | undefined;
      if (tag && tag.kaiju !== undefined) {
        from += hit.toi + 2;
        continue;
      }
      dist = from + hit.toi;
      break;
    }
    // water along the way: the first sample under the surface ends it
    this.onWater = false;
    const T = ctx.terrain;
    const n = 12;
    for (let i = 1; i <= n; i++) {
      const s = (dist * i) / n;
      _o.copy(this.origin).addScaledVector(this.dir, s);
      const wy = T.waterAt(_o.x, _o.z);
      if (wy !== null && _o.y < wy) {
        dist = s;
        this.onWater = true;
        break;
      }
    }
    this.len = dist;
    this.end.copy(this.origin).addScaledVector(this.dir, dist);
  }

  /** Per frame: the meshes. */
  frame(): void {
    const on = this.t > 0;
    this.group.visible = on;
    const B = KAIJU.attacks.breath;
    if (on) {
      const r = B.radius * (1 + 0.14 * Math.sin(this.clock * 41) + 0.07 * Math.sin(this.clock * 97));
      const fade = Math.min(1, this.t * 2.5);
      _e.copy(this.origin).addScaledVector(this.dir, this.len / 2);
      this.group.position.copy(_e);
      this.group.quaternion.setFromUnitVectors(UP, this.dir);
      this.outer.scale.set(r * 1.6 * fade, this.len, r * 1.6 * fade);
      this.core.scale.set(r * 0.5 * fade, this.len, r * 0.5 * fade);
    }
    // the glow ball: charging at the mouth, else at the impact point
    if (this.charge > 0.01 && !on) {
      this.ball.visible = true;
      this.ball.position.copy(this.origin);
      this.ball.scale.setScalar(2 + this.charge * 9 * (1 + 0.15 * Math.sin(this.clock * 30)));
    } else if (on) {
      this.ball.visible = true;
      this.ball.position.copy(this.end);
      this.ball.scale.setScalar(B.radius * (2.4 + 0.5 * Math.sin(this.clock * 23)));
    } else this.ball.visible = false;
  }

  shift(dx: number, dz: number): void {
    for (const v of [this.origin, this.end, this.lockP, this.body]) {
      v.x -= dx;
      v.z -= dz;
    }
  }

  // ── H10 BeamCaster ──
  firing(): boolean {
    return this.t > 0;
  }
  radius(): number {
    return KAIJU.attacks.breath.radius;
  }
  power(): number {
    return 1;
  }
  length(): number {
    return this.len;
  }
  alive(): boolean {
    return !this.owner.disposed;
  }
  lock(p: THREE.Vector3 | null, linger?: number): void {
    if (p) {
      this.locked = true;
      this.lockP.copy(p);
      this.t = Math.max(this.t, 0.3);
    } else {
      this.locked = false;
      this.t = Math.max(this.t, linger ?? 0.5);
    }
  }
  color(): readonly number[] {
    return COLOR;
  }
  extend(sec: number): void {
    this.t = Math.max(this.t, sec);
  }
  mashRate(): number {
    return 9;
  }
  onLost(at: THREE.Vector3, dir: THREE.Vector3): void {
    this.stop();
    this.owner.reel(dir.x, dir.z);
    this.owner.hurt(KAIJU.hp * 0.08, false);
    this.ctx.fx.sparks(at, _n, 1);
  }
  finishable(): boolean {
    return this.owner.hpFrac < 0.2;
  }

  dispose(): void {
    this.remove();
    this.group.removeFromParent();
    this.ball.removeFromParent();
  }
}
