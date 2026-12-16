import * as THREE from 'three';
import { CONFIG } from '../config';
import type { Engine } from './Engine';
import type { EventBus } from './EventBus';
import type { GameEvents } from './events';
import type { Perf } from './Perf';
import { BodyInterpolator, budgetHooks, type Physics, type RAPIER } from './Physics';
import { GLOBAL_UNIFORMS } from './uniforms';

/** Z02: what the last floating-origin shift cost (ms), part by part, and the slowest listeners by owner. */
export interface OriginShiftCost {
  total: number;
  bodies: number;
  colliders: number;
  scene: number;
  data: number;
  listeners: number;
  /** Slowest 'originShift' listeners by owner (system / feature), slowest first. */
  top: [string, number][];
  bodyCount: number;
  colliderCount: number;
}

/**
 * FLOATING ORIGIN (SPEC-PART3 §2). Owner: core.
 *
 * Everything at runtime (scene objects, physics, CityData, world queries) uses LOCAL coordinates near the scene
 * origin. `offset` converts: absolute = local + offset (X/Z only, Y never shifts). Seeded generation (terrain,
 * highways) must use ABSOLUTE coordinates so the same seed gives the same world.
 *
 * When the focus (player car/plane) gets farther than CONFIG.world.originShiftDistance from the local origin,
 * shift() moves the world back by `delta` (a multiple of CONFIG.world.originShiftStep), in ONE step between frames:
 *   1. every Rapier rigid body and parentless collider: translation -= delta
 *   2. every top-level child of engine.scene (incl. the camera): position -= delta,
 *      except objects with `userData.noOriginShift = true` (their owner shifts them in the event handler)
 *   3. every BodyInterpolator (prev/curr samples) -= delta
 *   4. GLOBAL_UNIFORMS.uOrigin = new offset (shaders: absolute = worldPos + uOrigin)
 *   5. `beforeEmit` hook (Game uses it to shift CityData in place via shiftCityData)
 *   6. emits 'originShift' { delta, offset } — modules shift their own cached world-space state
 *      (arrays of positions, spatial hashes, camera smoothing state, kinematic targets, route polylines…).
 * Z02: every shift is timed part by part (`lastCost`, perf mark 'originShift', perf summary originShift) with the
 * slowest listeners named by owner. Budget: ≤ 8 ms on a desktop GPU.
 */
export class Origin {
  /** absolute = local + offset */
  readonly offset = new THREE.Vector3();
  readonly delta = new THREE.Vector3();
  shifts = 0;
  beforeEmit: ((dx: number, dz: number) => void) | null = null;
  /** Z02: ctx.perf (Game sets it): marks + per-shift cost. */
  perf: Perf | null = null;
  /** Z02: the cost of the last shift (null before the first one). */
  lastCost: OriginShiftCost | null = null;
  private readonly v = { x: 0, y: 0, z: 0 };
  private dx = 0;
  private dz = 0;
  private nBodies = 0;
  private nColliders = 0;
  private readonly shiftBody = (b: RAPIER.RigidBody): void => {
    const v = b.translation(this.v); // Z02-b: into the scratch vector (no allocation per body)
    v.x -= this.dx;
    v.z -= this.dz;
    b.setTranslation(v, false);
    if (b.isKinematic()) b.setNextKinematicTranslation(v);
    this.nBodies++;
  };
  private readonly shiftCollider = (c: RAPIER.Collider): void => {
    if (c.parent()) return;
    const v = c.translation(this.v);
    v.x -= this.dx;
    v.z -= this.dz;
    c.setTranslation(v);
    this.nColliders++;
  };

  constructor(
    private engine: Engine,
    private physics: Physics,
    private events: EventBus<GameEvents>,
  ) {}

  toAbsolute(local: THREE.Vector3, out = new THREE.Vector3()): THREE.Vector3 {
    return out.set(local.x + this.offset.x, local.y, local.z + this.offset.z);
  }

