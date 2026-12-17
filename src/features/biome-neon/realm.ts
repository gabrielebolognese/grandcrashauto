import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { BIOMES, biomeIndexOf } from '../../terrain/biomes/registry';
import type { BiomeDef } from '../../terrain/biomes/types';
import { NEON_UNIFORMS } from '../../terrain/neon/shader';
import { NEON_DISTRICT_KEYS } from '../../terrain/neon/kit';
import { NeonBeat } from './beat';
import { NeonBurn } from './burn';
import { NEON_CFG } from './config';
import { NeonGlitch } from './glitch';
import { NeonFences } from './fences';
import { NeonKit } from './kit';
import { NeonTrails } from './trails';
import { NeonWhales } from './whales';
import { NEON_DISTRICT_COLORS } from '../../terrain/neon/kit';
import { NeonSky } from './sky';

/**
 * B23 · The neon realm's live module (feature `neon`, fx slot): W07's neon sky weight + the district (sky.ts), the realm
 * beat (beat.ts), the bass drop (flash + grid ripple + glitch, glitch.ts) on every explosion ≥ `dropRadius` inside a
 * neon-sky biome, grid burns (burn.ts). Works anywhere the neon biomes are (incl. `biome force neon`).
 */

declare module '../../core/events' {
  interface GameEvents {
    /** B23: the bass drop (an explosion ≥ 30 m in the neon realm, or the `drop` command). LOCAL position. */
    'neon.drop': { position: THREE.Vector3; size: number };
    /** B23: a hologram whale glitched apart (you flew through it / a blast next to it); it reassembles in 20 s. */
    'neon.whale': { key: string; near: boolean };
    /** B23 sounds (Audio T4 hook): the realm beat until F14's music, the drop's sub sweep, the ring chime. */
    'neon.sfx': { kind: 'kick' | 'tick' | 'drop' | 'chime'; gain: number };
  }
}

type EnvFlash = { addFlash?(peak: number, decayS?: number, color?: number): void };

export interface NeonRealmApi {
  /** Sky weight 0..1 (1 = full neon night at the camera). */
  readonly weight: number;
  /** District key at the camera ('pink' … 'uv'). */
  readonly district: string;
  /** Force a bass drop at a LOCAL point (size = explosion radius, m). */
  drop(position: THREE.Vector3, size?: number): void;
  /** Burn the grid at a LOCAL point. */
  burnAt(position: THREE.Vector3, radius: number, strength?: number): void;
  /** Is this LOCAL point in a neon-sky biome? */
  realmAt(x: number, z: number): boolean;
}

export class NeonRealm implements FeatureSystem, NeonRealmApi {
  readonly name = 'neon';
  readonly sky: NeonSky;
  readonly beat: NeonBeat;
  readonly glitch: NeonGlitch;
  readonly burn: NeonBurn;
  readonly kit: NeonKit;
  readonly whales: NeonWhales;
  readonly trails: NeonTrails;
  readonly fences: NeonFences;
  drops = 0;
  /** The realm is within ~9 km (structures stream in): refreshed every second. */
  near = false;
  private nearT = 0;
  private lastAx = 0;
  private lastAz = 0;
  /** Runs once on the first update (index.ts wraps the target resolvers there). */
  onFirst: (() => void) | null = null;
  time = 0;
  private lastDrop = -99;
  private lastBlastAt = -99;
  private readonly lastBlastPos = new THREE.Vector3(1e9, 0, 1e9);
  private readonly wave = { on: false, ax: 0, az: 0, t: 0, s: 1 };
  private readonly isNeonSky: boolean[];
  private readonly isGrid: boolean[];
  private offs: (() => void)[] = [];

  constructor(private readonly ctx: GameContext) {
    this.sky = new NeonSky(ctx);
    this.beat = new NeonBeat(ctx);
    this.glitch = new NeonGlitch(ctx);
    this.burn = new NeonBurn(ctx);
    this.kit = new NeonKit(ctx);
    this.whales = new NeonWhales(ctx);
    this.trails = new NeonTrails(ctx);
    this.fences = new NeonFences(ctx, this.kit.sticks);
    this.isNeonSky = BIOMES.map((d) => (d.sky as { preset?: string } | undefined)?.preset === 'neon');
    this.isGrid = BIOMES.map((d) => d.groundStyle === 'grid');
  }

  get weight(): number {
    return this.sky.weight;
  }

  get district(): string {
    return NEON_DISTRICT_KEYS[this.sky.district] ?? 'pink';
  }

  /** Perf spans (ASK-T1-mxr5wql0). */
  private sp = { sky: -1, beat: -1, burn: -1, near: -1, kit: -1, whales: -1, trails: -1, fences: -1 };

