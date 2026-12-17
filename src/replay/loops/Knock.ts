import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { LOOPS } from '../../features/timeloops/config';

/**
 * T2-N03 · knock-off rules shared by the recorder and the past selves:
 *  - `probe`: the blocked-path ray (4 m + 0.1 × speed ahead along the motion, ground / road / water / untagged ignored).
 *    The recorder stores its answer per sample (F_PROBE): at playback a hit is a knock only where the take's own
 *    probe saw nothing (the obstacle is NEW: a fresh wreck, a trench, a spawned wall).
 *  - `closing`: dynamic bodies touching / about to touch a kinematic past self, with their momentum relative to its
 *    recorded motion, found BEFORE the solver treats the self as an immovable wall.
 * One reused Ray / predicate; query callbacks only collect (never mutate Rapier inside a query).
 */

const PROBE_SKIP = new Set(['ground', 'road', 'water']);

export interface Closing {
  body: RAPIER_T.RigidBody;
  /** Relative momentum toward the self (kg·m/s). */
  momentum: number;
  /** Its velocity (LOCAL m/s). */
  vx: number;
  vy: number;
  vz: number;
  mass: number;
}

const _d = new THREE.Vector3();
const _o = new THREE.Vector3();
const _lv = { x: 0, y: 0, z: 0 };
const _tv = { x: 0, y: 0, z: 0 };

export class Knock {
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
  private readonly found: number[] = [];
  private excl: RAPIER_T.RigidBody | null = null;
  private exclOther: ReadonlySet<number> | null = null;
  readonly best: Closing = { body: null as unknown as RAPIER_T.RigidBody, momentum: 0, vx: 0, vy: 0, vz: 0, mass: 0 };

  constructor(private readonly ctx: GameContext) {}

  private readonly probePred = (c: RAPIER_T.Collider): boolean => {
    const tag = this.ctx.physics.tagOf(c.handle);
    if (!tag || PROBE_SKIP.has(tag.kind)) return false;
    const pb = c.parent();
    if (pb && this.excl && pb.handle === this.excl.handle) return false;
    return true;
  };

  /** True when something solid stands in the way `LOOPS.probeAhead` m (+ 0.1 × speed) ahead of p along v. */
  probe(p: THREE.Vector3, v: THREE.Vector3, halfLen: number, exclude: RAPIER_T.RigidBody | null): boolean {
    const sp = v.length();
    if (sp < 2) return false;
    _d.copy(v).multiplyScalar(1 / sp);
    _o.copy(p).addScaledVector(_d, halfLen * 0.9);
    _o.y += 0.15;
    const r = this.ray;
    r.origin.x = _o.x;
    r.origin.y = _o.y;
    r.origin.z = _o.z;
    r.dir.x = _d.x;
    r.dir.y = _d.y;
    r.dir.z = _d.z;
    this.excl = exclude;
    try {
      const hit = this.ctx.physics.world.castRay(r, LOOPS.probeAhead + sp * 0.1, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.WORLD | G.PARKED | G.PROP), undefined, exclude ?? undefined, this.probePred);
      return !!hit;
    } catch {
      return false;
    } finally {
      this.excl = null;
    }
  }

  private readonly collect = (c: RAPIER_T.Collider): boolean => {
    const b = c.parent();
    if (!b || !b.isDynamic()) return true;
    if (this.excl && b.handle === this.excl.handle) return true;
    if (this.exclOther?.has(b.handle)) return true;
    if (this.found.length < 16 && !this.found.includes(b.handle)) this.found.push(b.handle);
    return true;
  };

  /**
   * The dynamic body with the most momentum relative to `vSelf` (closing in, or touching) within the self's box grown
   * by `LOOPS.knockMargin`. Writes `best` and returns its momentum (0 = nothing). `skip` = bodies of other selves.
   */
  closing(shape: RAPIER_T.Shape, pos: THREE.Vector3, rot: THREE.Quaternion, vSelf: THREE.Vector3, self: RAPIER_T.RigidBody | null, skip: ReadonlySet<number> | null): number {
    const world = this.ctx.physics.world;
    this.found.length = 0;
    this.excl = self;
    this.exclOther = skip;
    try {
      world.intersectionsWithShape(pos, rot, shape, this.collect, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.PLAYER | G.PARKED | G.PROP | G.DEBRIS | G.NPC | G.PLANE));
    } catch {
      /* query failed: nothing */
    } finally {
      this.excl = null;
      this.exclOther = null;
    }
    let bestM = 0;
    for (const h of this.found) {
      const b = world.getRigidBody(h);
      if (!b) continue;
      const lv = b.linvel(_lv);
      const rx = lv.x - vSelf.x, ry = lv.y - vSelf.y, rz = lv.z - vSelf.z;
      // closing speed: toward the self's centre (or just the relative speed when they overlap already)
      const t = b.translation(_tv);
      let dx = pos.x - t.x, dy = pos.y - t.y, dz = pos.z - t.z;
      const dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      dx /= dl;
      dy /= dl;
      dz /= dl;
      const closing = Math.max(0, rx * dx + ry * dy + rz * dz);
      const rel = Math.sqrt(rx * rx + ry * ry + rz * rz);
      const sp = Math.max(closing, rel * 0.5);
      const m = b.mass();
      const mom = m * sp;
      if (mom > bestM) {
        bestM = mom;
        const B = this.best;
        B.body = b;
        B.momentum = mom;
        B.vx = lv.x;
        B.vy = lv.y;
        B.vz = lv.z;
        B.mass = m;
      }
    }
    return bestM;
  }
}
