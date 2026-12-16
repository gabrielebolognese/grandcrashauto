import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';
import { fxKit } from '../meteors/util';

/**
 * D08 effects on the fx particle kit (GPU pools: 0 extra draw calls): fire geysers out of manholes, horizontal jet
 * fires from ruptured pipes, the storage-sphere fireball column (BLEVE mushroom), leak shimmer. ABSOLUTE positions
 * (local computed per emission), so the floating origin never touches them.
 */

const MAXG = 48;

interface Geyser {
  live: boolean;
  ax: number; y: number; az: number;
  h: number; life: number; t: number; acc: number;
  /** 0 = geyser up, 1 = jet sideways (dx, dz), 2 = BLEVE column */
  mode: number;
  dx: number; dz: number;
  r: number;
}

const rr = (a: number, b: number) => a + Math.random() * (b - a);

export class GasFx {
  private g: Geyser[] = [];
  active = 0;

  constructor(private ctx: GameContext) {
    for (let i = 0; i < MAXG; i++) this.g.push({ live: false, ax: 0, y: 0, az: 0, h: 0, life: 0, t: 0, acc: 0, mode: 0, dx: 0, dz: 0, r: 0 });
  }

  private slot(): Geyser {
    let best = this.g[0];
    for (const g of this.g) {
      if (!g.live) return g;
      if (g.life - g.t < best.life - best.t) best = g;
    }
    return best;
  }

  /** Fire geyser out of a manhole (ABSOLUTE ax/az, y = street level). */
  geyser(ax: number, y: number, az: number, h: number, life: number): void {
    const g = this.slot();
    g.live = true;
    g.ax = ax;
    g.y = y;
    g.az = az;
    g.h = h;
    g.life = life;
    g.t = 0;
    g.acc = 0;
    g.mode = 0;
    g.r = 0.45;
  }

  /** A ruptured pipe's jet fire pointing along (dx, dz) (unit), `life` s. */
  jet(ax: number, y: number, az: number, dx: number, dz: number, len: number, life: number): void {
    const g = this.slot();
    g.live = true;
    g.ax = ax;
    g.y = y;
    g.az = az;
    g.h = len;
    g.life = life;
    g.t = 0;
    g.acc = 0;
    g.mode = 1;
    g.dx = dx;
    g.dz = dz;
    g.r = 0.6;
  }

  /** BLEVE: a rising fireball column (radius r) that rolls into a mushroom over `life` s. */
  column(ax: number, y: number, az: number, r: number, life: number): void {
    const g = this.slot();
    g.live = true;
    g.ax = ax;
    g.y = y;
    g.az = az;
    g.h = r;
    g.life = life;
    g.t = 0;
    g.acc = 0;
    g.mode = 2;
    g.r = r;
  }

  clear(): void {
    for (const g of this.g) g.live = false;
    this.active = 0;
  }

