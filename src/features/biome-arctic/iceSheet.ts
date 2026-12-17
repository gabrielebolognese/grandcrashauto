import type { GameContext } from '../../game/contracts';
import { G, RAPIER as R, groups } from '../../core/Physics';
import { newWaterInfo, waterInfoAbs } from '../../terrain/gen/water';
import { SEA_ICE } from '../../world/env/seaIce';
import '../../world/env/api';
import { CFG } from './config';
import { OPEN_AT, type CrackMask } from './crackMask';

interface Row {
  /** collider handles (plain numbers: Rapier handles are bit-cast f64) */
  cols: number[];
  /** solid runs, ABSOLUTE x pairs [x0, x1) */
  runs: number[];
  queued: boolean;
}

/** T6's thin-ice sheets (duck type: their own colliders win wherever they froze the water). */
interface SheetLike {
  ready: boolean;
  thawing: boolean;
  tileAtAbs(ax: number, az: number): number;
}

const WI = newWaterInfo();

/**
 * B08 · the sea-ice PHYSICS under the ocean's ice style: within `CFG.ice.radius` (200 m) of the focus, rows of 8 m
 * (along Z) of fixed parentless cuboids (top = the active water body's level + SEA_ICE.top, 1 m thick, tagged
 * ground / snow, low friction), each row cut into runs along X at the crack mask's 2 m resolution: open water (leads,
 * blast holes, torn cracks: mask ≥ 200 in 2 of a column's 4 texel rows), land (the ocean's baked depth < 0.4 m) and
 * T6's thin-ice sheets (their own colliders) are gaps. ≤ 160 colliders (nearest rows first). Recentred every 32 m of
 * focus travel; rows rebuilt ≤ 8 per physics step (a blast rebuilds its rows at once). Rows are ABSOLUTE; the
 * colliders are shifted by core on an origin shift.
 */
export class IceTiles {
  readonly rows = new Map<number, Row>();
  /** ABSOLUTE window centre (snapped), NaN = none. */
  cx = NaN;
  cz = NaN;
  active = false;
  level = 0;
  colliders = 0;
  private queue: number[] = [];
  private depthCache = new Map<number, number>();
  private sheets: () => readonly SheetLike[] = () => [];

  constructor(
    private ctx: GameContext,
    private mask: CrackMask,
  ) {}

  setSheets(fn: () => readonly SheetLike[]): void {
    this.sheets = fn;
  }

  get top(): number {
    return this.level + SEA_ICE.top;
  }

  get radius(): number {
    return CFG.ice.radius * (this.ctx.quality.level === 'low' ? 0.7 : 1);
  }

  /** Intact ice at ABSOLUTE (ax, az) right now (a standing run). */
  solidAtAbs(ax: number, az: number): boolean {
    if (!this.active) return false;
    const r = this.rows.get(Math.floor(az / CFG.ice.row));
    if (!r) return false;
    const R = r.runs;
    for (let k = 0; k < R.length; k += 2) if (ax >= R[k] && ax < R[k + 1]) return true;
    return false;
  }

  /** Switch the whole sheet on / off (off: every collider goes). */
  setActive(on: boolean, level: number): void {
    if (on && this.active && Math.abs(level - this.level) > 0.05) {
      // another body (sea ↔ a lake): rebuild everything at the new level
      this.level = level;
      this.cx = NaN;
      this.clearRows();
    }
    this.level = level;
    if (on === this.active) return;
    this.active = on;
    if (!on) {
      this.clearRows();
      this.cx = NaN;
    }
  }

  private clearRows(): void {
    for (const [, r] of this.rows) this.dropCols(r);
    this.rows.clear();
    this.queue.length = 0;
    this.depthCache.clear();
  }

  private dropCols(r: Row): void {
    const ph = this.ctx.physics;
    const w = ph.world;
    for (let k = 0; k < r.cols.length; k++) {
      const c = w.getCollider(r.cols[k]);
      if (c) ph.removeCollider(c);
    }
    this.colliders -= r.cols.length;
    r.cols.length = 0;
  }

