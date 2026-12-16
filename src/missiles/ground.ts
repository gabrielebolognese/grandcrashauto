import type { GameContext } from '../game/contracts';
import { CONFIG } from '../config';
import { newInfo, sampleTerrain, type TerrainInfo } from '../terrain/gen/height';
import { PAD_STATE } from '../features/airports/padHook';

/**
 * Z02 · ground under far things (sky planes, missiles, far runways, the intercept autopilot) without hitches.
 *
 * `world.groundHeightAt` is cheap where the terrain colliders are (around you) and expensive everywhere else: the
 * analytic height + the highway corridor set of that 256 m cell (built on a cache miss) + the road deck lookup, and the
 * airport pad hook places never-seen airport cells on the main thread. Sky traffic sampled that at 6–15 km after a
 * teleport: 20–80 ms frames. Far away the natural terrain height is plenty (cruise floors, impact heights nobody sees).
 */

let INFO: TerrainInfo | null = null; // lazy: never touch another module at import time
/** m around the camera where the exact world queries stay cheap (terrain colliders: 300 m around what you control). */
const NEAR = 320;

/** Natural terrain height at an ABSOLUTE point: pure, no caches, airport pads off (never places an airport). */
export function naturalHeightAbs(ax: number, az: number): number {
  PAD_STATE.off++;
  try {
    const h = sampleTerrain(ax, az, (INFO ??= newInfo()));
    return Number.isFinite(h) ? h : 0;
  } catch {
    return 0;
  } finally {
    PAD_STATE.off--;
  }
}

/** Is a LOCAL point within `near` m (horizontal) of the camera, where the exact world queries are cheap? */
export function nearCamera(ctx: GameContext, x: number, z: number, near = NEAR): boolean {
  const cam = ctx.engine.camera.position;
  const dx = x - cam.x;
  const dz = z - cam.z;
  return dx * dx + dz * dz < near * near;
}

/** Ground height at a LOCAL point: the world's exact answer near the camera, the natural terrain height beyond. */
export function skyGround(ctx: GameContext, x: number, z: number): number {
  if (nearCamera(ctx, x, z)) {
    try {
      const g = ctx.world.groundHeightAt(x, z);
      if (Number.isFinite(g)) return g;
    } catch {
      /* natural height then */
    }
  }
  const o = ctx.origin.offset;
  return naturalHeightAbs(x + o.x, z + o.z);
}

/** Ground or water surface (LOCAL): exact near the camera; far away the sea counts, lakes don't (natural height). */
export function skySurface(ctx: GameContext, x: number, z: number): number {
  const g = skyGround(ctx, x, z);
  if (nearCamera(ctx, x, z)) {
    try {
      const w = ctx.terrain?.waterAt?.(x, z);
      return w !== null && w !== undefined && w > g ? w : g;
    } catch {
      return g;
    }
  }
  return Math.max(g, CONFIG.world.waterLevel);
}
