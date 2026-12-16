import * as THREE from 'three';
import { len2 } from '../../core/math';
import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';
import { fxKit } from '../lightning/util';
import { BS } from './config';

/**
 * B25 · glass scars: every superbolt that lands in the realm fuses a 40–100 m crater of blue glass into the plain
 * (W06 `terrain.addModifier({ kind: 'crater', glass: true })`; biome.ts (T4 hook) shades `glass` craters as blue glass
 * with crystal glints). The bowl's edge glows for 20 s (fx glow pool: rim ring + floor glow + rising steam, no draw
 * call), F02 shock ring, a white-blue sky flash. ≤ 40 per session: later superbolts re-light the nearest scar
 * instead. A full world restore heals the ground (W06 clears its modifiers) and forgets them.
 */

export interface GlassScar {
  /** ABSOLUTE centre. */
  ax: number;
  az: number;
  /** Natural ground height at the centre (m), radius, depth. */
  y: number;
  r: number;
  depth: number;
  /** Game time it was fused / last re-lit. */
  t: number;
  /** 'superbolt' | 'command' | 'bowl'… */
  source: string;
}

const rr = (a: number, b: number) => a + Math.random() * (b - a);
const _v = new THREE.Vector3();

export class GlassScars {
  readonly list: GlassScar[] = [];
  /** Scars whose glow is still running (steam emission). */
  private glowing: GlassScar[] = [];
  private time = 0;
  private steamT = 0;
  /** Superbolts that found the cap full. */
  refused = 0;

  constructor(private ctx: GameContext) {}

  clear(): void {
    this.list.length = 0;
    this.glowing.length = 0;
  }

  /** A superbolt landed at a LOCAL ground point: fuse a scar (or re-light the nearest one). */
  add(at: THREE.Vector3, source = 'superbolt', rScale = 1): GlassScar | null {
    const { ctx } = this;
    const o = ctx.origin.offset;
    const ax = at.x + o.x;
    const az = at.z + o.z;
    // a scar right there already: the bolt polishes it (glows again)
    let near: GlassScar | null = null;
    let nd = Infinity;
    for (const s of this.list) {
      const d = len2(s.ax - ax, s.az - az);
      if (d < nd) {
        nd = d;
        near = s;
      }
    }
    if (near && (nd < Math.max(BS.glassSpacing, near.r * 0.8) || (this.list.length >= BS.glassCap && nd < 600))) {
      near.t = this.time;
      this.glow(near, 0.6);
      return near;
    }
    if (this.list.length >= BS.glassCap) {
      this.refused++;
      return null;
    }
    const terrain = ctx.terrain;
    if (!terrain?.addModifier) return null;
    const r = rr(BS.glassR[0], BS.glassR[1]) * rScale;
    const depth = rr(BS.glassDepth[0], BS.glassDepth[1]) * Math.min(1.5, rScale);
    let y = at.y;
    try {
      y = ctx.world.groundHeightAt(at.x, at.z);
    } catch {
      /* keep the strike height */
    }
    terrain.addModifier({ kind: 'crater', ax, az, r, depth, rim: depth * 0.18, glass: true, source: 'B25' });
    const s: GlassScar = { ax, az, y, r, depth, t: this.time, source };
    this.list.push(s);
    // the moment: white-blue flash, shock ring, sparks + the glowing edge
    const env = ctx.env as unknown as { addFlash?(peak: number, decayS?: number, color?: THREE.ColorRepresentation): void };
    env.addFlash?.(1, 0.6, 0xcfe0ff);
    try {
      ctx.features.shockwave?.spawn({ position: _v.set(at.x, y, at.z), tier: 'medium', reach: r * 4, source: 'storm.glass' });
    } catch {
      /* F02 failed: the flash + glow still play */
    }
    this.glow(s, 1);
    ctx.events.emit('biomeStorm.glass', { position: _v.set(at.x, y, at.z), radius: r, count: this.list.length });
    return s;
  }