  /** Recentre on the ABSOLUTE focus (every `step` m): rows that left go, the others are re-cut (nearest first). */
  place(fx: number, fz: number): void {
    if (!this.active) return;
    const step = CFG.ice.step;
    const cx = Math.round(fx / step) * step;
    const cz = Math.round(fz / step) * step;
    if (cx === this.cx && cz === this.cz) return;
    this.cx = cx;
    this.cz = cz;
    const T = CFG.ice.row;
    const R = this.radius;
    const j0 = Math.floor((cz - R) / T);
    const j1 = Math.floor((cz + R) / T);
    for (const [j, r] of this.rows) {
      if (j < j0 || j > j1) {
        this.dropCols(r);
        this.rows.delete(j);
      }
    }
    if (this.depthCache.size > 20000) this.depthCache.clear();
    this.queue.length = 0;
    for (let j = j0; j <= j1; j++) {
      let r = this.rows.get(j);
      if (!r) {
        r = { cols: [], runs: [], queued: false };
        this.rows.set(j, r);
      }
      r.queued = true;
      this.queue.push(j);
    }
    // nearest rows first (the one under the focus is rebuilt in this very step)
    const mid = Math.floor(fz / T);
    this.queue.sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid));
  }

  /** Rows overlapping an ABSOLUTE z range are re-cut now (a blast, a break-through) or soon. */
  invalidate(z0: number, z1: number, now: boolean): void {
    if (!this.active) return;
    const T = CFG.ice.row;
    const ja = Math.floor(z0 / T);
    const jb = Math.floor(z1 / T);
    for (let j = ja; j <= jb; j++) {
      const r = this.rows.get(j);
      if (!r) continue;
      if (now) {
        this.build(j, r);
        continue;
      }
      if (!r.queued) {
        r.queued = true;
        this.queue.unshift(j);
      }
    }
  }

  /** Physics step: rebuild up to `rowsPerStep` queued rows. */
  step(): void {
    if (!this.active) return;
    let n = CFG.ice.rowsPerStep;
    while (n > 0 && this.queue.length) {
      const j = this.queue.shift()!;
      const r = this.rows.get(j);
      if (!r || !r.queued) continue;
      this.build(j, r);
      n--;
    }
  }

  /** Water depth under the active level at ABSOLUTE (ax, az): the ocean's bake, else the pure water function. */
  private depthAt(ax: number, az: number): number {
    const o = this.ctx.origin.offset;
    const aw = this.ctx.env.activeWater;
    // the ocean's bake is for ITS body: only when that is our level
    if (aw && Math.abs(aw.level - this.level) < 0.5) {
      const d = this.ctx.env.bakedWaterDepthAt?.(ax - o.x, az - o.z) ?? NaN;
      if (d === d) return d;
    }
    const ci = Math.floor(ax / 8);
    const cj = Math.floor(az / 8);
    const key = ci * 1048576 + cj;
    const c = this.depthCache.get(key);
    if (c !== undefined) return c;
    let v = -1;
    try {
      waterInfoAbs(ci * 8 + 4, cj * 8 + 4, WI);
      if (WI.kind !== 'none' && WI.kind !== 'river' && Math.abs(WI.level - this.level) < 0.5) v = WI.depth;
    } catch {
      v = -1;
    }
    this.depthCache.set(key, v);
    return v;
  }

  private colOpen(ax: number, z0: number, sheets: readonly SheetLike[]): boolean {
    const M = this.mask;
    let open = 0;
    // 4 texel rows per 8 m row: open when 2 of them are
    for (let s = 0; s < 4; s++) if (M.valueAt(ax, z0 + 1 + s * 2) >= OPEN_AT) open++;
    if (open >= 2) return true;
    if (this.depthAt(ax, z0 + 4) < CFG.ice.minDepth) return true;
    for (let k = 0; k < sheets.length; k++) {
      const S = sheets[k];
      if (S.ready && !S.thawing && S.tileAtAbs(ax, z0 + 4) >= 0) return true;
    }
    return false;
  }

  private build(j: number, r: Row): void {
    r.queued = false;
    this.dropCols(r);
    r.runs.length = 0;
    const I = CFG.ice;
    const T = I.row;
    const R = this.radius;
    const z0 = j * T;
    const dz = z0 + T / 2 - this.cz;
    if (Math.abs(dz) > R) return;
    if (this.colliders >= I.maxColliders) return;
    const half = Math.sqrt(R * R - dz * dz);
    const cs = I.col;
    const xa = Math.floor((this.cx - half) / cs) * cs;
    const xb = Math.ceil((this.cx + half) / cs) * cs;
    let sheets: readonly SheetLike[] = [];
    try {
      sheets = this.sheets();
    } catch {
      sheets = [];
    }
    const ph = this.ctx.physics;
    const o = this.ctx.origin.offset;
    const top = this.top;
    const hy = I.thick / 2;
    let runStart = NaN;
    for (let x = xa; x <= xb; x += cs) {
      const solid = x < xb && !this.colOpen(x + cs / 2, z0, sheets);
      if (solid) {
        if (runStart !== runStart) runStart = x;
        continue;
      }
      if (runStart === runStart) {
        const x0 = runStart;
        const x1 = x;
        runStart = NaN;
        if (x1 - x0 < cs * 2 - 0.01) continue; // a lone 2 m sliver: let it go
        if (this.colliders >= I.maxColliders) continue;
        const desc = R_desc((x1 - x0) / 2, hy, T / 2)
          .setTranslation((x0 + x1) / 2 - o.x, top - hy, z0 + T / 2 - o.z)
          .setFriction(I.friction)
          .setRestitution(0.05)
          .setCollisionGroups(groups(G.WORLD));
        const c = ph.world.createCollider(desc);
        ph.tag(c, { kind: 'ground', material: 'snow', data: { seaIce: 1 } });
        r.cols.push(c.handle);
        r.runs.push(x0, x1);
        this.colliders++;
      }
    }
  }

  /** Quick stats for the state / commands. */
  stats(): { rows: number; colliders: number; queued: number } {
    return { rows: this.rows.size, colliders: this.colliders, queued: this.queue.length };
  }

  dispose(): void {
    this.clearRows();
    this.active = false;
  }
}

function R_desc(hx: number, hy: number, hz: number) {
  return R.ColliderDesc.cuboid(hx, hy, hz);
}
