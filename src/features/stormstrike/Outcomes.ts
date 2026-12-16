import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { G } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { Spawn } from '../../fx/ParticlePool';
import { CELL, RAMP } from '../../fx/textures';
import { SS } from './config';
import type { StrikeTarget } from './Targeting';

/** Optional APIs of other lanes, duck-typed until they land (TODO(D01), TODO(C01), TODO(D04), TODO(F18), TODO(V0x)). */
interface DamageLike {
  apply(i: { position: THREE.Vector3; radius: number; impulse: number; kind: string; source?: string; damage?: number; target?: unknown; falloff?: 'linear' | 'smooth' | 'none' }): number;
}
interface NpcsExt {
  xray?(center: THREE.Vector3, radius: number, seconds: number): void;
}
interface VehicleExt {
  stall?(seconds: number): void;
}
interface CratersLike {
  add?(o: { position: THREE.Vector3; radius: number; depth?: number; kind?: string }): void;
}
interface WaterFxLike {
  ring?(position: THREE.Vector3, radius: number, color?: THREE.ColorRepresentation): void;
}
/** The fx particle kit (Fx implements it): GPU pools, 0 extra draw calls. */
interface FxKitLike {
  s?: Spawn;
  glow?: { emit(s: Spawn, now: number): void };
  decals?: { emit(s: Spawn, now: number): void };
  time?: number;
}

/** What F05's outcome layer took over (StormStrike.layer → Outcomes.apply skips those parts). */
export const TOOK = { PEOPLE: 1, CAR: 2, TREES: 4, HERO: 8 } as const;

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _g = new THREE.Vector3();

/**
 * Ground-level outcomes of a strike (E03): the player car stalls then blows on a second hit, other cars spark,
 * people are knocked flying (x-ray via C01 when it exists), towers lose their tops, roofs spark and smoke,
 * water flashes a blue ring, open ground gets a scorch + glassy fulgurite. Everything also goes to D01 as
 * `kind: 'electric'` when the damage core exists.
 */
export class Outcomes {
  private t = 0;
  private carHitAt = -1e9;
  carStalls = 0;
  lastText = '';

  constructor(private ctx: GameContext) {}

  tick(dt: number): void {
    this.t += dt;
  }

  resetCar(): void {
    this.carHitAt = -1e9;
  }

  private damage(pos: THREE.Vector3, radius: number, impulse: number, dmg: number): void {
    const D = (this.ctx as unknown as { damage?: DamageLike }).damage;
    if (!D?.apply) return;
    try {
      D.apply({ position: pos, radius, impulse, kind: 'electric', source: 'stormstrike', damage: dmg, falloff: 'smooth' });
    } catch (err) {
      reportError('[stormstrike] damage.apply failed', err);
    }
  }

  private kit(): FxKitLike | null {
    const k = this.ctx.fx as unknown as FxKitLike;
    return k && k.s && typeof k.time === 'number' ? k : null;
  }

  /** Expanding ground/water ring in the fx glow pool (no extra draw call). */
  ring(pos: THREE.Vector3, radius: number, r: number, g: number, b: number, life: number): void {
    const k = this.kit();
    if (!k?.glow || !k.s) return;
    const s = k.s.reset().pos(pos);
    s.y += 0.25;
    s.stretch = -1;
    s.cell = CELL.RING;
    s.ramp = RAMP.SHOCK;
    s.size0 = Math.max(2, radius * 0.06);
    s.size1 = radius * 2;
    s.life = life;
    s.heat = 2;
    s.tint(r, g, b, 1);
    k.glow.emit(s, k.time!);
  }

  /** Glassy fulgurite + scorch decal on the ground. */
  private fulgurite(pos: THREE.Vector3, size: number): void {
    this.ctx.fx.scorch?.(pos, UP, size);
    const k = this.kit();
    if (!k?.decals || !k.s) return;
    for (let i = 0; i < 3; i++) {
      const s = k.s.reset();
      s.x = pos.x + (Math.random() - 0.5) * size * 0.5;
      s.y = pos.y + 0.07;
      s.z = pos.z + (Math.random() - 0.5) * size * 0.5;
      s.vx = 0;
      s.vy = 1;
      s.vz = 0;
      s.stretch = -2;
      s.cell = i === 0 ? CELL.SCORCH : CELL.SHARD;
      s.ramp = RAMP.SCORCH;
      s.size0 = s.size1 = size * (i === 0 ? 0.55 : 0.3 + Math.random() * 0.2);
      s.life = 90;
      s.rot = Math.random() * 6.28;
      s.tint(0.1, 0.24, 0.26, 0.95);
      k.decals.emit(s, k.time!);
    }
  }

