import type { GameContext } from '../../game/contracts';

/**
 * T8-N12 · the battlefield: a LOCAL frame (centre, axis = Iron → Ember, lateral), the flattest window near the asked
 * point (ground samples over the rotated 900 × 500 m rectangle), a lazily sampled 8 m height grid and the 4 m melee grid
 * (per-cell linked lists of soldiers) over the field's bounding box plus a margin (the truce chase runs off the field).
 * field coords (u, v): world = c + a·u + p·v, a = (ax, az), p = (−az, ax).
 */

const HC = 8;
const MC = 4;

export class Field {
  cx = 0;
  cz = 0;
  ax = 1;
  az = 0;
  /** Mean ground height of the window. */
  y0 = 0;
  // the height grid (LOCAL, axis aligned)
  hx0 = 0;
  hz0 = 0;
  hn = 0;
  hm = 0;
  h: Float32Array = new Float32Array(0);
  // the melee grid (LOCAL, axis aligned)
  gx0 = 0;
  gz0 = 0;
  gn = 0;
  gm = 0;
  head: Int32Array = new Int32Array(0);

  constructor(private ctx: GameContext) {}

  get px(): number {
    return -this.az;
  }
  get pz(): number {
    return this.ax;
  }

  /** World (LOCAL) x of field point (u, v). */
  wx(u: number, v: number): number {
    return this.cx + this.ax * u - this.az * v;
  }
  wz(u: number, v: number): number {
    return this.cz + this.az * u + this.ax * v;
  }
  /** Field u / v of a LOCAL point. */
  uOf(x: number, z: number): number {
    return (x - this.cx) * this.ax + (z - this.cz) * this.az;
  }
  vOf(x: number, z: number): number {
    return -(x - this.cx) * this.az + (z - this.cz) * this.ax;
  }

  private raw(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private wet(x: number, z: number): boolean {
    try {
      return !!this.ctx.world.isDeepWater?.(x, z);
    } catch {
      return false;
    }
  }

  /**
   * Pick the flattest window within ~240 m of (x, z) for a W × D field along axis (ax, az); sets the frame and the grids.
   * Returns false when everything near is water.
   */
  place(x: number, z: number, ax: number, az: number, W: number, D: number, margin: number): boolean {
    const l = Math.sqrt(ax * ax + az * az) || 1;
    this.ax = ax / l;
    this.az = az / l;
    let best = Infinity, bx = x, bz = z, by = 0;
    const rings = [0, 90, 180, 260];
    for (const r of rings) {
      const n = r === 0 ? 1 : 8;
      for (let k = 0; k < n; k++) {
        const a = (k / n) * Math.PI * 2;
        const qx = x + Math.cos(a) * r, qz = z + Math.sin(a) * r;
        let s = 0, s2 = 0, c = 0, wet = 0;
        for (let i = 0; i <= 8; i++) {
          for (let j = 0; j <= 4; j++) {
            const u = (i / 8 - 0.5) * D * 1.2, v = (j / 4 - 0.5) * W;
            const px = qx + this.ax * u - this.az * v, pz = qz + this.az * u + this.ax * v;
            if (this.wet(px, pz)) wet++;
            const g = this.raw(px, pz);
            s += g;
            s2 += g * g;
            c++;
          }
        }
        const mean = s / c;
        const sd = Math.sqrt(Math.max(0, s2 / c - mean * mean));
        const score = sd + wet * 25 + r * 0.01;
        if (score < best) {
          best = score;
          bx = qx;
          bz = qz;
          by = mean;
        }
      }
      if (best < 1.5) break;
    }
    if (best > 25 * 20) return false;
    this.cx = bx;
    this.cz = bz;
    this.y0 = by;
    // bounding box of the rotated field + margin
    const hu = D * 0.6, hv = W * 0.5;
    const ex = Math.abs(this.ax) * hu + Math.abs(this.az) * hv + margin;
    const ez = Math.abs(this.az) * hu + Math.abs(this.ax) * hv + margin;
    this.hx0 = bx - ex;
    this.hz0 = bz - ez;
    this.hn = Math.ceil((ex * 2) / HC) + 1;
    this.hm = Math.ceil((ez * 2) / HC) + 1;
    this.h = new Float32Array(this.hn * this.hm).fill(NaN);
    this.gx0 = bx - ex;
    this.gz0 = bz - ez;
    this.gn = Math.ceil((ex * 2) / MC) + 1;
    this.gm = Math.ceil((ez * 2) / MC) + 1;
    this.head = new Int32Array(this.gn * this.gm).fill(-1);
    return true;
  }

  private hAt(i: number, j: number): number {
    if (i < 0) i = 0;
    else if (i >= this.hn) i = this.hn - 1;
    if (j < 0) j = 0;
    else if (j >= this.hm) j = this.hm - 1;
    const k = j * this.hn + i;
    let v = this.h[k];
    if (v !== v) {
      v = this.raw(this.hx0 + i * HC, this.hz0 + j * HC);
      this.h[k] = v;
    }
    return v;
  }

  /** Ground height at a LOCAL point (bilinear on the lazy 8 m grid; outside it: a direct sample). */
  ground(x: number, z: number): number {
    const fx = (x - this.hx0) / HC, fz = (z - this.hz0) / HC;
    if (fx < 0 || fz < 0 || fx >= this.hn - 1 || fz >= this.hm - 1) return this.raw(x, z);
    const i = fx | 0, j = fz | 0;
    const tx = fx - i, tz = fz - j;
    const a = this.hAt(i, j), b = this.hAt(i + 1, j), c = this.hAt(i, j + 1), d = this.hAt(i + 1, j + 1);
    return (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz;
  }

  /** Melee cell of a LOCAL point (−1 outside). */
  cell(x: number, z: number): number {
    const i = Math.floor((x - this.gx0) / MC), j = Math.floor((z - this.gz0) / MC);
    if (i < 0 || j < 0 || i >= this.gn || j >= this.gm) return -1;
    return j * this.gn + i;
  }

  cellI(x: number): number {
    return Math.floor((x - this.gx0) / MC);
  }
  cellJ(z: number): number {
    return Math.floor((z - this.gz0) / MC);
  }

  shift(dx: number, dz: number): void {
    this.cx -= dx;
    this.cz -= dz;
    this.hx0 -= dx;
    this.hz0 -= dz;
    this.gx0 -= dx;
    this.gz0 -= dz;
  }
}

export const MELEE_CELL = MC;
