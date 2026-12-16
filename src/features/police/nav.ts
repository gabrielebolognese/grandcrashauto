import type { LaneNetwork, Road, Sample } from '../traffic/Lanes';

/**
 * R06 · road following on R04's lane network (ABSOLUTE coordinates, nothing to shift). A unit keeps (road, dir, s);
 * every steer() it re-projects itself on its road, aims `look` m ahead in the inner lane and, nearing the junction,
 * picks the outgoing road whose first 60 m end closest to the goal (greedy: a grid city and the highway lattice route
 * well with it). No allocation.
 */

const _s: Sample = { x: 0, z: 0, y: 0, tx: 0, tz: 0, bank: 0, grade: 0 };

export class RoadFollower {
  road: Road | null = null;
  dir: 1 | -1 = 1;
  /** Arc length on the road (its +s frame). */
  s = 0;
  private next: Road | null = null;
  private nextDir: 1 | -1 = 1;
  /** Extra lateral (m, + = right of travel): overtaking swerves. */
  lat = 0;

  reset(): void {
    this.road = null;
    this.next = null;
    this.lat = 0;
  }

  /** Snap to the nearest road within maxD of (ax, az), travelling toward (gx, gz). False = no road there. */
  attach(net: LaneNetwork, ax: number, az: number, gx: number, gz: number, maxD: number): boolean {
    let best: Road | null = null;
    let bd = Infinity;
    let bs = 0;
    net.project(ax, az, maxD, (r, s, _l, d) => {
      if (d < bd) {
        bd = d;
        best = r;
        bs = s;
      }
    });
    const r = best as Road | null;
    if (!r) return false;
    this.road = r;
    this.s = bs;
    net.sample(r, bs, _s);
    const dot = (gx - _s.x) * _s.tx + (gz - _s.z) * _s.tz;
    this.dir = dot >= 0 ? 1 : -1;
    if (net.lanesIn(r, this.dir) === 0) this.dir = this.dir > 0 ? -1 : 1;
    this.next = null;
    return true;
  }

  /** Re-project (ax, az) on the current road near s (window search). */
  private reproject(r: Road, ax: number, az: number): void {
    const k = Math.max(0, Math.min(r.n - 1, Math.floor(this.s / r.ds)));
    let bd = Infinity;
    let bs = this.s;
    for (let i = Math.max(0, k - 5), i1 = Math.min(r.n - 1, k + 5); i <= i1; i++) {
      const x0 = r.x[i], z0 = r.z[i];
      const sx = r.x[i + 1] - x0, sz = r.z[i + 1] - z0;
      const l2 = sx * sx + sz * sz || 1;
      const u = Math.max(0, Math.min(1, ((ax - x0) * sx + (az - z0) * sz) / l2));
      const ex = x0 + sx * u - ax, ez = z0 + sz * u - az;
      const d2 = ex * ex + ez * ez;
      if (d2 < bd) {
        bd = d2;
        bs = (i + u) * r.ds;
      }
    }
    this.s = bs;
  }

  /** Best road out of the junction at the end we are driving to (null = dead end: turn back on this one). */
  private pick(net: LaneNetwork, r: Road, gx: number, gz: number): void {
    const j = this.dir > 0 ? r.jB : r.jA;
    let best: Road | null = null;
    let bdir: 1 | -1 = 1;
    let bd = Infinity;
    if (j) {
      for (const e of j.ends) {
        const o = e.road;
        if (!o.alive || o === r) continue;
        const d: 1 | -1 = e.atB ? -1 : 1;
        if (net.lanesIn(o, d) === 0) continue;
        const into = Math.min(o.L, 60);
        net.sample(o, d > 0 ? into : o.L - into, _s);
        const dx = _s.x - gx, dz = _s.z - gz;
        const dd = dx * dx + dz * dz;
        if (dd < bd) {
          bd = dd;
          best = o;
          bdir = d;
        }
      }
    }
    if (!best) {
      best = r;
      bdir = this.dir > 0 ? -1 : 1;
    }
    this.next = best;
    this.nextDir = bdir;
  }

