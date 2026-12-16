import { features } from '../../terrain/gen/geo';

/**
 * R03-b · The rail lines R03 builds itself (until R01 streams real ones as `ctx.rails`). Each def gives a plan curve
 * (ABSOLUTE x/z, finely sampled) and its survey profile: max-filter ±maxW points → mean ±meanW points + lift, then a
 * raise-only grade clamp (never below the ground: embankments, viaducts where the fill passes `bridgeFill`).
 *  - **Lakeside Loop**: 9.1 km closed loop through the farmland NE of the city (four ~290 m curves).
 *  - **Express Line**: a dead straight 13 km high-speed line north of the loop, long viaducts over every dip; the
 *    express cruises at 300 km/h and shuttles between the buffer stops at both ends.
 *  - **Summit Railway**: a 12 km mountain line spiralling up the Summit's flank at ~4 % (real grades, kinked curves):
 *    a runaway from the top picks up speed by gravity alone until a curve throws it off.
 */
export interface LineDef {
  id: string;
  name: string;
  closed: boolean;
  spacing: number;
  /** Max-filter / mean half-windows (points), grade limit, + lift (m), fill that makes a viaduct (m). */
  maxW: number;
  meanW: number;
  grade: number;
  lift: number;
  bridgeFill: number;
  /** Line speed for its ambient express (km/h); style picks the ambient consists. */
  speedKmh?: number;
  style: 'loop' | 'highspeed' | 'mountain';
  /** Fine plan polyline (closed lines do not repeat the first point). */
  plan(): { px: Float64Array; pz: Float64Array };
  /** Viewpoint for `train go <line>` / its place: arc-length fraction + side offset (m, + = right of +s). */
  spot: { f: number; side: number };
}

export const LAKESIDE: LineDef = {
  id: 'lakeside', name: 'Lakeside Loop', closed: true, spacing: 10, maxW: 10, meanW: 10, grade: 0.02, lift: 0.6, bridgeFill: 7,
  style: 'loop', spot: { f: 0.248, side: 25 },
  plan: () => {
    const cx = 2600, cz = -2600, R = 1400;
    const N = 8192;
    const px = new Float64Array(N), pz = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const t = (i / N) * Math.PI * 2;
      let r = R + 110 * Math.sin(3 * t + 0.7) + 50 * Math.sin(5 * t + 2.1);
      for (const tb of [0.9, 3.6]) {
        const d = Math.atan2(Math.sin(t - tb), Math.cos(t - tb));
        r += 120 * Math.exp(-((d / 0.2) * (d / 0.2)));
      }
      px[i] = cx + r * Math.cos(t);
      pz[i] = cz + r * Math.sin(t);
    }
    return { px, pz };
  },
};

export const EXPRESS: LineDef = {
  id: 'express', name: 'Express Line', closed: false, spacing: 10, maxW: 14, meanW: 16, grade: 0.025, lift: 0.8, bridgeFill: 7,
  speedKmh: 300, style: 'highspeed', spot: { f: 0.42, side: 30 },
  plan: () => {
    const x0 = 700, z0 = -4750, x1 = 13700, z1 = -5350;
    const N = 2048;
    const px = new Float64Array(N), pz = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const f = i / (N - 1);
      px[i] = x0 + (x1 - x0) * f;
      pz[i] = z0 + (z1 - z0) * f;
    }
    return { px, pz };
  },
};

export const SUMMIT: LineDef = {
  id: 'summit', name: 'Summit Railway', closed: false, spacing: 10, maxW: 4, meanW: 6, grade: 0.045, lift: 0.6, bridgeFill: 7,
  style: 'mountain', spot: { f: 0.62, side: 28 },
  plan: () => {
    // a spiral on the Summit's cone (height ≈ 988·(1 − r/2700)^1.55): march along it, the radius shrinking so the cone
    // under the line climbs at ~3.8 % of arc, kinked by a radial wiggle (the tight curves a runaway does not survive)
    const F = features();
    const top = F.summitTop + 10;
    const rOf = (h: number) => 2700 * (1 - Math.pow(Math.max(0, h) / top, 1 / 1.55));
    const xs: number[] = [], zs: number[] = [];
    let h = 14, th = Math.PI * 0.5; // start south of the peak (toward the Express Line)
    const ds = 5;
    for (let k = 0; k < 6000 && h < 520; k++) {
      const r0 = rOf(h);
      const r = r0 + 60 * Math.sin(th * 8 + 1.3);
      xs.push(F.summitX + r * Math.cos(th));
      zs.push(F.summitZ + r * Math.sin(th));
      th -= ds / r0; // clockwise seen from above
      h += 0.038 * ds;
    }
    return { px: Float64Array.from(xs), pz: Float64Array.from(zs) };
  },
};

export const LINE_DEFS: readonly LineDef[] = [LAKESIDE, EXPRESS, SUMMIT];
