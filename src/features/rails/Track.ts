import { CONFIG } from '../../config';
import type { RailLine } from './types';

/** Output of Track.sample (ABSOLUTE position, unit tangent along +s, signed curvature: + = bends left). */
export interface TrackPoint {
  x: number;
  y: number;
  z: number;
  tx: number;
  ty: number;
  tz: number;
  /** Signed curvature 1/m (+ = the line turns toward +X-left of the tangent, i.e. counter-clockwise seen from above). */
  k: number;
  /** Index of the segment the sample fell in. */
  i: number;
}

export const newPoint = (): TrackPoint => ({ x: 0, y: 0, z: 0, tx: 0, ty: 0, tz: 1, k: 0, i: 0 });

/**
 * R03 · Arc-length sampler over one rail line (cached per line): cumulative s per point, unit tangents, smoothed
 * signed curvature, safe speeds. Closed lines wrap s; open lines clamp. All ABSOLUTE, Float64.
 */
export class Track {
  readonly n: number;
  readonly length: number;
  readonly closed: boolean;
  /** Cumulative arc length at each point (n + 1 entries for closed lines: the last = length). */
  readonly cum: Float64Array;
  readonly px: Float64Array;
  readonly py: Float64Array;
  readonly pz: Float64Array;
  /** Signed curvature per point (1/m). */
  readonly k: Float64Array;
  /** Rail segments broken by damage (50 m pieces): index = floor(s / 50). */
  readonly broken: Uint8Array;
  /** Coarse bounding box (ABSOLUTE) for quick distance rejects. */
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;

