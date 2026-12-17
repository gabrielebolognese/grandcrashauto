import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { registerScalable } from '../../features/god-size/registry';

/**
 * T5 · ASK-T2 (T2-N10 size ray): city parked cars and props with a live pooled body (light props, toppled or fixed
 * heavy ones) re-size in place: the item's scale (instanced render), its pooled colliders × the factor (restored to
 * the pool shape on release, re-applied on activate), mass × f^2.2. A sized item respawns at its own size once far
 * away and unseen, like any disturbed prop.
 */
interface PropsSize {
  sizeItemOf(colliderHandle: number): number;
  itemScale(i: number): number;
  setItemScale(i: number, s: number): boolean;
  itemBody(i: number): RAPIER.RigidBody | null;
  itemLabel(i: number): string;
  itemAlive(i: number): boolean;
}

interface PropHandle {
  i: number;
  p: PropsSize;
}

function host(ctx: GameContext): PropsSize | null {
  const p = ctx.props as unknown as Partial<PropsSize> | undefined;
  return p && typeof p.sizeItemOf === 'function' ? (p as PropsSize) : null;
}

registerScalable<PropHandle>({
  id: 'props',
  feature: 'props',
  order: 40,
  match: (body, ctx, collider) => {
    const p = host(ctx);
    if (!p) return null;
    let i = collider !== -1 && Number.isFinite(collider) ? p.sizeItemOf(collider) : -1;
    if (i < 0) {
      const n = body.numColliders();
      for (let k = 0; k < n && i < 0; k++) i = p.sizeItemOf(body.collider(k).handle);
    }
    if (i < 0) return null;
    const b = p.itemBody(i);
    return b && b.handle === body.handle ? { i, p } : null;
  },
  scaleOf: (h) => h.p.itemScale(h.i),
  setScale: (h, s) => h.p.setItemScale(h.i, s) && !!h.p.itemBody(h.i),
  alive: (h) => h.p.itemAlive(h.i) && !!h.p.itemBody(h.i),
  bodyOf: (h) => h.p.itemBody(h.i),
  label: (h) => h.p.itemLabel(h.i),
});
