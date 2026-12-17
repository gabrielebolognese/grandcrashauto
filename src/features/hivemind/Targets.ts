import * as THREE from 'three';
import type { WeaponTarget } from '../weapons/types';

/**
 * T7-N03 · what a Hive attacks. A fixed pool of records (no allocation while painting): an X01 WeaponTarget (live
 * position through refresh()), a dynamic body (fleet car, prop, wreck piece), a sky plane (aim points = its parts,
 * engines first), a building face (D01 / city lot: the drones hit it as a front moving top → bottom), a person, an
 * enemy drone cloud or a plain point. Positions LOCAL (the Hive shifts them on originShift).
 */

export type HiveTargetKind = 'car' | 'truck' | 'plane' | 'heli' | 'ship' | 'building' | 'structure' | 'person' | 'animal' | 'prop' | 'creature' | 'point' | 'drone' | 'player';

export class HiveTarget {
  used = false;
  key = '';
  kind: HiveTargetKind = 'point';
  label = '';
  readonly pos = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  radius = 2;
  wt: WeaponTarget | null = null;
  /** Rapier body handle (−1 none; looked up every step, stale = gone). */
  bodyH = -1;
  /** Sky plane id (-1 none) + its aim parts (root-space points, engines first). */
  skyId = -1;
  /** Aim points: `p` in the part object's own frame (`obj`, which rides its wreck piece once the plane breaks up:
   * the swarm follows the falling pieces), or root space when obj is null. */
  readonly parts: { name: string; p: THREE.Vector3; obj: THREE.Object3D | null }[] = [];
  /** How many of `parts` (the first ones) are engines. */
  engines = 0;
  root: THREE.Object3D | null = null;
  /** Building face: centre (LOCAL), outward normal (xz), lateral axis, half width, top / bottom heights. */
  face = false;
  readonly fc = new THREE.Vector3();
  nx = 0;
  nz = 1;
  ux = 1;
  uz = 0;
  halfW = 5;
  top = 0;
  bottom = 0;
  /** Drones that want it (share) and the ones on it now; hits landed. */
  want = 0;
  assigned = 0;
  hits = 0;
  /** Seconds since it was assigned (fronts); dead flag. */
  t = 0;
  dead = false;

  reset(): this {
    this.used = true;
    this.key = '';
    this.kind = 'point';
    this.label = '';
    this.pos.set(0, 0, 0);
    this.vel.set(0, 0, 0);
    this.radius = 2;
    this.wt = null;
    this.bodyH = -1;
    this.skyId = -1;
    this.parts.length = 0;
    this.engines = 0;
    this.root = null;
    this.face = false;
    this.halfW = 5;
    this.top = 0;
    this.bottom = 0;
    this.want = 0;
    this.assigned = 0;
    this.hits = 0;
    this.t = 0;
    this.dead = false;
    return this;
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.fc.x -= dx;
    this.fc.z -= dz;
  }
}

/** A fixed set of target records (`cap`), reused. */
export class TargetSet {
  readonly list: HiveTarget[] = [];
  constructor(readonly cap: number) {
    for (let i = 0; i < cap; i++) {
      const t = new HiveTarget();
      t.used = false;
      this.list.push(t);
    }
  }

  get count(): number {
    let n = 0;
    for (const t of this.list) if (t.used && !t.dead) n++;
    return n;
  }

  has(key: string): boolean {
    for (const t of this.list) if (t.used && !t.dead && t.key === key) return true;
    return false;
  }

  /** A free record (null when full). */
  take(): HiveTarget | null {
    for (const t of this.list) if (!t.used) return t.reset();
    return null;
  }

  clear(): void {
    for (const t of this.list) {
      t.used = false;
      t.wt = null;
      t.bodyH = -1;
      t.root = null;
    }
  }

  shift(dx: number, dz: number): void {
    for (const t of this.list) if (t.used) t.shift(dx, dz);
  }
}

/** Drone share of a target kind (the flock divides by these). */
export function shareOf(kind: HiveTargetKind, table: Record<string, number>): number {
  return table[kind] ?? table.point ?? 20;
}