  constructor(readonly line: RailLine) {
    const p = line.points;
    const n = Math.floor(p.length / 3);
    this.n = n;
    this.closed = line.closed;
    const m = this.closed ? n + 1 : n;
    this.px = new Float64Array(m);
    this.py = new Float64Array(m);
    this.pz = new Float64Array(m);
    this.cum = new Float64Array(m);
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < m; i++) {
      const j = i % n;
      this.px[i] = p[j * 3];
      this.py[i] = p[j * 3 + 1];
      this.pz[i] = p[j * 3 + 2];
      if (this.px[i] < minX) minX = this.px[i];
      if (this.px[i] > maxX) maxX = this.px[i];
      if (this.pz[i] < minZ) minZ = this.pz[i];
      if (this.pz[i] > maxZ) maxZ = this.pz[i];
      if (i > 0) {
        const dx = this.px[i] - this.px[i - 1], dy = this.py[i] - this.py[i - 1], dz = this.pz[i] - this.pz[i - 1];
        this.cum[i] = this.cum[i - 1] + Math.sqrt(dx * dx + dy * dy + dz * dz);
      }
    }
    this.minX = minX;
    this.maxX = maxX;
    this.minZ = minZ;
    this.maxZ = maxZ;
    this.length = this.cum[m - 1];
    // signed curvature from a 3-point circle over ±2 points (a 40 m chord), then smoothed ±3 points
    const raw = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const a = this.idx(i - 2), b = i, c = this.idx(i + 2);
      const ax = this.px[a], az = this.pz[a], bx = this.px[b], bz = this.pz[b], cx = this.px[c], cz = this.pz[c];
      const abx = bx - ax, abz = bz - az, bcx = cx - bx, bcz = cz - bz, acx = cx - ax, acz = cz - az;
      const cross = abx * bcz - abz * bcx; // + = turns clockwise seen from +Y with x right / z down… sign fixed below
      const la = Math.sqrt(abx * abx + abz * abz), lb = Math.sqrt(bcx * bcx + bcz * bcz), lc = Math.sqrt(acx * acx + acz * acz);
      const den = la * lb * lc;
      // tangent t = (x, z); its left (+X side of a car facing t) is (tz, -tx)·(-1)… keep: + curvature = turning toward
      // the car's left (+X when facing +Z): turning from +Z toward +X has cross(ab, bc) = abx·bcz − abz·bcx < 0
      raw[i] = den > 1e-6 ? (-2 * cross) / den : 0;
    }
    this.k = new Float64Array(m);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let d = -3; d <= 3; d++) s += raw[this.idx(i + d)];
      this.k[i] = s / 7;
    }
    if (this.closed) this.k[n] = this.k[0];
    this.broken = new Uint8Array(Math.ceil(this.length / 50) + 1);
  }

  /** Point index wrapped (closed) or clamped (open). */
  idx(i: number): number {
    const n = this.n;
    if (this.closed) return ((i % n) + n) % n;
    return i < 0 ? 0 : i > n - 1 ? n - 1 : i;
  }

  /** s wrapped into [0, length) (closed) or clamped (open). */
  wrap(s: number): number {
    const L = this.length;
    if (this.closed) {
      s %= L;
      return s < 0 ? s + L : s;
    }
    return s < 0 ? 0 : s > L ? L : s;
  }

  /** Segment index for an already wrapped s (guess + walk). */
  seg(s: number, hint = -1): number {
    const cum = this.cum;
    const last = cum.length - 2;
    // a hint within ~200 m walks a few points; anything else starts from the uniform-spacing guess
    let i = hint >= 0 && hint <= last && Math.abs(cum[hint] - s) < 200 ? hint : Math.floor((s / this.length) * (cum.length - 1));
    if (i < 0) i = 0;
    if (i > last) i = last;
    while (i < last && cum[i + 1] < s) i++;
    while (i > 0 && cum[i] > s) i--;
    return i;
  }

  /** Position / tangent / curvature at arc length s (any s: wrapped / clamped). */
  sample(s: number, out: TrackPoint): TrackPoint {
    s = this.wrap(s);
    const i = this.seg(s, out.i);
    const s0 = this.cum[i], s1 = this.cum[i + 1];
    const f = s1 > s0 ? (s - s0) / (s1 - s0) : 0;
    const x0 = this.px[i], y0 = this.py[i], z0 = this.pz[i];
    const dx = this.px[i + 1] - x0, dy = this.py[i + 1] - y0, dz = this.pz[i + 1] - z0;
    out.x = x0 + dx * f;
    out.y = y0 + dy * f;
    out.z = z0 + dz * f;
    const l = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    out.tx = dx / l;
    out.ty = dy / l;
    out.tz = dz / l;
    out.k = this.k[i] + (this.k[i + 1] - this.k[i]) * f;
    out.i = i;
    return out;
  }

  /** Safe curve speed (m/s) at curvature k. */
  static safeSpeed(k: number): number {
    const a = (CONFIG.features.rails as { aLat: number }).aLat;
    return Math.sqrt(a / Math.max(Math.abs(k), 1e-5));
  }

  /** Nearest arc length to ABSOLUTE (ax, az): { s, d2 } (coarse: every point, then the segment). */
  nearest(ax: number, az: number, out: { s: number; d2: number }): { s: number; d2: number } {
    let best = -1, bd = Infinity;
    const m = this.cum.length - 1;
    for (let i = 0; i < m; i++) {
      const dx = this.px[i] - ax, dz = this.pz[i] - az;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    // refine on the two segments around it
    let bs = this.cum[best];
    for (const a of [best - 1, best]) {
      if (a < 0 || a >= m) continue;
      const x0 = this.px[a], z0 = this.pz[a];
      const dx = this.px[a + 1] - x0, dz = this.pz[a + 1] - z0;
      const l2 = dx * dx + dz * dz;
      if (l2 < 1e-9) continue;
      let t = ((ax - x0) * dx + (az - z0) * dz) / l2;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = x0 + dx * t - ax, qz = z0 + dz * t - az;
      const d = qx * qx + qz * qz;
      if (d <= bd) {
        bd = d;
        bs = this.cum[a] + (this.cum[a + 1] - this.cum[a]) * t;
      }
    }
    out.s = bs;
    out.d2 = bd;
    return out;
  }

  /** Signed distance along the line from a to b in direction dir (closed: shortest positive wrap in that dir). */
  ahead(a: number, b: number, dir: number): number {
    let d = (b - a) * dir;
    if (this.closed) {
      const L = this.length;
      d %= L;
      if (d < 0) d += L;
    }
    return d;
  }

  isBroken(s: number): boolean {
    const j = Math.floor(this.wrap(s) / 50);
    return this.broken[j] === 1;
  }
}
