import * as THREE from 'three';
import { RAPIER, G, groups, BodyInterpolator } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { F_FORCE, F_NOWHEELS, F_PART, type DefBatch, type FleetRenderer, type LooseWheel } from './render/FleetRenderer';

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

interface WheelFlyer {
  body: RAPIER.RigidBody;
  interp: BodyInterpolator;
  lw: LooseWheel;
  r: number;
  w: number;
  right: boolean;
  life: number;
}

const _o = new THREE.Object3D();
const _wm4 = new THREE.Matrix4();
const _ws = new THREE.Vector3();
const _qFlip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const _qAxle = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);
const _c = new THREE.Vector3();
const _q = new THREE.Quaternion();

export class FleetParts {
  private list: Flyer[] = [];
  private wheels: WheelFlyer[] = [];

  constructor(private ctx: GameContext) {}

  get count(): number {
    return this.list.length + this.wheels.length;
  }

  /** A wheel of vehicle slot `src` (visual wheel index wi) flies off as a loose wheel with its own cylinder body. */
  spawnWheel(r: FleetRenderer, batch: DefBatch, src: number, wi: number, p: THREE.Vector3, q: THREE.Quaternion, s: number, vel: THREE.Vector3, spin: THREE.Vector3, life: number): boolean {
    const ws = batch.info.wheels[wi];
    if (!ws || batch.whHide[src] & (1 << wi)) return false;
    while (this.wheels.length >= 16) this.removeWheel(0);
    const dy = batch.wh[(src * batch.nW + wi) * 3] || 0;
    _c.set(ws.x * s, (ws.r + dy) * s, ws.z * s).applyQuaternion(q).add(p);
    const { physics } = this.ctx;
    const body = physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(_c.x, _c.y, _c.z)
        .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
        .setLinvel(vel.x, vel.y, vel.z)
        .setAngvel({ x: spin.x, y: spin.y, z: spin.z })
        .setCanSleep(true)
        .setAngularDamping(0.15),
    );
    const col = physics.world.createCollider(
      RAPIER.ColliderDesc.cylinder((ws.w * s) / 2, ws.r * s)
        .setRotation({ x: _qAxle.x, y: _qAxle.y, z: _qAxle.z, w: _qAxle.w })
        .setMass(THREE.MathUtils.clamp(ws.r * ws.r * ws.w * 900, 12, 120) * s * s * s)
        .setFriction(0.9)
        .setRestitution(0.35)
        .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.DEBRIS)),
      body,
    );
    physics.tag(col, { kind: 'debris', material: 'plastic' });
    const lw = r.addLoose();
    lw.rim[0] = batch.rim[src * 3];
    lw.rim[1] = batch.rim[src * 3 + 1];
    lw.rim[2] = batch.rim[src * 3 + 2];
    lw.char = batch.st[src * 4];
    batch.whHide[src] |= 1 << wi;
    const interp = new BodyInterpolator();
    interp.reset(body);
    const f: WheelFlyer = { body, interp, lw, r: ws.r * s, w: ws.w * s, right: ws.right, life };
    this.wheels.push(f);
    this.writeWheel(f, 1);
    return true;
  }

  private writeWheel(f: WheelFlyer, alpha: number): void {
    f.interp.apply(_o, alpha);
    _q.copy(_o.quaternion);
    if (f.right) _q.multiply(_qFlip);
    _wm4.compose(_o.position, _q, _ws.set(f.w, f.r, f.r));
    f.lw.m.set(_wm4.elements);
  }

  private removeWheel(i: number): void {
    const f = this.wheels[i];
    this.ctx.physics.removeBody(f.body);
    f.lw.alive = false;
    this.wheels.splice(i, 1);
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

  /**
   * V05 · the rear half of a split vehicle: an F_FORCE instance of slot `src` showing only the `mask` parts and its own
   * wheels (`wheelHide` = the bits of the wheels that stayed with the front), on a heavy box body (model-space
   * `center` / `half`, unscaled). Same pooling as flying panels.
   */
  spawnHalf(batch: DefBatch, src: number, mask: number, wheelHide: number, center: THREE.Vector3, half: THREE.Vector3, p: THREE.Vector3, q: THREE.Quaternion, s: number, mass: number, vel: THREE.Vector3, spin: THREE.Vector3, life: number): boolean {
    while (this.list.length >= 48) this.remove(0);
    _c.copy(center).multiplyScalar(s).applyQuaternion(q).add(p);
    const { physics } = this.ctx;
    const body = physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(_c.x, _c.y, _c.z)
        .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
        .setLinvel(vel.x, vel.y, vel.z)
        .setAngvel({ x: spin.x, y: spin.y, z: spin.z })
        .setCanSleep(true)
        .setCcdEnabled(true)
        .setAngularDamping(0.25)
        .setLinearDamping(0.05),
    );
    const hx = Math.max(0.1, half.x) * s, hy = Math.max(0.1, half.y) * s, hz = Math.max(0.1, half.z) * s;
    const br = Math.min(0.1 * s, hx * 0.4, hy * 0.4, hz * 0.4);
    const col = physics.world.createCollider(
      RAPIER.ColliderDesc.roundCuboid(hx - br, hy - br, hz - br, br)
        .setMass(mass)
        .setFriction(0.55)
        .setRestitution(0.12)
        .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.DEBRIS)),
      body,
    );
    physics.tag(col, { kind: 'debris', material: 'metal' });
    const slot = batch.add(new THREE.Matrix4(), _tmpColor.setRGB(batch.col[src * 3], batch.col[src * 3 + 1], batch.col[src * 3 + 2]), 0);
    batch.flags[slot] |= F_FORCE;
    batch.rim.set(batch.rim.subarray(src * 3, src * 3 + 3), slot * 3);
    batch.st.set(batch.st.subarray(src * 4, src * 4 + 4), slot * 4);
    batch.dp.set(batch.dp.subarray(src * 4, src * 4 + 4), slot * 4);
    batch.ds.set(batch.ds.subarray(src * 4, src * 4 + 4), slot * 4);
    batch.wh.set(batch.wh.subarray(src * batch.nW * 3, (src + 1) * batch.nW * 3), slot * batch.nW * 3);
    batch.whHide[slot] = wheelHide;
    batch.setHide(slot, -mask);
    const interp = new BodyInterpolator();
    interp.reset(body);
    const f: Flyer = { batch, slot, body, interp, cx: center.x, cy: center.y, cz: center.z, scale: s, life };
    this.list.push(f);
    this.write(f, 1);
    return true;
  }

  postStep(): void {
    for (const f of this.list) if (!f.body.isSleeping()) f.interp.capture(f.body);
    for (const f of this.wheels) if (!f.body.isSleeping()) f.interp.capture(f.body);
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
    for (let i = this.wheels.length - 1; i >= 0; i--) {
      const f = this.wheels[i];
      f.life -= dt;
      if (f.life <= 0 || !f.lw.alive) {
        this.removeWheel(i);
        continue;
      }
      if (!f.body.isSleeping()) this.writeWheel(f, alpha);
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
    while (this.wheels.length) this.removeWheel(this.wheels.length - 1);
  }
}

const _tmpColor = new THREE.Color();
