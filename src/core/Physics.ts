import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../config';
import type { EventBus } from './EventBus';
import type { GameEvents } from './events';
import type { ColliderStreamer } from './ColliderStreamer';

// ASK-T8-mxpxvlfy: Rapier getters without a target allocate a Vector3 / Quaternion per call
const _bt: RAPIER.Vector = { x: 0, y: 0, z: 0 };
const _br: RAPIER.Rotation = { x: 0, y: 0, z: 0, w: 1 };

export { RAPIER };

/**
 * Z05: shared switches of the RigidBody prototype wrappers (core/PhysicsBudget). `quiet` > 0 = a core bulk move
 * (the floating-origin shift) is setting translations: frozen bodies stay frozen.
 */
export const budgetHooks = { quiet: 0 };

/** Z05: radial-impulse query shapes per radius bucket (no new Ball per blast). */
const BALL_BUCKETS = [0.5, 1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024, 1536, 2048];
const _f64h = new Float64Array(1);
const _u32h = new Uint32Array(_f64h.buffer);
const _imp: RAPIER.Vector = { x: 0, y: 0, z: 0 };
const _tq: RAPIER.Vector = { x: 0, y: 0, z: 0 };
const _rot: RAPIER.Rotation = { x: 0, y: 0, z: 0, w: 1 };

/**
 * Thin wrapper around the Rapier world. Owner: core.
 *  - Fixed 60 Hz step driven by the Engine loop (never call world.step yourself).
 *  - Collider tags: every collider you create should be tagged with physics.tag(collider, {...}) so impacts know
 *    what was hit (material → impact sound/fx).
 *  - Collision groups: use groups(member, filter) with the G bit flags below.
 *  - Contact force events are drained after each step and emitted as 'contact' on the event bus.
 */

export type ColliderKind =
  | 'ground' | 'road' | 'building' | 'prop' | 'staticProp' | 'parkedCar' | 'player' | 'npc' | 'debris' | 'water' | 'misc'
  | 'plane' | 'wreck'; // part 2: intact player plane parts (data: { part }), free wreck pieces
export type SurfaceMaterial =
  | 'concrete' | 'asphalt' | 'metal' | 'plastic' | 'glass' | 'wood' | 'foliage' | 'flesh' | 'sand' | 'grass' | 'water'
  | 'rock' | 'snow' | 'dirt' | 'gravel'; // part 3 terrain

export interface ColliderTag {
  kind: ColliderKind;
  material: SurfaceMaterial;
  /** Owner-specific id (prop index, npc index, ...). */
  id?: number;
  /** Optional owner-specific payload. */
  data?: unknown;
}

/** Collision group bits (membership/filter). */
export const G = {
  WORLD: 1 << 0, // static ground, roads, buildings, terrain, static props
  PROP: 1 << 1, // dynamic light props
  PARKED: 1 << 2, // parked cars
  PLAYER: 1 << 3, // player car chassis
  NPC: 1 << 4, // pedestrian capsules / ragdolls
  DEBRIS: 1 << 5, // detached car parts, explosion debris
  SENSOR: 1 << 6,
  PLANE: 1 << 7, // part 2: intact planes + wreck pieces
  ALL: 0xffff,
} as const;

/** Pack Rapier InteractionGroups: membership bits in the high 16, filter bits in the low 16. */
export function groups(member: number, filter: number = G.ALL): number {
  return ((member & 0xffff) << 16) | (filter & 0xffff);
}

export type StepListener = (dt: number) => void;

type HandleSet = { get(h: number): { handle: number } | null };
/**
 * ASK-T7-mxq2kicv: Rapier 0.21 handles are bit-cast f64s (index | generation << 32), and its JS-side maps (Coarena)
 * look one up by the low 32 bits only, ignoring the generation: a STALE handle (body / collider removed, its slot
 * reused by a new one) returned the NEW, unrelated object, and -1 / NaN / undefined / an id passed as a handle
 * returned slot 0 (the first body / collider ever made). Exact lookups: the object found must carry exactly the
 * handle asked for, else null. Covers world.getRigidBody / getCollider / getImpulseJoint / getMultibodyJoint (they
 * call these sets' get()) and Rapier's own internal lookups (always current handles: they pass unchanged).
 */
