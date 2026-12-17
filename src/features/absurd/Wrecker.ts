import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { BodyInterpolator, G, groups } from '../../core/Physics';
import { sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { ABSURD } from './config';
import { BALL_TIP } from './defs';
import { clankSound, thudSound } from './sound';

/**
 * V07 · Bramble Swing's wrecking ball: a 4 t ball on a chain of 6 capsule links (spherical joints, links collide with
 * nothing) hung from the boom tip of the driven truck, plus a safety rope joint tip → ball (no stretch); phones: the
 * rope alone, the links drawn along the line. V = a powered swing toward where the camera looks (up to 22 m/s
 * tangential), G = cut the chain (the ball flies on with its momentum; G again = a new ball). Hits: the step's
 * velocity loss → D01 impact (relative speed × hitK) at the contact; when it broke something the ball punches on
 * through with 55 % of its speed. Owned by AbsurdSystem (a cut ball outlives the hook): ≤ 7 bodies, ≤ 7 joints.
 */

const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _d = new THREE.Vector3();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };

export class Wrecker {
  private ball: RAPIER.RigidBody | null = null;
  private links: RAPIER.RigidBody[] = [];
  private top: RAPIER.ImpulseJoint | null = null;
  private rope: RAPIER.ImpulseJoint | null = null;
  private chassis: RAPIER.RigidBody | null = null;
  private scale = 1;
  private ropeOnly = false;
  cut = false;
  private freeT = 0;
  private swingT = 0;
  private hitCd = 0;
  private readonly prevV = new THREE.Vector3();
  private hasPrev = false;
  hits = 0;
  maxSpeed = 0;
  /** Ball speed at the last step (m/s). */
  speedNow = 0;
  /** Where the ball was cut free (LOCAL) and how far it went (m). */
  private readonly cutAt = new THREE.Vector3();
  flight = 0;
  // visuals
  private readonly ballMesh: THREE.Mesh;
  private readonly linkMesh: THREE.InstancedMesh;
  private readonly ballInterp = new BodyInterpolator();
  private readonly linkInterp: BodyInterpolator[] = [];
  private readonly pos = new THREE.Vector3();
  private readonly linkObj = new THREE.Object3D();
  /** T6-N15: where the chain hangs (chassis space, unscaled): Bramble Swing's boom tip, or a Junkworks boom / mast. */
  private readonly tip = BALL_TIP.clone();
  private nLinks = 0;

  constructor(private ctx: GameContext) {
    const steel = sharedStandard({ color: 0x3a3d42, roughness: 0.42, metalness: 0.75 });
    const g = new THREE.IcosahedronGeometry(1, 2);
    this.ballMesh = new THREE.Mesh(g, steel);
    this.ballMesh.name = 'absurd.wreckingBall';
    this.ballMesh.userData.owner = 'absurd';
    this.ballMesh.castShadow = true;
    this.ballMesh.visible = false;
    const lg = new THREE.TorusGeometry(0.36, 0.07, 6, 12).scale(0.75, 1.45, 1);
    this.linkMesh = new THREE.InstancedMesh(lg, steel, 16);
    this.linkMesh.name = 'absurd.chain';
    this.linkMesh.userData.owner = 'absurd';
    this.linkMesh.count = 0;
    this.linkMesh.frustumCulled = false;
    // V07-b: instance matrices are LOCAL world poses written every frame (core must not shift the mesh itself)
    this.linkMesh.userData.noOriginShift = true;
    this.linkMesh.castShadow = true;
    for (let i = 0; i < 6; i++) this.linkInterp.push(new BodyInterpolator());
  }

  init(): void {
    this.ctx.engine.scene.add(this.ballMesh, this.linkMesh);
    warmMaterials(this.ctx, [{ material: this.ballMesh.material as THREE.Material }, { material: this.linkMesh.material as THREE.Material, instanced: true }]);
  }

  get attached(): boolean {
    return !!this.ball && !this.cut;
  }

