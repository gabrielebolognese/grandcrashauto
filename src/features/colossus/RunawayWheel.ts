import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle, DestructibleKind } from '../damage/types';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { emitDustRing, emitPuff } from '../heavy/fxkit';
import { crunch, rumble } from '../heavy/sfx';
import { COLOSSUS } from './config';
import { DIM } from './geo';

const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _hs: DestructibleHandle[] = [];
const HIT_KINDS: readonly DestructibleKind[] = ['building', 'structure', 'wonder', 'tree', 'prop', 'misc', 'pipe', 'glass', 'vehicle', 'trailer', 'train', 'creature'];
const MAXF = 16;

/**
 * T6-N03 · the runaway wheel: the 24 m, 400 t bucket wheel off its axle, a dynamic cylinder rolling on gravity alone
 * (friction 1, its spin kept + a kick). 10× a second whatever is under it is crushed (fleet / traffic cars flat, D01
 * crush) and what is ahead of it takes an impact by speed × mass (buildings break; in the city it ends lodged in a
 * tower). Settled (< 0.5 m/s for 3 s) it is left to the physics budget: frozen, then buried as graveyard rubble.
 */
export class RunawayWheel {
  body: RAPIER.RigidBody | null;
  readonly group = new THREE.Group();
  private mesh: THREE.Mesh;
  private slowT = 0;
  settled = false;
  private hitT = 0;
  private age = 0;
  private shape = new RAPIER.Cuboid(2.6, 2.5, 5);
  private found = new Float64Array(MAXF);
  private nFound = 0;
  private readonly onFound = (c: RAPIER.Collider): boolean => {
    if (this.nFound < MAXF) this.found[this.nFound++] = c.handle;
    return this.nFound < MAXF;
  };
  private cool = new Map<number, number>();
  speed = 0;
  crushed = 0;

