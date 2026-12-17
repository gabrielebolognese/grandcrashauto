import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { RAPIER as R, G, groups } from '../../../core/Physics';
import { applyBuoyancy } from '../../water/buoyancy';
import type { DestructibleHandle } from '../../damage/types';
import { Egg } from '../egg';
import { EGGS_CFG } from '../config';
import { paintDuck } from '../models';
import { Painter } from '../paint';

const MASS = 90000;
const PTS = [
  new THREE.Vector3(-32, 0, -34),
  new THREE.Vector3(32, 0, -34),
  new THREE.Vector3(-32, 0, 22),
  new THREE.Vector3(32, 0, 22),
  new THREE.Vector3(0, 0, 58),
  new THREE.Vector3(0, 0, -64),
];
const _t = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _up = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _w = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _bt = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _br = { x: 0, y: 0, z: 0, w: 1 } as RAPIER.Rotation;

/**
 * O03 · Duck Island: a 120 m rubber duck, ONE buoyant dynamic body (O01 applyBuoyancy, 90 t), tethered to its spot by
 * a soft spring, a righting torque (it tips and comes back), squeaks when hit; explosions launch it ~50 m up.
 */
export class DuckEgg extends Egg {
  private body: RAPIER.RigidBody | null = null;
  private dmg: DestructibleHandle | null = null;
  private kick = 0;
  private kickDir = new THREE.Vector3();
  private squeakCd = 0;
  private squeak = false;
  private t = 0;
  private air = 0;

  *build(): Generator<void, void, void> {
    const p = new Painter();
    paintDuck(p, false);
    const g = p.build();
    yield;
    this.makeBatch([{ matte: g }]);
    yield;
    this.spawnBody();
    const dmg = this.ctx.damage;
    if (dmg) {
      this.dmg = dmg.register({
        kind: 'misc', material: 'soft', center: this.toLocal(0, 40, 0, _t), radius: 60, hp: Infinity, owner: this, noTarget: false,
        onHit: (_h, hit) => {
          // explosions launch it (~50 m up at the centre), anything else just squeaks it
          if (hit.input.kind === 'explosion' || hit.input.kind === 'impact') {
            this.kick = Math.max(this.kick, hit.falloff * (hit.input.kind === 'explosion' ? 1 : 0.4));
            this.kickDir.copy(hit.dir);
          }
          this.squeak = true;
        },
      });
    }
  }

  private spawnBody(): void {
    const w = this.ctx.physics.world;
    const a = this.anchor;
    const desc = R.RigidBodyDesc.dynamic()
      .setTranslation(a.x, 0, a.z)
      .setRotation({ x: this.rot.x, y: this.rot.y, z: this.rot.z, w: this.rot.w })
      .setLinearDamping(0.15)
      .setAngularDamping(0.6)
      .setCanSleep(false);
    const b = w.createRigidBody(desc);
    const body = R.ColliderDesc.ball(42).setTranslation(0, 18, -6).setMass(MASS * 0.82).setFriction(0.4).setRestitution(0.5).setCollisionGroups(groups(G.PROP));
    const head = R.ColliderDesc.ball(29).setTranslation(0, 76, 30).setMass(MASS * 0.18).setFriction(0.4).setRestitution(0.5).setCollisionGroups(groups(G.PROP));
    this.ctx.physics.tag(w.createCollider(body, b), { kind: 'prop', material: 'plastic' });
    this.ctx.physics.tag(w.createCollider(head, b), { kind: 'prop', material: 'plastic' });
    this.ctx.physicsBudget?.track(b, { owner: 'eggs', priority: Infinity });
    this.body = b;
    this.bodies.push(b);
  }

