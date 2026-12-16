import type * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';

/** What a probe touched (bit flags). */
export const TOUCH = { building: 1, prop: 2, vehicle: 4, ground: 8, debris: 16 } as const;
const PROBE_GROUPS = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.DEBRIS);

/**
 * V04 · An oriented-box contact probe (blade, bucket, plough): which kinds of things overlap it right now. One reused
 * Cuboid + callback per probe; the machine's own body is excluded. Cheap enough at 5–10 Hz.
 */
export class BoxProbe {
  private shape: RAPIER.Cuboid;
  private flags = 0;
  /** Last building collider handle touched (-1 none). */
  building = -1;
  private readonly cb = (c: RAPIER.Collider): boolean => {
    const tag = this.ctx.physics.tagOf(c.handle);
    const k = tag?.kind;
    if (k === 'building') {
      this.flags |= TOUCH.building;
      this.building = c.handle;
    } else if (k === 'prop' || k === 'staticProp') this.flags |= TOUCH.prop;
    else if (k === 'parkedCar' || k === 'player') this.flags |= TOUCH.vehicle;
    else if (k === 'ground' || k === 'road' || k === 'water') this.flags |= TOUCH.ground;
    else if (k === 'debris' || k === 'misc' || k === 'wreck' || k === 'plane') this.flags |= TOUCH.debris;
    else if (!tag) this.flags |= TOUCH.debris; // untagged colliders (D01 rubble, structures): solid stuff
    return true;
  };

  constructor(
    private ctx: GameContext,
    hx: number,
    hy: number,
    hz: number,
  ) {
    this.shape = new RAPIER.Cuboid(hx, hy, hz);
  }

  /** Overlaps at pos / rot (LOCAL world), excluding `self`. */
  test(pos: THREE.Vector3, rot: THREE.Quaternion, self: RAPIER.RigidBody | null): number {
    this.flags = 0;
    this.building = -1;
    try {
      this.ctx.physics.world.intersectionsWithShape(pos, rot, this.shape, this.cb, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, PROBE_GROUPS, undefined, self ?? undefined);
    } catch {
      return 0;
    }
    return this.flags;
  }
}
