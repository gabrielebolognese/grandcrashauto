import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { RAPIER } from '../../core/Physics';
import { len3 } from '../../core/math';
import { REACT } from './config';
import type { NpcThreat } from './types';

interface Ext {
  hx: number;
  hy: number;
  hz: number;
}

const _t = { x: 0, y: 0, z: 0 };
const _l = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _c = { x: 0, y: 0, z: 0 };
const _h = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _f = new THREE.Vector3();

/**
 * C08 · the movers people dive away from, as NpcSystem threats (`npcs.addThreat`):
 *  - every heavy fast physics body near the camera: traffic cars thrown around, V03 trucks, sliding plane wrecks and
 *    breakup pieces, the player's own plane on its belly, anything big a blast sent rolling (one generic source, so
 *    every lane's movers count without a hook in their code). Re-listed `scanHz` times a second (broadphase AABB
 *    around the camera), positions / velocities read fresh every frame; box extents from the colliders (cached).
 *  - the hero (H01) skimming below 20 m faster than 60 m/s.
 * Your own car is NpcSystem's threat 0 (its chassis is skipped here).
 */
export class Threats {
  private cand: number[] = [];
  private ext = new Map<number, Ext>();
  private scanT = 0;
  private out: NpcThreat = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, hx: 1, hy: 1, hz: 1, fx: 0, fz: 0, yawRate: 0, big: false };
  private off: (() => void) | null = null;
  private seen = new Set<number>();
  private center = { x: 0, y: 0, z: 0 };
  private half = { x: 0, y: 0, z: 0 };

  constructor(private ctx: GameContext) {}

  init(): void {
    const add = this.ctx.npcs.addThreat;
    if (add) this.off = add.call(this.ctx.npcs, (emit, cam) => this.report(emit, cam));
  }

  dispose(): void {
    this.off?.();
    this.off = null;
    this.cand.length = 0;
    this.ext.clear();
  }

  update(dt: number): void {
    this.scanT -= dt;
    if (this.scanT > 0) return;
    this.scanT = 1 / Math.max(1, REACT.threats.scanHz);
    this.scan();
  }

  get count(): number {
    return this.cand.length;
  }

  /** Re-list the heavy movers around the camera (broadphase only). */
  private scan(): void {
    const { ctx } = this;
    const world = ctx.physics.world;
    this.cand.length = 0;
    if (!world || ctx.game.state !== 'driving') return;
    const cam = ctx.engine.camera.position;
    const R = REACT.threats.scanR;
    this.center.x = cam.x;
    this.center.y = cam.y;
    this.center.z = cam.z;
    this.half.x = R;
    this.half.y = Math.max(40, R * 0.5);
    this.half.z = R;
    const chassis = ctx.vehicle.active ? ctx.vehicle.chassis : null;
    this.skip = chassis ? chassis.handle : -1;
    this.seen.clear();
    world.collidersWithAabbIntersectingAabb(this.center, this.half, this.onCollider);
    if (this.ext.size > 512) this.ext.clear();
  }

  private skip = -1;
  private onCollider = (c: RAPIER_T.Collider): boolean => {
    const T = REACT.threats;
    const cand = this.cand;
    const b = c.parent();
    if (!b) return true;
    const h = b.handle;
    if (h === this.skip || this.seen.has(h)) return true;
    this.seen.add(h);
    if (cand.length >= 48) return false;
    if (b.isSleeping() || b.isFixed()) return true;
    const v = b.linvel(_l);
    if (len3(v.x, v.y, v.z) < T.minSpeed) return true;
    if (b.isDynamic() && b.mass() < T.minMass) return true;
    const e = this.extents(b);
    if (b.isKinematic() && e.hx * e.hz < 1.5) return true;
    cand.push(h);
    return true;
  };

  /** Half extents of a body in its own frame (union of its colliders), cached per handle. */
  private extents(b: RAPIER_T.RigidBody): Ext {
    let e = this.ext.get(b.handle);
    if (e) return e;
    e = { hx: 0.5, hy: 0.5, hz: 0.5 };
    const n = Math.min(24, b.numColliders());
    for (let i = 0; i < n; i++) {
      const c = b.collider(i);
      const t = c.translationWrtParent(_t as RAPIER_T.Vector) ?? _t;
      let ax = 0.5, ay = 0.5, az = 0.5;
      const st = c.shapeType();
      if (st === RAPIER.ShapeType.Cuboid || st === RAPIER.ShapeType.RoundCuboid) {
        const he = c.halfExtents(_h as RAPIER_T.Vector);
        if (he) {
          ax = he.x;
          ay = he.y;
          az = he.z;
        }
      } else if (st === RAPIER.ShapeType.Ball) ax = ay = az = c.radius();
      else if (st === RAPIER.ShapeType.Capsule || st === RAPIER.ShapeType.Cylinder) {
        ax = az = c.radius();
        ay = c.halfHeight() + ax;
      } else if (st === RAPIER.ShapeType.ConvexPolyhedron || st === RAPIER.ShapeType.RoundConvexPolyhedron || st === RAPIER.ShapeType.TriMesh) {
        const vs = c.vertices();
        ax = ay = az = 0;
        for (let k = 0; k + 2 < vs.length; k += 3) {
          ax = Math.max(ax, Math.abs(vs[k]));
          ay = Math.max(ay, Math.abs(vs[k + 1]));
          az = Math.max(az, Math.abs(vs[k + 2]));
        }
      }
      e.hx = Math.max(e.hx, Math.abs(t.x) + ax);
      e.hy = Math.max(e.hy, Math.abs(t.y) + ay);
      e.hz = Math.max(e.hz, Math.abs(t.z) + az);
    }
    this.ext.set(b.handle, e);
    return e;
  }

  /** NpcSystem asks every frame: the listed movers (fresh positions) + the hero. */
  private report(emit: (t: NpcThreat) => void, cam: THREE.Vector3): void {
    const { ctx } = this;
    const world = ctx.physics.world;
    const o = this.out;
    if (world) {
      for (let i = 0; i < this.cand.length; i++) {
        const b = world.getRigidBody(this.cand[i]);
        if (!b) continue;
        const e = this.ext.get(b.handle);
        if (!e) continue;
        const t = b.translation(_c);
        const v = b.linvel(_l);
        const r = b.rotation(_r);
        _f.set(0, 0, 1).applyQuaternion(_q.set(r.x, r.y, r.z, r.w));
        o.x = t.x;
        o.y = t.y;
        o.z = t.z;
        o.vx = v.x;
        o.vy = v.y;
        o.vz = v.z;
        // tumbling (nose up / down): the box is as long as it is wide, along its velocity
        const flat = Math.abs(_f.y) < 0.7;
        o.fx = flat ? _f.x : 0;
        o.fz = flat ? _f.z : 0;
        o.hx = flat ? e.hx : Math.max(e.hx, e.hz);
        o.hz = flat ? e.hz : Math.max(e.hx, e.hz);
        o.hy = e.hy;
        o.yawRate = 0;
        o.big = false;
        emit(o);
      }
    }
    // H01: the hero skimming low and fast
    const hero = ctx.hero;
    if (hero?.active) {
      const s = hero.state;
      if (s.agl < REACT.threats.heroAgl && s.speed > REACT.threats.heroSpeed) {
        o.x = s.position.x;
        o.y = s.position.y - s.agl * 0.5;
        o.z = s.position.z;
        o.vx = s.velocity.x;
        o.vy = 0;
        o.vz = s.velocity.z;
        o.fx = o.fz = 0;
        // the shock wave rides with them: a wide, tall box
        o.hx = 3 + s.speed / 120;
        o.hz = 2;
        o.hy = s.agl * 0.5 + 2;
        o.yawRate = 0;
        o.big = s.speed > 200;
        emit(o);
      }
    }
    void cam;
  }
}
