import type { GameContext, MapOverlay, MapStrokeOverlay } from '../../game/contracts';

/**
 * ASK-T6-mxrdkz22 · U02 map overlays: features draw their own strokes on the map (`ctx.nav.addOverlay(owner, o)` →
 * remove fn). ABSOLUTE coordinates, so nothing shifts with the origin. The renderer reads every overlay live (no
 * copies); `stamp()` changes when one is added / removed / bumps its version, so the open map redraws only then.
 */
interface Entry {
  owner: string;
  o: MapOverlay;
}

const list: Entry[] = [];
let addRemove = 0;

export const mapOverlays = {
  add(owner: string, o: MapOverlay): () => void {
    const e: Entry = { owner, o };
    list.push(e);
    addRemove++;
    return () => {
      const i = list.indexOf(e);
      if (i < 0) return;
      list.splice(i, 1);
      addRemove++;
    };
  },
  /** Every overlay of an owner goes. */
  clear(owner: string): void {
    for (let i = list.length - 1; i >= 0; i--) if (list[i].owner === owner) list.splice(i, 1), addRemove++;
  },
  get count(): number {
    return list.length;
  },
  at(i: number): MapOverlay {
    return list[i].o;
  },
  owner(i: number): string {
    return list[i].owner;
  },
  /** Changes when anything to draw changed (add / remove / a version bump). */
  stamp(): number {
    let s = addRemove * 1e6;
    for (let i = 0; i < list.length; i++) s += list[i].o.version ?? 0;
    return s;
  },
  /** True while an overlay grew in the last `s` seconds (its ember pulses: keep redrawing). */
  anyHot(now: number, s = 1.5): boolean {
    for (let i = 0; i < list.length; i++) {
      const h = list[i].o.hot;
      if (h !== undefined && now - h < s) return true;
    }
    return false;
  },
  /** Agent summary: owner → overlays / pairs. */
  summary(): Record<string, { overlays: number; points: number }> {
    const out: Record<string, { overlays: number; points: number }> = {};
    for (const e of list) {
      const r = (out[e.owner] ??= { overlays: 0, points: 0 });
      r.overlays++;
      r.points += e.o.count ?? (e.o.points.length >> 1);
    }
    return out;
  },
};

/**
 * A growing log of segments drawn as ONE stroke overlay (burnt cords, tyre trails…). `seg()` takes LOCAL x/z (the
 * log adds ctx.origin.offset); a segment starting where the last one ended extends the strand, else a NaN pair
 * lifts the pen. Full → the oldest quarter goes. Registers itself with ctx.nav.addOverlay on the first segment (no-op
 * when the nav has no overlays). No per-call allocation.
 */
export class StrokeLog {
  readonly overlay: MapStrokeOverlay;
  private readonly pts: Float64Array;
  private n = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private remove: (() => void) | null = null;

  constructor(
    private ctx: GameContext,
    private owner: string,
    style: Omit<MapStrokeOverlay, 'kind' | 'points' | 'count' | 'version' | 'hot'>,
    private maxPairs = 6000,
    /** Joins a new segment to the strand when its start is within this many metres of the last end. */
    private joinM = 0.75,
  ) {
    this.pts = new Float64Array(maxPairs * 2);
    this.overlay = { kind: 'stroke', points: this.pts, count: 0, version: 0, ...style };
  }

  /** A burnt / drawn segment from (ax, az) to (bx, bz), LOCAL coordinates. */
  seg(ax: number, az: number, bx: number, bz: number): void {
    const off = this.ctx.origin?.offset;
    const ox = off ? off.x : 0;
    const oz = off ? off.z : 0;
    ax += ox;
    az += oz;
    bx += ox;
    bz += oz;
    const j = this.joinM;
    // the reverse direction joins too (a flame running the other way along the same strand)
    if (Math.abs(bx - this.lastX) < j && Math.abs(bz - this.lastZ) < j) {
      const tx = ax, tz = az;
      ax = bx;
      az = bz;
      bx = tx;
      bz = tz;
    }
    const join = Math.abs(ax - this.lastX) < j && Math.abs(az - this.lastZ) < j;
    if (this.n + (join ? 1 : 3) > this.maxPairs) this.drop();
    const p = this.pts;
    if (!join) {
      if (this.n > 0) {
        p[this.n * 2] = NaN;
        p[this.n * 2 + 1] = NaN;
        this.n++;
      }
      p[this.n * 2] = ax;
      p[this.n * 2 + 1] = az;
      this.n++;
    }
    p[this.n * 2] = bx;
    p[this.n * 2 + 1] = bz;
    this.n++;
    this.lastX = bx;
    this.lastZ = bz;
    const o = this.overlay;
    o.count = this.n;
    o.version = (o.version ?? 0) + 1;
    o.hot = performance.now() / 1000;
    if (!this.remove) this.remove = this.ctx.nav?.addOverlay?.(this.owner, o) ?? null;
  }

  get pairs(): number {
    return this.n;
  }

  /** Forget every stroke (the overlay stays registered, empty). */
  clear(): void {
    this.n = 0;
    this.lastX = this.lastZ = NaN;
    this.overlay.count = 0;
    this.overlay.version = (this.overlay.version ?? 0) + 1;
    this.overlay.hot = undefined;
  }

  dispose(): void {
    this.remove?.();
    this.remove = null;
    this.n = 0;
  }

  /** Drop the oldest quarter (cut at a pen-up when there is one close by). */
  private drop(): void {
    const p = this.pts;
    let cut = this.n >> 2;
    for (let i = cut; i < Math.min(this.n, cut + 256); i++) {
      if (Number.isNaN(p[i * 2])) {
        cut = i + 1;
        break;
      }
    }
    p.copyWithin(0, cut * 2, this.n * 2);
    this.n -= cut;
  }
}

/** ASK-T6-mxrdkz22: the fuse cords' scorch strokes on the map, by cord kind (0 detcord, 1 slow fuse, 2 thermite). */
export const FUSE_SCORCH: readonly Omit<MapStrokeOverlay, 'kind' | 'points' | 'count' | 'version' | 'hot'>[] = [
  { color: '#2b1712', glow: '#ff4a2a', width: 2.4, widthM: 3.2 },
  { color: '#3a2b25', glow: '#ffa63a', width: 1.6, widthM: 0.9 },
  { color: '#6e2408', glow: '#ffd060', width: 2, widthM: 1.5 },
];
