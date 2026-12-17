import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { CREATURES } from './config';

export type CreatureKind = 'strider' | 'whale' | 'skywhale';

/** One kinematic capsule glued to a bone: half height (cylinder part), radius, local offset + axis in bone space. */
export interface CapsuleSpec {
  bone: number;
  half: number;
  r: number;
  /** Bone-space centre (relative to the bone's pivot). */
  ox: number;
  oy: number;
  oz: number;
  /** Capsule axis in bone space: 'y' (legs) or 'z' (necks, bodies). */
  axis: 'y' | 'z';
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };
const Q_Y2Z = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);

/** What a creature reports to the system (commands, state, spawner). */
export interface CreatureInfo {
  id: number;
  kind: CreatureKind;
  label: string;
  stagger: number;
  state: string;
  distance: number;
  generated: string | null;
}

/**
 * C06 · base of every big creature: stagger (not health) with flinch / stumble / topple / provoked thresholds,
 * kinematic capsule colliders (tagged building / rock → plane crashes are `building` outcomes, cars bounce), one D01
 * destructible (kind 'creature', hp ∞) that turns hits into stagger.
 */
export abstract class Giant {
  abstract readonly kind: CreatureKind;
  abstract readonly label: string;
  /** LOCAL centre (distance checks, D01 pose). */
  readonly center = new THREE.Vector3();
  /** Spawner cell key for generated ones (null = spawned by hand: stays until `giant clear`). */
  generated: string | null = null;
  stagger = 0;
  dist = 0;
  /** Hit memory: [time, amount] ring for flinch (2 s) and provoke (20 s). */
  private readonly hitT = new Float64Array(16);
  private readonly hitA = new Float32Array(16);
  private hitI = 0;
  protected lastHit = -1e9;
  protected clock = 0;
  /** Where the last attacker was (LOCAL), for topple direction and the provoked beam. */
  readonly attacker = new THREE.Vector3();
  hasAttacker = false;
  private beamHitT = -1;

  protected caps: CapsuleSpec[] = [];
  private bodies: (RAPIER.RigidBody | null)[] = [];
  private colliders: number[] = [];
  protected dmg: DestructibleHandle | null = null;
  protected dmgRadius = 50;
  disposed = false;

  constructor(protected readonly ctx: GameContext, readonly id: number) {}

  abstract get state(): string;
  /** Fixed step (game dt). */
  abstract step(dt: number): void;
  /** Per frame (visual extras, LOD). */
  abstract frame(dt: number, cam: THREE.Vector3): void;
  abstract shift(dx: number, dz: number): void;
  /** World (LOCAL) matrix of bone `i` in scene space → out (root.matrixWorld × bone.matrix). */
  protected abstract boneWorld(i: number, out: THREE.Matrix4): THREE.Matrix4;
  /** React: 'flinch' | 'stumble' | 'topple' | 'provoked' (dir = unit push direction, horizontal). */
  protected abstract react(kind: 'flinch' | 'stumble' | 'topple' | 'provoked', dirX: number, dirZ: number): void;
  abstract dispose(): void;
  /** Can it topple / fall right now (standing, not already down). */
  abstract get upright(): boolean;

  info(): CreatureInfo {
    return { id: this.id, kind: this.kind, label: this.label, stagger: Math.round(this.stagger), state: this.state, distance: Math.round(this.dist), generated: this.generated };
  }

