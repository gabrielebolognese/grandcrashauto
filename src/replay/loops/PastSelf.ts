import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { Rng } from '../../core/rng';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { PlaneTypeId } from '../../plane/types';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { CLIP } from '../../npc/clips';
import { playerStockLook, type Appearance } from '../../npc/appearance';
import type { CharacterHandle } from '../../features/characters/types';
import type { FleetVehicleHandle } from '../../features/fleet/types';
import { heroLook } from '../../features/hero/HeroBody';
import { LOOPS } from '../../features/timeloops/config';
import type { Take } from './TakeTrack';

/**
 * T2-N03 · a "past self": one take played back as a REAL thing in the world. While on rails it follows the take
 * exactly (kinematic body / controlled sky plane / posed character + kinematic capsule); `release()` hands it to
 * physics with the given velocity and from then on it is just a car / plane / person that crashes for real.
 * Positions: the take is ABSOLUTE; targets are converted with the CURRENT origin offset every step (shift-proof).
 */

export type SelfState = 'frozen' | 'rail' | 'free' | 'gone';

const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _e = new THREE.Euler();
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };

const CLIP_NAMES: string[] = [];
for (const [k, v] of Object.entries(CLIP)) CLIP_NAMES[v as number] = k;

export abstract class PastSelf {
  state: SelfState = 'frozen';
  /** Why it was knocked off ('' while on rails). */
  why = '';
  /** Loop time it went physical (-1 = never). */
  knockT = -1;
  /** Real seconds since it went physical (marker flash). */
  flash = 0;
  /** Paradox wobble 0..1 (decays) and its phase. */
  wobble = 0;
  wobbleP = 0;
  /** Segment hint for the monotonic sampler. */
  hint = 0;
  /** Its live LOCAL position (visual) and its recorded velocity at the loop time. */
  readonly pos = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  readonly ang = new THREE.Vector3();
  readonly quat = new THREE.Quaternion();
  /** Extras at the loop time (steer / throttle / clip, speed / gear / hero, flags). */
  readonly ex = new Float32Array(3);
  /** The director's subject (an empty in the scene). */
  readonly subject = new THREE.Object3D();
  /** 10 Hz probe clock. */
  probeT = 0;
  /** Recorded events already played (explode / crash release). */
  exploded = false;
  crashI = 0;

  constructor(
    protected readonly ctx: GameContext,
    readonly take: Take,
  ) {
    this.subject.name = `timeloops-self-${take.id}`;
    this.subject.userData.owner = 'timeloops';
    this.subject.userData.replayIgnore = true;
    this.subject.userData.noOriginShift = true;
  }

  /** Sample the take at loop time t into pos (LOCAL) / quat / vel / ang / ex. */
  sampleAt(t: number, pos: THREE.Vector3 = this.pos): void {
    const o = this.ctx.origin.offset;
    this.hint = this.take.sample(t, o.x, o.z, pos, this.quat, this.vel, this.ang, this.hint, this.ex);
  }

  /** Spawn at the take's start pose, frozen. False = could not (feature off, budget). */
  abstract spawn(): boolean;
  /** One fixed step on rails: the body reaches the pose of loop time t at the end of this step. */
  abstract rail(t: number): void;
  /** Hand it to physics with this velocity (LOCAL m/s) and spin. */
  abstract release(v: THREE.Vector3, w: THREE.Vector3 | null, why: string): void;
  /** Its recorded explosion (only while on rails). */
  abstract explodeNow(): void;
  /** Per frame: refresh `pos` from the visual. */
  abstract frame(): void;
  /** The physics body (null: none / gone). */
  abstract body(): RAPIER_T.RigidBody | null;
  /** This collider is one of its own. */
  abstract owns(handle: number): boolean;
  abstract get alive(): boolean;
  /** Remove it (leave = keep the physical thing in the world as an ordinary object). */
  abstract dispose(leave: boolean): void;
  /** The knock-off query shape (cars / people), null = none (planes use contacts / hits). */
  shape: RAPIER_T.Shape | null = null;
  /** Centre of the query shape above the body origin (m). */
  shapeY = 0;

  addSubject(): void {
    if (!this.subject.parent) this.ctx.engine.scene.add(this.subject);
  }

