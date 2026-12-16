import type { MapTarget, MapTargetKind } from './actions';
import { len2 } from '../../core/math';

/**
 * U02 slice C · pick modes for other features (X05 airstrikes, P06 bomber line, X06 laser path, H05 puppet aim, G04
 * spawn on the map): the map opens with a banner ("Pick where the meteor falls"), the player taps a point / draws a
 * line / taps a target, the map closes (unless keepOpen) and the callback gets ABSOLUTE coordinates (null = cancelled).
 * `ctx.features.map.pickPoint(cb, opts)` · `pickLine(cb, opts)` · `pickTarget(kinds, cb, opts)`. Owner: T2 (U02).
 */
export type MapPickKind = 'point' | 'line' | 'target';

/** An ABSOLUTE map point (LOCAL = absolute − ctx.origin.offset). */
export interface MapPoint {
  ax: number;
  az: number;
}

export interface MapPickOptions {
  /** Banner title ("Pick where the meteor falls"). */
  title?: string;
  /** Banner icon ('☄️'). */
  icon?: string;
  /** Smaller line under the title (default: how to pick on this device). */
  hint?: string;
  /** Start view: ABSOLUTE centre (+ px per metre); default: you, at the last zoom. */
  at?: { ax: number; az: number; ppm?: number };
  /** Keep the map open after the pick (default false: it closes and the game resumes before the callback). */
  keepOpen?: boolean;
  /** pickLine: at most this many points (2 = start + end only: P06's bomber run). Default CONFIG.nav.mapLineMaxPoints. */
  maxPoints?: number;
}

export type PickPointCb = (p: MapPoint | null) => void;
export type PickLineCb = (pts: MapPoint[] | null) => void;
export type PickTargetCb = (t: MapTarget | null) => void;

export interface PickState {
  kind: MapPickKind;
  kinds: readonly MapTargetKind[];
  opts: MapPickOptions;
  cb: (r: unknown) => void;
  /** Line points so far (ABSOLUTE). */
  pts: MapPoint[];
  /** The map was opened by this pick (cancel closes it again). */
  opened: boolean;
}

/**
 * Ramer–Douglas–Peucker on a flat [x0, y0, x1, y1…] screen polyline, then capped at `max` points by raising the
 * tolerance. Returns the kept indices (point index, not array index), first and last always kept.
 */
export function simplifyLine(xy: readonly number[], max: number, tol = 3): number[] {
  const n = xy.length >> 1;
  if (n <= 2) return n === 2 ? [0, 1] : n === 1 ? [0] : [];
  let t = tol;
  for (let pass = 0; pass < 12; pass++) {
    const keep = new Uint8Array(n);
    keep[0] = keep[n - 1] = 1;
    const stack: number[] = [0, n - 1];
    while (stack.length) {
      const b = stack.pop()!;
      const a = stack.pop()!;
      const ax = xy[a * 2];
      const ay = xy[a * 2 + 1];
      const dx = xy[b * 2] - ax;
      const dy = xy[b * 2 + 1] - ay;
      const len = len2(dx, dy) || 1;
      let best = -1;
      let bd = t;
      for (let i = a + 1; i < b; i++) {
        const d = Math.abs((xy[i * 2] - ax) * dy - (xy[i * 2 + 1] - ay) * dx) / len;
        if (d > bd) {
          bd = d;
          best = i;
        }
      }
      if (best >= 0) {
        keep[best] = 1;
        stack.push(a, best, best, b);
      }
    }
    const out: number[] = [];
    for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
    if (out.length <= max) return out;
    t *= 1.8;
  }
  return [0, n - 1];
}

/** Length of an ABSOLUTE polyline (m). */
export function lineLength(pts: readonly MapPoint[]): number {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += len2(pts[i].ax - pts[i - 1].ax, pts[i].az - pts[i - 1].az);
  return s;
}

/** A point `d` metres along an ABSOLUTE polyline (clamped to its ends), plus the compass heading there (deg). */
export function pointAlong(pts: readonly MapPoint[], d: number): { ax: number; az: number; heading: number } {
  if (!pts.length) return { ax: 0, az: 0, heading: 0 };
  let left = Math.max(0, d);
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const seg = len2(b.ax - a.ax, b.az - a.az);
    const hdg = ((Math.atan2(b.ax - a.ax, -(b.az - a.az)) * 180) / Math.PI + 360) % 360;
    if (left <= seg || i === pts.length - 1) {
      const k = seg > 1e-6 ? Math.min(1, left / seg) : 0;
      return { ax: a.ax + (b.ax - a.ax) * k, az: a.az + (b.az - a.az) * k, heading: hdg };
    }
    left -= seg;
  }
  return { ax: pts[0].ax, az: pts[0].az, heading: 0 };
}
