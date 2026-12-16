import * as THREE from 'three';
import { RAPIER, G, groups, BodyInterpolator } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { GenVisual } from '../fleet/GenVisual';
import type { DefBatch } from '../fleet/render/FleetRenderer';
import { PART } from '../fleet/types';
import { DRUM, RIGID, TIPBED } from './geo';

/**
 * V03-c · The moving parts of the driven rigid trucks, drawn as their own fleet batch instance (same material, same
 * paint) over the truck whose own copy of the part is hidden (GenVisual.setExtraHide):
 *  - TipperRig: V raises the bed 60° about its rear hinge in 2 s, 60 stone chunks (D01 debris) slide out of the tail,
 *    a drivable rubble heap is left behind (unless it all went off a bridge), then the bed comes down.
 *  - MixerRig: the striped drum turns (faster while pouring); V pours concrete from the chute (D01 chunks + a heap);
 *    on a roll-over the drum tears off and rolls away as a 3 t cylinder body.
 * Both read the truck's interpolated root (ctx.vehicle.object); nothing here caches world positions across frames
 * except the loose drum body (moved by core on originShift, BodyInterpolator registered).
 */

export interface RigidPart {
  fn(): string;
  update(dt: number, alpha: number): void;
  fixedUpdate?(dt: number): void;
  postStep?(): void;
  reload(): void;
  dispose(): void;
  readonly label: [string, string];
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _h = new THREE.Vector3();
const _c = new THREE.Color();
const X = new THREE.Vector3(1, 0, 0);
/** A Rapier cylinder stands on Y; the drum lies along Z. */
const LAY = new THREE.Quaternion().setFromAxisAngle(X, Math.PI / 2);
const UNLAY = new THREE.Quaternion().setFromAxisAngle(X, -Math.PI / 2);
const STONE = [0x8e8a82, 0x7d786f, 0x9c978c, 0x6f6a62, 0xa8a196];

function partSlot(ctx: GameContext, defId: string, visual: GenVisual): { batch: DefBatch; slot: number } | null {
  const fleet = ctx.fleet as unknown as FleetSystem | undefined;
  if (!fleet) return null;
  const batch = fleet.batch(defId) as DefBatch;
  const o = visual.slot * 3;
  _c.setRGB(visual.batch.col[o], visual.batch.col[o + 1], visual.batch.col[o + 2]);
  const slot = batch.add(_m.identity(), _c, 0.5);
  return { batch, slot };
}

/** The truck's interpolated root matrix × scale. */
function rootMatrix(ctx: GameContext, out: THREE.Matrix4, s: number): boolean {
  const o = ctx.vehicle.object;
  if (!o) return false;
  out.compose(o.position, o.quaternion, _s.set(s, s, s));
  return true;
}

// ─────────────────────────────── tipper ───────────────────────────────
export class TipperRig implements RigidPart {
  readonly label: [string, string] = ['DUMP', ''];
  private part: { batch: DefBatch; slot: number } | null;
  private angle = 0;
  private phase: 'idle' | 'up' | 'hold' | 'down' = 'idle';
  private holdT = 0;
  private loaded = true;
  private released = 0;
  private relT = 0;
  private piled = false;

  constructor(
    private ctx: GameContext,
    private visual: GenVisual,
  ) {
    this.part = partSlot(ctx, 'tipbed', visual);
    visual.setExtraHide(1 << PART.box);
  }

  fn(): string {
    if (this.phase !== 'idle') return 'Dumping…';
    this.phase = 'up';
    this.relT = 0;
    this.piled = false;
    return this.loaded ? 'Tipping: 60 t of rubble coming out' : 'Tipping (the bed is empty: R reloads)';
  }

  update(dt: number): void {
    const p = this.part;
    if (!p) return;
    const s = this.visual.scale;
    // bed angle: up 60° in 2 s, hold 1.5 s, down in 2.5 s (smooth ends)
    const max = (60 * Math.PI) / 180;
    if (this.phase === 'up') {
      this.angle = Math.min(max, this.angle + (max / 2) * dt);
      if (this.angle >= max) (this.phase = 'hold'), (this.holdT = 1.5);
    } else if (this.phase === 'hold') {
      this.holdT -= dt;
      if (this.holdT <= 0 && this.released >= 60) this.phase = 'down';
      else if (this.holdT <= -2) this.phase = 'down';
    } else if (this.phase === 'down') {
      this.angle = Math.max(0, this.angle - (max / 2.5) * dt);
      if (this.angle <= 0) this.phase = 'idle';
    }
    if (!rootMatrix(this.ctx, _m, s)) return;
    // bed = root × T(hinge) × Rx(−angle): the front rises about the rear hinge
    _q.setFromAxisAngle(X, -this.angle);
    _m2.compose(_p.set(0, TIPBED.hingeY, TIPBED.hingeZ), _q, _s.set(1, 1, 1));
    _m.multiply(_m2);
    p.batch.set(p.slot, _m);
    // the load slides out once the bed passes ~22°
    if (this.loaded && this.angle > 0.38) this.pour(dt, s);
  }