  get exists(): boolean {
    return !!this.ball;
  }

  /** Hang a fresh ball from this chassis (scale = the truck's Become scale). */
  attach(chassis: RAPIER.RigidBody, scale: number, hang?: THREE.Vector3, links?: number): void {
    this.remove();
    if (hang) this.tip.copy(hang); // T6-N15
    const world = this.ctx.physics.world;
    const B = ABSURD.ball;
    const s = scale;
    this.scale = s;
    this.chassis = chassis;
    this.cut = false;
    this.ropeOnly = this.ctx.quality.level === 'low';
    const L = B.linkLen * s;
    const R = B.radius * s;
    const n = Math.max(2, Math.min(8, (links ?? B.links) | 0)); // T6-N15: a Junkworks boom picks its chain length
    this.nLinks = n;
    const r = chassis.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    const t = chassis.translation(_rt);
    const tip = _a.copy(this.tip).multiplyScalar(s).applyQuaternion(_q).add(_p.set(t.x, t.y, t.z));
    const lv = chassis.linvel(_rv);
    // V07-b stability: extra solver iterations on every chain body, damped links
    const iters = Math.max(0, Math.min(8, B.solverIters | 0));
    const dyn = (x: number, y: number, z: number, damp: number) =>
      world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z).setLinvel(lv.x, lv.y, lv.z).setLinearDamping(damp).setAngularDamping(0.6).setCanSleep(true)
          .setAdditionalSolverIterations(iters),
      );
    // links (no collisions: the ball is what hits)
    if (!this.ropeOnly) {
      let prev: RAPIER.RigidBody = chassis;
      let prevAnchor = { x: this.tip.x * s, y: this.tip.y * s, z: this.tip.z * s };
      for (let i = 0; i < n; i++) {
        const b = dyn(tip.x, tip.y - (i + 0.5) * L, tip.z, B.linkDamping);
        world.createCollider(RAPIER.ColliderDesc.capsule(Math.max(0.05, L / 2 - 0.08 * s), 0.08 * s).setMass(B.linkMass * s * s * s).setCollisionGroups(groups(G.DEBRIS, 0)), b);
        const j = world.createImpulseJoint(RAPIER.JointData.spherical(prevAnchor, { x: 0, y: L / 2, z: 0 }), prev, b, true);
        if (i === 0) this.top = j;
        this.links.push(b);
        prev = b;
        prevAnchor = { x: 0, y: -L / 2, z: 0 };
      }
      const ball = dyn(tip.x, tip.y - n * L - R, tip.z, 0.02);
      ball.enableCcd(true);
      this.makeBallCollider(ball, R);
      world.createImpulseJoint(RAPIER.JointData.spherical(prevAnchor, { x: 0, y: R, z: 0 }), prev, ball, true);
      this.ball = ball;
    } else {
      const ball = dyn(tip.x, tip.y - n * L - R, tip.z, 0.02);
      ball.enableCcd(true);
      this.makeBallCollider(ball, R);
      this.ball = ball;
    }
    // the safety rope: the chain never stretches (and on phones it IS the chain)
    const ropeLen = n * L + R + 0.02;
    this.rope = world.createImpulseJoint(RAPIER.JointData.rope(ropeLen, { x: this.tip.x * s, y: this.tip.y * s, z: this.tip.z * s }, { x: 0, y: 0, z: 0 }), chassis, this.ball, true);
    this.ballInterp.reset(this.ball);
    for (let i = 0; i < this.links.length; i++) this.linkInterp[i].reset(this.links[i]);
    this.hasPrev = false;
    this.ballMesh.visible = true;
    this.ballMesh.scale.setScalar(R);
  }

  private makeBallCollider(ball: RAPIER.RigidBody, R: number): void {
    const B = ABSURD.ball;
    const c = this.ctx.physics.world.createCollider(
      RAPIER.ColliderDesc.ball(R).setMass(B.mass * this.scale ** 3).setFriction(0.6).setRestitution(0.15).setCollisionGroups(groups(G.DEBRIS, G.ALL & ~G.PLAYER)),
      ball,
    );
    this.ctx.physics.tag(c, { kind: 'debris', material: 'metal' });
  }

  /** V: a powered swing toward the camera's look direction. */
  swing(): void {
    if (!this.attached) return;
    this.swingT = 0.9;
    clankSound(this.ctx, 0.8);
  }

  /** G: cut the chain at the boom (the ball and the chain fly on). */
  cutChain(): boolean {
    if (!this.attached) return false;
    const world = this.ctx.physics.world;
    for (const j of [this.top, this.rope]) if (j && j.isValid() && world.getImpulseJoint(j.handle)) world.removeImpulseJoint(j, true);
    this.top = this.rope = null;
    this.cut = true;
    this.freeT = 0;
    const t = this.ball!.translation(_rt);
    this.cutAt.set(t.x, t.y, t.z);
    this.flight = 0;
    clankSound(this.ctx, 1.4);
    this.ctx.fx.sparks(_p.set(t.x, t.y + 6, t.z), _up, 1.2);
    this.ctx.events.emit('bigMoment', { position: this.cutAt.clone(), score: 1.6, kind: 'wreckingBall', radius: 20 });
    return true;
  }

  originShift(dx: number, dz: number): void {
    this.cutAt.x -= dx;
    this.cutAt.z -= dz;
  }

  fixedUpdate(dt: number, chassis: RAPIER.RigidBody | null, scale: number): void {
    const B = ABSURD.ball;
    // the truck changed (respawn / reset into a new body): hang a new ball on it
    if (chassis && (chassis !== this.chassis || !this.ball) && !this.cut) this.attach(chassis, scale);
    const ball = this.ball;
    if (!ball) return;
    const world = this.ctx.physics.world;
    if (!world.getRigidBody(ball.handle)) {
      this.forget();
      return;
    }
    if (this.cut) {
      this.freeT += dt;
      const t = ball.translation(_rt);
      this.flight = Math.max(this.flight, Math.sqrt((t.x - this.cutAt.x) ** 2 + (t.z - this.cutAt.z) ** 2));
      if (this.freeT > 30 || this.flight > 600) this.remove();
    } else if (!chassis) {
      this.remove();
      return;
    }
    if (chassis && !this.cut && this.chainBroken(chassis)) {
      // V07-b: the solver blew the chain apart (a huge blast, a teleport): hang a fresh one
      this.attach(chassis, scale);
      return;
    }
    const lv = ball.linvel(_rv);
    _v.set(lv.x, lv.y, lv.z);
    if (chassis && !this.cut) this.capHung(ball, chassis);
    const sp = _v.length();
    this.speedNow = sp;
    this.maxSpeed = Math.max(this.maxSpeed, sp);
    // powered swing: push the ball's tangential velocity toward the aim, up to maxSwing
    if (this.swingT > 0 && chassis && !this.cut) {
      this.swingT -= dt;
      this.ctx.engine.camera.getWorldDirection(_d);
      _d.y = 0;
      if (_d.lengthSq() < 1e-4) _d.set(0, 0, 1);
      const r = chassis.rotation(_rq);
      _q.set(r.x, r.y, r.z, r.w);
      const ct = chassis.translation(_rt);
      _a.copy(this.tip).multiplyScalar(this.scale).applyQuaternion(_q).add(_p.set(ct.x, ct.y, ct.z));
      const bt = ball.translation(_rt);
      _p.set(bt.x - _a.x, bt.y - _a.y, bt.z - _a.z).normalize(); // radial (tip → ball)
      _d.addScaledVector(_p, -_d.dot(_p));
      if (_d.lengthSq() > 1e-4) {
        _d.normalize();
        const along = _v.dot(_d);
        const dv = Math.min(B.maxSwing - along, 46 * dt);
        if (dv > 0) {
          const m = ball.mass();
          _imp.x = _d.x * dv * m;
          _imp.y = _d.y * dv * m;
          _imp.z = _d.z * dv * m;
          ball.applyImpulse(_imp, true);
        }
      }
    }
    // hits: a sudden velocity loss = it struck something
    if (this.hitCd > 0) this.hitCd -= dt;
    if (this.hasPrev && this.hitCd <= 0) {
      const pv = this.prevV;
      const loss = _a.copy(pv).sub(_v);
      const dv = loss.length();
      const pre = pv.length();
      if (dv > 3.5 && pre > B.minHitSpeed) {
        this.hitCd = 0.12;
        this.hit(ball, pv, loss.multiplyScalar(1 / dv), dv, pre);
      }
    }
    this.prevV.copy(_v);
    this.hasPrev = true;
  }

  /** A link (or the ball) far beyond where the chain can reach, or NaN: the joints exploded. */
  private chainBroken(chassis: RAPIER.RigidBody): boolean {
    const B = ABSURD.ball;
    const s = this.scale;
    const r = chassis.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    const ct = chassis.translation(_rt);
    _a.copy(this.tip).multiplyScalar(s).applyQuaternion(_q).add(_p.set(ct.x, ct.y, ct.z));
    const L = B.linkLen * s;
    const k = Math.max(1.2, B.snapK);
    for (let i = 0; i < this.links.length; i++) {
      const t = this.links[i].translation(_rt);
      const d2 = (t.x - _a.x) ** 2 + (t.y - _a.y) ** 2 + (t.z - _a.z) ** 2;
      const reach = (i + 1) * L * k;
      if (!(d2 <= reach * reach)) return true;
    }
    const bt = this.ball!.translation(_rt);
    const d2 = (bt.x - _a.x) ** 2 + (bt.y - _a.y) ** 2 + (bt.z - _a.z) ** 2;
    const reach = (Math.max(1, this.links.length) * L + B.radius * s) * k;
    return !(d2 <= reach * reach);
  }

  /** While hung: the ball's speed relative to the truck stays ≤ maxHungSpeed (_v = the ball's velocity, updated). */
  private capHung(ball: RAPIER.RigidBody, chassis: RAPIER.RigidBody): void {
    const cv = chassis.linvel(_rv);
    const rx = _v.x - cv.x, ry = _v.y - cv.y, rz = _v.z - cv.z;
    const rel = Math.sqrt(rx * rx + ry * ry + rz * rz);
    const cap = ABSURD.ball.maxHungSpeed;
    if (!(rel > cap)) return; // (NaN too: chainBroken catches it next step)
    const k = cap / rel;
    _v.set(cv.x + rx * k, cv.y + ry * k, cv.z + rz * k);
    ball.setLinvel({ x: _v.x, y: _v.y, z: _v.z }, true);
  }

  private hit(ball: RAPIER.RigidBody, pv: THREE.Vector3, dir: THREE.Vector3, dv: number, pre: number): void {
    const ctx = this.ctx;
    const B = ABSURD.ball;
    const R = B.radius * this.scale;
    const t = ball.translation(_rt);
    const at = new THREE.Vector3(t.x, t.y, t.z).addScaledVector(dir, R);
    this.hits++;
    const reached = ctx.damage?.apply({ position: at, radius: R + 1.6, impulse: Math.min(90, dv * B.hitK) * Math.sqrt(this.scale), kind: 'impact', source: 'absurd.wreckingBall', sourceRef: ctx.vehicle, velocity: pv.clone(), falloff: 'smooth' }) ?? 0;
    ctx.glass?.shatterAt(at, R + 2);
    ctx.fx.dust(at, Math.min(2.5, dv / 8), 0xd9d2c5);
    ctx.fx.sparks(at, _s.copy(dir).negate(), Math.min(2, dv / 10));
    thudSound(ctx, Math.min(1, dv / 25));
    try {
      const cam = ctx.engine.camera.position;
      const d = cam.distanceTo(at);
      if (d < 60) ctx.cameraRig.shake(Math.min(1, dv / 30) * (1 - d / 60), 0.35);
    } catch {
      /* camera */
    }
    ctx.events.emit('absurd.toy', { kind: 'ballHit', value: dv, position: at });
    // punch through what broke (a shop front, a bus): keep 55 % of the speed
    if (reached > 0 && pre > 8 && _v.length() < pre * 0.55) {
      ball.setLinvel({ x: pv.x * 0.55, y: pv.y * 0.55, z: pv.z * 0.55 }, true);
      _v.copy(pv).multiplyScalar(0.55);
    }
  }

  postStep(): void {
    if (this.ball) this.ballInterp.capture(this.ball);
    for (let i = 0; i < this.links.length; i++) this.linkInterp[i].capture(this.links[i]);
  }

  /** Per frame: the ball and the links (interpolated; phones: links along the rope). */
  update(alpha: number, tipWorld: THREE.Vector3 | null): void {
    const ball = this.ball;
    if (!ball) {
      this.ballMesh.visible = false;
      this.linkMesh.count = 0;
      return;
    }
    this.ballMesh.visible = true;
    this.ballInterp.apply(this.ballMesh, alpha);
    this.ballMesh.scale.setScalar(ABSURD.ball.radius * this.scale);
    const lo = this.linkObj;
    let n = 0;
    if (!this.ropeOnly) {
      for (let i = 0; i < this.links.length; i++) {
        this.linkInterp[i].apply(lo, alpha);
        lo.rotateY((i & 1) * Math.PI * 0.5);
        lo.scale.setScalar(this.scale * (ABSURD.ball.linkLen / 1.15));
        lo.updateMatrix();
        this.linkMesh.setMatrixAt(n++, lo.matrix);
      }
    } else if (tipWorld && !this.cut) {
      const N = this.nLinks || Math.max(2, ABSURD.ball.links | 0);
      this.pos.copy(this.ballMesh.position);
      _d.subVectors(this.pos, tipWorld);
      const len = _d.length();
      _d.multiplyScalar(1 / Math.max(1e-4, len));
      _q.setFromUnitVectors(_up, _d);
      for (let i = 0; i < N; i++) {
        _p.copy(tipWorld).addScaledVector(_d, ((i + 0.5) / N) * (len - ABSURD.ball.radius * this.scale));
        _m.compose(_p, _q, _s.setScalar(this.scale));
        if (i & 1) _m.multiply(_rotY);
        this.linkMesh.setMatrixAt(n++, _m);
      }
    }
    this.linkMesh.count = n;
    this.linkMesh.instanceMatrix.needsUpdate = n > 0;
  }

  stats(): Record<string, unknown> {
    const b = this.ball;
    let speed = 0;
    if (b) {
      const v = b.linvel(_rv);
      speed = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    }
    return { chain: this.ball ? (this.cut ? 'cut' : this.ropeOnly ? 'rope' : 'links') : 'none', ballSpeed: +speed.toFixed(1), maxBallSpeed: +this.maxSpeed.toFixed(1), hits: this.hits, flight: Math.round(this.flight) };
  }

  /** Bodies already gone (despawn took them): just drop the refs. */
  private forget(): void {
    this.ball = null;
    this.links.length = 0;
    this.top = this.rope = null;
    this.chassis = null;
  }

  remove(): void {
    const world = this.ctx.physics.world;
    for (const b of this.links) if (world.getRigidBody(b.handle)) this.ctx.physics.removeBody(b);
    if (this.ball && world.getRigidBody(this.ball.handle)) this.ctx.physics.removeBody(this.ball);
    this.forget();
    this.cut = false;
    this.ballMesh.visible = false;
    this.linkMesh.count = 0;
  }

  dispose(): void {
    this.remove();
    this.ballMesh.removeFromParent();
    this.linkMesh.removeFromParent();
    this.ballMesh.geometry.dispose();
    this.linkMesh.geometry.dispose();
    this.linkMesh.dispose();
  }
}

const _rotY = new THREE.Matrix4().makeRotationY(Math.PI / 2);