  // ─────────────────────────────── stagger ───────────────────────────────
  /** Add stagger from a hit at LOCAL `at` (null = unknown), from an attacker at `from` (null = unknown). */
  addStagger(amount: number, at: THREE.Vector3 | null, from: THREE.Vector3 | null): void {
    if (!(amount > 0) || this.disposed) return;
    const S = CREATURES.stagger;
    const t = this.clock;
    this.hitT[this.hitI] = t;
    this.hitA[this.hitI] = amount;
    this.hitI = (this.hitI + 1) % 16;
    this.lastHit = t;
    const before = this.stagger;
    this.stagger = Math.min(150, this.stagger + amount);
    if (from) {
      this.attacker.copy(from);
      this.hasAttacker = true;
    }
    // push direction: from the attacker (or the hit point) through the centre
    let dx = 0, dz = 0;
    const src = from ?? at;
    if (src) {
      dx = this.center.x - src.x;
      dz = this.center.z - src.z;
      const l = Math.sqrt(dx * dx + dz * dz);
      if (l > 1e-3) {
        dx /= l;
        dz /= l;
      } else dx = 1;
    } else dx = 1;
    // windows
    let in2 = 0, n20 = 0;
    for (let i = 0; i < 16; i++) {
      const age = t - this.hitT[i];
      if (this.hitA[i] <= 0) continue;
      if (age <= 2) in2 += this.hitA[i];
      if (age <= S.provokeWindow) n20++;
    }
    if (this.stagger >= S.topple && this.upright) {
      this.react('topple', dx, dz);
      return;
    }
    if (this.stagger >= S.stumble && before < S.stumble) this.react('stumble', dx, dz);
    else if (in2 > S.flinch || amount >= S.flinch) this.react('flinch', dx, dz);
    if (n20 >= S.provokeHits && from) {
      this.react('provoked', dx, dz);
      for (let i = 0; i < 16; i++) this.hitA[i] = 0; // the next provocation needs 3 fresh hits
    }
  }

  protected decayStagger(dt: number): void {
    this.clock += dt;
    const S = CREATURES.stagger;
    if (this.clock - this.lastHit > S.decayDelay) this.stagger = Math.max(0, this.stagger - S.decay * dt);
  }

  /** D01 hit → stagger by source / kind (ki blast 1, Nova Beam 12/s, orb 100, missile 20, explosions by radius). */
  protected onDamage(hit: DamageHit): void {
    const inp = hit.input;
    const src = inp.source ?? '';
    if (src.startsWith('creatures') || src.startsWith('plane')) return; // own feet / beams; plane crashes: planeImpact
    // the D01 sphere is generous: count only hits that reach a capsule (blast centre within its radius, or the hit point)
    if (this.surfaceDistance(inp.position) > (inp.radius ?? 0) + 12 && this.surfaceDistance(hit.point) > 12) return;
    let s = 0;
    if (src === 'hero.orb') s = 100;
    else if (src === 'hero.beam' || src === 'rival.beam' || inp.kind === 'beam') {
      const dt = this.beamHitT < 0 ? 0.25 : Math.min(0.5, this.clock - this.beamHitT);
      this.beamHitT = this.clock;
      s = (src === 'hero.beam' ? 12 : 6) * dt;
    } else if (src === 'hero.blast' || src === 'hero.barrage') s = 1;
    else if (src === 'hero.finisher' || src === 'hero.skyline' || src === 'hero.violet') s = 45;
    else if (src.startsWith('hero.') || src.startsWith('rival.')) s = 5;
    else if (src.includes('missile') || src.includes('rocket')) s = src.includes('nuke') ? 100 : 20;
    else if (inp.kind === 'explosion') s = 20 * Math.min(5, Math.max(0.25, (inp.radius ?? 10) / 25));
    else if (inp.kind === 'impact') s = Math.min(30, Math.max(0.5, hit.amount / 600));
    else if (inp.kind === 'bullet') s = 0.15;
    else if (inp.kind === 'fire' || inp.kind === 'electric') s = 0.5;
    if (s <= 0) return;
    const fromPlayer = src.startsWith('hero') || src.startsWith('weapons') || src.includes('missile') || src.includes('rocket');
    this.addStagger(s, hit.point, fromPlayer ? this.playerPos() : inp.position);
  }

  protected playerPos(): THREE.Vector3 {
    const h = this.ctx.control?.handoff?.();
    if (h) return _a.copy(h.position);
    return _a.copy(this.ctx.engine.camera.position);
  }

  /** Is LOCAL p within `pad` m of a capsule's surface (or of the centre sphere when there are no colliders)? */
  nearSurface(p: THREE.Vector3, pad: number): boolean {
    return this.surfaceDistance(p) <= pad;
  }

  /** Distance (m) from LOCAL p to the nearest capsule surface (bones' current pose). */
  surfaceDistance(p: THREE.Vector3): number {
    let best = Infinity;
    for (let i = 0; i < this.caps.length; i++) {
      const c = this.caps[i];
      this.capsuleEnds(c, _a, _b);
      const d = segPointDist(_a, _b, p) - c.r;
      if (d < best) best = d;
    }
    return best;
  }