function exactHandleLookup(set: HandleSet | undefined): void {
  if (!set || typeof set.get !== 'function') return;
  const raw = set.get;
  set.get = function (this: HandleSet, h: number) {
    const o = raw.call(this, h);
    return o != null && o.handle === h ? o : null;
  };
}

export class Physics {
  world!: RAPIER.World;
  eventQueue!: RAPIER.EventQueue;
  readonly dt = 1 / CONFIG.physics.hz;
  private tags = new Map<number, ColliderTag>();
  private tmpDir = new THREE.Vector3();
  private postStep = new Set<StepListener>();

  constructor(private events: EventBus<GameEvents>) {}

  /** Z08: Rapier's WebAssembly memory (captured at init; it never shrinks and is not in the JS heap). */
  wasmMemory: WebAssembly.Memory | null = null;
  private tagSweep = 0;

  async init(): Promise<void> {
    // Z08: the compat build instantiates its inlined module with WebAssembly.instantiate: keep its exported memory so
    // the leak guard can report WASM growth (bodies / colliders are the proxy, the buffer size is the proof)
    const WA = WebAssembly as unknown as { instantiate: (...a: unknown[]) => Promise<unknown> };
    const orig = WA.instantiate;
    WA.instantiate = (...a: unknown[]) => {
      const p = orig.apply(WebAssembly, a);
      p.then((r) => {
        const inst = ((r as { instance?: WebAssembly.Instance }).instance ?? r) as WebAssembly.Instance;
        const m = inst?.exports?.memory;
        if (!this.wasmMemory && m instanceof WebAssembly.Memory) this.wasmMemory = m;
      }, () => {});
      return p;
    };
    try {
      await RAPIER.init();
    } finally {
      WA.instantiate = orig;
    }
    this.world = new RAPIER.World({ x: 0, y: CONFIG.physics.gravity, z: 0 });
    this.world.timestep = this.dt;
    // Z02 (hitch tour: ~20 MB/s of garbage + several ms per step): Rapier 0.21's World.step() ends with
    // mapNewSoftBodies(), which re-maps EVERY body and collider after EVERY step (a JS callback per collider handle,
    // getAll() arrays, a contains() WASM call per collider), and RigidBodySet.remove() rescans all colliders after
    // unmapping the removed body's own. Both exist for soft bodies / topology changes, which this game never uses:
    // create / remove already keep the JS maps exact (createRigidBody / createCollider map, remove unmaps). Off.
    const w = this.world as unknown as { mapNewSoftBodies?: () => void; colliders: { unmapRemovedColliders?: () => void } };
    if (typeof w.mapNewSoftBodies === 'function') w.mapNewSoftBodies = () => {};
    if (typeof w.colliders.unmapRemovedColliders === 'function') w.colliders.unmapRemovedColliders = () => {};
    const sets = this.world as unknown as Record<'bodies' | 'colliders' | 'impulseJoints' | 'multibodyJoints', HandleSet | undefined>;
    exactHandleLookup(sets.bodies);
    exactHandleLookup(sets.colliders);
    exactHandleLookup(sets.impulseJoints);
    exactHandleLookup(sets.multibodyJoints);
    this.eventQueue = new RAPIER.EventQueue(true);
  }

  /** Z05: static collider streaming (ctx.colliders; set by its constructor): modules without ctx reach it here. */
  streamer: ColliderStreamer | null = null;
  /** Z05: told the ms of every world.step() (the physics budget's death-spiral guard). */
  stepTimer: ((ms: number) => void) | null = null;

  /** Called by the game loop once per fixed tick, after systems' fixedUpdate. */
  step(): void {
    // T2 hook (T2-N11): gravity direction (tilt): world.gravity = gravityDir × |gravity| (sign of gravity kept)
    const gd = CONFIG.physics.gravityDir, gm = -CONFIG.physics.gravity;
    const wg = this.world.gravity;
    if (CONFIG.physics.gravityOff) wg.x = wg.y = wg.z = 0; // T2 hook (T2-N14): pocket planets pull bodies radially
    else if (gd) (wg.x = gd.x * gm), (wg.y = gd.y * gm), (wg.z = gd.z * gm);
    else wg.y = CONFIG.physics.gravity;
    const t0 = performance.now();
    this.world.step(this.eventQueue);
    this.stepTimer?.(performance.now() - t0);
    this.eventQueue.drainContactForceEvents(this.onContactForce);
    // Collision (start/stop) events: nobody reads them, and the queue (EventQueue(true) = auto-drain) is cleared
    // before every step anyway (Z02: draining them called into JS once per event for nothing).
    for (const fn of this.postStep) fn(this.dt);
    // Z08: tags of colliders removed straight through world.removeRigidBody / removeCollider stay in the map forever
    if (++this.tagSweep >= 1800) {
      this.tagSweep = 0;
      this.pruneTags();
    }
  }

