import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { BONE, duneWind, panMask, tarAt } from '../../terrain/bones/kit';
import { noiseFor } from '../../terrain/gen/noise';
import type { WonderDust } from '../wonders/Dust';
import { BC } from './config';
import { FarPlumes } from './farplumes';

/**
 * B17 · Ash plumes: a blast on the ash dunes throws a grey column 300–600 m high (by tier) that hangs for minutes and
 * drifts down the dune wind (the shared bone-dust pool: no extra draw), and anything parked next to it gets buried in
 * an ash slump (a D01 rubble pile on the car, its speed gone). Not in the cracked pans (hard ground) nor in tar.
 */
export class AshPlumes {
  private alive: number[] = [];
  readonly stats = { plumes: 0, slumps: 0 };
  /** B17-b: the far sprites (F10 stand-in) that keep each plume on the horizon. */
  readonly far: FarPlumes;

  constructor(
    readonly ctx: GameContext,
    readonly dust: WonderDust,
  ) {
    this.far = new FarPlumes(ctx);
  }

  init(): void {
    this.far.init();
  }

  dispose(): void {
    this.far.dispose();
  }

  /** Per frame: the drift follows the dune wind × the weather's wind. */
  update(dt: number): void {
    const a = duneWind(CONFIG.game.seed);
    const w = (this.ctx.env.weather?.windSpeed ?? 4) * 0.8 + 1;
    this.dust.wind.x = Math.cos(a) * w;
    this.dust.wind.z = Math.sin(a) * w;
    for (let i = this.alive.length - 1; i >= 0; i--) if ((this.alive[i] -= dt) <= 0) this.alive.splice(i, 1);
    this.far.update(dt, this.dust.wind.x, this.dust.wind.z);
  }

  /** A blast (LOCAL) in the bone wastes. Returns true when it raised a plume. */
  onBlast(pos: THREE.Vector3, tier: string): boolean {
    if (tier === 'small') return false;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    let gy = pos.y;
    try {
      gy = ctx.world.groundHeightAt(pos.x, pos.z);
      if (ctx.terrain?.biomeDefAt?.(pos.x, pos.z)?.key !== 'bones') return false;
    } catch {
      return false;
    }
    if (pos.y - gy > 45) return false;
    const seed = CONFIG.game.seed;
    const n = noiseFor(seed);
    const ax = pos.x + o.x;
    const az = pos.z + o.z;
    if (panMask(n, ax, az) > 0.45 || tarAt(seed, n, ax, az) < 1.3) return false;
    if (this.alive.length >= BC.plumeMaxAlive) return false;
    const low = ctx.quality.level === 'low';
    const H = tier === 'nuke' ? BC.plumeMax : tier === 'huge' ? (BC.plumeMin + BC.plumeMax) / 2 : BC.plumeMin;
    const count = Math.max(6, Math.round(BC.plumePuffs * (ctx.quality.current.particleScale ?? 1) * (low ? 0.5 : 1)));
    const life = BC.plumeLife;
    this.alive.push(life);
    this.stats.plumes++;
    this.far.add(ax, gy, az, H);
    for (let i = 0; i < count; i++) {
      const f = i / Math.max(1, count - 1);
      const rise = H * (0.25 + 0.75 * f) * (0.85 + 0.3 * Math.random());
      const drag = 0.1;
      const r0 = 10 + 30 * Math.random();
      const a = Math.random() * Math.PI * 2;
      this.dust.puff(pos.x + Math.cos(a) * r0, gy + 6 + f * 10, pos.z + Math.sin(a) * r0, Math.cos(a) * 4, rise * drag, Math.sin(a) * 4, 26 + 40 * f + 20 * Math.random(), 2.2 + 3 * f, life * (0.75 + 0.35 * Math.random()), 0.78, 0.3 + 0.3 * Math.random(), drag, 0.02);
    }
    // the skirt: a low ring rolling out over the dunes
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      this.dust.puff(pos.x, gy + 4, pos.z, Math.cos(a) * 26, 2, Math.sin(a) * 26, 24, 2.5, 40, 0.6, 0.2, 0.35, 0.1);
    }
    this.slump(pos, H);
    return true;
  }

  /** Bury the player's car in an ash slump if it is near. */
  private slump(pos: THREE.Vector3, H: number): void {
    const ctx = this.ctx;
    const v = ctx.vehicle;
    if (!v.active || ctx.game.mode !== 'car') return;
    const p = v.state.position;
    const d = Math.sqrt((p.x - pos.x) ** 2 + (p.z - pos.z) ** 2);
    if (d > 40 + H * 0.06) return;
    try {
      ctx.damage?.rubble.addPile({ center: p.clone(), halfX: 4.5, halfZ: 6, height: 2.6, look: 'ash', color: BONE.ash, smoke: 0.2 });
      this.stats.slumps++;
      const ch = v.chassis;
      if (ch) ch.setLinvel({ x: 0, y: 0, z: 0 }, true);
      ctx.events.emit('toast', { text: '🌋 Buried in an ash slump' });
    } catch {
      /* optional */
    }
  }
}