  toLocal(abs: THREE.Vector3, out = new THREE.Vector3()): THREE.Vector3 {
    return out.set(abs.x - this.offset.x, abs.y, abs.z - this.offset.z);
  }

  /** Called by Game once per frame (between fixed steps and system updates). Returns true if it shifted. */
  maybeShift(focusLocal: THREE.Vector3): boolean {
    const dist = CONFIG.world.originShiftDistance;
    if (Math.abs(focusLocal.x) < dist && Math.abs(focusLocal.z) < dist) return false;
    const step = CONFIG.world.originShiftStep;
    const dx = Math.round(focusLocal.x / step) * step;
    const dz = Math.round(focusLocal.z / step) * step;
    if (dx === 0 && dz === 0) return false;
    this.shift(dx, dz);
    return true;
  }

  /**
   * Z02-b: run the CityData walk and every 'originShift' listener once with a zero delta (Game: at boot, behind the
   * loading bar). Lazy compilation + first-call inline caches of ~40 listeners made the first real shift the slowest
   * (AFTER tour: 23 ms cold vs 5–15 ms later), and the first one is often visible (crossing 2 km while driving).
   * Nothing moves: no bodies, no scene, no offset, no shift count / cost / mark.
   */
  warm(): void {
    try {
      this.beforeEmit?.(0, 0);
      this.delta.set(0, 0, 0);
      this.events.emit('originShift', { delta: this.delta, offset: this.offset });
    } catch (err) {
      console.warn('[origin] warm-up shift failed', err);
    }
  }

  /** Move the world by -(dx, 0, dz). Prefer maybeShift(); exposed for tests/teleports. */
  shift(dx: number, dz: number): void {
    const t0 = performance.now();
    this.perf?.mark('originShift');
    const world = this.physics.world;
    this.dx = dx;
    this.dz = dz;
    this.nBodies = 0;
    this.nColliders = 0;
    budgetHooks.quiet++; // Z05: moving every body is not the owners touching them: frozen bodies stay frozen
    try {
      world.forEachRigidBody(this.shiftBody);
    } finally {
      budgetHooks.quiet--;
    }
    const t1 = performance.now();
    world.forEachCollider(this.shiftCollider);
    const t2 = performance.now();
    const kids = this.engine.scene.children;
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      if (child.userData.noOriginShift) continue;
      child.position.x -= dx;
      child.position.z -= dz;
    }
    BodyInterpolator.shiftAll(dx, dz);
    this.offset.x += dx;
    this.offset.z += dz;
    GLOBAL_UNIFORMS.uOrigin.value.set(this.offset.x, 0, this.offset.z);
    this.delta.set(dx, 0, dz);
    this.shifts++;
    const t3 = performance.now();
    try {
      this.beforeEmit?.(dx, dz);
    } catch (err) {
      console.error('[origin] beforeEmit failed', err);
    }
    const t4 = performance.now();
    const perf = this.perf;
    const em = this.events.emitProfiled('originShift', { delta: this.delta, offset: this.offset }, (id) => perf?.nameOf(id) ?? '?');
    const t5 = performance.now();
    const r2 = (v: number) => Math.round(v * 100) / 100;
    this.lastCost = {
      total: r2(t5 - t0),
      bodies: r2(t1 - t0),
      colliders: r2(t2 - t1),
      scene: r2(t3 - t2),
      data: r2(t4 - t3),
      listeners: r2(em.ms),
      top: em.top,
      bodyCount: this.nBodies,
      colliderCount: this.nColliders,
    };
    perf?.originShift(t5 - t0);
    if (t5 - t0 > 8) console.info(`[origin] shift took ${r2(t5 - t0)} ms (bodies ${this.lastCost.bodies} · colliders ${this.lastCost.colliders} · data ${this.lastCost.data} · listeners ${this.lastCost.listeners}: ${em.top.map((x) => `${x[0]} ${x[1]}`).join(', ')})`);
  }
}