  /**
   * Aim point `look` m ahead (ABSOLUTE) into out.x / out.z for a vehicle at (ax, az) heading to the goal (gx, gz).
   * Returns the turn sharpness ahead (0 straight … 1 hairpin) or −1 when the road is gone (drive direct).
   */
  steer(net: LaneNetwork, ax: number, az: number, gx: number, gz: number, look: number, out: { x: number; z: number }): number {
    let r = this.road;
    if (!r || !r.alive) return -1;
    this.reproject(r, ax, az);
    let p = this.dir > 0 ? this.s : r.L - this.s;
    // reached the end: switch to the picked road
    if (p > r.L - 3) {
      if (!this.next || !this.next.alive) this.pick(net, r, gx, gz);
      const nx = this.next!;
      this.road = r = nx;
      this.dir = this.nextDir;
      this.s = this.dir > 0 ? 0 : r.L;
      this.next = null;
      p = 0;
    }
    const ahead = p + look;
    let sharp = 0;
    const lane = net.lane(r, this.dir, 0);
    if (ahead <= r.L || !lane) {
      if (lane) net.lanePoint(lane, Math.min(ahead, r.L), this.lat, _s);
      else net.sample(r, this.dir > 0 ? Math.min(ahead, r.L) : r.L - Math.min(ahead, r.L), _s);
    } else {
      if (!this.next || !this.next.alive) this.pick(net, r, gx, gz);
      const nx = this.next!;
      const nl = net.lane(nx, this.nextDir, 0);
      // tangent at our road's end vs the next road's start: how sharp the turn is
      net.lanePoint(lane, r.L, 0, _s);
      const tx = _s.tx, tz = _s.tz;
      if (nl) net.lanePoint(nl, Math.min(ahead - r.L, nx.L), this.lat, _s);
      else net.sample(nx, this.nextDir > 0 ? Math.min(ahead - r.L, nx.L) : nx.L - Math.min(ahead - r.L, nx.L), _s);
      sharp = Math.max(0, Math.min(1, (1 - (tx * _s.tx + tz * _s.tz)) * 0.5));
    }
    out.x = _s.x;
    out.z = _s.z;
    return sharp;
  }

  /** Road height at the current station (ABSOLUTE y) — spawn helper. */
  heightAt(net: LaneNetwork): number {
    const r = this.road;
    if (!r) return 0;
    net.sample(r, this.s, _s);
    return _s.y;
  }

  /** Travel tangent at the current station. */
  tangent(net: LaneNetwork, out: { x: number; z: number }): void {
    const r = this.road;
    if (!r) return;
    net.sample(r, this.s, _s);
    out.x = _s.tx * this.dir;
    out.z = _s.tz * this.dir;
  }

  /** Lane-centre point `ahead` m along the travel direction from the current station (ABSOLUTE) + its y. */
  pointAhead(net: LaneNetwork, ahead: number, lat: number, out: { x: number; y: number; z: number; tx: number; tz: number }): void {
    const r = this.road;
    if (!r) return;
    const lane = net.lane(r, this.dir, 0);
    const p = (this.dir > 0 ? this.s : r.L - this.s) + ahead;
    if (lane) net.lanePoint(lane, Math.max(0, Math.min(r.L, p)), lat, _s);
    else net.sample(r, this.dir > 0 ? p : r.L - p, _s);
    out.x = _s.x;
    out.y = _s.y;
    out.z = _s.z;
    out.tx = lane ? _s.tx : _s.tx * this.dir;
    out.tz = lane ? _s.tz : _s.tz * this.dir;
  }
}

/**
 * Walk the network from (road, dir, s) `dist` m forward, taking the straightest road at every junction (your route
 * as far as anyone can guess it). Writes the road / station / dir reached into `f` (a RoadFollower). False = dead end
 * before dist.
 */
export function walkAhead(net: LaneNetwork, f: RoadFollower, dist: number): boolean {
  let left = dist;
  for (let guard = 0; guard < 40 && f.road; guard++) {
    const r: Road = f.road;
    const p = f.dir > 0 ? f.s : r.L - f.s;
    const room = r.L - p;
    if (room >= left) {
      f.s = f.dir > 0 ? p + left : r.L - (p + left);
      return true;
    }
    left -= room;
    // straightest continuation
    net.sample(r, f.dir > 0 ? r.L : 0, _s);
    const tx = _s.tx * f.dir, tz = _s.tz * f.dir;
    const j = f.dir > 0 ? r.jB : r.jA;
    let best: Road | null = null;
    let bdir: 1 | -1 = 1;
    let bdot = 0.35;
    if (j) {
      for (const e of j.ends) {
        const o = e.road;
        if (!o.alive || o === r) continue;
        const d: 1 | -1 = e.atB ? -1 : 1;
        net.sample(o, d > 0 ? 0 : o.L, _s);
        const dot = tx * _s.tx * d + tz * _s.tz * d;
        if (dot > bdot) {
          bdot = dot;
          best = o;
          bdir = d;
        }
      }
    }
    if (!best) return false;
    f.road = best;
    f.dir = bdir;
    f.s = bdir > 0 ? 0 : best.L;
  }
  return false;
}