  update(dt: number): void {
    const k = fxKit(this.ctx);
    let n = 0;
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    for (const g of this.g) {
      if (!g.live) continue;
      g.t += dt;
      if (g.t >= g.life) {
        g.live = false;
        continue;
      }
      n++;
      if (!k) continue;
      const x = g.ax - o.x, z = g.az - o.z;
      const dc = Math.abs(x - cam.x) + Math.abs(z - cam.z);
      if (dc > 4000) continue;
      const u = g.t / g.life;
      const fade = u < 0.12 ? 1 : 1 - (u - 0.12) / 0.88;
      const far = dc > 900 ? 0.35 : 1;
      if (g.mode === 0) {
        g.acc += dt * 46 * k.q * far * (0.4 + 0.6 * fade);
        while (g.acc >= 1) {
          g.acc -= 1;
          const s = k.s.reset();
          s.x = x + rr(-g.r, g.r);
          s.y = g.y + 0.2;
          s.z = z + rr(-g.r, g.r);
          s.vx = rr(-1, 1);
          s.vy = g.h * rr(1.15, 1.6) * (0.55 + 0.45 * fade);
          s.vz = rr(-1, 1);
          s.drag = 1.25;
          s.life = rr(0.55, 0.95);
          s.size0 = rr(0.9, 1.6);
          s.size1 = rr(2.6, 4.2) * (0.6 + 0.4 * fade);
          s.rot = rr(0, 6.28);
          s.spin = rr(-2, 2);
          s.cell = Math.random() < 0.5 ? CELL.FLAME_A : CELL.FLAME_B;
          s.ramp = RAMP.FLAME;
          s.heat = 1.7;
          k.glow.emit(s, k.time);
        }
        if (Math.random() < dt * 5 * far) {
          const s = k.s.reset();
          s.x = x;
          s.y = g.y + g.h * 0.8;
          s.z = z;
          s.vy = rr(2, 4);
          s.vx = k.wind.x * 0.3;
          s.vz = k.wind.z * 0.3;
          s.drag = 0.4;
          s.life = rr(3, 5);
          s.size0 = 2;
          s.size1 = rr(6, 9);
          s.rot = rr(0, 6.28);
          s.spin = rr(-0.4, 0.4);
          s.cell = CELL.SMOKE_A;
          s.ramp = RAMP.SMOKE_DARK;
          s.a = 0.55;
          k.main.emit(s, k.time);
        }
      } else if (g.mode === 1) {
        g.acc += dt * 40 * k.q * far * fade;
        while (g.acc >= 1) {
          g.acc -= 1;
          const s = k.s.reset();
          s.x = x;
          s.y = g.y;
          s.z = z;
          const sp = g.h * rr(1.6, 2.2);
          s.vx = g.dx * sp + rr(-1.5, 1.5);
          s.vy = rr(0.5, 2.5);
          s.vz = g.dz * sp + rr(-1.5, 1.5);
          s.ay = 4;
          s.drag = 1.4;
          s.life = rr(0.45, 0.8);
          s.size0 = rr(0.8, 1.4);
          s.size1 = rr(3, 5);
          s.rot = rr(0, 6.28);
          s.spin = rr(-3, 3);
          s.stretch = 0.6;
          s.cell = Math.random() < 0.5 ? CELL.FLAME_A : CELL.FLAME_B;
          s.ramp = RAMP.FLAME;
          s.heat = 1.9;
          k.glow.emit(s, k.time);
        }
      } else {
        // BLEVE column: fat fireballs rising, the head spreading into a cap
        g.acc += dt * (u < 0.5 ? 70 : 26) * k.q * far;
        const R = g.r;
        const rise = Math.min(1, g.t / 4);
        while (g.acc >= 1) {
          g.acc -= 1;
          const s = k.s.reset();
          const head = Math.random() < 0.55;
          const a = rr(0, 6.28);
          const rad = head ? R * rr(0.2, 0.9) * (0.6 + rise) : R * rr(0, 0.25);
          s.x = x + Math.cos(a) * rad;
          s.z = z + Math.sin(a) * rad;
          s.y = g.y + (head ? R * (0.6 + 2.2 * rise) : R * rr(0, 1.8) * rise);
          s.vx = Math.cos(a) * (head ? R * 0.12 : 1);
          s.vz = Math.sin(a) * (head ? R * 0.12 : 1);
          s.vy = head ? R * 0.18 : R * 0.35;
          s.drag = 0.5;
          s.life = rr(1.4, 2.6);
          s.size0 = R * rr(0.25, 0.45);
          s.size1 = R * rr(0.6, 0.95) * (1 - 0.5 * u);
          s.rot = rr(0, 6.28);
          s.spin = rr(-0.6, 0.6);
          s.cell = Math.random() < 0.5 ? CELL.BILLOW : CELL.FLAME_A;
          s.ramp = u < 0.45 ? RAMP.FIREBALL : RAMP.FIRE_SMOKE;
          s.heat = u < 0.45 ? 1.8 : 1.1;
          k.glow.emit(s, k.time);
        }
        if (Math.random() < dt * 8 * far) {
          const s = k.s.reset();
          const a = rr(0, 6.28);
          s.x = x + Math.cos(a) * R * 0.5;
          s.z = z + Math.sin(a) * R * 0.5;
          s.y = g.y + R * (1.5 + 2 * rise);
          s.vy = R * 0.08;
          s.vx = Math.cos(a) * R * 0.05 + k.wind.x * 0.4;
          s.vz = Math.sin(a) * R * 0.05 + k.wind.z * 0.4;
          s.drag = 0.15;
          s.life = rr(12, 18);
          s.size0 = R * 0.8;
          s.size1 = R * 2.2;
          s.rot = rr(0, 6.28);
          s.spin = rr(-0.1, 0.1);
          s.cell = CELL.BILLOW;
          s.ramp = RAMP.SMOKE_DARK;
          s.a = 0.8;
          k.main.emit(s, k.time);
        }
      }
    }
    this.active = n;
  }

  /** A faint heat shimmer puff (leaking gas) at LOCAL x/y/z, strength 0..1. */
  shimmer(x: number, y: number, z: number, strength: number, size: number): void {
    const k = fxKit(this.ctx);
    if (!k) return;
    const s = k.s.reset();
    s.x = x + rr(-size, size) * 0.4;
    s.y = y + rr(0.2, 1.2);
    s.z = z + rr(-size, size) * 0.4;
    s.vx = k.wind.x * 0.25 + rr(-0.3, 0.3);
    s.vy = rr(0.2, 0.6);
    s.vz = k.wind.z * 0.25 + rr(-0.3, 0.3);
    s.drag = 0.6;
    s.life = rr(1.6, 2.6);
    s.size0 = size * 0.5;
    s.size1 = size * 1.1;
    s.rot = rr(0, 6.28);
    s.spin = rr(-0.3, 0.3);
    s.cell = CELL.WISP;
    s.ramp = RAMP.HEAT;
    s.tint(0.78, 0.9, 0.72, 0.1 + 0.18 * strength);
    k.main.emit(s, k.time);
  }
}

