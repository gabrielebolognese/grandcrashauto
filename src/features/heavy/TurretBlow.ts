import * as THREE from 'three';
import { BodyInterpolator, G, groups, RAPIER } from '../../core/Physics';
import type { GameContext, TrailHandle } from '../../game/contracts';
import type { DefBatch } from '../fleet/render/FleetRenderer';
import { emitDustRing } from './fxkit';
import { crunch } from './sfx';

const X = new THREE.Vector3(1, 0, 0);
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _rv = { x: 0, y: 0, z: 0 };
const _rt = { x: 0, y: 0, z: 0 };
const TRAIL_AT = new THREE.Vector3(0, 0.6, -0.8);

/**
 * V04 · A tank turret blown off its ring (the tank died, or its turret took 600 dp): a real 12 t box body thrown ~20 m
 * up with a tumble, trailing fire and black smoke, that slams back down (D01 crush where it lands, a dent, dust, a
 * clang) and stays there. The turret + gun show-only slots follow its interpolated pose (the gun keeps its elevation).
 * The body is a top-level Rapier body (shifted by core); its interpolator is registered with core's origin shift.
 */
export class TurretBlow {
  readonly body: RAPIER.RigidBody;
  private interp = new BodyInterpolator();
  /** Interpolated pose (also the fire trail's anchor: matrixWorld kept current). */
  readonly obj = new THREE.Object3D();
  readonly turretM = new THREE.Matrix4();
  readonly gunM = new THREE.Matrix4();
  private trail: TrailHandle | null = null;
  private prevVy = 0;
  private landings = 0;
  t = 0;
  /** Show-only slots it draws once its tank is parked (null while the machine still draws them). */
  slots: { batch: DefBatch; turret: number; gun: number } | null = null;

  constructor(
    private ctx: GameContext,
    /** The turret slot's world matrix at the moment it goes, the ring centre (model), the gun pivot (model). */
    turretWorld: THREE.Matrix4,
    private ring: THREE.Vector3,
    private trunnion: THREE.Vector3,
    readonly pitch: number,
    private scale: number,
    inherit: THREE.Vector3,
  ) {
    // body origin = the ring centre with the turret's rotation
    turretWorld.decompose(_p, _q, _s);
    _p.copy(ring).applyMatrix4(turretWorld);
    const w = ctx.physics.world;
    const up = 17 + Math.random() * 6;
    const body = w.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(_p.x, _p.y + 0.2, _p.z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setLinvel(inherit.x + (Math.random() - 0.5) * 8, inherit.y + up, inherit.z + (Math.random() - 0.5) * 8)
        .setAngvel({ x: (Math.random() - 0.5) * 5, y: (Math.random() - 0.5) * 7, z: (Math.random() - 0.5) * 5 })
        .setCcdEnabled(true)
        .setAngularDamping(0.25),
    );
    const s = scale;
    const c = w.createCollider(
      RAPIER.ColliderDesc.cuboid(1.35 * s, 0.45 * s, 2.15 * s).setTranslation(0, 0.44 * s, 0.1 * s).setMass(12000).setFriction(0.8).setRestitution(0.15).setCollisionGroups(groups(G.DEBRIS, G.ALL)),
      body,
    );
    ctx.physics.tag(c, { kind: 'debris', material: 'metal' });
    this.body = body;
    this.interp.reset(body);
    this.pose(1);
    try {
      this.trail = ctx.fx.attachTrail?.(this.obj, TRAIL_AT, { fire: 1, smoke: 1.2, size: 1.6 }) ?? null;
    } catch {
      this.trail = null;
    }
  }

  fixedUpdate(dt: number): void {
    this.t += dt;
    const b = this.body;
    const vy = b.linvel(_rv).y;
    // a hard touchdown (falling fast, then stopped / bounced): crush + dust + clang (first two only)
    if (this.landings < 2 && this.prevVy < -7 && vy > this.prevVy * 0.35) {
      this.landings++;
      const t = b.translation(_rt);
      _p.set(t.x, t.y, t.z);
      const k = Math.min(2, -this.prevVy / 14);
      this.ctx.damage?.apply({ position: _p, radius: 3.5, impulse: 4 * k, damage: 260 * k, kind: 'crush', source: 'heavy.turret', push: true });
      emitDustRing(this.ctx, _p, 5, 18, 8, 0.6, 2.2);
      crunch(this.ctx, _p, 1.2);
      this.ctx.cameraRig.shake(0.35 * k, 0.4);
      if (this.landings === 2) this.trail?.setIntensity(0.4, 0.9, 1.2);
    }
    this.prevVy = vy;
    if (this.t > 25) this.trail?.setIntensity(0, 0.5, 1);
  }

  postStep(): void {
    this.interp.capture(this.body);
  }

  /** Interpolated pose → turret / gun matrices (+ its own slots when loose). */
  pose(alpha: number): void {
    const o = this.obj;
    this.interp.apply(o, alpha);
    o.updateMatrix();
    o.matrixWorld.copy(o.matrix);
    const s = this.scale;
    // turret = T(body) × R(body) × S(s) × T(−ring)
    _m.compose(o.position, o.quaternion, _s.set(s, s, s));
    this.turretM.copy(_m).multiply(_m.makeTranslation(-this.ring.x, -this.ring.y, -this.ring.z));
    // gun = turret × T(trunnion) × Rx(−pitch) × T(−trunnion)
    _q.setFromAxisAngle(X, -this.pitch);
    _m.compose(this.trunnion, _q, _s.set(1, 1, 1));
    this.gunM.copy(this.turretM).multiply(_m);
    this.gunM.multiply(_m.makeTranslation(-this.trunnion.x, -this.trunnion.y, -this.trunnion.z));
    const sl = this.slots;
    if (sl) {
      sl.batch.set(sl.turret, this.turretM);
      sl.batch.set(sl.gun, this.gunM);
    }
  }

  dispose(): void {
    this.trail?.stop();
    this.trail = null;
    this.ctx.physics.removeBody(this.body);
    const sl = this.slots;
    if (sl) {
      sl.batch.remove(sl.turret);
      sl.batch.remove(sl.gun);
      this.slots = null;
    }
  }
}
