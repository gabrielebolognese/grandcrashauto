import { reportError } from '../../core/debugOverlay';
import type { TrafficSystem } from '../traffic/TrafficSystem';
import { MIX_STRIP } from '../traffic/kinds';
import { BLVD, ROUND } from './layout';
import type { Strip, StripPart } from './Strip';

/**
 * T5-N04 · Boulevard traffic: two one-way R04 roads (3 lanes each, 50 km/h) down the strip and back up, U-turning
 * round the median at both ends (a closed loop: the cars cruise the strip forever) and bulging round the roulette
 * roundabout; their kind mix adds limousines and party buses (MIX_STRIP). Added through the traffic lane network's
 * knot-road API (kept until removed: our key `strip:<site key>`), retried every second until the network is up.
 */

const DS = 6;
const LANE_C = BLVD.median + (BLVD.road - BLVD.median) / 2; // 11.4
const U_R = LANE_C;

export class StripTraffic implements StripPart {
  private s!: Strip;
  private added = false;
  private t = 0;
  private fails = 0;

  *build(s: Strip): Generator<void, void, void> {
    this.s = s;
  }

  private get key(): string {
    return `strip:${this.s.key}`;
  }

  /** Strip-frame centreline of a direction (side −1 = southbound on the −X side, +1 = northbound), lake-ward order. */
  private line(side: number): number[] {
    const z0 = BLVD.z0 + 50, z1 = BLVD.z1 - 25; // U-turn centres
    const pts: number[] = [];
    // north U-turn half (from the median tip out to the lane): x = side·R·sin θ, z = z0 − R·cos θ
    for (let k = 0; k <= 6; k++) {
      const th = (k / 6) * (Math.PI / 2);
      pts.push(side * U_R * Math.sin(th), z0 - U_R * Math.cos(th));
    }
    for (let z = z0 + DS; z < z1; z += DS) {
      const d = z - ROUND.z;
      const R = (ROUND.r + ROUND.ring) / 2;
      const x = Math.abs(d) < R ? Math.max(LANE_C, Math.sqrt(R * R - d * d)) : LANE_C;
      pts.push(side * x, z);
    }
    for (let k = 0; k <= 6; k++) {
      const th = (k / 6) * (Math.PI / 2);
      pts.push(side * U_R * Math.cos(th), z1 + U_R * Math.sin(th));
    }
    return pts;
  }

  private add(): void {
    const s = this.s;
    const tr = s.ctx.features.traffic as unknown as TrafficSystem | undefined;
    const net = tr?.net;
    if (!net) return;
    const f = s.f;
    const jN = `${this.key}:N`, jS = `${this.key}:S`;
    try {
      for (const side of [-1, 1]) {
        let p = this.line(side);
        // southbound runs lake-ward (+Z); northbound the other way
        if (side > 0) {
          const q: number[] = [];
          for (let i = p.length - 2; i >= 0; i -= 2) q.push(p[i], p[i + 1]);
          p = q;
        }
        // resample at DS (the U-turn arcs are coarser)
        const xs: number[] = [p[0]], zs: number[] = [p[1]];
        let carry = 0;
        for (let i = 2; i < p.length; i += 2) {
          const ax = p[i - 2], az = p[i - 1], bx = p[i], bz = p[i + 1];
          const L = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2);
          let d = DS - carry;
          while (d <= L) {
            xs.push(ax + ((bx - ax) * d) / L);
            zs.push(az + ((bz - az) * d) / L);
            d += DS;
          }
          carry = L - (d - DS);
        }
        const n = xs.length - 1;
        if (n < 2) continue;
        const X = new Float64Array(n + 1), Y = new Float64Array(n + 1), Z = new Float64Array(n + 1);
        for (let i = 0; i <= n; i++) {
          X[i] = f.ax + xs[i] * f.cs + zs[i] * f.sn;
          Z[i] = f.az - xs[i] * f.sn + zs[i] * f.cs;
          Y[i] = f.ay + s.dy(zs[i]) + 0.1;
        }
        const key = `${this.key}.${side < 0 ? 's' : 'n'}`;
        const r = net.addKnotRoad(key, this.key, X, Y, Z, n, DS, 3, 50 / 3.6, side < 0 ? jN : jS, side < 0 ? jS : jN, 1.6);
        if (r) r.mix = MIX_STRIP;
      }
      this.added = true;
    } catch (err) {
      if (++this.fails <= 2) reportError('[strip] boulevard traffic failed', err);
      if (this.fails > 5) this.added = true;
    }
  }

  update(dt: number): void {
    if (!this.s || this.added) return;
    this.t -= dt;
    if (this.t > 0) return;
    this.t = 1;
    this.add();
  }

  reset(): void {
    /* traffic respawns by itself */
  }

  dispose(): void {
    if (!this.s) return;
    try {
      const tr = this.s.ctx.features.traffic as unknown as TrafficSystem | undefined;
      tr?.net?.removeKnotRoads(this.key);
    } catch {
      /* traffic gone */
    }
  }
}
