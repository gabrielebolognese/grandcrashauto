import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { SPAWN } from './config';

/**
 * G04 · Budget adapters over Z05 (`ctx.physicsBudget`) and Z07 (`quality.current.spawnedCap`, not landed yet:
 * falls back to SPEC-PART4 §6 numbers).
 * TODO(Z07): replace spawnedCap's fallback with quality.current.spawnedCap.
 */

/** Spawned items alive at once (Z07: 16 / 32 / 80 by quality, phones × 0.75). */
export function spawnedCap(ctx: GameContext): number {
  const z07 = (ctx.quality.current as { spawnedCap?: number }).spawnedCap;
  if (typeof z07 === 'number' && z07 > 0) return Math.round(z07);
  const lvl = ctx.quality.level;
  const base = lvl === 'low' ? SPAWN.capLow : lvl === 'high' ? SPAWN.capHigh : SPAWN.capMedium;
  return Math.max(4, Math.round(base * (ctx.quality.isMobile ? SPAWN.capPhone : 1)));
}

/** Most active (awake, dynamic) bodies the frame can afford (Z05, × capScale). */
export function maxActiveBodies(ctx: GameContext): number {
  return ctx.physicsBudget.maxActiveBodies;
}

/** Awake dynamic bodies right now (Z05's count). */
export function activeBodies(ctx: GameContext): number {
  return ctx.physicsBudget.stats.active;
}

/** Hand a spawned body to Z05's budget (owner 'god', priority 2). */
export function track(ctx: GameContext, body: RAPIER.RigidBody): void {
  try {
    ctx.physicsBudget.track(body, { owner: 'god', priority: 2 });
  } catch {
    /* budget */
  }
}

export function untrack(ctx: GameContext, body: RAPIER.RigidBody): void {
  try {
    ctx.physicsBudget.untrack(body);
  } catch {
    /* budget */
  }
}
