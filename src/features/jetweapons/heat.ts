import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { WreckPiece } from '../../plane/types';
import type { TargetSource, WeaponTarget } from '../weapons/types';

const _c = { x: 0, y: 0, z: 0 };

/**
 * P03 heat sources for the heat-seekers' re-acquire (X01 target source 'heat'): every burning breakup piece (a wing on
 * fire, a falling engine, a burning fuselage half) is a target of heat 0.4 + its burn (≤ 1), at its live centre of mass.
 * Burning / falling sky planes and afterburning jets carry their heat on X01's own sky / player targets.
 */
export function heatSource(ctx: GameContext): TargetSource {
  const cache = new Map<number, WeaponTarget>();
  const seen = new Set<number>();
  const live = (p: WreckPiece) => p.burning > 0.05 && !!p.object.parent;
  const centre = (p: WreckPiece, out: THREE.Vector3) => {
    try {
      const c = p.body.worldCom(_c);
      out.set(c.x, c.y, c.z);
    } catch {
      out.copy(p.object.position);
    }
  };
  return {
    id: 'heat',
    collect(center, radius, out) {
      const list = ctx.breakup.pieces;
      if (!list.length) {
        if (cache.size) cache.clear();
        return;
      }
      const r2 = radius * radius;
      seen.clear();
      for (const p of list) {
        if (!live(p)) continue;
        seen.add(p.id);
        let t = cache.get(p.id);
        if (!t) {
          const piece = p;
          const tt: WeaponTarget = {
            key: `wreck:${p.id}`, kind: 'plane', label: 'Burning wreck', pos: new THREE.Vector3(), vel: new THREE.Vector3(), radius: 5,
            heat: 1, stealth: 0, alive: () => live(piece),
          };
          tt.refresh = () => centre(piece, tt.pos);
          cache.set(p.id, (t = tt));
        }
        t.heat = Math.min(1, 0.4 + p.burning);
        centre(p, t.pos);
        if (t.pos.distanceToSquared(center) <= r2) out.push(t);
      }
      if (cache.size > seen.size + 32) for (const k of cache.keys()) if (!seen.has(k)) cache.delete(k);
    },
  };
}