  /** 60 stone chunks out of the tail over ~1.2 s, then a heap where they land. */
  private pour(dt: number, s: number): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    this.relT += dt;
    const want = Math.min(60, Math.floor(this.relT * 50));
    const vel = this.ctx.vehicle.state.velocity;
    // the bed's slope direction (toward the hinge and down) in world
    _d.set(0, 0, -1).transformDirection(_m);
    while (this.released < want) {
      const i = this.released++;
      // inside the bed near the tail (hinge frame): x across, y above the floor, z ahead of the hinge
      _p.set((Math.random() - 0.5) * 2.0, 0.25 + Math.random() * 1.1, 0.4 + Math.random() * 2.2).applyMatrix4(_m);
      _v.copy(vel).addScaledVector(_d, 2.5 + Math.random() * 3.5);
      _v.x += (Math.random() - 0.5) * 1.6;
      _v.z += (Math.random() - 0.5) * 1.6;
      _v.y -= Math.random() * 1.5;
      const e = (0.22 + Math.random() * 0.38) * s;
      _h.set(e, e * (0.6 + Math.random() * 0.6), e * (0.7 + Math.random() * 0.6));
      dmg.debris.spawn({ position: _p, half: _h, shape: i % 7 === 0 ? 'wedge' : 'box', look: 'stone', color: STONE[i % STONE.length], velocity: _v, life: 45, mass: 300 * e * e * e * 8 });
    }
    if (this.released >= 60) {
      this.loaded = false;
      this.part?.batch.setHide(this.part.slot, 1 << PART.box);
      this.ctx.events.emit('trucks.spill', { kind: 'rubble', count: 60 });
      this.ctx.cameraRig.shake(0.2, 0.6);
      this.heap(s);
    }
  }

  /** A drivable rubble heap behind the tail, if the ground is right there (not off a bridge). */
  private heap(s: number): void {
    if (this.piled) return;
    this.piled = true;
    const o = this.ctx.vehicle.object;
    const dmg = this.ctx.damage;
    if (!o || !dmg) return;
    _p.set(0, 0, (-RIGID.L / 2 - 2.2) * s).applyQuaternion(o.quaternion).add(o.position);
    let gy = _p.y - 100;
    try {
      gy = this.ctx.world.groundHeightNear?.(_p.x, _p.y, _p.z) ?? this.ctx.world.groundHeightAt(_p.x, _p.z);
    } catch {
      /* world not ready */
    }
    if (o.position.y - gy > 3) return; // off a bridge: the chunks fall on their own
    const f = _v.set(0, 0, 1).applyQuaternion(o.quaternion);
    dmg.rubble.addPile({ center: _p.set(_p.x, gy, _p.z), halfX: 1.7 * s, halfZ: 2.3 * s, height: 1.1 * s, yaw: Math.atan2(f.x, f.z), look: 'stone', smoke: 0.4 });
  }

  reload(): void {
    this.loaded = true;
    this.released = 0;
    this.phase = 'idle';
    this.angle = 0;
    this.piled = false;
    if (this.part) this.part.batch.setHide(this.part.slot, 0);
  }

  dispose(): void {
    if (this.part) this.part.batch.remove(this.part.slot);
    this.part = null;
    this.visual.setExtraHide(0);
  }
}

// ─────────────────────────────── mixer ───────────────────────────────
export class MixerRig implements RigidPart {
  readonly label: [string, string] = ['POUR', ''];
  private part: { batch: DefBatch; slot: number } | null;
  private spin = 0;
  private pourT = 0;
  private poured = 0;
  private body: RAPIER.RigidBody | null = null;
  private interp = new BodyInterpolator();
  private looseT = 0;
  private o = new THREE.Object3D();

  constructor(
    private ctx: GameContext,
    private visual: GenVisual,
  ) {
    this.part = partSlot(ctx, 'mixerdrum', visual);
    visual.setExtraHide(1 << PART.box);
  }

  fn(): string {
    if (this.body) return 'The drum is gone (R brings it back)';
    if (this.pourT > 0) return 'Pouring…';
    this.pourT = 2.6;
    this.poured = 0;
    return 'Pouring concrete';
  }

  /** Drum centre pose on the truck (root × T(drum) × Rx(pitch) × Rz(spin)). */
  private drumMatrix(out: THREE.Matrix4, s: number): boolean {
    if (!rootMatrix(this.ctx, out, s)) return false;
    _q.setFromAxisAngle(X, DRUM.pitch);
    _m2.compose(_p.set(0, DRUM.y, DRUM.z), _q, _s.set(1, 1, 1));
    out.multiply(_m2);
    _m2.makeRotationZ(this.spin);
    out.multiply(_m2);
    return true;
  }

  fixedUpdate(): void {
    // roll-over: the drum tears off its pedestals
    const st = this.ctx.vehicle.state;
    if (this.body || st.exploded || !this.ctx.vehicle.object) return;
    _v.set(0, 1, 0).applyQuaternion(st.quaternion);
    if (_v.y < 0.25) this.detach();
  }

  postStep(): void {
    if (this.body) this.interp.capture(this.body);
  }