  /** pose: the wheel frame (LOCAL world; axle = local X). vel: initial linear velocity, spin rad/s about the axle. */
  constructor(private ctx: GameContext, geo: THREE.BufferGeometry, mat: THREE.Material, pos: THREE.Vector3, quat: THREE.Quaternion, vel: THREE.Vector3, spin: number, private onGone: (w: RunawayWheel) => void) {
    const C = COLOSSUS.runaway;
    const world = ctx.physics.world;
    this.body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(pos.x, pos.y, pos.z).setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w }).setCcdEnabled(true).setLinearDamping(0.02).setAngularDamping(0.03),
    );
    _q.setFromAxisAngle(_f.set(0, 0, 1), Math.PI / 2); // cylinder axis Y → the wheel's X
    const vol = Math.PI * DIM.wheelR * DIM.wheelR * DIM.wheelW;
    const col = world.createCollider(
      RAPIER.ColliderDesc.cylinder(DIM.wheelW / 2, DIM.wheelR).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setDensity(C.mass / vol).setFriction(C.friction).setRestitution(0.05)
        .setCollisionGroups(groups(G.DEBRIS, G.ALL)).setActiveEvents(RAPIER.ActiveEvents.NONE),
      this.body,
    );
    ctx.physics.tag(col, { kind: 'misc', material: 'metal', data: { colossus: 'wheel' } });
    this.body.setLinvel({ x: vel.x, y: vel.y, z: vel.z }, true);
    _v.set(1, 0, 0).applyQuaternion(quat).multiplyScalar(-spin);
    this.body.setAngvel({ x: _v.x, y: _v.y, z: _v.z }, true);
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.group.add(this.mesh);
    this.group.name = 'colossus.runaway';
    this.group.userData.owner = 'colossus';
    this.group.position.copy(pos);
    this.group.quaternion.copy(quat);
    ctx.engine.scene.add(this.group);
    const b = this.body;
    ctx.physicsBudget.track(b, {
      owner: 'colossus', priority: 7, mesh: this.group, bury: true,
      onRemove: () => {
        this.body = null;
        this.group.removeFromParent();
        this.onGone(this);
      },
    });
  }

  get alive(): boolean {
    return !!this.body;
  }

  get position(): THREE.Vector3 {
    return this.group.position;
  }

  fixedUpdate(dt: number): void {
    const b = this.body;
    if (!b || this.settled) return;
    this.age += dt;
    const lv = b.linvel(_rv);
    this.speed = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
    const C = COLOSSUS.runaway;
    if (this.speed < C.stopV && this.age > 2) {
      if ((this.slowT += dt) > C.stopS) {
        this.settled = true;
        const t = b.translation(_rt);
        emitDustRing(this.ctx, _p.set(t.x, t.y - DIM.wheelR + 1, t.z), 10, 10, 3, 0.7, 3);
        this.ctx.events.emit('toast', { text: '🛞 The runaway wheel comes to rest', ms: 1800 });
      }
    } else this.slowT = 0;
    if ((this.hitT -= dt) > 0 || this.speed < 1.2) return;
    this.hitT = 0.1;
    this.crush(b, lv.x, lv.z);
  }

  private crush(b: RAPIER.RigidBody, vx: number, vz: number): void {
    const ctx = this.ctx;
    const t = b.translation(_rt);
    const hs = Math.sqrt(vx * vx + vz * vz);
    // the footprint under the wheel
    _p.set(t.x, t.y - DIM.wheelR + 2, t.z);
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    // only the yaw of the wheel matters for the footprint box
    _f.set(1, 0, 0).applyQuaternion(_q);
    const yaw = Math.atan2(_f.x, _f.z) + Math.PI / 2;
    _q.setFromAxisAngle(UP, yaw);
    this.nFound = 0;
    const world = ctx.physics.world;
    try {
      world.intersectionsWithShape(_p, _q, this.shape, this.onFound, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.PARKED | G.PROP), undefined, b);
    } catch {
      return;
    }
    const fleet = ctx.fleet as FleetSystem | undefined;
    const traffic = ctx.features.traffic;
    for (let k = 0; k < this.nFound; k++) {
      const h = this.found[k];
      if ((this.cool.get(h) ?? -1) > this.age) continue;
      this.cool.set(h, this.age + 30);
      const v = fleet?.colliders.get(h) as FleetVehicle | undefined;
      let hit = false;
      if (v && v.alive) {
        if (!v.dead) v.crush();
        hit = true;
      } else if (traffic?.crush(h, 1e9)) hit = true;
      const cb = world.getCollider(h)?.parent();
      if (cb && cb.isDynamic()) {
        const m = cb.mass();
        _imp.x = 0;
        _imp.y = -m * 4;
        _imp.z = 0;
        cb.applyImpulse(_imp, true);
      }
      if (hit) {
        this.crushed++;
        crunch(ctx, _p, 1.2);
        try {
          ctx.fx.glassShards(_p, 16);
        } catch {
          /* fx */
        }
        ctx.events.emit('colossus.crush', { position: _p });
      }
    }
    if (this.cool.size > 64) for (const [h, u] of this.cool) if (u < this.age) this.cool.delete(h);
    // ahead: buildings, trees, structures take the 400 t
    const dmg = ctx.damage;
    if (!dmg || hs < 1.5) return;
    _v.set(vx / hs, 0, vz / hs);
    _p.set(t.x + _v.x * (DIM.wheelR - 1), t.y - DIM.wheelR * 0.45, t.z + _v.z * (DIM.wheelR - 1));
    try {
      ctx.npcs.ragdollHit?.(_p.x, _p.y, _p.z, DIM.wheelR, _v.x * hs * 1.3, 8 + hs * 0.5, _v.z * hs * 1.3);
      ctx.ragdolls?.throwAt(_p, DIM.wheelR, _v.x * hs * 1.3, 8 + hs * 0.5, _v.z * hs * 1.3);
    } catch {
      /* people optional */
    }
    const n = dmg.query(_p, 6, _hs, HIT_KINDS);
    let any = false;
    for (let j = 0; j < n; j++) if (!_hs[j].dead) any = true;
    _hs.length = 0;
    if (any) {
      dmg.apply({ position: _p, radius: 6, impulse: Math.min(160, hs * 14), kind: 'impact', source: 'colossus.runaway', sourceRef: this, dir: _v, noDedupe: true, falloff: 'smooth' });
      emitDustRing(ctx, _p, 6, 8, 5, 0.75, 2.6);
      if (hs > 4) rumble(ctx, _p, Math.min(1, hs / 12));
    }
    if (Math.random() < 0.25) emitPuff(ctx, _f.set(t.x, t.y - DIM.wheelR + 0.6, t.z), UP, 1.5, 0.7, 2.6, 3);
  }

  /** Per frame: mesh at the body pose (the budget's freeze keeps it valid). */
  render(): void {
    const b = this.body;
    if (!b) return;
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    this.group.position.set(t.x, t.y, t.z);
    this.group.quaternion.set(r.x, r.y, r.z, r.w);
  }

  remove(): void {
    const b = this.body;
    this.body = null;
    if (b) {
      this.ctx.physicsBudget.untrack(b);
      if (this.ctx.physics.world.getRigidBody(b.handle)) this.ctx.physics.removeBody(b);
    }
    this.group.removeFromParent();
  }
}
