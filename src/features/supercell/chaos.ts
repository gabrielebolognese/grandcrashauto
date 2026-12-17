import * as THREE from 'three';
import { registerChaosEvent } from '../chaos/registry';
import { INTENSITIES, SC, type Intensity } from './config';
import type { Supercell } from './Storm';

/**
 * T4-N01 · F06 chaos catalogue entry 'supercell' (Mayhem+): a storm forms 4–8 km away and comes for you (hunting at
 * Apocalypse or when chaos favours you). Registered from index.ts with the live system getter.
 */
export function registerSupercellChaos(get: () => Supercell | null): void {
  registerChaosEvent({
    id: 'supercell',
    title: 'Supercell',
    icon: '⛈️',
    feature: 'supercell',
    weight: 1,
    minLevel: 3,
    cooldown: 420,
    place: 'land',
    range: [4000, 8000],
    rangeFlying: [5000, 9000],
    favour: true,
    headline: (w) => `MONSTER STORM heading for ${w.label || 'you'}`,
    needs: () => !!get(),
    run(ctx, w, o) {
      const S = get();
      if (!S) return null;
      const intensity: Intensity = INTENSITIES.includes(o.variant as Intensity) ? (o.variant as Intensity) : o.power >= 1.3 ? 'monster' : o.power >= 0.9 ? 'severe' : 'strong';
      // it forms out there and moves toward you
      const p = w.position;
      const me = ctx.control.handoff().position;
      const yaw = Math.atan2(me.x - p.x, me.z - p.z);
      S.spawn({ intensity, at: me, yaw, back: Math.max(2500, Math.sqrt((me.x - p.x) ** 2 + (me.z - p.z) ** 2)), mode: w.near && o.level >= 4 ? 'hunt' : 'target', source: 'chaos' });
      const pos = new THREE.Vector3();
      return {
        duration: SC.sizes[intensity].life,
        get position() {
          const off = ctx.origin.offset;
          return pos.set(S.ax - off.x, S.groundY, S.az - off.z);
        },
        alive: () => S.active,
        cancel: () => void S.end(),
        headline: `${intensity === 'monster' ? 'MONSTER STORM' : 'SUPERCELL'} heading for ${w.label || 'you'}: hail the size of cars`,
      };
    },
  });
}