  private detach(): void {
    const p = this.part;
    if (!p || !this.drumMatrix(_m, this.visual.scale)) return;
    const s = this.visual.scale;
    _m.decompose(_p, _q, _s);
    // a Rapier cylinder stands on Y: lay it along the drum's Z
    const qb = _q.clone().multiply(LAY);
    const vel = this.ctx.vehicle.state.velocity;
    const w = this.ctx.physics.world;
    const body = w.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(_p.x, _p.y, _p.z)
        .setRotation({ x: qb.x, y: qb.y, z: qb.z, w: qb.w })
        .setLinvel(vel.x, vel.y + 2, vel.z)
        .setCcdEnabled(true)
        .setAngularDamping(0.1),
    );
    const col = w.createCollider(RAPIER.ColliderDesc.cylinder(DRUM.halfLen * 0.92 * s, DRUM.r * s).setMass(3000 * s * s * s).setFriction(0.8).setRestitution(0.15).setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.DEBRIS | G.PLAYER)), body);
    this.ctx.physics.tag(col, { kind: 'debris', material: 'metal' });
    _v.set(0, 1, 0).applyQuaternion(qb).multiplyScalar(this.spinRate());
    body.setAngvel({ x: _v.x, y: _v.y, z: _v.z }, true);
    this.body = body;
    this.looseT = 45;
    this.interp.reset(body);
    this.ctx.events.emit('trucks.spill', { kind: 'drum', count: 1 });
    this.ctx.events.emit('partDetached', { part: 'mixerDrum', position: _p.clone() });
    this.ctx.cameraRig.shake(0.3, 0.5);
  }

  private spinRate(): number {
    return this.pourT > 0 ? 5.5 : 1.3;
  }

  update(dt: number, alpha: number): void {
    const p = this.part;
    if (!p) return;
    const s = this.visual.scale;
    if (this.body) {
      // rolling free: follow the body (cylinder Y = drum Z)
      this.looseT -= dt;
      if (this.looseT <= 0) {
        this.ctx.physics.removeBody(this.body);
        this.body = null;
        p.batch.setHide(p.slot, 0xffff); // every part bit (-1 >>> 1 rounds to 2^31 in the Float32 state: hid nothing)
        return;
      }
      this.interp.apply(this.o, alpha);
      _q.copy(this.o.quaternion).multiply(UNLAY);
      _m.compose(this.o.position, _q, _s.set(s, s, s));
      p.batch.set(p.slot, _m);
      return;
    }
    this.spin = (this.spin + this.spinRate() * dt) % (Math.PI * 2);
    if (!this.drumMatrix(_m, s)) return;
    p.batch.set(p.slot, _m);
    if (this.pourT > 0) this.pour(dt, s);
  }

  /** Wet concrete out of the chute: grey chunks (D01 debris) + a heap behind the truck. */
  private pour(dt: number, s: number): void {
    this.pourT -= dt;
    const dmg = this.ctx.damage;
    const o = this.ctx.vehicle.object;
    if (!dmg || !o) return;
    const want = Math.min(36, Math.floor((2.6 - this.pourT) * 14));
    const vel = this.ctx.vehicle.state.velocity;
    while (this.poured < want) {
      this.poured++;
      _p.set((Math.random() - 0.5) * 0.3, 1.65, -RIGID.L / 2 - 0.75).multiplyScalar(s).applyQuaternion(o.quaternion).add(o.position);
      _v.set(0, -1, -2.5).applyQuaternion(o.quaternion).add(vel);
      _v.x += (Math.random() - 0.5) * 0.8;
      _v.z += (Math.random() - 0.5) * 0.8;
      const e = (0.15 + Math.random() * 0.2) * s;
      dmg.debris.spawn({ position: _p, half: _h.set(e, e * 0.6, e), shape: 'slab', look: 'concrete', color: 0x9d9a93, velocity: _v, life: 40 });
    }
    if (this.pourT <= 0) {
      _p.set(0, 0, (-RIGID.L / 2 - 1.6) * s).applyQuaternion(o.quaternion).add(o.position);
      let gy = _p.y - 100;
      try {
        gy = this.ctx.world.groundHeightAt(_p.x, _p.z);
      } catch {
        /* world */
      }
      if (o.position.y - gy < 3) {
        const f = _v.set(0, 0, 1).applyQuaternion(o.quaternion);
        dmg.rubble.addPile({ center: _p.set(_p.x, gy, _p.z), halfX: 1.2 * s, halfZ: 1.4 * s, height: 0.6 * s, yaw: Math.atan2(f.x, f.z), look: 'concrete', color: 0x9d9a93 });
      }
      this.ctx.events.emit('trucks.spill', { kind: 'concrete', count: this.poured });
    }
  }

  reload(): void {
    if (this.body) this.ctx.physics.removeBody(this.body);
    this.body = null;
    this.pourT = 0;
    if (this.part) this.part.batch.setHide(this.part.slot, 0);
  }

  dispose(): void {
    if (this.body) this.ctx.physics.removeBody(this.body);
    this.body = null;
    if (this.part) this.part.batch.remove(this.part.slot);
    this.part = null;
    this.visual.setExtraHide(0);
  }
}