  removeSubject(): void {
    this.subject.removeFromParent();
  }
}

// ─────────────────────────────── cars, trucks, buses (V01 fleet) ───────────────────────────────
/** The bits of FleetVehicle we use beyond the public handle (duck-typed). */
interface FleetInternals extends FleetVehicleHandle {
  pinned?: boolean;
  quaternion?: THREE.Quaternion;
  collider?: RAPIER_T.Collider | null;
  extraColliders?: RAPIER_T.Collider[];
  controller?: RAPIER_T.DynamicRayCastVehicleController | null;
  teleport?(p: THREE.Vector3, q: THREE.Quaternion, vel?: THREE.Vector3): void;
  colY?: number;
  dead?: boolean;
  frozen?: boolean;
  awaitGround?: boolean;
}

export class CarSelf extends PastSelf {
  private h: FleetInternals | null = null;
  private readonly handles = new Set<number>();

  spawn(): boolean {
    const fl = this.ctx.fleet;
    if (!fl) return false;
    const L = this.take.look;
    this.sampleAt(0);
    const yaw = Math.atan2(2 * (this.quat.w * this.quat.y + this.quat.x * this.quat.z), 1 - 2 * (this.quat.y * this.quat.y + this.quat.x * this.quat.x));
    const h = fl.spawn(L.defId ?? 'sedan', { position: { x: this.pos.x, y: this.pos.y, z: this.pos.z }, yaw }, { color: L.color, scale: L.scale, ai: 'none', physics: true }) as FleetInternals | null;
    const b = h?.body;
    if (!h || !b) {
      h?.despawn();
      return false;
    }
    this.h = h;
    h.pinned = true; // never frozen / evicted / despawned by the fleet's own budget mid-loop
    // no "wait for the ground" freeze either: a past self rides its track, ground or not (unfreeze would make it Dynamic)
    h.awaitGround = false;
    h.frozen = false;
    try {
      h.teleport?.(this.pos, this.quat, _v.set(0, 0, 0));
      b.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
      b.setTranslation({ x: this.pos.x, y: this.pos.y, z: this.pos.z }, true);
      b.setRotation({ x: this.quat.x, y: this.quat.y, z: this.quat.z, w: this.quat.w }, true);
    } catch {
      /* body gone */
    }
    this.ctx.physicsBudget?.track(b, { owner: 'timeloops', priority: Infinity });
    if (h.collider) this.handles.add(h.collider.handle);
    for (const c of h.extraColliders ?? []) this.handles.add(c.handle);
    const hh = this.take.half;
    const m = LOOPS.knockMargin;
    this.shape = new RAPIER.Cuboid(hh.x + m, hh.y + m, hh.z + m);
    this.shapeY = typeof h.colY === 'number' ? h.colY : hh.y * 0.6;
    this.pos.copy(h.position);
    this.addSubject();
    return true;
  }

  rail(t: number): void {
    const b = this.h?.body;
    if (!b) return;
    // someone made it dynamic again (a fleet unfreeze): back on rails
    if (b.isDynamic()) b.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    this.sampleAt(t, _v);
    b.setNextKinematicTranslation({ x: _v.x, y: _v.y, z: _v.z });
    b.setNextKinematicRotation({ x: this.quat.x, y: this.quat.y, z: this.quat.z, w: this.quat.w });
    // the recorded steering on the front wheels (the fleet's own step wrote 0: we run after it, its visuals read ours)
    const c = this.h?.controller;
    if (c) {
      try {
        const n = Math.min(2, c.numWheels());
        for (let i = 0; i < n; i++) c.setWheelSteering(i, this.ex[0]);
      } catch {
        /* controller gone */
      }
    }
  }

  release(v: THREE.Vector3, w: THREE.Vector3 | null): void {
    const h = this.h, b = h?.body;
    this.state = 'free';
    if (!h || !b) return;
    try {
      b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      b.setLinvel({ x: v.x, y: v.y, z: v.z }, true);
      if (w) b.setAngvel({ x: w.x, y: w.y, z: w.z }, true);
      if (v.lengthSq() > 100) b.enableCcd(true);
      b.wakeUp();
    } catch {
      /* gone */
    }
    this.ctx.physicsBudget?.track(b, { owner: 'timeloops', priority: 6 });
  }