  /** Z08: tagged colliders (≥ live colliders = stale tags of colliders removed without removeBody / removeCollider). */
  get tagCount(): number {
    return this.tags.size;
  }

  /** Z08: drops the tags of colliders that no longer exist (every 30 s and on cleanup). Returns how many went. */
  pruneTags(): number {
    const cs = this.world?.colliders;
    if (!cs) return 0;
    let n = 0;
    for (const h of this.tags.keys()) {
      if (!cs.contains(h)) {
        this.tags.delete(h);
        n++;
      }
    }
    return n;
  }

  /** Z02: one reused 'contact' payload (listeners read it synchronously; the events contract allows reuse). */
  private readonly contactEv: GameEvents['contact'] = { h1: 0, h2: 0, tag1: null, tag2: null, force: 0, dir: this.tmpDir };
  private readonly onContactForce = (e: RAPIER.TempContactForceEvent): void => {
    const h1 = e.collider1();
    const h2 = e.collider2();
    const d = e.maxForceDirection();
    this.tmpDir.set(d.x, d.y, d.z);
    const ev = this.contactEv;
    ev.h1 = h1;
    ev.h2 = h2;
    ev.tag1 = this.tags.get(h1) ?? null;
    ev.tag2 = this.tags.get(h2) ?? null;
    ev.force = e.totalForceMagnitude();
    ev.dir = this.tmpDir;
    this.events.emit('contact', ev);
  };

  onPostStep(fn: StepListener): () => void {
    this.postStep.add(fn);
    return () => this.postStep.delete(fn);
  }

  tag(collider: RAPIER.Collider, tag: ColliderTag): RAPIER.Collider {
    this.tags.set(collider.handle, tag);
    return collider;
  }

  tagOf(colliderHandle: number): ColliderTag | null {
    return this.tags.get(colliderHandle) ?? null;
  }

  /** Remove a body and all its colliders (and their tags). Safe to call with null. */
  removeBody(body: RAPIER.RigidBody | null | undefined): void {
    if (!body || !this.world.bodies.contains(body.handle)) return;
    for (let i = 0; i < body.numColliders(); i++) this.tags.delete(body.collider(i).handle);
    this.world.removeRigidBody(body);
  }

  removeCollider(collider: RAPIER.Collider | null | undefined): void {
    if (!collider || !this.world.colliders.contains(collider.handle)) return;
    this.tags.delete(collider.handle);
    this.world.removeCollider(collider, true);
  }

  /** Ray cast; returns hit distance + collider or null. */
  raycast(
    origin: THREE.Vector3,
    dir: THREE.Vector3,
    maxDist: number,
    filterGroups: number = groups(G.ALL, G.WORLD),
    excludeBody?: RAPIER.RigidBody,
  ): { toi: number; collider: RAPIER.Collider; tag: ColliderTag | null } | null {
    const ray = new RAPIER.Ray(origin, dir);
    const hit = this.world.castRay(ray, maxDist, true, undefined, filterGroups, undefined, excludeBody);
    if (!hit) return null;
    return { toi: hit.timeOfImpact, collider: hit.collider, tag: this.tags.get(hit.collider.handle) ?? null };
  }

