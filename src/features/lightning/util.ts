import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { FxKit } from '../../fx/kit';
import { len2 } from '../../core/math';

/** F05 shared helpers (no per-call allocations). */

export const rr = (a: number, b: number): number => a + Math.random() * (b - a);
export const UP = new THREE.Vector3(0, 1, 0);

/** The fx particle kit (GPU pools, 0 extra draw calls) or null when the fx system is in fallback mode. */
export function fxKit(ctx: GameContext): FxKit | null {
  const k = ctx.fx as unknown as Partial<FxKit>;
  return k && k.s && k.glow && k.main && k.decals && typeof k.time === 'number' ? (k as FxKit) : null;
}

/** 0 = low or phone, 1 = medium, 2 = high. */
export function tier(ctx: GameContext): number {
  const l = ctx.quality.level;
  if (l === 'low') return 0;
  return l === 'medium' ? 1 : 2;
}

export function lowQ(ctx: GameContext): boolean {
  return ctx.quality.level === 'low';
}

let _ball: RAPIER.Ball | null = null;
let _handle = -1;

/** Collider handle of the car the last nearestCar() found (-1 = none): traffic.wake(handle) makes it physical. */
export function lastCarHandle(): number {
  return _handle;
}
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _c = new THREE.Vector3();

/**
 * The nearest parked / traffic car (collider tag 'parkedCar') within `radius` of `center` (LOCAL): writes its centre
 * to `out` and returns its distance, or -1. One broadphase shape query.
 */
export function nearestCar(ctx: GameContext, center: THREE.Vector3, radius: number, out: THREE.Vector3): number {
  const ph = ctx.physics;
  if (!ph.world) return -1;
  let best = -1;
  _handle = -1;
  const ball = (_ball ??= new RAPIER.Ball(radius));
  ball.radius = radius;
  try {
    ph.world.intersectionsWithShape(
      center,
      _rot,
      ball,
      (col) => {
        const tag = ph.tagOf(col.handle);
        if (tag?.kind !== 'parkedCar') return true;
        const t = col.translation();
        const d = len2(t.x - center.x, t.z - center.z);
        if (best < 0 || d < best) {
          best = d;
          _handle = col.handle;
          _c.set(t.x, t.y, t.z);
        }
        return true;
      },
      undefined,
      groups(G.ALL, G.PARKED),
    );
  } catch {
    return -1;
  }
  if (best >= 0) out.copy(_c);
  return best;
}

/** Hero API (H01, optional): `hero.charge?(k)` fills the ki meter. TODO(H01): typed once the hero lands. */
export interface HeroLike {
  charge?(k: number): void;
}

export function heroApi(ctx: GameContext): HeroLike | null {
  const c = ctx as unknown as { hero?: HeroLike; features: Record<string, unknown> };
  return c.hero ?? (c.features.hero as HeroLike | undefined) ?? null;
}

/** True while the player controls the ki hero (H01's 'hero' mode). */
export function heroMode(ctx: GameContext): boolean {
  return (ctx.game.mode as string) === 'hero';
}