  explodeNow(): void {
    try {
      this.h?.explode();
    } catch {
      /* gone */
    }
  }

  frame(): void {
    const h = this.h;
    if (!h) return;
    this.pos.copy(h.position);
    this.subject.position.copy(h.position);
    if (h.quaternion) this.subject.quaternion.copy(h.quaternion);
  }

  body(): RAPIER_T.RigidBody | null {
    return this.h?.alive ? this.h.body : null;
  }

  owns(handle: number): boolean {
    return this.handles.has(handle);
  }

  get alive(): boolean {
    return !!this.h?.alive;
  }

  get dead(): boolean {
    return !!this.h?.dead;
  }

  dispose(leave: boolean): void {
    const h = this.h;
    this.h = null;
    this.state = 'gone';
    this.removeSubject();
    this.handles.clear();
    if (!h) return;
    if (leave && h.alive) {
      h.pinned = false;
      // still kinematic (never released)? it becomes an ordinary parked car
      const b = h.body;
      if (b && !b.isDynamic()) {
        try {
          b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
        } catch {
          /* gone */
        }
      }
      if (b) this.ctx.physicsBudget?.track(b, { owner: 'fleet', priority: 6 });
      this.left = h;
      return;
    }
    h.despawn();
  }

  /** The fleet handle kept in the world (leftovers when the world is not rewound). */
  left: FleetVehicleHandle | null = null;
}

// ─────────────────────────────── planes & jets (P04 sky traffic) ───────────────────────────────
export class PlaneSelf extends PastSelf {
  private id = -1;
  private ownerT = 0;
  private readonly tp = new THREE.Vector3();
  private readonly tq = new THREE.Quaternion();
  private readonly tv = new THREE.Vector3();
  /** Hit / shot down / gone by the sky's own doing. */
  get lost(): boolean {
    const p = this.plane();
    return !p || p.hit || p.down || (this.state === 'rail' && p.ctrl !== this.ctrl);
  }

  plane(): SkyPlane | null {
    return this.id >= 0 ? this.ctx.skyTraffic?.byId(this.id) ?? null : null;
  }

  // tp is ABSOLUTE x / z (the sky may step before or after us across an origin shift): LOCAL at the write
  private readonly ctrl = (_p: SkyPlane, b: RAPIER_T.RigidBody): void => {
    const o = this.ctx.origin.offset;
    b.setTranslation({ x: this.tp.x - o.x, y: this.tp.y, z: this.tp.z - o.z }, true);
    b.setRotation({ x: this.tq.x, y: this.tq.y, z: this.tq.z, w: this.tq.w }, true);
    b.setLinvel({ x: this.tv.x, y: this.tv.y, z: this.tv.z }, true);
    b.setAngvel({ x: 0, y: 0, z: 0 }, true);
  };

  spawn(): boolean {
    const sky = this.ctx.skyTraffic;
    const type = this.take.look.planeType;
    if (!sky || !type) return false;
    this.sampleAt(0, this.tp);
    this.tq.copy(this.quat);
    this.tv.set(0, 0, 0);
    try {
      this.id = sky.adopt({ type: type as PlaneTypeId, pos: this.tp.clone(), quat: this.tq.clone(), vel: this.vel.clone() });
    } catch {
      this.id = -1;
    }
    this.tp.x += this.ctx.origin.offset.x;
    this.tp.z += this.ctx.origin.offset.z;
    if (this.id < 0) return false;
    sky.pin(this.id, 600);
    sky.control(this.id, this.ctrl);
    this.ownerT = 0;
    this.pos.set(this.tp.x - this.ctx.origin.offset.x, this.tp.y, this.tp.z - this.ctx.origin.offset.z);
    this.addSubject();
    return true;
  }

  rail(t: number): void {
    // the body is put at pose(t − dt) with its velocity: after the step it sits at pose(t)
    this.sampleAt(t, this.tp);
    this.tq.copy(this.quat);
    this.tv.copy(this.vel);
    this.tp.addScaledVector(this.vel, -1 / 60);
    this.tp.x += this.ctx.origin.offset.x;
    this.tp.z += this.ctx.origin.offset.z;
    // re-pin now and then (the sky demotes planes nobody pinned)
    if ((this.ownerT += 1 / 60) > 30) {
      this.ownerT = 0;
      this.ctx.skyTraffic?.pin(this.id, 600);
    }
  }