  /**
   * Radial impulse falling off linearly with distance, applied to every DYNAMIC body in radius
   * whose collider groups intersect `filterBits`. upBias adds vertical kick (0..1).
   * Z05: at most CONFIG.physics.blastMaxBodies bodies (nearest first); frozen bodies (physics budget) count as
   * dynamic and thaw when pushed. No allocation per call (one query shape per radius bucket, preallocated lists).
   */
  applyRadialImpulse(center: THREE.Vector3, radius: number, strength: number, filterBits: number, upBias = 0.5, inner = 0): number {
    if (!(radius > 0)) return 0;
    this.riN = 0;
    this.riStampN++;
    if (this.riStampN > 0x3fffffff) {
      this.riStamp.fill(0);
      this.riStampN = 1;
    }
    this.riCx = center.x;
    this.riCy = center.y;
    this.riCz = center.z;
    this.riR = radius;
    this.world.intersectionsWithShape(center, _rot, this.ballFor(radius), this.riVisit, undefined, groups(G.ALL, filterBits));
    let n = this.riN;
    const cap = Math.max(1, CONFIG.physics.blastMaxBodies | 0);
    if (n > cap) {
      selectNearest(this.riH, this.riD, n, cap);
      n = cap;
    }
    let count = 0;
    for (let k = 0; k < n; k++) {
      const body = this.world.bodies.get(this.riH[k]);
      if (!body) continue;
      const dist = Math.sqrt(this.riD[k]) || 0.001;
      if (dist < inner) continue; // Z09: an annulus (the teleport arrival boom spares whoever stands at its centre)
      const p = body.translation(_bt);
      const dx = p.x - center.x, dy = p.y - center.y, dz = p.z - center.z;
      const falloff = Math.max(0, 1 - dist / radius);
      const imp = strength * falloff * body.mass();
      _imp.x = (dx / dist) * imp;
      _imp.y = (Math.max(0, dy / dist) + upBias) * imp;
      _imp.z = (dz / dist) * imp;
      body.applyImpulse(_imp, true);
      _tq.x = (Math.random() - 0.5) * imp * 0.3;
      _tq.y = (Math.random() - 0.5) * imp * 0.3;
      _tq.z = (Math.random() - 0.5) * imp * 0.3;
      body.applyTorqueImpulse(_tq, true);
      count++;
    }
    return count;
  }

  // Z05 radial-impulse scratch (handles as f64: never an integer typed array)
  private riH = new Float64Array(1024);
  private riD = new Float32Array(1024);
  private riN = 0;
  private riStamp = new Uint32Array(1024);
  private riStampN = 0;
  private riCx = 0;
  private riCy = 0;
  private riCz = 0;
  private riR = 0;
  private readonly balls = new Map<number, RAPIER.Ball>();
  private ballFor(r: number): RAPIER.Ball {
    let key = r;
    for (let i = 0; i < BALL_BUCKETS.length; i++) {
      if (BALL_BUCKETS[i] >= r) {
        key = BALL_BUCKETS[i];
        break;
      }
    }
    let b = this.balls.get(key);
    if (!b) {
      b = new RAPIER.Ball(key);
      if (key !== r || this.balls.size < 64) this.balls.set(key, b);
    }
    return b;
  }
  private readonly riVisit = (collider: RAPIER.Collider): boolean => {
    const body = collider.parent();
    if (!body || !body.isDynamic()) return true;
    const h = body.handle;
    _f64h[0] = h;
    const idx = _u32h[0];
    if (idx >= this.riStamp.length) {
      const s = new Uint32Array(Math.max(idx + 1, this.riStamp.length * 2));
      s.set(this.riStamp);
      this.riStamp = s;
    }
    if (this.riStamp[idx] === this.riStampN) return true;
    this.riStamp[idx] = this.riStampN;
    const p = body.translation(_bt);
    const dx = p.x - this.riCx, dy = p.y - this.riCy, dz = p.z - this.riCz;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 >= this.riR * this.riR) return true; // the bucket ball is a little bigger than the blast: zero falloff
    if (this.riN >= this.riH.length) {
      const H = new Float64Array(this.riH.length * 2);
      H.set(this.riH);
      this.riH = H;
      const D = new Float32Array(this.riD.length * 2);
      D.set(this.riD);
      this.riD = D;
    }
    this.riH[this.riN] = h;
    this.riD[this.riN] = d2;
    this.riN++;
    return true;
  };
}

