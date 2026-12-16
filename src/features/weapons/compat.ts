import type * as THREE from 'three';
import type { BlastHandle, BlastOpts } from '../../fx/blast/types';
import type { GameContext } from '../../game/contracts';
import type { MissileSystem } from '../../missiles/MissileSystem';

/**
 * Typed optional access to services other lanes land later. Each getter returns null until the service exists,
 * so the weapon system works today with fallbacks and picks the real path up the moment it lands.
 *  - TODO(D01): ctx.damage (src/features/damage) — the single damage path.
 *  - F01 (landed): ctx.fx.blast — tiered explosion look (calls D01 apply itself + emits the legacy event).
 *  - TODO(G09): ctx.physicsSliders.values.explosion — the explosion multiplier.
 */

export interface DamageInputLike {
  position: THREE.Vector3; radius: number; impulse: number; kind: string; source?: string; sourceRef?: unknown;
  damage?: number; dir?: THREE.Vector3; normal?: THREE.Vector3; collider?: number; velocity?: THREE.Vector3;
  falloff?: 'linear' | 'smooth' | 'none'; push?: boolean; legacyEvent?: boolean;
}
interface DamageLike {
  apply(input: DamageInputLike): number;
  byCollider?(handle: number): unknown;
}
type BlastLike = (o: BlastOpts) => BlastHandle;

export function damageCore(ctx: GameContext): DamageLike | null {
  const d = (ctx as unknown as { damage?: DamageLike }).damage;
  return d && typeof d.apply === 'function' ? d : null;
}

/** F01's `ctx.fx.blast` (null when the fx module has none, e.g. it failed to init). */
export function blastFx(ctx: GameContext): BlastLike | null {
  const fx = ctx.fx;
  const b = fx.blast;
  return typeof b === 'function' ? (o: BlastOpts) => b.call(fx, o) : null;
}

/** G09 explosion multiplier (1 = earth). */
export function explosionScale(ctx: GameContext): number {
  const v = (ctx as unknown as { physicsSliders?: { values?: { explosion?: number } } }).physicsSliders?.values?.explosion;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 1;
}

/** The missile system with its sky traffic (T7, same lane). */
export function missileSystem(ctx: GameContext): MissileSystem | null {
  const m = ctx.missiles as unknown as MissileSystem | undefined;
  return m && (m as { traffic?: unknown }).traffic ? m : null;
}
