import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { HitResult } from './types';
import { CONFIG } from '../../config';
import { naturalHeightAbs, nearCamera, skySurface } from '../../missiles/ground';

/** What weapon rays hit: world, props, parked cars, people, planes, debris, the player (own body excluded). */
export const WEAPON_RAY_GROUPS = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.PLANE | G.DEBRIS | G.PLAYER);

/**
 * Weapon ray casts with ONE reused RAPIER.Ray (physics.raycast allocates a Ray per call) and a coarse analytic
 * ground / water march for long rays beyond the streamed colliders. The returned HitResult is REUSED: copy it.
 */
export class Hitscan {
  private ray: RAPIER_T.Ray | null = null;
  private o = { x: 0, y: 0, z: 0 };
  private d = { x: 0, y: 0, z: 1 };
  private res: HitResult = { point: new THREE.Vector3(), normal: new THREE.Vector3(), distance: 0, collider: -1, tag: null, body: null };
  /** Rays cast this fixed step (budget). */
  casts = 0;

  constructor(private ctx: GameContext) {}

  /**
   * Closest hit along origin + dir × [0, range] or null. `ground` adds the analytic ground march when no collider
   * is hit (aim rays, hitscan rounds); projectiles check the ground themselves.
   */
  cast(origin: THREE.Vector3, dir: THREE.Vector3, range: number, exclude?: RAPIER_T.RigidBody | null, ground = true, filter = WEAPON_RAY_GROUPS): HitResult | null {
    const world = this.ctx.physics.world;
    if (!world || !(range > 0)) return null;
    if (!this.ray) this.ray = new RAPIER.Ray(this.o, this.d);
    this.o.x = origin.x;
    this.o.y = origin.y;
    this.o.z = origin.z;
    this.d.x = dir.x;
    this.d.y = dir.y;
    this.d.z = dir.z;
    this.casts++;
    let hit: RAPIER_T.RayColliderIntersection | null = null;
    try {
      hit = world.castRayAndGetNormal(this.ray, range, true, undefined, filter, undefined, exclude ?? undefined);
    } catch {
      hit = null;
    }
    const r = this.res;
    if (hit) {
      const t = hit.timeOfImpact;
      r.point.copy(origin).addScaledVector(dir, t);
      r.normal.set(hit.normal.x, hit.normal.y, hit.normal.z);
      if (r.normal.dot(dir) > 0) r.normal.negate();
      r.distance = t;
      r.collider = hit.collider.handle;
      r.tag = this.ctx.physics.tagOf(hit.collider.handle);
      r.body = hit.collider.parent();
      return r;
    }
    if (!ground) return null;
    const g = this.groundMarch(origin, dir, Math.min(range, 900));
    if (g < 0) return null;
    r.point.copy(origin).addScaledVector(dir, g);
    r.normal.set(0, 1, 0);
    r.distance = g;
    r.collider = -1;
    r.tag = null;
    r.body = null;
    return r;
  }

  /** Ground / water height at local x, z (analytic). */
  groundAt(x: number, z: number): number {
    const { ctx } = this;
    let h = 0;
    try {
      h = ctx.world.groundHeightAt(x, z);
      if (!Number.isFinite(h)) h = 0;
    } catch {
      h = 0;
    }
    try {
      const w = ctx.terrain?.waterAt?.(x, z);
      if (w != null && w > h) h = w;
    } catch {
      /* terrain not ready */
    }
    return h;
  }

  /**
   * Z02: ground / water height for a thing at height y: exact near the camera or when y is close to the natural
   * terrain there, else the natural terrain (pure, cheap). Far from the colliders the exact query is the analytic
   * height + highway corridor sets: projectiles checked it every step (2 queries each), the aim march 60 per frame.
   */
  groundFor(x: number, z: number, y: number): number {
    const o = this.ctx.origin.offset;
    const nat = Math.max(naturalHeightAbs(x + o.x, z + o.z), CONFIG.world.waterLevel);
    // P03: high above the ground (jet cannon rounds at altitude) the natural height is enough even near the camera
    if (y > nat + 90) return nat;
    // X05: a cruise missile hugging the terrain far from you (25+ m up, > 600 m away) can't touch a carved road: no
    // exact query (each new 256 m cell would build its highway corridor set on the main thread)
    if (y > nat + 25 && !nearCamera(this.ctx, x, z, 600)) return nat;
    return this.groundAt(x, z);
  }

  /** Is (x, z) over water (lake / sea)? */
  waterAt(x: number, z: number): boolean {
    try {
      const w = this.ctx.terrain?.waterAt?.(x, z);
      if (w == null) return false;
      return w >= this.ctx.world.groundHeightAt(x, z) - 0.05;
    } catch {
      return false;
    }
  }

  /** Distance along the ray to the analytic ground (coarse 30 m steps + bisection), or -1. Only for rays going down. */
  private groundMarch(o: THREE.Vector3, d: THREE.Vector3, range: number): number {
    if (d.y > -0.01) return -1;
    let prev = 0;
    const step = 30;
    for (let s = step; s <= range + step - 1; s += step) {
      const t = Math.min(s, range);
      const y = o.y + d.y * t;
      // Z02: the crosshair's convergence only: natural terrain / sea level beyond the camera's colliders
      if (y < skySurface(this.ctx, o.x + d.x * t, o.z + d.z * t)) {
        let a = prev, b = t;
        for (let i = 0; i < 5; i++) {
          const m = (a + b) * 0.5;
          if (o.y + d.y * m < skySurface(this.ctx, o.x + d.x * m, o.z + d.z * m)) b = m;
          else a = m;
        }
        return b;
      }
      prev = t;
      if (t >= range) break;
    }
    return -1;
  }
}
