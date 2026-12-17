import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle, DestructibleKind } from '../damage/types';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { emitDustRing } from '../heavy/fxkit';

const HIT_KINDS: readonly DestructibleKind[] = ['building', 'structure', 'wonder', 'tree', 'prop', 'misc', 'pipe', 'glass', 'vehicle', 'trailer', 'train', 'creature'];
const MAXF = 16;
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _imp = { x: 0, y: 0, z: 0 };
const _hs: DestructibleHandle[] = [];

/**
 * T8-N03 · what a rolling Globe / runaway ferris wheel does to the world it rolls over: cars under it are crushed
 * flat (fleet / traffic), loose bodies are slammed down, people are bowled over, and every `hitEvery` s a D01 'impact'
 * at the leading edge (radius r, HP × speed / 20): fences, lamps, cars, walls. Allocation-free; one per roller.
 */
export class RollSweep {
  private shape: RAPIER_T.Ball;
  private found = new Float64Array(MAXF);
  private nFound = 0;
  private cool = new Map<number, number>();
  private age = 0;
  private hitT = 0;
  crushed = 0;
  hits = 0;
  private readonly onFound = (c: RAPIER_T.Collider): boolean => {
    if (this.nFound < MAXF) this.found[this.nFound++] = c.handle;
    return this.nFound < MAXF;
  };

  constructor(radius: number) {
    this.shape = new RAPIER.Ball(radius);
  }

  /** c = the roller's centre (LOCAL), (vx, vz) its velocity, r its radius. */
  step(ctx: GameContext, dt: number, body: RAPIER_T.RigidBody, c: THREE.Vector3, vx: number, vy: number, vz: number, r: number, every: number, hp: number, source: string, sourceRef: unknown): void {
    this.age += dt;
    const hs = Math.sqrt(vx * vx + vz * vz);
    if ((this.hitT -= dt) > 0 || hs < 1.2) return;
    this.hitT = every;
    const world = ctx.physics.world;
    // under it: crush cars, slam bodies
    _p.set(c.x, c.y - r * 0.6, c.z);
    this.nFound = 0;
    try {
      world.intersectionsWithShape(_p, _q.identity(), this.shape, this.onFound, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.PARKED | G.PROP | G.DEBRIS), undefined, body);
    } catch {
      this.nFound = 0;
    }
    const fleet = ctx.fleet as FleetSystem | undefined;
    const traffic = ctx.features.traffic;
    for (let k = 0; k < this.nFound; k++) {
      const h = this.found[k];
      if ((this.cool.get(h) ?? -1) > this.age) continue;
      this.cool.set(h, this.age + 20);
      const v = fleet?.colliders.get(h) as FleetVehicle | undefined;
      let hit = false;
      if (v && v.alive) {
        if (!v.dead) v.crush();
        hit = true;
      } else if (traffic?.crush(h, 1e9)) hit = true;
      const cb = world.getCollider(h)?.parent();
      if (cb && cb.isDynamic()) {
        const m = cb.mass();
        _imp.x = (vx / Math.max(1, hs)) * m * 3;
        _imp.y = -m * 3;
        _imp.z = (vz / Math.max(1, hs)) * m * 3;
        cb.applyImpulse(_imp, true);
      }
      if (hit) {
        this.crushed++;
        try {
          ctx.fx.glassShards(_p, 14);
        } catch {
          /* fx */
        }
      }
    }
    if (this.cool.size > 64) for (const [h, u] of this.cool) if (u < this.age) this.cool.delete(h);
    // people in the way
    _d.set(vx / hs, 0, vz / hs);
    _p.set(c.x + _d.x * r * 0.8, c.y - r * 0.5, c.z + _d.z * r * 0.8);
    try {
      ctx.npcs.ragdollHit?.(_p.x, _p.y, _p.z, r, _d.x * hs * 1.2, 6 + hs * 0.4, _d.z * hs * 1.2);
      ctx.ragdolls?.throwAt(_p, r, _d.x * hs * 1.2, 6 + hs * 0.4, _d.z * hs * 1.2);
    } catch {
      /* people optional */
    }
    // ahead: D01 impact
    const dmg = ctx.damage;
    if (!dmg) return;
    const n = dmg.query(_p, r + 1, _hs, HIT_KINDS);
    let any = false;
    for (let j = 0; j < n; j++) if (!_hs[j].dead && _hs[j].spec.owner !== sourceRef) any = true;
    _hs.length = 0;
    if (!any) return;
    this.hits++;
    dmg.apply({ position: _p, radius: r, impulse: Math.min(140, hs * 6), damage: hp * (hs / 20), kind: 'impact', source, sourceRef, dir: _d, noDedupe: true, falloff: 'smooth' });
    emitDustRing(ctx, _p, r, 6, 4, 0.75, 2.2);
    void vy;
  }
}