  /** Frozen at the start pose (countdown): zero velocity. */
  hold(): void {
    this.tv.set(0, 0, 0);
  }

  release(v: THREE.Vector3, _w: THREE.Vector3 | null, why: string): void {
    this.state = 'free';
    const sky = this.ctx.skyTraffic;
    const p = this.plane();
    if (!sky || !p) return;
    sky.control(this.id, null);
    const b = p.tracked?.body;
    try {
      b?.setLinvel({ x: v.x, y: v.y, z: v.z }, true);
    } catch {
      /* gone */
    }
    if (why === 'end') {
      // the take is over: it flies on as ordinary sky traffic, on its last heading
      p.yaw = Math.atan2(v.x, v.z);
      p.speed = Math.max(p.cruise * 0.6, Math.sqrt(v.x * v.x + v.z * v.z));
      p.alt = p.pos.y;
      return;
    }
    if (!p.hit) sky.markHit(p);
  }

  explodeNow(): void {
    const p = this.plane();
    const sky = this.ctx.skyTraffic;
    if (!p || !sky) return;
    sky.control(this.id, null);
    if (!p.hit) sky.markHit(p);
    this.ctx.damage?.apply({ position: p.pos, radius: 18, impulse: 9000, kind: 'explosion', source: 'timeloops', legacyEvent: true });
  }

  frame(): void {
    const p = this.plane();
    if (!p) return;
    this.pos.copy(p.visual.root.position);
    this.subject.position.copy(p.visual.root.position);
    this.subject.quaternion.copy(p.visual.root.quaternion);
  }

  body(): RAPIER_T.RigidBody | null {
    return this.plane()?.tracked?.body ?? null;
  }

  owns(handle: number): boolean {
    return !!this.plane()?.collHandles.has(handle);
  }

  get alive(): boolean {
    return !!this.plane();
  }

  dispose(leave: boolean): void {
    const sky = this.ctx.skyTraffic;
    this.state = 'gone';
    this.removeSubject();
    if (sky && this.id >= 0) {
      const p = this.plane();
      if (p?.ctrl === this.ctrl) sky.control(this.id, null);
      if (!leave && p) {
        try {
          sky.remove(this.id);
        } catch {
          /* gone */
        }
      }
    }
    this.id = -1;
  }
}

// ─────────────────────────────── the hero & on foot (C01 characters + C03 ragdolls) ───────────────────────────────
export class CharSelf extends PastSelf {
  private hd: CharacterHandle | null = null;
  private cap: RAPIER_T.RigidBody | null = null;
  private capH = -1;
  private look: Appearance | null = null;
  private rag = -1;
  private clipI = -1;

