import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { F_PART } from '../fleet/render/FleetRenderer';
import type { GenVisual } from '../fleet/GenVisual';
import { PART, type SpecialHook } from '../fleet/types';
import { emitDustRing, emitPuff } from './fxkit';
import { MINER } from './geo';
import { rumble } from './sfx';

const X = new THREE.Vector3(1, 0, 0);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _h = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _imp = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const STONE = [0x8e8a82, 0x7d786f, 0x9c978c, 0x6f6a62, 0xa8a196, 0x8e8576];
const BED = 1 << PART.box;
const LOAD = 1 << PART.trunk;

/**
 * V04 · Ferro Colossus DUMP (V / pad SPECIAL2 / phone button, the fleet's special hook for the driven def): the bed
 * (+ its rock load) is hidden on the truck and drawn as a show-only slot of the same def, raised 55° about its rear
 * hinge in 3 s; past 22° the load slides out: 70 boulders (D01 stone debris up to 2 m, heavy) pour off the lip for
 * 1.6 s while D01 'crush' hammers whatever stands behind the truck (cars, props, a building's ground floor), then a
 * drivable rock heap, a dust cloud, a rumble; the bed comes down empty. R reloads it.
 */
export class MinerBed implements SpecialHook {
  label: [string, string] = ['DUMP', ''];
  icon: [string, string] = ['🪨', '✧'];
  private slot = -1;
  private visual: GenVisual | null = null;
  private angle = 0;
  private phase: 'idle' | 'up' | 'hold' | 'down' = 'idle';
  private holdT = 0;
  private loaded = true;
  private released = 0;
  private relT = 0;
  private hitT = 0;
  private piled = false;
  private off: () => void;
  private hinge = new THREE.Vector3(0, MINER.bedY, MINER.bedZ0 + 0.3);

  constructor(private ctx: GameContext) {
    this.off = ctx.events.on('carReset', () => this.reload());
  }

  onSpecial(): void {
    if (this.phase !== 'idle') return;
    this.phase = 'up';
    this.relT = 0;
    this.hitT = 0;
    this.ctx.events.emit('toast', { text: this.loaded ? '🪨 Dumping 70 boulders behind you' : '🪨 Tipping (empty: R reloads)', ms: 1600 });
  }

  private ensure(): boolean {
    const vis = this.ctx.vehicle.visual as unknown as GenVisual | null;
    if (!vis || !(vis as { batch?: unknown }).batch) return false;
    if (vis === this.visual && this.slot >= 0) return true;
    this.release();
    this.visual = vis;
    const bt = vis.batch;
    _c.setRGB(bt.col[vis.slot * 3], bt.col[vis.slot * 3 + 1], bt.col[vis.slot * 3 + 2]);
    this.slot = bt.add(_m.identity(), _c, 0.5);
    bt.flags[this.slot] |= F_PART;
    bt.setHide(this.slot, -(this.loaded ? BED | LOAD : BED));
    vis.setExtraHide(BED | LOAD);
    return true;
  }

  update(dt: number): void {
    if (this.phase === 'idle' && this.slot < 0 && this.loaded) return; // untouched: the truck draws its own bed
    if (!this.ensure()) return;
    const max = (55 * Math.PI) / 180;
    if (this.phase === 'up') {
      this.angle = Math.min(max, this.angle + (max / 3) * dt);
      if (this.angle >= max) (this.phase = 'hold'), (this.holdT = 2);
    } else if (this.phase === 'hold') {
      this.holdT -= dt;
      if (this.holdT <= 0 && (!this.loaded || this.holdT < -2)) this.phase = 'down';
    } else if (this.phase === 'down') {
      this.angle = Math.max(0, this.angle - (max / 3) * dt);
      if (this.angle <= 0) this.phase = 'idle';
    }
    const o = this.ctx.vehicle.object;
    const vis = this.visual!;
    if (!o) return;
    const s = vis.scale;
    _m.compose(o.position, o.quaternion, _s.set(s, s, s));
    _q.setFromAxisAngle(X, -this.angle);
    _m2.compose(this.hinge, _q, _s.set(1, 1, 1));
    _m.multiply(_m2).multiply(_m2.makeTranslation(-this.hinge.x, -this.hinge.y, -this.hinge.z));
    vis.batch.set(this.slot, _m);
    vis.batch.st[this.slot * 4] = vis.batch.st[vis.slot * 4]; // char follows the truck
    if (this.loaded && this.angle > 0.38) this.pour(dt, _m);
  }

