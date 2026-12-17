import type { GameContext } from '../../game/contracts';
import type { PlayerInfo } from './Units';

/** Beyond this (m from you) the terrain has no colliders and no corridor cache: a height there is a cold computation. */
export const COLD_R = 1000;

/**
 * ASK-T1-mxr31enq · ground height at a LOCAL point, but never a cold one: far from you (no streamed colliders, no
 * highway corridor cache: `groundHeightAt` would sample the terrain + build the corridors of that cell synchronously,
 * every frame) or while a teleport arrival streams (`streaming.quiet`) it answers `fallback` (the caller's last value).
 */
export function groundNear(ctx: GameContext, P: PlayerInfo, x: number, z: number, fallback: number): number {
  if (ctx.streaming?.quiet) return fallback;
  const dx = x - P.pos.x, dz = z - P.pos.z;
  if (dx * dx + dz * dz > COLD_R * COLD_R) return fallback;
  return ctx.world.groundHeightAt(x, z);
}

/** A teleport arrival is streaming: spawn / placement work (road snaps, fleet spawns, height probes) waits. */
export function streamingQuiet(ctx: GameContext): boolean {
  return ctx.streaming?.quiet === true;
}
