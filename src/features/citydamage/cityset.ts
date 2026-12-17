import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { BuildingLot } from '../../world/types';
import type { BuildingSetSpec, LotSpec } from './types';
import { pickShowroomLot } from '../showrooms/lot';
import { pickCraneLot } from '../cranes/lot';

/**
 * The start city as a D02 building set: lots from CityData (LOCAL, shifted in place by core), sections / roofs /
 * tanks from the world hook `world.buildingLot(id)`, hiding through `world.setBuildingHidden`. The lot collider is
 * found where WorldPhysics put it: a 'building' collider tagged with the lot id at the lot's centre.
 */
export function citySet(ctx: GameContext): BuildingSetSpec | null {
  const w = ctx.world;
  const data = w?.data;
  if (!w || !data?.buildings || typeof w.buildingLot !== 'function' || typeof w.setBuildingHidden !== 'function') return null;
  const byId = new Map<number, BuildingLot>();
  const lots: LotSpec[] = [];
  const showroom = pickShowroomLot(data)?.lot.id ?? -1; // S04: the start-city showroom replaced that lot
  const crane = pickCraneLot(data)?.lot.id ?? -1; // Y06: the construction site replaced that lot
  for (const b of data.buildings) {
    if (b.id === showroom || b.id === crane) continue;
    const parts = w.buildingLot(b.id);
    if (!parts || parts.parts.length === 0) continue;
    byId.set(b.id, b);
    lots.push({
      id: b.id, x: b.x, z: b.z, w: b.w, d: b.d, h: b.h, yaw: b.yaw, y: b.y,
      sections: parts.parts, roofs: parts.roofs, tanks: parts.tanks,
      material: b.style === 1 ? 'glass' : 'concrete',
    });
  }
  return {
    name: 'city',
    lots,
    hide: (id, hidden) => w.setBuildingHidden?.(id, hidden),
    collider: (id) => {
      const b = byId.get(id);
      if (!b) return null;
      const phys = ctx.physics;
      let found: RAPIER.Collider | null = null;
      try {
        phys.world.intersectionsWithPoint({ x: b.x, y: b.y + Math.min(b.h * 0.5, 3), z: b.z }, (col) => {
          const tag = phys.tagOf(col.handle);
          if (tag && tag.kind === 'building' && tag.id === id && !(tag.data as { citydamage?: string } | undefined)?.citydamage) {
            found = col;
            return false;
          }
          return true;
        });
      } catch {
        found = null;
      }
      return found;
    },
  };
}
