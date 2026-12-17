import { CRYSTAL_UNIFORMS } from '../../terrain/material';

/**
 * B13 · the hum you can see: up to 4 rings of light running across every crystal surface (CRYSTAL_UNIFORMS: the
 * terrain glass scatter, the crystal giants, arches, shards). A ring grows at `speed` m/s and fades over its life; a
 * charge (speed 0, radius 0, wide) makes the crystals around a point burn (lightning rods). LOCAL x / z, shifted on
 * originShift. The oldest slot is reused when all four are busy.
 */
interface Pulse {
  x: number;
  z: number;
  r: number;
  speed: number;
  width: number;
  cr: number;
  cg: number;
  cb: number;
  peak: number;
  t: number;
  life: number;
  /** charge: intensity ramps UP over the life, then drops at once */
  ramp: boolean;
}

export class Pulses {
  private p: (Pulse | null)[] = [null, null, null, null];
  private pool: Pulse[] = [];

  /** A ring from (x, z) LOCAL at `speed` m/s for `life` s, colour 0xRRGGBB (linear-ish), peak intensity. */
  ring(x: number, z: number, speed: number, life: number, color: number, peak = 2.2, width = 28, r0 = 0): void {
    const q = this.slot();
    q.x = x;
    q.z = z;
    q.r = r0;
    q.speed = speed;
    q.width = width;
    q.cr = ((color >> 16) & 255) / 255;
    q.cg = ((color >> 8) & 255) / 255;
    q.cb = (color & 255) / 255;
    q.peak = peak;
    q.t = 0;
    q.life = life;
    q.ramp = false;
  }

  /** Crystals within ~`radius` m of (x, z) burn brighter and brighter for `life` s (a charge). */
  charge(x: number, z: number, radius: number, life: number, color: number, peak = 3): void {
    this.ring(x, z, 0, life, color, peak, radius, 0);
    const q = this.last!;
    q.ramp = true;
  }

  private last: Pulse | null = null;
  private slot(): Pulse {
    let best = -1;
    let bt = -1;
    for (let i = 0; i < 4; i++) {
      const q = this.p[i];
      if (!q) {
        best = i;
        break;
      }
      const age = q.t / Math.max(0.01, q.life);
      if (age > bt) {
        bt = age;
        best = i;
      }
    }
    let q = this.p[best];
    if (!q) q = this.pool.pop() ?? { x: 0, z: 0, r: 0, speed: 0, width: 1, cr: 1, cg: 1, cb: 1, peak: 1, t: 0, life: 1, ramp: false };
    this.p[best] = q;
    this.last = q;
    return q;
  }

  get active(): number {
    let n = 0;
    for (const q of this.p) if (q) n++;
    return n;
  }

  update(dt: number): void {
    const P = CRYSTAL_UNIFORMS.uCrPulse.value;
    const C = CRYSTAL_UNIFORMS.uCrPulseC.value;
    for (let i = 0; i < 4; i++) {
      const q = this.p[i];
      if (!q) {
        P[i].w = 0;
        continue;
      }
      q.t += dt;
      q.r += q.speed * dt;
      if (q.t >= q.life) {
        this.pool.push(q);
        this.p[i] = null;
        P[i].w = 0;
        continue;
      }
      const a = q.t / q.life;
      const k = q.ramp ? Math.pow(a, 1.6) * (0.75 + 0.25 * Math.sin(q.t * 23)) : Math.min(1, q.t * 8) * (1 - a) * (1 - a);
      P[i].set(q.x, q.z, q.r, q.width);
      C[i].set(q.cr, q.cg, q.cb, q.peak * k);
    }
  }

  shift(dx: number, dz: number): void {
    for (const q of this.p) {
      if (!q) continue;
      q.x -= dx;
      q.z -= dz;
    }
  }

  clear(): void {
    for (let i = 0; i < 4; i++) {
      const q = this.p[i];
      if (q) this.pool.push(q);
      this.p[i] = null;
      CRYSTAL_UNIFORMS.uCrPulse.value[i].w = 0;
    }
  }
}