  spawn(): boolean {
    const chars = this.ctx.characters;
    if (!chars) return false;
    const hero = this.take.look.hero;
    try {
      this.look = hero ? this.ctx.hero?.character?.appearance ?? heroLook(this.ctx) : chars.defaultLook?.('player') ?? playerStockLook(Rng.from(CONFIG.game.seed, 0x504c4159));
    } catch {
      this.look = null;
    }
    this.sampleAt(0);
    const hd = chars.create({ look: this.look ?? undefined, shadow: true, rubberneck: false, clip: hero ? 'hover' : 'idle' });
    this.hd = hd;
    this.pose(hd);
    const world = this.ctx.physics.world;
    const b = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(this.pos.x, this.pos.y + 0.9, this.pos.z));
    const c = world.createCollider(RAPIER.ColliderDesc.capsule(0.5, 0.36).setCollisionGroups(groups(G.NPC, G.ALL & ~G.WORLD)), b);
    this.ctx.physics.tag(c, { kind: 'misc', material: 'flesh' });
    this.cap = b;
    this.capH = c.handle;
    this.shape = new RAPIER.Capsule(0.5 + LOOPS.knockMargin * 0.5, 0.36 + LOOPS.knockMargin);
    this.shapeY = 0.9;
    this.addSubject();
    return true;
  }

  private pose(hd: CharacterHandle): void {
    // upright characters: yaw only (the hero flies with its full recorded rotation)
    if (this.take.look.hero) {
      _m.compose(this.pos, this.quat, _s);
      hd.setMatrix(_m);
    } else {
      _e.setFromQuaternion(this.quat, 'YXZ');
      hd.setPose(this.pos.x, this.pos.y, this.pos.z, _e.y);
    }
    const ci = this.ex[0] | 0;
    if (ci !== this.clipI) {
      this.clipI = ci;
      const name = CLIP_NAMES[ci] ?? 'idle';
      hd.play(name, 0.2);
    }
  }

  rail(t: number): void {
    this.sampleAt(t, _v);
    this.pos.copy(_v);
    const b = this.cap;
    if (b) b.setNextKinematicTranslation({ x: _v.x, y: _v.y + 0.9, z: _v.z });
  }

  release(v: THREE.Vector3, w: THREE.Vector3 | null, why: string): void {
    this.state = 'free';
    this.dropCapsule();
    const hd = this.hd;
    if (!hd) return;
    if (why === 'end') {
      hd.play(this.take.look.hero ? 'hover' : 'idle', 0.3);
      return;
    }
    const rag = this.ctx.ragdolls;
    if (rag && this.look) {
      try {
        this.rag = rag.launch({
          look: this.look,
          from: { matrix: hd.matrix, clip: CLIP_NAMES[this.clipI] ?? 'idle', t: 0 },
          velocity: { x: v.x, y: v.y + 2, z: v.z },
          spin: { x: (Math.random() - 0.5) * 4, y: (Math.random() - 0.5) * 2, z: (Math.random() - 0.5) * 4 },
          owner: {
            kind: 'none',
            lieTime: this.take.look.hero ? 2.2 : Infinity,
            onReturn: (r) => {
              this.rag = -1;
              const h = this.hd;
              if (!h) return;
              h.setPose(r.x, r.y, r.z, r.yaw);
              h.visible = true;
              h.play(r.standing ? 'idle' : r.front ? 'getUpFront' : 'getUpBack', 0);
            },
            onLost: () => {
              this.rag = -1;
            },
          },
          source: 'other',
          conscious: true,
        });
      } catch {
        this.rag = -1;
      }
      if (this.rag >= 0) {
        hd.visible = false;
        return;
      }
    }
    hd.play('fallBack', 0.05, 1, true);
    void w;
  }

  private dropCapsule(): void {
    const b = this.cap;
    this.cap = null;
    this.capH = -1;
    if (b) this.ctx.physics.removeBody(b);
  }

  explodeNow(): void {
    this.ctx.damage?.apply({ position: _v.copy(this.pos).setY(this.pos.y + 0.8), radius: 9, impulse: 26000, kind: 'explosion', source: 'timeloops', legacyEvent: true });
  }

  frame(): void {
    const hd = this.hd;
    if (!hd) return;
    if (this.state === 'rail' || this.state === 'frozen') this.pose(hd);
    else if (hd.visible) {
      const e = hd.matrix.elements;
      this.pos.set(e[12], e[13], e[14]);
    }
    this.subject.position.set(this.pos.x, this.pos.y + 1, this.pos.z);
  }

  body(): RAPIER_T.RigidBody | null {
    return this.cap;
  }

  owns(handle: number): boolean {
    return handle === this.capH;
  }

  get alive(): boolean {
    return !!this.hd?.alive;
  }

  dispose(leave: boolean): void {
    this.state = 'gone';
    this.removeSubject();
    this.dropCapsule();
    if (this.rag >= 0 && !leave) {
      try {
        this.ctx.ragdolls?.release(this.rag);
      } catch {
        /* gone */
      }
    }
    this.rag = -1;
    this.hd?.dispose();
    this.hd = null;
  }
}

export function makeSelf(ctx: GameContext, take: Take): PastSelf {
  if (take.kind === 'plane') return new PlaneSelf(ctx, take);
  if (take.kind === 'char') return new CharSelf(ctx, take);
  return new CarSelf(ctx, take);
}

void _q;
void _rv;
void _rq;
