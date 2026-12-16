import type * as THREE from 'three';
import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';
import { fxKit } from '../lightning/util';
import { BS } from './config';

/**
 * B25 · the realm answers a strike: the fulgurite sculptures around it light up one after another in a wave running
 * out from the impact (0 → bright over ~1 s each, then cooling), each one a tall blue glow + a star glint on its tip
 * (fx glow pool with birth delays: no draw call, no per-frame work). Low quality: only within 100 m.
 */
export class Reactions {
  private buf: number[] = [];
  lit = 0;

  constructor(private ctx: GameContext) {}

  /** A bolt connected at a LOCAL point inside the realm. */
  strike(p: THREE.Vector3, superbolt: boolean): void {
    const { ctx } = this;
    const terrain = ctx.terrain;
    const K = fxKit(ctx);
    if (!terrain?.scatterNear || !K) return;
    const low = ctx.quality.level === 'low';
    const R = (low ? BS.lowGlowR : BS.glowR) * (superbolt ? 1.6 : 1);
    const max = Math.max(4, Math.round(BS.glowMax * (low ? 0.4 : 1) * Math.min(1, K.q)));
    const n = terrain.scatterNear('storm.fulgurite', p, R, this.buf, max);
    const sp = K.s;
    const wave = Math.max(30, BS.glowWave);
    for (let i = 0; i < n; i++) {
      const o = i * 5;
      const x = this.buf[o];
      const y = this.buf[o + 1];
      const z = this.buf[o + 2];
      const h = 8 * this.buf[o + 4];
      const dx = x - p.x;
      const dz = z - p.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      const delay = d / wave + Math.random() * 0.08;
      const fade = 1 - (d / R) * 0.55;
      // the swell: a faint glow first, the full one half a second later (0 → 2 over ~1 s)
      for (let k = 0; k < 2; k++) {
        sp.reset();
        sp.x = x;
        sp.y = y + h * 0.5;
        sp.z = z;
        sp.delay = delay + k * 0.45;
        sp.cell = CELL.GLOW;
        sp.ramp = RAMP.SHOCK;
        sp.size0 = h * (k ? 1.1 : 0.6);
        sp.size1 = h * (k ? 1.6 : 1.0);
        sp.life = k ? 2.6 : 0.9;
        sp.heat = (k ? 2 : 0.9) * fade;
        sp.tint(0.42, 0.69, 1, 0.9);
        K.glow.emit(sp, K.time);
      }
      // a star glint on the tip
      sp.reset();
      sp.x = x;
      sp.y = y + h * 0.95;
      sp.z = z;
      sp.delay = delay + 0.4;
      sp.cell = CELL.STAR;
      sp.ramp = RAMP.SHOCK;
      sp.size0 = Math.max(1.2, h * 0.35);
      sp.size1 = Math.max(0.6, h * 0.15);
      sp.life = 1.2;
      sp.heat = 2.6 * fade;
      sp.spin = 1.5;
      sp.tint(0.85, 0.93, 1, 1);
      K.glow.emit(sp, K.time);
    }
    this.lit += n;
  }
}