  override fixedUpdate(dt: number): void {
    const b = this.body;
    if (!b) return;
    const C = EGGS_CFG;
    const res = applyBuoyancy(b, PTS, (MASS / 1000) * C.duckFloat, dt, { drag: 0.35, angDrag: 0.8 });
    this.air = res.submerged < 0.02 ? this.air + dt : 0;
    const t = b.translation(_bt);
    const r = b.rotation(_br);
    _q.set(r.x, r.y, r.z, r.w);
    // tether (horizontal spring + damping toward its spot)
    const k = C.duckTether * MASS;
    const v = b.linvel(_lv);
    _imp.x = (-(t.x - this.anchor.x) * k - v.x * MASS * 0.05) * dt;
    _imp.y = 0;
    _imp.z = (-(t.z - this.anchor.z) * k - v.z * MASS * 0.05) * dt;
    // the bob: a slow heave so it never sits still (±1.5 m)
    this.t += dt;
    if (res.submerged > 0.05) _imp.y = Math.sin(this.t * 0.9) * MASS * 6 * dt;
    b.applyImpulse(_imp, true);
    // righting torque: rotate local up back toward world up
    _up.set(0, 1, 0).applyQuaternion(_q);
    _ax.set(_up.z, 0, -_up.x); // up × worldUp
    const s = C.duckRight * MASS * 900 * dt * (res.submerged > 0.02 ? 1 : 0.2);
    _w.x = _ax.x * s;
    _w.y = 0;
    _w.z = _ax.z * s;
    b.applyTorqueImpulse(_w, true);
    // a pending launch (D01 hit)
    if (this.kick > 0) {
      const up = Math.sqrt(2 * 9.81 * 50) * this.kick;
      _imp.x = this.kickDir.x * up * 0.35 * MASS;
      _imp.y = up * MASS;
      _imp.z = this.kickDir.z * up * 0.35 * MASS;
      b.applyImpulse(_imp, true);
      _w.x = (Math.random() - 0.5) * MASS * 400;
      _w.y = (Math.random() - 0.5) * MASS * 200;
      _w.z = (Math.random() - 0.5) * MASS * 400;
      b.applyTorqueImpulse(_w, true);
      this.host.sfx('squeak', this.toLocal(0, 60, 0, _t), 1.4, 0.8);
      this.kick = 0;
      this.wrecked = true;
    }
  }

  override update(dt: number): void {
    const b = this.body;
    if (!b || !this.batch) return;
    const t = b.translation(_bt);
    const r = b.rotation(_br);
    _t.set(t.x, t.y, t.z);
    _q.set(r.x, r.y, r.z, r.w);
    this.setPartWorld(0, _t, _q);
    // D01 follows (≤ 1× per frame)
    this.dmg?.setPose(_t.setY(t.y + 40));
    // squeak on hits, and when the player's car bumps it
    this.squeakCd -= dt;
    const vs = this.ctx.vehicle?.state;
    if (vs && this.ctx.game.mode === 'car' && Math.abs(vs.speed) > 5) {
      const dx = vs.position.x - _t.x;
      const dz = vs.position.z - _t.z;
      if (dx * dx + dz * dz < 62 * 62 && vs.position.y < _t.y + 60) this.squeak = true;
    }
    if (this.squeak && this.squeakCd <= 0) {
      this.squeak = false;
      this.squeakCd = 0.8;
      this.host.sfx('squeak', _t, 1, 0.9 + Math.random() * 0.25);
    }
    this.squeak = false;
    if (this.air > 0.3 && this.air - dt <= 0.3) this.host.toast('🦆 Quack.');
  }

  hit(): string {
    this.kick = 1;
    this.kickDir.set(0, 0, 0);
    return 'the duck takes off';
  }

  reset(): void {
    const b = this.body;
    if (b) {
      b.setTranslation({ x: this.anchor.x, y: 0, z: this.anchor.z }, true);
      b.setRotation({ x: this.rot.x, y: this.rot.y, z: this.rot.z, w: this.rot.w }, true);
      b.setLinvel({ x: 0, y: 0, z: 0 }, true);
      b.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
    this.kick = 0;
    this.wrecked = false;
  }

  override detail(): string {
    const b = this.body;
    if (!b) return '';
    const t = b.translation(_bt);
    return `${t.y > 3 ? 'airborne' : 'bobbing'} ${(t.y).toFixed(1)} m`;
  }

  private live = new THREE.Vector3();
  override livePos(): THREE.Vector3 | null {
    const b = this.body;
    if (!b) return null;
    const t = b.translation(_bt);
    return this.live.set(t.x, t.y, t.z);
  }

  aim(out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, 60, 0);
  }

  override dispose(): void {
    this.dmg?.unregister();
    this.dmg = null;
    this.body = null;
    super.dispose();
  }
}
