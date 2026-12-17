import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { plateOver } from '../../terrain/gen/ceiling';
import { sstep } from '../../terrain/gen/noise';
import { registerSkyPreset, type SkyOverrideHandle } from '../../world/env/skyOverride';
import type { Ceiling } from './ceiling';
import { UC } from './config';
import { createShaftMaterial } from './material';

/**
 * B24 · shade of the ceiling. The ground's shade is baked by the def (× 0.6 under a plate, lilac cast). Here:
 *  - under a plate the sun dims (a W07 tint preset `upsidedown.shade`, mul sunIntensity, weight = how deep under the
 *    plate the camera is): cars and trees lose their hard shadows in the plates' shadow;
 *  - light shafts: ≤ 8 additive sunbeams falling through the gaps between plates around the camera (by day, sun
 *    above 8°), slanted along the sun, ONE instanced draw (no W07 / F16 god rays yet: TODO(F16) use them).
 */

registerSkyPreset({ id: 'upsidedown.shade', label: '🙃 Under the ceiling', mode: 'tint', tintStrength: 0, mul: { sunIntensity: 0.55, sunDisk: 0.4, glowStrength: 0.7 } });

const SHAFTS = 8;
const OVER = { e: 0 };

export class Shade {
  readonly shafts: THREE.Mesh;
  private geo: THREE.InstancedBufferGeometry;
  private aA: THREE.InstancedBufferAttribute;
  private aB: THREE.InstancedBufferAttribute;
  private aC: THREE.InstancedBufferAttribute;
  private handle: SkyOverrideHandle | null = null;
  private w = 0;
  private scanT = 0;
  private sx = NaN;
  private sz = NaN;
  /** Beams: ABSOLUTE top x / z, top y, length, width, strength target / now. */
  private beams: { x: number; z: number; y: number; len: number; w: number; k: number; now: number }[] = [];
  private active = false;
  readonly stats = { under: 0, shafts: 0 };

