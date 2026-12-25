import * as THREE from 'three';
import { CONFIG } from '../config';
import type { CarVisual, GameContext, TrailHandle } from '../game/contracts';
import type { FuelTrail } from './FuelTrail';
import { sfxWhoomph } from './sfx';
import type { Spawn } from '../fx/ParticlePool';
import { CELL, RAMP } from '../fx/textures';

/**
 * The slow deaths of the player car (T6 · V05 Damage 2.0). Owner: src/vehicle.
 *  - Engine: the front zone past `engineSmoke` dp (or 60 % of the car's hp in total) smokes from the hood and loses
 *    power; past `engineFire` (or the whole hp, or enough fire damage) the bay catches fire (one fx trail slot, fire +
 *    smoke) and the car cooks off `cookOff` s later (the normal explode) unless water reaches it (D01 'flood': the V02
 *    water cannon, `wreck extinguish`). A countdown toast and a growing fire announce it.
 *  - Fuel leak: rear / side damage or a blast ruptures the tank: drips under the tank and a FuelTrail chain dropped
 *    on the road for `leakTime` s. Turbo flames light it at the exhaust; the flame front reaching the tank blows the car.
 * Positions are recomputed from the car every frame (floating-origin safe).
 */

export interface WreckageHost {
  readonly ctx: GameContext;
  readonly visual: CarVisual | null;
  readonly object: THREE.Object3D | null;
  readonly exploded: boolean;
  readonly zoneScale: number;
  /** Blow the car up (cook-off / the fuel fire reached the tank). */
  cookOff(cause: 'engine' | 'fuel'): void;
  /** LOCAL world tank point into `out` (false = no car). */
  tankPoint(out: THREE.Vector3): boolean;
  /** Ground height under the tank (the rear wheels' contacts), NaN while airborne. */
  tankGround(): number;
}

/** The fx particle kit (src/fx `Fx`, T8's): duck-typed, optional (shared GPU pools). */
interface FxKitLike {
  s?: Spawn;
  main?: { emit(s: Spawn, now: number): void };
  time?: number;
  gravity?: number;
}

const ZERO = { x: 0, y: 0, z: 0 };
const _p = new THREE.Vector3();
const _g = new THREE.Vector3();

export class Wreckage {
  /** 0 fine · 1 smoking · 2 burning. */
  engine: 0 | 1 | 2 = 0;
  /** Seconds the engine has been burning. */
  fireT = 0;
  /** Seconds of leak left. */
  leakT = 0;
  /** Fire / lava damage points taken (heats the bay). */
  heat = 0;
  private trail: TrailHandle | null = null;
  private chain = 0;
  private dripT = 0;
  private turboT = 0;
  private warned = 0;
  /** Engine bay (car space) of the current car. */
  private bay = new THREE.Vector3();

  constructor(private host: WreckageHost, private fuel: FuelTrail) {}

  /** Drive force multiplier (a smoking engine is down on power, a burning one misfires). */
  get powerK(): number {
    const D = CONFIG.vehicle.damage2;
    if (this.engine === 2) return D.firePower * (0.75 + 0.25 * Math.sin(this.fireT * 23) * Math.sin(this.fireT * 7.3));
    return this.engine === 1 ? D.smokePower : 1;
  }

  get leaking(): boolean {
    return this.leakT > 0;
  }

  /** Re-evaluate the engine after damage (front zone dp, total dp). */
  updateEngine(front: number, total: number): void {
    if (this.host.exploded) return;
    const D = CONFIG.vehicle.damage2;
    const k = Math.max(0.1, this.host.zoneScale);
    const lvl = front >= D.engineFire * k || total >= D.hp * k || this.heat >= D.heatFire * k ? 2 : front >= D.engineSmoke * k || total >= D.hp * 0.6 * k ? 1 : 0;
    if (lvl > this.engine) this.setEngine(lvl);
  }

  /** Force the engine state (commands). */
  setEngine(lvl: 0 | 1 | 2): void {
    const visual = this.host.visual;
    const { ctx } = this.host;
    if (!visual || this.host.exploded) return;
    if (lvl === 0) {
      this.stopTrail();
      this.engine = 0;
      this.fireT = 0;
      return;
    }
    const d = visual.dims;
    this.bay.set(0, d.colliderOffset.y + d.halfExtents.y * 0.75, d.colliderOffset.z + d.halfExtents.z * 0.62);
    if (!this.trail) this.trail = ctx.fx.attachTrail?.(visual.root, this.bay.clone(), { fire: 0, smoke: 0.55, size: 0.5 }) ?? null;
    if (lvl === 1) {
      this.trail?.setIntensity(0, 0.55, 0.5);
      if (this.engine < 1) ctx.events.emit('toast', { text: '💨 Engine smoking', ms: 1600 });
    } else {
      this.trail?.setIntensity(0.7, 1, 0.75);
      if (this.engine < 2) {
        this.fireT = 0;
        this.warned = 0;
        sfxWhoomph(ctx, 0.7);
        ctx.events.emit('toast', { text: `🔥 ENGINE FIRE: it cooks off in ${Math.round(CONFIG.vehicle.damage2.cookOff)} s (water puts it out)`, ms: 2600 });
        ctx.events.emit('vibrate', { pattern: [40, 30, 40] });
      }
    }
    this.engine = lvl;
  }

