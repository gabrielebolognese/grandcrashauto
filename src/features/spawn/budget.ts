import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { SPAWN } from './config';

/**
 * G04 · Budget adapters. Z07 (`quality.current.spawnedCap`) and Z05 (`ctx.physicsBudget`) have not landed: these read
 * them duck-typed when they exist and fall back to SPEC-PART4 §6 numbers otherwise.
 * TODO(Z05): replace activeBodies / track with ctx.physicsBudget (stats.active, maxActiveBodies, track(body, …)).
 * TODO(Z07): replace spawnedCap's fallback with quality.current.spawnedCap.
 */

interface PhysicsBudgetLike {
  stats?: { active?: number; byOwner?: Record<string, number> };
  maxActiveBodies?: number;
  track?(body: RAPIER.RigidBody, o: { owner: string; priority: number }): void;
  untrack?(body: RAPIER.RigidBody): void;
}

const budgetOf = (ctx: GameContext): PhysicsBudgetLike | null => ((ctx as unknown as { physicsBudget?: PhysicsBudgetLike }).physicsBudget ?? null);

/** Spawned items alive at once (Z07: 16 / 32 / 80 by quality, phones × 0.75). */
export function spawnedCap(ctx: GameContext): number {
  const z07 = (ctx.quality.current as { spawnedCap?: number }).spawnedCap;
  if (typeof z07 === 'number' && z07 > 0) return Math.round(z07);
  const lvl = ctx.quality.level;
  const base = lvl === 'low' ? SPAWN.capLow : lvl === 'high' ? SPAWN.capHigh : SPAWN.capMedium;
  return Math.max(4, Math.round(base * (ctx.quality.isMobile ? SPAWN.capPhone : 1)));
}

/** Most active (awake, dynamic) bodies the frame can afford. */
export function maxActiveBodies(ctx: GameContext): number {
  const b = budgetOf(ctx);
  if (b && typeof b.maxActiveBodies === 'number') return b.maxActiveBodies;
  if (ctx.quality.isMobile || ctx.quality.level === 'low') return SPAWN.maxBodiesPhone;
  return ctx.quality.level === 'high' ? SPAWN.maxBodiesHigh : SPAWN.maxBodiesMedium;
}

/** Awake dynamic bodies right now (Z05's count when present; else one pass over Rapier's bodies: spawn time only). */
export function activeBodies(ctx: GameContext): number {
  const b = budgetOf(ctx);
  if (b?.stats && typeof b.stats.active === 'number') return b.stats.active;
  let n = 0;
  try {
    ctx.physics.world.bodies.forEach((body) => {
      if (body.isDynamic() && !body.isSleeping() && body.isEnabled()) n++;
    });
  } catch {
    /* world not ready */
  }
  return n;
}

/** Hand a spawned body to Z05's budget (owner 'god', priority 2) when it exists. */
export function track(ctx: GameContext, body: RAPIER.RigidBody): void {
  try {
    budgetOf(ctx)?.track?.(body, { owner: 'god', priority: 2 });
  } catch {
    /* budget */
  }
}

export function untrack(ctx: GameContext, body: RAPIER.RigidBody): void {
  try {
    budgetOf(ctx)?.untrack?.(body);
  } catch {
    /* budget */
  }
}
