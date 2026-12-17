import { hashString, Rng } from '../../core/rng';
import { PL } from './config';

/**
 * T2-N14 · the planet's surface as a pure function of the unit direction from its centre (planet frame = world axes:
 * the north pole is +Y, where you arrive). Hills = a sum of seeded plane waves (smooth, cheap: ~10 sin per call),
 * flattened along the roads (equator ring + the two meridian great circles x = 0 and z = 0), on the north-pole plaza
 * and under the lake (a spherical-cap depression).
 */
export class Shape {
  readonly R: number;
  private readonly wx: Float32Array;
  private readonly wy: Float32Array;
  private readonly wz: Float32Array;
  private readonly wf: Float32Array;
  private readonly wa: Float32Array;
  private readonly wp: Float32Array;
  private readonly amp: number;
  /** Lake centre (unit) + angular radius (rad), depth (m). 0 radius = none. */
  readonly lake = { x: 0, y: 0, z: 1, r: 0, cos: 2, depth: 0 };
  /** Road half width as an angle (rad) and the plaza's angular radius. */
  readonly roadA: number;
  readonly plazaCos: number;
  /** Max |h| (m) for the colour bands. */
  readonly hMax: number;

  constructor(R: number, seed: number, salt: string, hills = PL.hills, lake = true) {
    this.R = R;
    const rng = Rng.from(seed, hashString('planet'), hashString(salt));
    const n = 9;
    this.wx = new Float32Array(n);
    this.wy = new Float32Array(n);
    this.wz = new Float32Array(n);
    this.wf = new Float32Array(n);
    this.wa = new Float32Array(n);
    this.wp = new Float32Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      // a random unit vector
      const u = rng.range(-1, 1);
      const t = rng.range(0, Math.PI * 2);
      const s = Math.sqrt(1 - u * u);
      this.wx[i] = s * Math.cos(t);
      this.wy[i] = u;
      this.wz[i] = s * Math.sin(t);
      const lambda = rng.range(70, 260) * (i < 3 ? 1.8 : 1);
      this.wf[i] = (Math.PI * 2 * R) / lambda;
      this.wa[i] = i < 3 ? 1 : rng.range(0.25, 0.6);
      this.wp[i] = rng.range(0, Math.PI * 2);
      sum += this.wa[i];
    }
    this.amp = (hills * R) / Math.max(1e-3, sum * 0.55);
    this.hMax = hills * R;
    this.roadA = PL.roadW / R;
    this.plazaCos = Math.cos(PL.plaza / R);
    if (lake) {
      const L = PL.lake;
      const la = L.lat, lo = L.lon;
      this.lake.x = Math.cos(la) * Math.sin(lo);
      this.lake.y = Math.sin(la);
      this.lake.z = Math.cos(la) * Math.cos(lo);
      this.lake.r = L.radius;
      this.lake.cos = Math.cos(L.radius);
      this.lake.depth = L.depth * Math.min(1.6, R / 250);
    }
  }

  /** 0..1: 1 on a road (equator, meridian x = 0, meridian z = 0), easing to 0 over the shoulders. */
  road(x: number, y: number, z: number): number {
    const a = this.roadA;
    // angular distance to each great circle ≈ |component| (small angles)
    const m = Math.min(Math.abs(y), Math.abs(x), Math.abs(z));
    if (m < a) return 1;
    if (m > a * 2.6) return 0;
    const t = (m - a) / (a * 1.6);
    return 1 - t * t * (3 - 2 * t);
  }

  /** Which road (0 equator, 1 meridian x = 0, 2 meridian z = 0) is nearest, and the distance to it (rad). */
  nearestRoad(x: number, y: number, z: number): number {
    const ay = Math.abs(y), ax = Math.abs(x), az = Math.abs(z);
    return ay <= ax && ay <= az ? 0 : ax <= az ? 1 : 2;
  }

  /** Lake depth weight 0..1 (1 at its centre). */
  lakeW(x: number, y: number, z: number): number {
    const L = this.lake;
    if (L.r <= 0) return 0;
    const c = x * L.x + y * L.y + z * L.z;
    if (c < L.cos) return 0;
    const ang = Math.acos(Math.min(1, c));
    const t = 1 - ang / L.r;
    return t * t * (3 - 2 * t);
  }

  /** Height (m) above the base radius R along the unit direction (x, y, z). */
  h(x: number, y: number, z: number): number {
    let n = 0;
    const wx = this.wx, wy = this.wy, wz = this.wz, wf = this.wf, wa = this.wa, wp = this.wp;
    for (let i = 0; i < wx.length; i++) n += wa[i] * Math.sin(wf[i] * (x * wx[i] + y * wy[i] + z * wz[i]) + wp[i]);
    let hh = n * this.amp;
    // flats: roads, the plaza (north pole), the lake shore
    const rd = this.road(x, y, z);
    if (rd > 0) hh *= 1 - rd;
    if (y > this.plazaCos - 0.02) {
      const t = Math.min(1, (y - (this.plazaCos - 0.02)) / 0.02);
      hh *= 1 - t;
    }
    const lw = this.lakeW(x, y, z);
    if (lw > 0) hh = hh * (1 - Math.min(1, lw * 3)) - this.lake.depth * Math.min(1, lw * 1.6);
    return hh;
  }

  /** Surface radius along a unit direction. */
  r(x: number, y: number, z: number): number {
    return this.R + this.h(x, y, z);
  }

  /**
   * The TOP surface (the vertical through local dx, dz from the centre): its y above the centre, or NaN when the
   * vertical misses. Fixed-point on the radius (3 rounds: the hills are a few % of R).
   */
  topY(dx: number, dz: number): number {
    const rho2 = dx * dx + dz * dz;
    let r = this.R;
    for (let k = 0; k < 3; k++) {
      if (rho2 >= r * r) {
        r = this.R + this.hMax;
        if (rho2 >= r * r) return NaN;
      }
      const y = Math.sqrt(r * r - rho2);
      const inv = 1 / r;
      r = this.r(dx * inv, y * inv, dz * inv);
    }
    if (rho2 >= r * r) return NaN;
    return Math.sqrt(r * r - rho2);
  }
}
