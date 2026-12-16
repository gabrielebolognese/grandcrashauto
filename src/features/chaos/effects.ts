import type * as THREE from 'three';
import { CELL, RAMP } from '../../fx/textures';
import type { BlastOpts, BlastTier } from '../../fx/blast/types';
import type { GameContext } from '../../game/contracts';
import { fxKit } from '../meteors/util';
import { groundAt, rr } from './place';

/** Shared chaos effects (catalog.ts + fallingPlane.ts). */

/** A cinematic F01 blast (or the pre-F01 fallback: explosionEx + D01 damage / the legacy event). */
export function boom(ctx: GameContext, p: THREE.Vector3, tier: BlastTier, source: string, extra?: Partial<BlastOpts>): void {
  const fx = ctx.fx;
  if (fx.blast) {
    fx.blast({ position: p.clone(), tier, source, ...extra });
    return;
  }
  const r = tier === 'small' ? 4 : tier === 'medium' ? 8 : tier === 'huge' ? 18 : 60;
  if (fx.explosionEx) fx.explosionEx({ position: p, radius: r, kind: 'secondary', nearSurface: 'ground' });
  else fx.explosion(p, r / 6);
  if (ctx.damage) ctx.damage.apply({ position: p, radius: r * 2.5, impulse: 10 + r, kind: 'explosion', source, legacyEvent: true });
  else ctx.events.emit('explosion', { position: p, radius: r * 2, force: r * 1200 });
}

/** A dark scorch blotch on the ground (fx decal pool, 0 draw calls). */
export function scorch(ctx: GameContext, p: THREE.Vector3, size: number, life = 90, a = 0.85): void {
  const k = fxKit(ctx);
  if (!k) return;
  const s = k.s.reset();
  s.x = p.x;
  s.y = groundAt(ctx, p.x, p.z) + 0.07;
  s.z = p.z;
  s.vy = 1;
  s.stretch = -2;
  s.rot = rr(0, Math.PI * 2);
  s.size0 = s.size1 = size;
  s.life = life;
  s.cell = CELL.SCORCH;
  s.ramp = RAMP.SCORCH;
  s.tint(0.04, 0.035, 0.035, a);
  k.decals.emit(s, k.time);
}

/** Effect counts scale: phones 0.55, low 0.6, medium 0.8, high 1. */
export const quality = (ctx: GameContext): number => (ctx.quality.isMobile ? 0.55 : ctx.quality.level === 'low' ? 0.6 : ctx.quality.level === 'medium' ? 0.8 : 1);