  /** Water reached the bay: the fire dies to smoke (true = there was a fire). */
  extinguish(): boolean {
    if (this.engine !== 2) return false;
    this.engine = 1;
    this.fireT = 0;
    this.heat = 0;
    this.trail?.setIntensity(0, 0.9, 0.7);
    const v = this.host.object;
    if (v) {
      _p.copy(this.bay).applyMatrix4(v.matrixWorld);
      this.host.ctx.fx.steam?.(_p, 1.2);
    }
    this.host.ctx.events.emit('toast', { text: '💧 Engine fire out', ms: 1400 });
    return true;
  }

  /** Rupture the tank: leak for `leakTime` s (again = refill the timer). `forced` = asked for (`wreck leak`): also with `fuel leaks off`. */
  startLeak(forced = false): void {
    if (this.host.exploded) return;
    if (!forced && !this.fuel.leaks) return; // FR-0032
    const fresh = this.leakT <= 0;
    this.leakT = CONFIG.vehicle.damage2.leakTime;
    if (!fresh && this.chain) return;
    this.chain = this.fuel.begin(
      () => this.host.cookOff('fuel'),
      () => (this.host.tankPoint(_g) ? _g : null),
    );
    const v = this.host.object;
    this.host.ctx.events.emit('vehicle.leak', { position: v ? v.position : _p });
    this.host.ctx.events.emit('toast', { text: '⛽ Fuel leak: one spark lights the trail', ms: 1800 });
  }

  stopLeak(): void {
    this.leakT = 0;
    if (this.chain) this.fuel.end(this.chain);
    this.chain = 0;
  }

  /** Light the far end of the car's own trail (the fuse). */
  igniteTrail(): boolean {
    return this.chain ? this.fuel.igniteFar(this.chain) : false;
  }

  /** Fixed step: cook-off timer, leak timer. */
  step(dt: number): void {
    if (this.host.exploded) return;
    if (this.engine === 2) {
      this.fireT += dt;
      const C = CONFIG.vehicle.damage2.cookOff;
      // the fire grows toward the cook-off; a last warning a beat before
      const k = Math.min(1, this.fireT / Math.max(0.5, C));
      this.trail?.setIntensity(0.7 + 0.6 * k, 1, 0.75 + 0.6 * k);
      if (this.warned === 0 && this.fireT > C - 2) {
        this.warned = 1;
        this.host.ctx.events.emit('toast', { text: '🔥 2 s…', ms: 900 });
      }
      if (this.fireT >= C) {
        this.engine = 1; // explode() takes over the fire
        this.host.cookOff('engine');
        return;
      }
    }
    if (this.leakT > 0) {
      this.leakT -= dt;
      if (this.leakT <= 0) this.stopLeak();
    }
  }

  /** Per frame: drop the trail under the tank, drips, turbo flames at the exhausts light it. */
  frame(dt: number, turbo: boolean): void {
    if (this.leakT <= 0 || this.host.exploded || !this.chain) return;
    if (!this.host.tankPoint(_g)) return;
    const gy = this.host.tankGround();
    if (Number.isFinite(gy)) this.fuel.drop(this.chain, _g.x, gy, _g.z);
    else this.fuel.lift(this.chain); // FR-0032: airborne = no segment across the jump
    // drips
    this.dripT -= dt;
    if (this.dripT <= 0) {
      this.dripT = 0.09;
      this.drip(_g, Number.isFinite(gy) ? gy : _g.y - 0.5);
    }
    // turbo flames light the line at the exhausts
    this.turboT -= dt;
    if (turbo && this.turboT <= 0) {
      this.turboT = 0.15;
      const v = this.host.visual;
      const obj = this.host.object;
      if (v && obj && v.exhaustPoints?.length) {
        for (const e of v.exhaustPoints) {
          _p.copy(e).applyMatrix4(obj.matrixWorld);
          if (this.fuel.igniteNear(_p, CONFIG.vehicle.fuel.exhaustR)) break;
        }
      }
    }
  }

  private drip(at: THREE.Vector3, floor: number): void {
    const k = this.host.ctx.fx as unknown as FxKitLike;
    if (!k || !k.s || !k.main || typeof k.time !== 'number') return;
    const s = k.s;
    s.reset().pos(at);
    s.vx = (Math.random() - 0.5) * 0.3;
    s.vy = -0.5;
    s.vz = (Math.random() - 0.5) * 0.3;
    s.air(0.05, ZERO, k.gravity ?? -9.81);
    s.floor = floor + 0.02;
    s.life = 0.5 + Math.random() * 0.3;
    s.size0 = 0.035;
    s.size1 = 0.05;
    s.cell = CELL.CHIP;
    s.ramp = RAMP.SOLID;
    s.tint(0.05, 0.045, 0.06, 0.9);
    k.main.emit(s, k.time);
  }

  /** The car exploded: the trail handle stops (explode() lights its own fire), the leak ends. */
  onExplode(): void {
    this.stopTrail();
    this.stopLeak();
    this.engine = 0;
    this.fireT = 0;
  }

  reset(): void {
    this.stopTrail();
    this.stopLeak();
    this.engine = 0;
    this.fireT = 0;
    this.heat = 0;
    this.warned = 0;
  }

  private stopTrail(): void {
    this.trail?.stop();
    this.trail = null;
  }
}