  /** Sparks + glow burst at an impact point (every ground strike). */
  private burst(pos: THREE.Vector3, k: number): void {
    const fx = this.ctx.fx;
    fx.sparks(pos, UP, 1.4 * k);
    fx.sparks(_v.copy(pos).add(_w.set((Math.random() - 0.5) * 2, 0.5, (Math.random() - 0.5) * 2)), UP, 1.0 * k);
    fx.smoke(pos, 0.8 * k);
  }

  apply(t: StrikeTarget, superbolt: boolean, took = 0): void {
    const { ctx } = this;
    const k = superbolt ? 1.6 : 1;
    const p = t.position;
    // a tree takes the bolt in its crown: the current runs down the trunk, the ground effects happen at its foot
    const foot = t.sub === 'tree' ? _g.set(p.x, p.y - t.height, p.z) : p;
    if (took & TOOK.HERO) {
      // the hero soaked it up (F05): no ground damage, just the crackle
      this.burst(p, 0.6);
      this.lastText = 'hero absorbed it';
      return;
    }
    // the shock: loose props, debris, people's bodies jump away from the strike
    try {
      ctx.physics.applyRadialImpulse(foot, superbolt ? 14 : 6, superbolt ? 9 : 4.5, G.PROP | G.DEBRIS | G.NPC, 0.9);
    } catch {
      /* physics busy */
    }
    if (superbolt && t.sub !== 'water') {
      ctx.fx.explosionEx?.({ position: p, radius: 6, kind: 'impact', light: false });
      this.ring(foot, 55, 0.75, 0.6, 1, 0.7);
    }
    try {
      switch (t.sub) {
        case 'playercar':
          this.carHit(p, superbolt);
          break;
        case 'car': {
          this.burst(p, k);
          this.damage(p, 4, 6, 120 * k);
          ctx.events.emit('parkedCarHit', { position: p, speed: 14 });
          if (!(took & TOOK.CAR) && Math.random() < 0.25) ctx.fx.explosionEx?.({ position: p, radius: 4.5, kind: 'car', light: true });
          this.lastText = 'car fried';
          break;
        }
        case 'crowd': {
          if (!(took & TOOK.PEOPLE)) (ctx.npcs as unknown as NpcsExt).xray?.(p, SS.peopleRadius, 0.25);
          const g = _g.set(p.x, p.y - 1.6, p.z); // not _v: burst() uses it
          this.burst(g, k);
          ctx.fx.dust(g, 1.2 * k);
          this.ring(g, 14 * k, 0.45, 0.7, 1, 0.5);
          this.damage(g, SS.peopleRadius, 9, 60 * k);
          this.lastText = 'crowd struck';
          break;
        }
        case 'tower': {
          this.burst(p, k * 1.3);
          ctx.fx.debrisBurst?.({ position: p, velocity: _w.set(0, 6, 0), count: 16, size: 1.1, kind: 'metal' });
          this.damage(p, SS.structureRadius, 30, 400 * k);
          // the top section blows (towers react to the legacy blast event at the top: their segments topple)
          if (Math.random() < SS.topBreakChance * (superbolt ? 2 : 1)) {
            ctx.fx.explosionEx?.({ position: p, radius: 7 * k, kind: 'secondary', light: true });
            ctx.events.emit('explosion', { position: p.clone(), radius: 5 * k, force: 1.2 });
            this.lastText = 'tower top blown off';
          } else this.lastText = 'tower struck';
          break;
        }
        case 'building':
        case 'roof':
        case 'destructible': {
          this.burst(p, k);
          ctx.fx.debrisBurst?.({ position: p, velocity: _w.set(0, 8, 0), count: 12, size: 0.8, kind: 'panel' });
          ctx.fx.scorch?.(p, UP, 3 * k);
          this.damage(p, SS.structureRadius, 25, 300 * k);
          if (Math.random() < SS.topBreakChance * 0.5 * k) ctx.fx.explosionEx?.({ position: p, radius: 5 * k, kind: 'secondary', light: false });
          this.lastText = 'roof struck';
          break;
        }
        case 'water': {
          const W = (ctx as unknown as { waterFx?: WaterFxLike }).waterFx;
          if (W?.ring) W.ring(p, SS.waterRing * k, 0x6fc8ff);
          else {
            this.ring(p, SS.waterRing * k, 0.35, 0.75, 1, 1.1);
            this.ring(p, SS.waterRing * 0.45 * k, 0.6, 0.9, 1, 0.6);
          }
          ctx.fx.splash?.({ position: p, velocity: _w.set(0, -25, 0), size: 4 * k });
          ctx.fx.steam?.(p, 6 * k);
          // stunned fish flip out of the water, silver in the flash
          ctx.fx.debrisBurst?.({ position: _v.copy(p).setY(p.y + 0.3), velocity: _w.set(0, 7 * k, 0), count: Math.round(14 * k), size: 0.28, kind: 'metal' });
          this.lastText = 'water struck';
          break;
        }
        case 'tree': {
          // the crown explodes in sparks; the current leaves through the roots: scorched, glassy ground at its foot
          this.burst(p, k);
          ctx.fx.dust(foot, 1.1 * k);
          this.fulgurite(foot, 3.2 * k);
          this.ring(foot, 16 * k, 0.5, 0.75, 1, 0.45);
          if ((ctx.env.weather?.wetness ?? 0) > 0.3) ctx.fx.steam?.(foot, 3 * k);
          this.damage(foot, 5, 10, 80 * k);
          this.lastText = 'tree struck';
          if (took & TOOK.TREES) break; // F05 splits, fells and burns it
          let felled = 0;
          try {
            felled = ctx.terrain?.blastTrees?.(foot, superbolt ? 12 : 3) ?? 0;
          } catch {
            felled = 0;
          }
          if (felled > 0) {
            ctx.fx.fuelFire?.({ position: foot, size: 2.5 * k, duration: 25, onWater: false });
            ctx.fx.debrisBurst?.({ position: _v.copy(foot).setY(foot.y + t.height * 0.5), velocity: _w.set(0, 5, 0), count: 14, size: 0.5, kind: 'panel' });
            this.lastText = 'tree split and burning';
          }
          break;
        }
        default: {
          // open ground: scorch + glassy fulgurite + a micro crater (D04)
          this.burst(p, k);
          ctx.fx.dust(p, 1.4 * k);
          this.fulgurite(p, 4.5 * k);
          this.ring(p, 22 * k, 0.5, 0.75, 1, 0.45);
          const wet = ctx.env.weather?.wetness ?? 0;
          if (wet > 0.3) ctx.fx.steam?.(p, 4 * k);
          (ctx as unknown as { craters?: CratersLike }).craters?.add?.({ position: p, radius: 1.6 * k, depth: 0.5 * k, kind: 'lightning' });
          this.damage(p, 5, 10, 80 * k);
          this.lastText = 'ground struck';
          // trees: split and burning (terrain scatter knocked flat around the strike, the stumps on fire); F05 may own it
          if (took & TOOK.TREES) break;
          let trees = 0;
          try {
            trees = ctx.terrain?.blastTrees?.(p, superbolt ? 12 : 4.5) ?? 0;
          } catch {
            trees = 0;
          }
          if (trees > 0) {
            ctx.fx.fuelFire?.({ position: p, size: 2.5 * k, duration: 25, onWater: false });
            ctx.fx.debrisBurst?.({ position: _v.copy(p).setY(p.y + 3), velocity: _w.set(0, 5, 0), count: 14, size: 0.5, kind: 'panel' });
            this.lastText = 'tree split and burning';
          }
        }
      }
    } catch (err) {
      reportError('[stormstrike] outcome failed', err);
    }
  }