  /** World (LOCAL) end points of a capsule's axis. */
  protected capsuleEnds(c: CapsuleSpec, a: THREE.Vector3, b: THREE.Vector3): void {
    this.boneWorld(c.bone, _m);
    if (c.axis === 'y') {
      a.set(c.ox, c.oy - c.half, c.oz).applyMatrix4(_m);
      b.set(c.ox, c.oy + c.half, c.oz).applyMatrix4(_m);
    } else {
      a.set(c.ox, c.oy, c.oz - c.half).applyMatrix4(_m);
      b.set(c.ox, c.oy, c.oz + c.half).applyMatrix4(_m);
    }
  }

  // ─────────────────────────────── colliders ───────────────────────────────
  get hasColliders(): boolean {
    return this.bodies.length > 0;
  }

  buildColliders(): void {
    if (this.bodies.length || this.disposed) return;
    const world = this.ctx.physics.world;
    for (let i = 0; i < this.caps.length; i++) {
      const c = this.caps[i];
      this.capPose(c);
      const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(_rt.x, _rt.y, _rt.z).setRotation(_rq));
      const desc = RAPIER.ColliderDesc.capsule(c.half, c.r)
        .setCollisionGroups(groups(G.WORLD))
        .setFriction(0.9)
        .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
        .setContactForceEventThreshold(2e4);
      const col = world.createCollider(desc, body);
      this.ctx.physics.tag(col, { kind: 'building', material: 'rock', id: this.id, data: { creature: this.id } });
      this.bodies.push(body);
      this.colliders.push(col.handle);
      this.dmg?.bindCollider(col.handle);
    }
  }

  removeColliders(): void {
    for (const b of this.bodies) this.ctx.physics.removeBody(b);
    this.bodies.length = 0;
    this.colliders.length = 0;
  }

  ownsCollider(h: number): boolean {
    for (let i = 0; i < this.colliders.length; i++) if (this.colliders[i] === h) return true;
    return false;
  }

  /** Fixed step: move the kinematic capsules to the bones' pose. */
  protected driveColliders(): void {
    for (let i = 0; i < this.bodies.length; i++) {
      const b = this.bodies[i];
      if (!b) continue;
      this.capPose(this.caps[i]);
      b.setNextKinematicTranslation(_rt);
      b.setNextKinematicRotation(_rq);
    }
  }

  private capPose(c: CapsuleSpec): void {
    this.boneWorld(c.bone, _m);
    _m2.makeTranslation(c.ox, c.oy, c.oz);
    if (c.axis === 'z') _m2.multiply(IDENT_Z);
    _m.multiply(_m2);
    _m.decompose(_p, _q, _s);
    _rt.x = _p.x;
    _rt.y = _p.y;
    _rt.z = _p.z;
    _rq.x = _q.x;
    _rq.y = _q.y;
    _rq.z = _q.z;
    _rq.w = _q.w;
  }

  // ─────────────────────────────── D01 ───────────────────────────────
  protected registerDamage(radius: number): void {
    const D = this.ctx.damage;
    if (!D || this.dmg) return;
    this.dmgRadius = radius;
    this.dmg = D.register({
      kind: 'creature', material: 'stone', center: this.center, radius, hp: Infinity, owner: this, noTarget: false,
      resist: { shake: 0, crush: 0, flood: 0 },
      onHit: (_h, hit) => this.onDamage(hit),
    });
    for (const h of this.colliders) this.dmg.bindCollider(h);
  }

  protected syncDamage(): void {
    this.dmg?.setPose(this.center);
  }

  protected baseDispose(): void {
    this.disposed = true;
    this.removeColliders();
    this.dmg?.unregister();
    this.dmg = null;
  }
}

const IDENT_Z = new THREE.Matrix4().makeRotationFromQuaternion(Q_Y2Z);

const _d = new THREE.Vector3();
const _w = new THREE.Vector3();
export function segPointDist(a: THREE.Vector3, b: THREE.Vector3, p: THREE.Vector3): number {
  _d.subVectors(b, a);
  _w.subVectors(p, a);
  const L = _d.lengthSq();
  let t = L > 1e-9 ? _w.dot(_d) / L : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  _w.set(a.x + _d.x * t - p.x, a.y + _d.y * t - p.y, a.z + _d.z * t - p.z);
  return _w.length();
}
