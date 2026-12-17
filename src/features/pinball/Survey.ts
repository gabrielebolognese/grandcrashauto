import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { townsInRect, type TownSite } from '../towns/gen';
import { PINBALL } from './config';
import type { TableFrame } from './Table';

/**
 * T6-N06 · the hillside survey (sliced through ctx.tasks, deterministic: ABSOLUTE samples only): candidate 1.8 km
 * lines 3–6 km NE of the city, 12 headings each, scored by the slope along the line (4–9°, 6.5° best) and how
 * rough the ground is under it (leg lengths); wet / city / highway lines are out. Pass 2 walks the ranked list best
 * first and keeps the first one 300 m clear of every S05 town.
 */

export function groundAbs(ctx: GameContext, ax: number, az: number): number {
  const off = ctx.origin.offset;
  try {
    const g = ctx.world.groundHeightAt(ax - off.x, az - off.z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

/** The table's height so the shortest leg is ≥ minLeg (ABSOLUTE frame, bottom-centre of the playfield). */
export function fitHeight(ctx: GameContext, ax: number, az: number, yaw: number): number {
  const t = (PINBALL.tiltDeg * Math.PI) / 180;
  const fx = Math.sin(yaw), fz = Math.cos(yaw);
  const rx = Math.cos(yaw), rz = -Math.sin(yaw);
  let ay = -Infinity;
  for (let i = 0; i <= 8; i++) {
    const s = -60 + (1660 * i) / 8;
    const along = s * Math.cos(t);
    const rise = s * Math.sin(t) - 12;
    for (const u of [-330, 0, 330]) {
      const g = groundAbs(ctx, ax + fx * along + rx * u, az + fz * along + rz * u);
      ay = Math.max(ay, g + PINBALL.survey.minLeg - rise);
    }
  }
  return Math.max(ay, CONFIG.world.waterLevel + 25);
}

interface Ranked { ax: number; az: number; yaw: number; score: number }

export class Survey {
  done = false;
  best: TableFrame | null = null;
  private i = 0;
  private k = 0;
  private readonly cands: { ax: number; az: number; yaw: number }[] = [];
  private readonly ranked: Ranked[] = [];
  private readonly towns: TownSite[] = [];

  constructor(private ctx: GameContext) {
    const S = PINBALL.survey;
    for (let r = S.minR; r <= S.maxR; r += 750) {
      for (let b = 20; b <= 70; b += 12.5) {
        const phi = (b * Math.PI) / 180; // bearing from north toward east
        const cx = Math.sin(phi) * r, cz = -Math.cos(phi) * r;
        for (let h = 0; h < 12; h++) this.cands.push({ ax: cx, az: cz, yaw: (h / 12) * Math.PI * 2 });
      }
    }
  }

  step(n = 8): boolean {
    if (this.done) return true;
    const S = PINBALL.survey;
    const ctx = this.ctx;
    if (this.i < this.cands.length) {
      for (let j = 0; j < n && this.i < this.cands.length; j++, this.i++) {
        const c = this.cands[this.i];
        const fx = Math.sin(c.yaw), fz = Math.cos(c.yaw);
        // bottom + top of a 1.8 km line centred on the candidate
        const bx = c.ax - fx * 900, bz = c.az - fz * 900;
        const gs: number[] = [];
        let wet = false, bad = false;
        for (let s = 0; s <= 8; s++) {
          const x = bx + fx * 225 * s, z = bz + fz * 225 * s;
          const g = groundAbs(ctx, x, z);
          if (g < CONFIG.world.waterLevel + 2) wet = true;
          const cb = CONFIG.world.cityBounds;
          if (x > cb.minX - 400 && x < cb.maxX + 400 && z > cb.minZ - 400 && z < cb.maxZ + 400) bad = true;
          try {
            const off = ctx.origin.offset;
            for (const u of [-360, 360]) if (ctx.highways?.isOnHighway(x + Math.cos(c.yaw) * u - off.x, z - Math.sin(c.yaw) * u - off.z)) bad = true;
            if (ctx.highways?.isOnHighway(x - off.x, z - off.z)) bad = true;
          } catch {
            /* highways not ready: ignore */
          }
          gs.push(g);
        }
        if (wet || bad) continue;
        const slope = (gs[8] - gs[0]) / 1800;
        const deg = (Math.atan(slope) * 180) / Math.PI;
        let rough = 0;
        for (let s = 0; s <= 8; s++) rough = Math.max(rough, Math.abs(gs[s] - (gs[0] + (gs[8] - gs[0]) * (s / 8))));
        const off = deg < S.minDeg ? S.minDeg - deg : deg > S.maxDeg ? deg - S.maxDeg : 0;
        const score = off * 40 + Math.abs(deg - PINBALL.tiltDeg) * 4 + rough * 0.6;
        // the table's bottom = the line's low end (playfield rises with the hill)
        this.ranked.push({ ax: bx + fx * 100, az: bz + fz * 100, yaw: c.yaw, score });
      }
      if (this.i >= this.cands.length) this.ranked.sort((a, b) => a.score - b.score);
      return false;
    }
    if (this.k < this.ranked.length && this.k < 40) {
      const r = this.ranked[this.k++];
      if (this.clearOfTowns(r)) return this.choose(r);
      return false;
    }
    const f = this.ranked[0] ?? { ax: 2800, az: -3600, yaw: 0, score: 0 };
    return this.choose(f);
  }

  private choose(r: Ranked): boolean {
    this.best = { ax: r.ax, az: r.az, yaw: r.yaw, ay: fitHeight(this.ctx, r.ax, r.az, r.yaw) };
    this.done = true;
    return true;
  }

  private clearOfTowns(r: Ranked): boolean {
    const fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
    const x0 = r.ax, z0 = r.az, x1 = r.ax + fx * 1700, z1 = r.az + fz * 1700;
    const pad = 1200;
    const T = this.towns;
    T.length = 0;
    try {
      townsInRect(Math.min(x0, x1) - pad, Math.min(z0, z1) - pad, Math.max(x0, x1) + pad, Math.max(z0, z1) + pad, T);
    } catch {
      return true;
    }
    for (const t of T) {
      const dx = t.ax - x0, dz = t.az - z0;
      const s = Math.min(1700, Math.max(0, dx * fx + dz * fz));
      const ex = t.ax - (x0 + fx * s), ez = t.az - (z0 + fz * s);
      const reach = Math.max(400, t.len * 0.6) + 60;
      if (Math.sqrt(ex * ex + ez * ez) < reach + 360 + 300) return false;
    }
    return true;
  }
}
