import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { PlayerVehicle } from '../../vehicle/PlayerVehicle';
import { emitDustRing } from '../heavy/fxkit';
import { crunch } from '../heavy/sfx';
import { FLAT } from './config';
import { pfoomp, squeak } from './sound';

const _p = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };

/**
 * T6-N10 · The pancaked player car: drawn at 16 % height (and a bit wider) with a sprung wobble on hits, its chassis
 * boxes 30 % tall from the same floor (PlayerVehicle.setFlat, the T6 hook: it slides under trailers and barriers),
 * top speed × 0.85 and springs at 35 % rest length (it rides on its belly, the body drawn back up to the road),
 * a squeaky-toy horn. Three horn taps within 1.2 s, or R, pump it back up: a 0.35 s PFOOMP to full size, a dust ring
 * and a hop. A new car (spawn / Become another model) starts round.
 */
export class Pancake {
  on = false;
  private obj: THREE.Object3D | null = null;
  /** Wobble spring (scale offset) and the pop timer (−1 = none). */
  private w = 0;
  private wv = 0;
  private pop = -1;
  private taps: number[] = [];
  private t = 0;

  constructor(private ctx: GameContext) {
    ctx.events.on('horn', ({ on }) => {
      if (!on || !this.on || ctx.game.mode !== 'car') return;
      squeak(ctx);
      this.kick(0.35);
      const now = this.t;
      this.taps.push(now);
      while (this.taps.length && now - this.taps[0] > FLAT.pancake.tapWindow) this.taps.shift();
      if (this.taps.length >= FLAT.pancake.taps) this.pump(true);
    });
    ctx.events.on('carReset', () => {
      if (this.on) this.pump(false);
    });
    ctx.events.on('impact', ({ position, strength }) => {
      if (!this.on) return;
      const v = ctx.vehicle;
      if (!v.active || v.state.position.distanceToSquared(position) > 25) return;
      this.kick(Math.min(1, 0.2 + strength * 0.8));
    });
  }

  private get car(): PlayerVehicle | null {
    const v = this.ctx.vehicle as unknown as PlayerVehicle;
    return v.active && v.object ? v : null;
  }

  kick(k: number): void {
    this.wv -= k * 6;
  }

  squash(): boolean {
    const car = this.car;
    if (!car || this.on) return false;
    this.on = true;
    this.obj = car.object;
    this.pop = -1;
    this.taps.length = 0;
    car.setFlat?.(FLAT.pancake.colK, FLAT.pancake.speedK, FLAT.pancake.restK);
    this.kick(1);
    const p = car.state.position;
    crunch(this.ctx, p, 1);
    try {
      this.ctx.fx.glassShards(_p.copy(p).setY(p.y + 0.6), 24);
      this.ctx.events.emit('glassBreak', { position: p, shattered: true });
    } catch {
      /* fx */
    }
    emitDustRing(this.ctx, p, 3, 10, 4, 0.75, 1.8);
    this.ctx.events.emit('toast', { text: '🥞 PANCAKED · you fit under trailers now · H ×3 (or R) = pump back up', ms: 3200 });
    return true;
  }

  /** Back to full size (hop = a little jump with the pop). */
  pump(hop: boolean): void {
    const car = this.car;
    if (!this.on) return;
    this.on = false;
    this.taps.length = 0;
    if (!car) return;
    car.setFlat?.(1);
    this.pop = 0;
    pfoomp(this.ctx);
    const p = car.state.position;
    emitDustRing(this.ctx, p, 4, 16, 6, 0.8, 2);
    const b = car.chassis;
    if (hop && b) {
      _imp.x = 0;
      _imp.y = b.mass() * 4.5;
      _imp.z = 0;
      b.applyImpulse(_imp, true);
    }
    this.ctx.events.emit('toast', { text: '💨 PFOOMP!', ms: 1200 });
  }

  /** Every frame (real dt) after the vehicle drew itself. */
  update(dt: number): void {
    this.t += dt;
    const car = this.car;
    const o = car?.object ?? null;
    if (this.obj && o !== this.obj) {
      // a new car: round again (its colliders are new)
      this.on = false;
      this.pop = -1;
      this.obj = null;
      return;
    }
    if (!car || !o || (!this.on && this.pop < 0)) return;
    const P = FLAT.pancake;
    // the wobble spring
    this.wv += (-P.springK * this.w - P.springD * this.wv) * dt;
    this.w += this.wv * dt;
    const sz = car.sizeScale ?? 1;
    let ys: number, xs: number;
    if (this.on) {
      ys = P.scaleY * (1 + this.w);
      xs = 1.12 - this.w * 0.3;
    } else {
      // the pop: 0.35 s up past full size, then settle
      this.pop += dt;
      const k = Math.min(1, this.pop / 0.35);
      const over = Math.sin(Math.min(1, this.pop / 0.6) * Math.PI) * 0.18 * (1 - Math.min(1, this.pop / 0.9));
      ys = P.scaleY + (1 - P.scaleY) * (1 - (1 - k) * (1 - k)) + over;
      xs = 1.12 - 0.12 * k - over * 0.5;
      if (this.pop > 0.9) {
        this.pop = -1;
        ys = 1;
        xs = 1;
        this.obj = null;
      }
    }
    o.scale.set(sz * xs, sz * Math.max(0.05, ys), sz * xs);
  }
}