  /** 70 boulders off the lip over 1.6 s, D01 crush behind the truck while they fall. */
  private pour(dt: number, bedM: THREE.Matrix4): void {
    const ctx = this.ctx;
    const dmg = ctx.damage;
    if (!dmg) return;
    this.relT += dt;
    const want = Math.min(70, Math.floor(this.relT * 44));
    const vel = ctx.vehicle.state.velocity;
    // down the bed toward the lip (model −Z), in the world
    _d.set(0, 0, -1).transformDirection(bedM);
    while (this.released < want) {
      const i = this.released++;
      _p.set((Math.random() - 0.5) * 7, MINER.bedY + 0.6 + Math.random() * 2.2, MINER.bedZ0 + 0.8 + Math.random() * 4).applyMatrix4(bedM);
      _v.copy(vel).addScaledVector(_d, 3 + Math.random() * 4);
      _v.x += (Math.random() - 0.5) * 2;
      _v.z += (Math.random() - 0.5) * 2;
      const e = 0.35 + Math.random() * 0.65;
      _h.set(e, e * (0.6 + Math.random() * 0.5), e * (0.7 + Math.random() * 0.5));
      dmg.debris.spawn({ position: _p, half: _h, shape: i % 5 === 0 ? 'wedge' : 'box', look: 'stone', color: STONE[i % STONE.length], velocity: _v, life: 60, mass: 2600 * e * e * e * 8 });
    }
    // the avalanche lands behind the truck: crush what is there (4 Hz)
    this.hitT -= dt;
    if (this.hitT <= 0) {
      this.hitT = 0.25;
      const ob = ctx.vehicle.object;
      if (ob) {
        _p.set(0, 1.2, MINER.bedZ0 - 3.5).applyQuaternion(ob.quaternion).add(ob.position);
        dmg.apply({ position: _p, radius: 6, impulse: 7, kind: 'crush', source: 'heavy.dump', sourceRef: ctx.vehicle });
        emitPuff(ctx, _p, _d, 2, 0.7, 3.4);
      }
    }
    if (this.released >= 70) {
      this.loaded = false;
      if (this.visual && this.slot >= 0) this.visual.batch.setHide(this.slot, -BED);
      ctx.cameraRig.shake(0.35, 0.8);
      this.heap();
    }
  }

  private heap(): void {
    if (this.piled) return;
    this.piled = true;
    const o = this.ctx.vehicle.object;
    const dmg = this.ctx.damage;
    if (!o || !dmg) return;
    _p.set(0, 0, MINER.bedZ0 - 4.5).applyQuaternion(o.quaternion).add(o.position);
    let gy = _p.y - 100;
    try {
      gy = this.ctx.world.groundHeightAt(_p.x, _p.z);
    } catch {
      /* world */
    }
    if (o.position.y - gy > 4) return; // off a bridge: the boulders fall on their own
    _p.y = gy;
    const f = _v.set(0, 0, 1).applyQuaternion(o.quaternion);
    dmg.rubble.addPile({ center: _p, halfX: 4.2, halfZ: 4.6, height: 2.4, yaw: Math.atan2(f.x, f.z), look: 'stone', smoke: 0.6 });
    emitDustRing(this.ctx, _p, 6, 24, 7, 0.68, 3);
    rumble(this.ctx, _p, 0.8);
  }

  reload(): void {
    this.loaded = true;
    this.released = 0;
    this.relT = 0;
    this.phase = 'idle';
    this.angle = 0;
    this.piled = false;
    this.release();
  }

  private release(): void {
    if (this.visual && this.slot >= 0) {
      this.visual.batch.remove(this.slot);
      this.visual.setExtraHide(this.loaded ? 0 : LOAD);
    }
    this.slot = -1;
    this.visual = null;
  }

  dispose(): void {
    this.off();
    this.release();
  }
}

/**
 * V04 · Rook Behemoth JUMP (V / pad SPECIAL2 / phone button): the hydraulic legs fire, 80 t leave the ground at
 * 13 m/s (plus a push forward), a nose-up kick — and the landing is the quake (HeavySystem). 3 s recharge.
 */
export class BehemothJump implements SpecialHook {
  label: [string, string] = ['JUMP', ''];
  icon: [string, string] = ['⤒', '✧'];
  private readyAt = 0;
  private t = 0;

  constructor(private ctx: GameContext) {}

  onSpecial(): void {
    const ctx = this.ctx;
    const b = ctx.vehicle.chassis;
    if (!b || ctx.vehicle.state.exploded || this.t < this.readyAt) return;
    if (ctx.vehicle.state.airborne) return;
    this.readyAt = this.t + 3;
    const m = b.mass();
    const lv = b.linvel(_rv);
    const f = _v.copy(ctx.vehicle.state.forward);
    f.y = 0;
    if (f.lengthSq() > 1e-6) f.normalize();
    const fwd = Math.max(0, 6 - Math.max(0, lv.x * f.x + lv.z * f.z) * 0.2);
    _imp.x = f.x * fwd * m;
    _imp.y = 13 * m;
    _imp.z = f.z * fwd * m;
    b.applyImpulse(_imp, true);
    // a little nose-up pitch about its left axis
    _p.set(1, 0, 0).applyQuaternion(ctx.vehicle.state.quaternion);
    const k = -0.25 * m * 30;
    _imp.x = _p.x * k;
    _imp.y = _p.y * k;
    _imp.z = _p.z * k;
    b.applyTorqueImpulse(_imp, true);
    emitDustRing(ctx, ctx.vehicle.state.position, 10, 26, 10, 0.7, 2.6);
    rumble(ctx, ctx.vehicle.state.position, 0.6);
    ctx.cameraRig.shake(0.3, 0.4);
  }

  update(dt: number): void {
    this.t += dt;
  }
}
