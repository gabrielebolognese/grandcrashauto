import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { emitDustRing } from '../heavy/fxkit';
import { CIRCUS } from './config';
import { RollSweep } from './sweep';

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s1 = new THREE.Vector3(1, 1, 1);
const _s0 = new THREE.Vector3(0, 0, 0);
const _up = new THREE.Vector3(0, 1, 0);
const _z = new THREE.Vector3(0, 0, 1);
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };
const _ti = { x: 0, y: 0, z: 0 };

export type FerrisState = 'pinned' | 'rolling' | 'down';

/**
 * T8-N03 · the 32 m ferris wheel outside the big top: one rotating wheel mesh + 16 instanced gondolas that hang
 * plumb. D01 'structure' 2 500 HP: at 0 it drops off its axle and ROLLS (a 30 t dynamic cylinder, RollSweep under
 * it), gondolas flung off as debris on every hard bump; a kite-tent wrapped round it adds drag and tips it over.
 */
export class Ferris {
  readonly group = new THREE.Group();
  readonly wheel: THREE.Mesh;
  readonly gondolas: THREE.InstancedMesh;
  readonly R: number;
  readonly N: number;
  state: FerrisState = 'pinned';
  theta = 0;
  body: RAPIER.RigidBody | null = null;
  private gone: Uint8Array;
  private sweep: RollSweep;
  private lastV = 0;
  private slowT = 0;
  private age = 0;
  wrapped = false;
  /** LOCAL hub (world) for the kite catch, valid after update(). */
  readonly hub = new THREE.Vector3();
  onDown: (() => void) | null = null;

  constructor(
    private ctx: GameContext,
    wheelGeo: THREE.BufferGeometry,
    wheelMat: THREE.Material,
    gondGeo: THREE.BufferGeometry,
    gondMat: THREE.Material,
  ) {
    const F = CIRCUS.ferris;
    this.R = F.radius;
    this.N = F.gondolas;
    this.wheel = new THREE.Mesh(wheelGeo, wheelMat);
    this.wheel.castShadow = true;
    this.wheel.name = 'circus.ferris';
    this.gondolas = new THREE.InstancedMesh(gondGeo, gondMat, this.N);
    this.gondolas.name = 'circus.gondolas';
    this.gondolas.castShadow = false; // ASK-T1: small parts, the wheel casts the shadow
    this.gondolas.boundingSphere = new THREE.Sphere(new THREE.Vector3(), this.R + 4); // T1 hook (HEALTH-923-b): fixed sphere (gondolas orbit the hub), culled
    this.group.add(this.wheel, this.gondolas);
    this.group.name = 'circus.ferrisRoot';
    this.group.userData.owner = 'circus';
    this.gone = new Uint8Array(this.N);
    this.sweep = new RollSweep(this.R * 0.35);
  }

  placeAt(x: number, y: number, z: number, yaw: number): void {
    this.group.position.set(x, y, z);
    this.group.quaternion.setFromAxisAngle(_up, yaw);
    this.hub.set(x, y, z);
  }