  init(): void {
    const P = this.ctx.perf;
    for (const k of Object.keys(this.sp) as (keyof NeonRealm['sp'])[]) this.sp[k] = P.id(`neon.${k}`);
    this.glitch.init();
    this.kit.init();
    this.whales.init();
    this.trails.init();
    this.fences.init();
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('blast', (e) => this.onBlast(e.position, e.radius, e.tier === 'nuke' ? 1 : e.tier === 'huge' ? 0.95 : e.tier === 'medium' ? 0.8 : 0.6, true)),
      ev.on('explosion', (e) => this.onBlast(e.position, e.radius, 0.8, false)),
      ev.on('neon.well', () => {
        this.glitch.fire(1);
        try {
          (this.ctx.env as unknown as EnvFlash).addFlash?.(0.9, 0.6);
        } catch {
          /* optional */
        }
      }),
      ev.on('neon.whale', (e) => {
        if (!e.near) return;
        // the screen glitches with it when it happens around you
        this.glitch.fire(0.55);
        this.ctx.events.emit('toast', { text: '🐋 HOLOGRAM WHALE GLITCHED · it reassembles in 20 s' });
        this.ctx.events.emit('neon.sfx', { kind: 'chime', gain: 0.6 });
      }),
    );
  }

  private defAt(x: number, z: number): BiomeDef | null {
    try {
      return this.ctx.terrain?.biomeDefAt?.(x, z) ?? null;
    } catch {
      return null;
    }
  }

  realmAt(x: number, z: number): boolean {
    const d = this.defAt(x, z);
    if (!d) return false;
    const i = biomeIndexOf(d.key);
    return i >= 0 && !!this.isNeonSky[i];
  }

  private gridAt(x: number, z: number): boolean {
    const d = this.defAt(x, z);
    if (!d) return false;
    const i = biomeIndexOf(d.key);
    return i >= 0 && !!this.isGrid[i];
  }

  /** Any explosion: burn the grid where it touches it, drop the bass when it's big and in the realm. */
  private onBlast(pos: THREE.Vector3, radius: number, strength: number, f01: boolean): void {
    if (!pos || !(radius > 0)) return;
    // F01 emits `blast` then the legacy `explosion` for the same boom: take the first one only
    if (!f01 && this.time - this.lastBlastAt < 0.1 && pos.distanceToSquared(this.lastBlastPos) < 400) return;
    if (f01) {
      this.lastBlastAt = this.time;
      this.lastBlastPos.copy(pos);
    }
    if (this.sky.weight < 0.05 && !this.realmAt(pos.x, pos.z)) return;
    if (radius >= 15) this.whales.blastAt(pos, radius);
    this.fences.blastAt(pos, radius);
    // grid burn: blasts near the ground
    let ground = pos.y;
    try {
      ground = this.ctx.world.groundHeightAt(pos.x, pos.z);
    } catch {
      /* world not ready */
    }
    const agl = pos.y - ground;
    if (agl < radius * 0.8 && this.gridAt(pos.x, pos.z)) {
      const o = this.ctx.origin.offset;
      const r = Math.max(6, radius * NEON_CFG.burnScale * (1 - Math.max(0, agl) / (radius * 1.6)));
      this.burn.add(pos.x + o.x, pos.z + o.z, r, strength);
    }
    if (radius >= NEON_CFG.dropRadius && this.realmAt(pos.x, pos.z)) this.drop(pos, radius);
  }

  burnAt(position: THREE.Vector3, radius: number, strength = 1): void {
    const o = this.ctx.origin.offset;
    this.burn.add(position.x + o.x, position.z + o.z, radius, strength);
  }

  /** The bass drop: white-magenta flash, the grid ripple at 300 m/s, every pyramid pulses, the glitch. */
  drop(position: THREE.Vector3, size = 60): void {
    if (this.time - this.lastDrop < NEON_CFG.dropCooldown) return;
    this.lastDrop = this.time;
    this.drops++;
    const o = this.ctx.origin.offset;
    const w = this.wave;
    w.on = true;
    w.ax = position.x + o.x;
    w.az = position.z + o.z;
    w.t = 0;
    w.s = Math.min(1, 0.55 + size / 220);
    this.beat.drop();
    const cam = this.ctx.engine.camera.position;
    const d = cam.distanceTo(position);
    const near = THREE.MathUtils.clamp(1.4 - d / 4000, 0.35, 1);
    this.glitch.fire(near);
    try {
      (this.ctx.env as unknown as EnvFlash).addFlash?.(0.5 * near + 0.2, 0.3);
    } catch {
      /* optional */
    }
    this.ctx.events.emit('neon.drop', { position: position.clone(), size });
    this.ctx.events.emit('neon.sfx', { kind: 'drop', gain: near });
    if (d < 3000) this.ctx.events.emit('vibrate', { pattern: [30, 20, 60] });
  }

  update(dt: number): void {
    const realDt = this.ctx.engine.realDt ?? dt;
    this.time += realDt;
    if (this.onFirst) {
      const f = this.onFirst;
      this.onFirst = null;
      try {
        f();
      } catch {
        /* optional */
      }
    }
    const P = this.ctx.perf;
    const S = this.sp;
    P.begin(S.sky);
    this.sky.update();
    P.end(S.sky);
    P.begin(S.beat);
    this.beat.update(realDt, this.sky.weight);
    P.end(S.beat);
    P.begin(S.burn);
    this.burn.update();
    P.end(S.burn);
    this.nearT -= realDt;
    {
      // a teleport: decide "near the realm" right away (the kit then rescans for a few frames)
      const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
      const ax = f.x + this.ctx.origin.offset.x;
      const az = f.z + this.ctx.origin.offset.z;
      if ((ax - this.lastAx) * (ax - this.lastAx) + (az - this.lastAz) * (az - this.lastAz) > 400 * 400) this.nearT = 0;
      this.lastAx = ax;
      this.lastAz = az;
    }
    if (this.nearT <= 0) {
      P.begin(S.near);
      this.nearT = 1;
      let w = 0;
      try {
        w = this.ctx.terrain?.biomeWeightNear?.('neon', 9000) ?? 0;
      } catch {
        w = 0;
      }
      const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
      this.near = w > 0 || this.sky.weight > 0.01 || NEON_CFG.sky === 'on' || this.realmAt(f.x, f.z);
      P.end(S.near);
    }
    const active = this.near || this.sky.weight > 0.01;
    P.begin(S.kit);
    this.kit.update(dt, active, this.beat.surge);
    P.end(S.kit);
    P.begin(S.whales);
    this.whales.update(dt, active, this.kit.viewDistance());
    P.end(S.whales);
    P.begin(S.trails);
    this.trails.update(dt, this.sky.weight > 0.3);
    P.end(S.trails);
    P.begin(S.fences);
    this.fences.update(dt, this.sky.weight > 0.3);
    P.end(S.fences);
    this.tintMotes();
    // grid pattern phase: origin offset mod 3200 m in doubles (exact across shifts, no float32 loss far out)
    const o = this.ctx.origin.offset;
    NEON_UNIFORMS.uNeonOrigin.value.set(((o.x % 3200) + 3200) % 3200, ((o.z % 3200) + 3200) % 3200);
    // the drop ripple (game time: slow-mo slows it)
    const W = NEON_UNIFORMS.uGridWave.value;
    const wv = this.wave;
    if (wv.on) {
      wv.t += dt;
      const life = Math.max(0.5, NEON_CFG.waveLife);
      if (wv.t >= life) {
        wv.on = false;
        W.w = 0;
      } else {
        const f = 1 - wv.t / life;
        W.set(wv.ax - o.x, wv.az - o.z, wv.t * NEON_CFG.waveSpeed, wv.s * f * f);
      }
    } else W.w = 0;
  }

  private moteDistrict = -1;
  /** The realm's floating light motes take the colour of the district you are in (env re-fades them on a change). */
  private tintMotes(): void {
    if (this.sky.weight < 0.5) return;
    const D = this.sky.districtEdge > 120 ? this.sky.district : this.moteDistrict;
    if (D === this.moteDistrict || D < 0) return;
    this.moteDistrict = D;
    const i = biomeIndexOf('neon');
    const def = i >= 0 ? BIOMES[i] : null;
    if (def?.particles) def.particles.color = NEON_DISTRICT_COLORS[D];
  }

  uiUpdate(realDt: number): void {
    this.glitch.update(realDt);
  }

  /** gca.json().features.neon */
  state(): Record<string, unknown> {
    return {
      sky: +this.sky.weight.toFixed(2),
      district: this.district,
      beat: +(NEON_UNIFORMS.uNeonBeat.value as number).toFixed(2),
      bpm: NEON_CFG.bpm,
      drops: this.drops,
      wave: this.wave.on ? Math.round(this.wave.t * NEON_CFG.waveSpeed) : null,
      burns: this.burn.count,
      kit: this.kit.stats(),
      whales: this.whales.list.length,
      whaleGlitches: this.whales.glitches,
      fenceSnaps: this.fences.snaps,
      skyMode: NEON_CFG.sky,
      seed: CONFIG.game.seed,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.glitch.dispose();
    this.burn.dispose();
    this.beat.dispose();
    this.kit.dispose();
    this.whales.dispose();
    this.trails.dispose();
    this.fences.dispose();
    NEON_UNIFORMS.uGridWave.value.w = 0;
  }
}