/** Z05: partial selection, the k nearest (smallest d²) first (quickselect in place, no allocation). */
function selectNearest(h: Float64Array, d: Float32Array, n: number, k: number): void {
  let lo = 0;
  let hi = n - 1;
  const target = k - 1;
  while (lo < hi) {
    const pivot = d[(lo + hi) >> 1];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (d[i] < pivot) i++;
      while (d[j] > pivot) j--;
      if (i <= j) {
        const td = d[i];
        d[i] = d[j];
        d[j] = td;
        const th = h[i];
        h[i] = h[j];
        h[j] = th;
        i++;
        j--;
      }
    }
    if (target <= j) hi = j;
    else if (target >= i) lo = i;
    else return;
  }
}

/**
 * Helper for render interpolation (spec §14): call capture() in postStep, apply() in update(alpha).
 */
export class BodyInterpolator {
  /** Weak registry so the floating origin (core/Origin) can shift every interpolator's samples. */
  private static registry = new Set<WeakRef<BodyInterpolator>>();
  /** Z02-b: dead refs are swept when the registry doubles (debris makes one interpolator per piece). */
  private static sweepAt = 256;
  private static sweep(): void {
    const reg = BodyInterpolator.registry;
    for (const ref of reg) if (!ref.deref()) reg.delete(ref);
    BodyInterpolator.sweepAt = Math.max(256, reg.size * 2);
  }
  static shiftAll(dx: number, dz: number): void {
    for (const ref of BodyInterpolator.registry) {
      const bi = ref.deref();
      if (!bi) {
        BodyInterpolator.registry.delete(ref);
        continue;
      }
      bi.prevP.x -= dx;
      bi.prevP.z -= dz;
      bi.currP.x -= dx;
      bi.currP.z -= dz;
    }
  }

  private prevP = new THREE.Vector3();
  private currP = new THREE.Vector3();
  private prevQ = new THREE.Quaternion();
  private currQ = new THREE.Quaternion();
  private primed = false;
  // T2 hook (T2-N05): the rewind poses bodies while the sim is frozen (no postStep capture): handles in `live` show
  // their LIVE body pose; handles in `erased` (born in an undone future) are drawn far below the world.
  static live: Set<number> | null = null;
  static erased: Set<number> | null = null;
  // T2 hook (T2-N07): bodies teleported through a portal this step: the next capture snaps (no streak between rings).
  static snap: Set<number> | null = null;
  private body: RAPIER.RigidBody | null = null;

  constructor() {
    BodyInterpolator.registry.add(new WeakRef(this));
    if (BodyInterpolator.registry.size > BodyInterpolator.sweepAt) BodyInterpolator.sweep();
  }

  capture(body: RAPIER.RigidBody): void {
    this.body = body; // T2 hook (T2-N05)
    const t = body.translation(_bt);
    const r = body.rotation(_br);
    if (!this.primed) {
      this.currP.set(t.x, t.y, t.z);
      this.currQ.set(r.x, r.y, r.z, r.w);
      this.primed = true;
    }
    this.prevP.copy(this.currP);
    this.prevQ.copy(this.currQ);
    this.currP.set(t.x, t.y, t.z);
    this.currQ.set(r.x, r.y, r.z, r.w);
    if (BodyInterpolator.snap !== null && BodyInterpolator.snap.has(body.handle)) {
      this.prevP.copy(this.currP); // T2 hook (T2-N07)
      this.prevQ.copy(this.currQ);
    }
  }

  /** Snap (no interpolation) — call after teleporting a body. */
  reset(body: RAPIER.RigidBody): void {
    this.primed = false;
    this.capture(body);
    this.prevP.copy(this.currP);
    this.prevQ.copy(this.currQ);
  }

  apply(obj: THREE.Object3D, alpha: number): void {
    const b = this.body; // T2 hook (T2-N05): rewind
    if (b !== null && (BodyInterpolator.live !== null || BodyInterpolator.erased !== null)) {
      const h = b.handle;
      if (BodyInterpolator.erased?.has(h)) {
        obj.position.set(this.currP.x, -1e4, this.currP.z);
        return;
      }
      if (BodyInterpolator.live?.has(h)) {
        const t = b.translation(_bt);
        const r = b.rotation(_br);
        obj.position.set(t.x, t.y, t.z);
        obj.quaternion.set(r.x, r.y, r.z, r.w);
        return;
      }
    }
    obj.position.lerpVectors(this.prevP, this.currP, alpha);
    obj.quaternion.slerpQuaternions(this.prevQ, this.currQ, alpha);
  }
}