  /** The 20 s glow of a scar's edge and floor (fx glow pool). */
  private glow(s: GlassScar, k: number): void {
    const { ctx } = this;
    if (ctx.quality.level === 'low') return; // B25: low = glass crater emissive off
    const K = fxKit(ctx);
    if (!K) return;
    const o = ctx.origin.offset;
    const x = s.ax - o.x;
    const z = s.az - o.z;
    const life = BS.glassGlowS;
    const sp = K.s;
    // rim: a pale blue ring on the thrown-out edge
    sp.reset();
    sp.x = x;
    sp.y = s.y + s.depth * 0.18 + 0.6;
    sp.z = z;
    sp.stretch = -1;
    sp.cell = CELL.RING;
    sp.ramp = RAMP.SHOCK;
    sp.size0 = s.r * 2.15;
    sp.size1 = s.r * 2.05;
    sp.life = life;
    sp.heat = 2.4 * k;
    sp.tint(0.62, 0.82, 1, 1);
    K.glow.emit(sp, K.time);
    // a second, wider soft halo on the rim
    sp.size0 = s.r * 2.6;
    sp.size1 = s.r * 2.3;
    sp.cell = CELL.GLOW;
    sp.heat = 1.2 * k;
    sp.life = life * 0.6;
    sp.tint(0.4, 0.62, 1, 0.8);
    K.glow.emit(sp, K.time);
    // the floor: deep blue molten glass cooling
    sp.reset();
    sp.x = x;
    sp.y = s.y - s.depth * 0.85 + 0.8;
    sp.z = z;
    sp.stretch = -1;
    sp.cell = CELL.GLOW;
    sp.ramp = RAMP.SHOCK;
    sp.size0 = s.r * 1.3;
    sp.size1 = s.r * 1.1;
    sp.life = life;
    sp.heat = 2 * k;
    sp.tint(0.23, 0.48, 1, 1);
    K.glow.emit(sp, K.time);
    if (!this.glowing.includes(s)) this.glowing.push(s);
  }

  update(dt: number): void {
    this.time += dt;
    if (!this.glowing.length) return;
    // steam rising off the cooling glass (one wisp per ~0.25 s per glowing scar, ≤ 3 scars)
    this.steamT -= dt;
    if (this.steamT > 0) return;
    this.steamT = 0.25;
    const K = fxKit(this.ctx);
    const o = this.ctx.origin.offset;
    for (let i = this.glowing.length - 1; i >= 0; i--) {
      const s = this.glowing[i];
      const age = this.time - s.t;
      if (age > BS.glassGlowS) {
        this.glowing.splice(i, 1);
        continue;
      }
      if (!K || i >= 3) continue;
      const a = Math.random() * Math.PI * 2;
      const d = Math.sqrt(Math.random()) * s.r * 0.8;
      const sp = K.s.reset();
      sp.x = s.ax - o.x + Math.cos(a) * d;
      sp.z = s.az - o.z + Math.sin(a) * d;
      sp.y = s.y - s.depth * (1 - (d / s.r) ** 2) + 1;
      sp.vy = rr(2, 5);
      sp.air(0.6, K.wind, 1.2);
      sp.life = rr(3, 5);
      sp.size0 = rr(4, 8);
      sp.size1 = rr(14, 24);
      sp.cell = CELL.WISP;
      sp.ramp = RAMP.SMOKE_LIGHT;
      sp.heat = 0.5;
      const fade = 1 - age / BS.glassGlowS;
      sp.tint(0.8, 0.86, 0.95, 0.35 * fade);
      K.main.emit(sp, K.time);
    }
  }

  /** gca list (nearest first, metres from you). */
  describe(fromAx: number, fromAz: number): string {
    if (!this.list.length) return `no glass scars yet (superbolts fuse them: lightning strike here super) · cap ${BS.glassCap}`;
    const rows = this.list
      .map((s, i) => ({ i, s, d: len2(s.ax - fromAx, s.az - fromAz) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 12)
      .map(({ i, s, d }) => `#${i + 1} r ${Math.round(s.r)} m · ${Math.round(d)} m away · ${Math.round(s.ax)} ${Math.round(s.az)}${this.time - s.t < BS.glassGlowS ? ' · glowing' : ''}`);
    return `💠 ${this.list.length}/${BS.glassCap} glass scars${this.refused ? ` (${this.refused} superbolts found the cap full)` : ''}\n${rows.join('\n')}`;
  }
}