  constructor(
    readonly ctx: GameContext,
    readonly ceil: Ceiling,
  ) {
    const g = new THREE.InstancedBufferGeometry();
    const pos: number[] = [];
    const idx: number[] = [];
    const rows = 6;
    for (let r = 0; r <= rows; r++) {
      pos.push(-1, r / rows, 0, 1, r / rows, 0);
      if (r < rows) {
        const a = r * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    this.aA = new THREE.InstancedBufferAttribute(new Float32Array(SHAFTS * 4), 4);
    this.aB = new THREE.InstancedBufferAttribute(new Float32Array(SHAFTS * 4), 4);
    this.aC = new THREE.InstancedBufferAttribute(new Float32Array(SHAFTS * 2), 2);
    g.setAttribute('aA', this.aA);
    g.setAttribute('aB', this.aB);
    g.setAttribute('aC', this.aC);
    g.instanceCount = 0;
    this.geo = g;
    this.shafts = new THREE.Mesh(g, createShaftMaterial());
    this.shafts.name = 'upsidedown.shafts';
    this.shafts.frustumCulled = false;
    this.shafts.renderOrder = 4;
    this.shafts.userData.owner = 'upsidedown';
    this.shafts.userData.noOriginShift = true;
  }

  init(): void {
    this.shafts.visible = false;
    this.ctx.engine.scene.add(this.shafts);
  }

  setActive(on: boolean): void {
    this.active = on;
    this.shafts.visible = on && UC.shafts;
    if (!on) {
      this.setUnder(0);
      this.beams.length = 0;
      this.geo.instanceCount = 0;
    }
  }

  private setUnder(w: number): void {
    const env = this.ctx.env;
    if (w > 0.01 && !this.handle) this.handle = env.pushSkyOverride?.('upsidedown.shade', w, 1.5) ?? null;
    if (this.handle) {
      if (w <= 0.01) {
        env.releaseSkyOverride?.(this.handle, 1.5);
        this.handle = null;
      } else env.setSkyOverrideWeight?.(this.handle, w);
    }
    this.w = w;
  }

  update(dt: number, fx: number, fy: number, fz: number): void {
    if (!this.active) return;
    // under a plate?
    const seed = CONFIG.game.seed;
    const P = plateOver(seed, fx, fz, OVER);
    let w = 0;
    if (P && this.ceil.accepted(P.key) && fy < P.under) w = sstep(0, 0.06, OVER.e) * (1 - UC.sunUnder) / 0.45;
    w = Math.min(1, Math.max(0, w));
    if (Math.abs(w - this.w) > 0.03 || (w === 0 && this.w !== 0)) this.setUnder(w);
    this.stats.under = Math.round(w * 100) / 100;
    // shafts
    this.shafts.visible = UC.shafts && this.ctx.quality.level !== 'low';
    if (!this.shafts.visible) return;
    if ((this.scanT -= dt) <= 0 || !Number.isFinite(this.sx) || len2(fx - this.sx, fz - this.sz) > 700) {
      this.scanT = 2.5;
      this.sx = fx;
      this.sz = fz;
      this.place(fx, fz);
    }
    this.write(dt);
  }

  /** Pick ≤ 8 gap points near plate rims around the camera (deterministic per 700 m cell of the camera). */
  private place(fx: number, fz: number): void {
    const seed = CONFIG.game.seed;
    const out: typeof this.beams = [];
    const prev = this.beams;
    const o = this.ctx.origin.offset;
    for (let ring = 0; ring < 3 && out.length < SHAFTS; ring++) {
      const r = 1800 + ring * 1900;
      const n = 10 + ring * 6;
      for (let k = 0; k < n && out.length < SHAFTS; k++) {
        const a = (k / n) * Math.PI * 2 + ring * 0.37;
        const x = fx + Math.cos(a) * r;
        const z = fz + Math.sin(a) * r;
        const P = plateOver(seed, x, z, OVER);
        if (P && OVER.e > 0) continue;
        // a gap point next to a plate: its rim within 900 m
        let edge = false;
        for (let j = 0; j < 4 && !edge; j++) {
          const b = (j / 4) * Math.PI * 2;
          const Q = plateOver(seed, x + Math.cos(b) * 900, z + Math.sin(b) * 900, OVER);
          if (Q && OVER.e > 0 && this.ceil.accepted(Q.key)) edge = true;
        }
        if (!edge) continue;
        let g = 150;
        try {
          g = this.ctx.world.groundHeightAt(x - o.x, z - o.z);
        } catch {
          /* streaming */
        }
        const y = 3300;
        const old = prev.find((p) => len2(p.x - x, p.z - z) < 200);
        out.push({ x, z, y, len: y - g, w: 70 + 110 * ((k * 7 + ring) % 5) / 4, k: 1, now: old ? old.now : 0 });
      }
    }
    this.beams = out;
  }

  private write(dt: number): void {
    const sun = GLOBAL_UNIFORMS.uSunDir.value;
    const night = GLOBAL_UNIFORMS.uNight.value;
    const day = sstep(0.14, 0.35, sun.y) * (1 - night);
    const o = this.ctx.origin.offset;
    const A = this.aA.array as Float32Array;
    const B = this.aB.array as Float32Array;
    const C = this.aC.array as Float32Array;
    let n = 0;
    const kk = 1 - Math.exp(-dt * 0.8);
    for (const b of this.beams) {
      b.now += (b.k * day - b.now) * kk;
      // the beam leans along the light: down and away from the sun; its length reaches the ground
      const dy = -Math.max(0.2, sun.y);
      const L = Math.sqrt(sun.x * sun.x + dy * dy + sun.z * sun.z);
      const len = (b.len * L) / -dy;
      A[n * 4] = b.x - o.x;
      A[n * 4 + 1] = b.y;
      A[n * 4 + 2] = b.z - o.z;
      A[n * 4 + 3] = len;
      B[n * 4] = -sun.x;
      B[n * 4 + 1] = dy;
      B[n * 4 + 2] = -sun.z;
      B[n * 4 + 3] = b.w;
      C[n * 2] = b.now;
      C[n * 2 + 1] = (n * 0.37) % 1;
      n++;
    }
    this.geo.instanceCount = n;
    this.shafts.visible = n > 0;
    this.aA.needsUpdate = true;
    this.aB.needsUpdate = true;
    this.aC.needsUpdate = true;
    this.stats.shafts = n;
  }

  dispose(): void {
    this.setUnder(0);
    this.shafts.removeFromParent();
    this.geo.dispose();
    (this.shafts.material as THREE.Material).dispose();
  }
}
