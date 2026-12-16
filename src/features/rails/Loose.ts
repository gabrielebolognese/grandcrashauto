import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { BodyInterpolator, G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { WagonRenderer } from './Render';
import { WAGONS } from './wagonGeo';

/**
 * R03-b · Containers that came off their flat cars: real 8 t bodies of our own (box collider, CCD when fast) drawn
 * with the corrugated container mesh of the wagon renderer (same instanced draw as the ones still riding), so a
 * derail scatters proper shipping containers, not paint boxes. Debris group (D01 blasts and the next train's scan
 * push them; trains launch them). Cap 40 (phones 16, the oldest goes); far settled ones go after 3 min; cleared
 * by the world clean-up. Origin shifts are core's (bodies + interpolators).
 */

interface Box {
  body: RAPIER.RigidBody;
  interp: BodyInterpolator;
  color: THREE.Color;
  char: number;
  age: number;
}

const _scratch = new THREE.Object3D();
const _up = new THREE.Vector3();
const _pos = new THREE.Vector3();
const _q = new THREE.Quaternion();

export class LooseContainers {
  private list: Box[] = [];
  private off: (() => void) | null = null;

  constructor(private ctx: GameContext) {
    this.off = ctx.events.on('physicsBudget.cleanup', () => this.clear());
  }

  get count(): number {
    return this.list.length;
  }

  /** A container whose CENTRE is at `pos` (LOCAL), rotation `quat`, velocities (m/s, rad/s), livery, char. */
  spawn(pos: THREE.Vector3, quat: THREE.Quaternion, vel: THREE.Vector3, ang: THREE.Vector3, color: THREE.Color, char: number): void {
    const ctx = this.ctx;
    const cap = ctx.quality.isMobile || ctx.quality.level === 'low' ? 16 : 40;
    while (this.list.length >= cap) this.remove(0);
    const C = WAGONS.container;
    const w = ctx.physics.world;
    try {
      const fast = vel.lengthSq() > 15 * 15;
      const body = w.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(pos.x, pos.y, pos.z)
          .setRotation(quat)
          .setLinvel(vel.x, vel.y, vel.z)
          .setAngvel({ x: ang.x, y: ang.y, z: ang.z })
          .setLinearDamping(0.04)
          .setAngularDamping(0.25)
          .setCcdEnabled(fast),
      );
      const col = w.createCollider(
        RAPIER.ColliderDesc.cuboid(C.w / 2, C.h / 2, C.len / 2)
          .setMass(C.mass * 1000)
          .setFriction(0.55)
          .setRestitution(0.08)
          .setCollisionGroups(groups(G.DEBRIS, G.ALL)),
        body,
      );
      ctx.physics.tag(col, { kind: 'misc', material: 'metal' });
      const interp = new BodyInterpolator();
      interp.reset(body);
      this.list.push({ body, interp, color: color.clone(), char, age: 0 });
    } catch (err) {
      reportError('[rails] loose container', err);
    }
  }

  postStep(dt: number): void {
    for (const b of this.list) {
      b.age += dt;
      if (!b.body.isSleeping()) b.interp.capture(b.body);
    }
  }

  /** Draw them all (container mesh origin = the bottom centre); far old ones go. */
  render(r: WagonRenderer, alpha: number): void {
    const cam = this.ctx.engine.camera.position;
    const half = WAGONS.container.h / 2;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const b = this.list[i];
      if (b.body.isSleeping()) {
        b.body.translation(_scratch.position);
        b.body.rotation(_scratch.quaternion);
      } else b.interp.apply(_scratch, alpha);
      const p = _scratch.position;
      if (b.age > 180 && p.distanceToSquared(cam) > 250 * 250) {
        this.remove(i);
        continue;
      }
      if (p.y < -2000) {
        this.remove(i);
        continue;
      }
      _q.copy(_scratch.quaternion);
      _up.set(0, half, 0).applyQuaternion(_q);
      _pos.copy(p).sub(_up);
      r.container(_pos, _q, b.color, b.char);
    }
  }

  private remove(i: number): void {
    const b = this.list[i];
    this.list.splice(i, 1);
    try {
      this.ctx.physics.removeBody(b.body);
    } catch {
      /* gone with the world */
    }
  }

  clear(): void {
    for (let i = this.list.length - 1; i >= 0; i--) this.remove(i);
  }

  dispose(): void {
    this.clear();
    this.off?.();
    this.off = null;
  }
}