  /** Off the axle: rolls in its plane along ±(its local X) by the push. */
  loose(pushX: number, pushZ: number): boolean {
    if (this.state !== 'pinned') return false;
    const ctx = this.ctx;
    const F = CIRCUS.ferris;
    const p = this.group.position;
    _q.copy(this.group.quaternion).multiply(_qi.setFromAxisAngle(_z, this.theta));
    try {
      const body = ctx.physics.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(p.x, p.y, p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCcdEnabled(true).setLinearDamping(0.03).setAngularDamping(0.05),
      );
      const vol = Math.PI * this.R * this.R * 2.4;
      const col = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.cylinder(1.2, this.R)
          .setRotation({ x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 })
          .setDensity(F.mass / vol).setFriction(0.9).setRestitution(0.1).setCollisionGroups(groups(G.DEBRIS, G.ALL)),
        body,
      );
      ctx.physics.tag(col, { kind: 'misc', material: 'metal', data: { circus: 'ferris' } });
      // roll along the wheel's own X (its plane), the way it was pushed
      _v.set(1, 0, 0).applyQuaternion(this.group.quaternion);
      const s = Math.sign(_v.x * pushX + _v.z * pushZ) || 1;
      const sp = 7;
      body.setLinvel({ x: _v.x * s * sp, y: 0, z: _v.z * s * sp }, true);
      _w.set(0, 0, 1).applyQuaternion(this.group.quaternion).multiplyScalar((-s * sp) / this.R);
      body.setAngvel({ x: _w.x, y: _w.y, z: _w.z }, true);
      ctx.physicsBudget.track(body, {
        owner: 'circus', priority: Infinity,
        onRemove: () => {
          this.body = null;
          this.state = 'down';
        },
      });
      this.body = body;
    } catch {
      return false;
    }
    this.state = 'rolling';
    this.age = 0;
    this.wheel.rotation.set(0, 0, 0);
    // first gondolas go at once
    for (let k = 0; k < 4; k++) this.fling(Math.floor(Math.random() * this.N), 8);
    return true;
  }

  private fling(k: number, speed: number): void {
    if (this.gone[k]) return;
    this.gone[k] = 1;
    this.group.updateMatrixWorld();
    const a = (k / this.N) * Math.PI * 2;
    _p.set(Math.sin(a) * this.R, Math.cos(a) * this.R - 1.9, 0);
    if (this.state === 'pinned') _p.applyAxisAngle(_z, this.theta);
    _p.applyMatrix4(this.group.matrixWorld);
    _v.copy(_p).sub(this.group.position).normalize();
    try {
      this.ctx.damage?.debris.spawn({
        position: _p, half: _w.set(1.0, 0.6, 0.7), look: 'paint', color: k % 2 ? 0xffe39a : 0xfff4e0,
        velocity: _v.multiplyScalar(speed).add(_w.set(0, 4, 0)), mass: 300, life: 60,
      });
    } catch {
      /* debris */
    }
  }

  fixedUpdate(dt: number): void {
    const b = this.body;
    if (!b || this.state !== 'rolling') return;
    this.age += dt;
    const lv = b.linvel(_rv);
    const sp = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
    // hard bumps throw gondolas
    if (this.lastV - sp > 3.5) for (let k = 0; k < 2; k++) this.fling(Math.floor(Math.random() * this.N), 6 + sp * 0.5);
    this.lastV = sp;
    const t = b.translation(_rt);
    _v.set(t.x, t.y, t.z);
    this.sweep.step(this.ctx, dt, b, _v, lv.x, lv.y, lv.z, this.R * 0.45, 0.2, 500, 'circus.ferris', this);
    // a tent wrapped round it: drag + a tip-over torque about the rolling direction
    if (this.wrapped) {
      const r = b.rotation(_rq);
      _q.set(r.x, r.y, r.z, r.w);
      _w.set(1, 0, 0).applyQuaternion(_q);
      const I = CIRCUS.ferris.mass * this.R * this.R * 0.25;
      _ti.x = _w.x * I * 0.04 * dt * 60;
      _ti.y = 0;
      _ti.z = _w.z * I * 0.04 * dt * 60;
      b.applyTorqueImpulse(_ti, true);
      b.setLinearDamping(0.6);
    }
    if (this.age > 3 && sp < 0.8) {
      if ((this.slowT += dt) > 3) {
        this.state = 'down';
        emitDustRing(this.ctx, _v.set(t.x, t.y - 1, t.z), this.R, 14, 6, 0.72, 3);
        this.onDown?.();
      }
    } else this.slowT = 0;
  }

  update(dt: number, near: boolean): void {
    const b = this.body;
    if (this.state === 'pinned') {
      this.theta += CIRCUS.ferris.spin * dt;
      this.wheel.rotation.z = this.theta;
    } else if (b) {
      const t = b.translation(_rt);
      const r = b.rotation(_rq);
      this.group.position.set(t.x, t.y, t.z);
      this.group.quaternion.set(r.x, r.y, r.z, r.w);
    }
    this.hub.copy(this.group.position);
    if (!near && this.state === 'pinned') return;
    // gondolas hang plumb from their rim pivots
    this.group.updateMatrixWorld();
    _qi.copy(this.group.quaternion).invert();
    // plumb in world = the group's yaw only
    _v.set(0, 0, 1).applyQuaternion(this.group.quaternion);
    _q.setFromAxisAngle(_up, Math.atan2(_v.x, _v.z));
    _q.premultiply(_qi);
    for (let k = 0; k < this.N; k++) {
      if (this.gone[k]) {
        this.gondolas.setMatrixAt(k, _m.compose(_p.set(0, 0, 0), _qi.identity(), _s0));
        continue;
      }
      const a = (k / this.N) * Math.PI * 2;
      _p.set(Math.sin(a) * this.R, Math.cos(a) * this.R, 0);
      if (this.state === 'pinned') _p.applyAxisAngle(_z, this.theta);
      // swing a little with the spin
      this.gondolas.setMatrixAt(k, _m.compose(_p, _q, _s1));
      _qi.copy(this.group.quaternion).invert();
    }
    this.gondolas.instanceMatrix.needsUpdate = true;
  }

  remove(): void {
    const b = this.body;
    this.body = null;
    if (b) {
      try {
        this.ctx.physicsBudget.untrack(b);
      } catch {
        /* budget */
      }
      if (this.ctx.physics.world.getRigidBody(b.handle)) this.ctx.physics.removeBody(b);
    }
    this.group.removeFromParent();
  }

  dispose(): void {
    this.remove();
    this.gondolas.dispose();
  }
}