  /** The player car: 1st hit = sparks, scorched paint, engine stall; 2nd hit within 20 s = it blows up. */
  private carHit(p: THREE.Vector3, superbolt: boolean): void {
    const { ctx } = this;
    const v = ctx.vehicle;
    if (!v.active || v.state.exploded) return;
    const second = this.t - this.carHitAt < SS.carSecondHitS;
    this.carHitAt = this.t;
    this.burst(p, 1.6);
    if (second || superbolt) {
      // the full explode flow (slow-mo dip, stats, auto reset), same as the 💥 button
      if (ctx.game.mode === 'car') ctx.game.explodeOrReset();
      else v.explode();
      this.lastText = 'car exploded';
      return;
    }
    v.visual?.setCharred(0.45);
    for (const w of v.state.wheels) ctx.fx.smoke(w.position, 0.7);
    const stall = (v as unknown as VehicleExt).stall;
    if (stall) stall.call(v, SS.carStallS);
    else {
      // TODO(V0x): vehicle.stall(s) — fallback: the jolt kills most of the speed
      const ch = v.chassis;
      if (ch) {
        const lv = ch.linvel();
        const m = ch.mass();
        ch.applyImpulse({ x: -lv.x * m * 0.45, y: m * 1.5, z: -lv.z * m * 0.45 }, true);
      }
    }
    ctx.events.emit('toast', { text: '⚡ Struck by lightning! Engine stalled', ms: 1800 });
    ctx.events.emit('vibrate', { pattern: [60, 30, 120] });
    this.carStalls++;
    this.lastText = 'car struck, engine stalled';
  }
}
