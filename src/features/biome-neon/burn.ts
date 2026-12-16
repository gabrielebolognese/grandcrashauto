import type { GameContext } from '../../game/contracts';
import { NEON_BURN, NEON_UNIFORMS } from '../../terrain/neon/shader';
import { NEON_CFG } from './config';
import { len2 } from '../../core/math';

/**
 * B23 · Grid burns: blasts burn the glowing grid out (the terrain shader's burn mask: dark crater glass, broken
 * flickering line stubs and sparks around it) and the scars stay. ONE camera-centred 256² R8 window (6 m texels,
 * 1.5 km), re-rasterised from the remembered craters (ABSOLUTE, ≤ `burnMax`) only when the window recentres
 * (the camera left its middle half) — a crater costs a few thousand texel writes (≪ 0.3 ms). Uniform window corner is
 * LOCAL, rewritten every frame from the ABSOLUTE corner (floating-origin safe).
 */

const TEXEL = 6;

interface Crater {
  x: number;
  z: number;
  r: number;
  k: number;
  seed: number;
}

export class NeonBurn {
  readonly craters: Crater[] = [];
  private winX = NaN;
  private winZ = NaN;
  private dirty = false;

  constructor(private readonly ctx: GameContext) {}

  get count(): number {
    return this.craters.length;
  }

  /** A blast burnt the grid at an ABSOLUTE point (radius m, strength 0..1). */
  add(ax: number, az: number, r: number, k = 1): void {
    const max = Math.max(4, Math.floor(NEON_CFG.burnMax));
    // merge into a crater already there (repeated hits deepen it)
    for (const c of this.craters) {
      if (len2(c.x - ax, c.z - az) < Math.min(c.r, r) * 0.35) {
        c.r = Math.max(c.r, r);
        c.k = Math.min(1, c.k + k * 0.5);
        this.raster(c);
        return;
      }
    }
    const c: Crater = { x: ax, z: az, r: Math.max(6, r), k: Math.min(1, k), seed: (Math.random() * 1000) | 0 };
    this.craters.push(c);
    if (this.craters.length > max) {
      this.craters.splice(0, this.craters.length - max);
      this.dirty = true; // an old one fell off: redraw everything
    }
    if (!this.dirty) this.raster(c);
  }

  clear(): void {
    this.craters.length = 0;
    NEON_BURN.data.fill(0);
    NEON_BURN.tex.needsUpdate = true;
    NEON_UNIFORMS.uNeonBurnWin.value.w = 0;
  }

  /** Per frame: recentre on the camera when needed, write the LOCAL window corner. */
  update(): void {
    const W = NEON_UNIFORMS.uNeonBurnWin.value;
    if (!this.craters.length) {
      W.w = 0;
      return;
    }
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const cx = cam.x + o.x;
    const cz = cam.z + o.z;
    const size = NEON_BURN.size * TEXEL;
    const half = size / 2;
    if (!(Math.abs(cx - (this.winX + half)) < half * 0.5 && Math.abs(cz - (this.winZ + half)) < half * 0.5)) {
      // snap to 96 m so re-centring is rare and the texel grid stays put
      this.winX = Math.round((cx - half) / 96) * 96;
      this.winZ = Math.round((cz - half) / 96) * 96;
      this.dirty = true;
    }
    if (this.dirty) {
      this.dirty = false;
      NEON_BURN.data.fill(0);
      for (const c of this.craters) this.raster(c);
      NEON_BURN.tex.needsUpdate = true;
    }
    W.set(this.winX - o.x, this.winZ - o.z, 1 / size, 1);
  }

  /** Draw one crater into the window (max-blend; soft wobbly edge). */
  private raster(c: Crater): void {
    if (!(this.winX === this.winX)) {
      this.dirty = true;
      return;
    }
    const N = NEON_BURN.size;
    const data = NEON_BURN.data;
    const R = c.r * 1.25;
    const i0 = Math.max(0, Math.floor((c.x - R - this.winX) / TEXEL));
    const i1 = Math.min(N - 1, Math.ceil((c.x + R - this.winX) / TEXEL));
    const j0 = Math.max(0, Math.floor((c.z - R - this.winZ) / TEXEL));
    const j1 = Math.min(N - 1, Math.ceil((c.z + R - this.winZ) / TEXEL));
    if (i0 > i1 || j0 > j1) return;
    const s = c.seed;
    for (let j = j0; j <= j1; j++) {
      const z = this.winZ + (j + 0.5) * TEXEL - c.z;
      for (let i = i0; i <= i1; i++) {
        const x = this.winX + (i + 0.5) * TEXEL - c.x;
        const d = Math.sqrt(x * x + z * z);
        // ragged rim: radius wobbles with the angle
        const a = Math.atan2(z, x);
        const rr = c.r * (1 + 0.16 * Math.sin(a * 5 + s) + 0.09 * Math.sin(a * 11 + s * 1.7));
        if (d > rr * 1.25) continue;
        const t = d <= rr * 0.55 ? 1 : d >= rr * 1.25 ? 0 : 1 - (d - rr * 0.55) / (rr * 0.7);
        const v = Math.round(255 * c.k * t);
        const idx = j * N + i;
        if (v > data[idx]) data[idx] = v;
      }
    }
    NEON_BURN.tex.needsUpdate = true;
  }

  dispose(): void {
    this.clear();
  }
}
