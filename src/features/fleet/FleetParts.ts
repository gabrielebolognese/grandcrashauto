import * as THREE from 'three';
import { RAPIER, G, groups, BodyInterpolator } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { F_NOWHEELS, F_PART, type DefBatch } from './render/FleetRenderer';

/**
 * V01 · Detached panels (doors, hood, trunk, bumpers) flying as show-only instances of the SAME vehicle mesh
 * (aState.w = −(1 << part)) driven by a small cuboid body each. Dents, char and paint are copied from the car, so a
 * dented door flies dented. Pooled: the oldest piece goes when the cap is reached; pieces expire after `life` s.
 */

interface Flyer {
  batch: DefBatch;
  slot: number;
  body: RAPIER.RigidBody;
  interp: BodyInterpolator;
  cx: number;
  cy: number;
  cz: number;
  scale: number;
  life: number;
}

const _o = new THREE.Object3D();
const _c = new THREE.Vector3();
const _q = new THREE.Quaternion();

export class FleetParts {
  private list: Flyer[] = [];

  constructor(private ctx: GameContext) {}

  get count(): number {
    return this.list.length;
  }

  /**
   * Spawn a flying copy of `part` from vehicle slot `src` (pose p/q, uniform scale s). Returns false when the part has
   * no geometry. The caller hides the part on the vehicle.
   */
  spawn(batch: DefBatch, src: number, part: number, p: THREE.Vector3, q: THREE.Quaternion, s: number, vel: THREE.Vector3, spin: THREE.Vector3, cap: number, life: number): boolean {
    const pb = batch.info.partBox;
    const o = part * 6;
    if (Number.isNaN(pb[o])) return false;
    while (this.list.length >= Math.max(1, cap)) this.remove(0);
    const cx = pb[o], cy = pb[o + 1], cz = pb[o + 2];
    const hx = Math.max(0.03, pb[o + 3]) * s, hy = Math.max(0.03, pb[o + 4]) * s, hz = Math.max(0.03, pb[o + 5]) * s;
    // world centre of the part
    _c.set(cx * s, cy * s, cz * s).applyQuaternion(q).add(p);
    const { physics } = this.ctx;
    const body = physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(_c.x, _c.y, _c.z)
        .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
        .setLinvel(vel.x, vel.y, vel.z)
        .setAngvel({ x: spin.x, y: spin.y, z: spin.z })
        .setCanSleep(true)
        .setAngularDamping(0.3)
        .setLinearDamping(0.05),
    );
    const mass = THREE.MathUtils.clamp(hx * hy * hz * 8 * 260, 6, 60) * s * s;
    const col = physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(hx, hy, hz)
        .setMass(mass)
        .setFriction(0.6)
        .setRestitution(0.2)
        .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.DEBRIS)),
      body,
    );
    physics.tag(col, { kind: 'debris', material: part === 9 || part === 10 ? 'plastic' : 'metal' });
    // the instance: same mesh, only this part shown, the car's paint / char / dents
    const slot = batch.add(new THREE.Matrix4(), _tmpColor.setRGB(batch.col[src * 3], batch.col[src * 3 + 1], batch.col[src * 3 + 2]), 0);
    batch.flags[slot] |= F_PART | F_NOWHEELS;
    batch.rim.set(batch.rim.subarray(src * 3, src * 3 + 3), slot * 3);
    batch.st.set(batch.st.subarray(src * 4, src * 4 + 4), slot * 4);
    batch.dp.set(batch.dp.subarray(src * 4, src * 4 + 4), slot * 4);
    batch.ds.set(batch.ds.subarray(src * 4, src * 4 + 4), slot * 4);
    batch.setHide(slot, -(1 << part));
    const interp = new BodyInterpolator();
    interp.reset(body);
    const f: Flyer = { batch, slot, body, interp, cx, cy, cz, scale: s, life };
    this.list.push(f);
    this.write(f, 1);
    return true;
  }

  postStep(): void {
    for (const f of this.list) if (!f.body.isSleeping()) f.interp.capture(f.body);
  }

  update(dt: number, alpha: number): void {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const f = this.list[i];
      f.life -= dt;
      if (f.life <= 0) {
        this.remove(i);
        continue;
      }
      if (!f.body.isSleeping()) this.write(f, alpha);
    }
  }

  private write(f: Flyer, alpha: number): void {
    f.interp.apply(_o, alpha);
    _q.copy(_o.quaternion);
    // slot origin = body centre − R·(part centre × s)
    _c.set(f.cx * f.scale, f.cy * f.scale, f.cz * f.scale).applyQuaternion(_q);
    f.batch.setPose(f.slot, _o.position.x - _c.x, _o.position.y - _c.y, _o.position.z - _c.z, _q.x, _q.y, _q.z, _q.w, f.scale);
  }

  private remove(i: number): void {
    const f = this.list[i];
    this.ctx.physics.removeBody(f.body);
    f.batch.remove(f.slot);
    this.list.splice(i, 1);
  }

  clear(): void {
    while (this.list.length) this.remove(this.list.length - 1);
  }
}

const _tmpColor = new THREE.Color();
