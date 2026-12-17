import * as THREE from 'three';

/**
 * E09 · the fragment's path, ABSOLUTE metres, analytic in game time t (0 = the call, `eta` = impact):
 *  - crack (0 … crackT): it sits on the moon's disc (S = camera + moon direction × startKm at the call);
 *  - approach (crackT … eta − finalT): log-linear distance s = s0·e^(−k t) from S toward the target T (the angular
 *    size grows at a steady exponential rate, monotonic), its direction swinging from T→S to the entry direction u;
 *  - final (the last finalT s): a cubic Hermite ease-in from sF = finalSpeed·finalT to 0, its start speed = the
 *    approach's end speed (no kink), `endSpeedK` × finalSpeed at the ground.
 * P(t) = T + dir(s)·s, s(eta) = 0 exactly (impact at the ETA to the frame).
 */
export class MoonPath {
  /** ABSOLUTE impact point (the ground / water surface there). */
  tx = 0;
  ty = 0;
  tz = 0;
  /** Unit, T → the start point on the moon. */
  readonly dS = new THREE.Vector3(0, 1, 0);
  /** Unit, T → where the final approach comes from (the entry angle). */
  readonly u = new THREE.Vector3(0, 1, 0);
  eta = 75;
  crackT = 5;
  finalT = 10;
  s0 = 380000;
  sF = 30000;
  private k = 0.04;
  private a = 0.4;
  private b = 1.6;
  private lnS0 = Math.log(380000);
  private lnBlend = Math.log(60000);

  /**
   * Plan a fall. `start` = ABSOLUTE start point (on the moon's disc as seen from the camera), `entryDeg` = elevation of
   * the final approach, azimuth from the start point's bearing seen from T.
   */
  plan(tx: number, ty: number, tz: number, start: THREE.Vector3, entryDeg: number, eta: number, o: { crackS: number; finalS: number; finalSpeed: number; endSpeedK: number }): void {
    this.tx = tx;
    this.ty = ty;
    this.tz = tz;
    this.eta = eta;
    this.crackT = Math.min(o.crackS, 0.12 * eta);
    this.finalT = Math.min(o.finalS, 0.3 * eta);
    const dx = start.x - tx, dy = start.y - ty, dz = start.z - tz;
    this.s0 = Math.max(1000, Math.sqrt(dx * dx + dy * dy + dz * dz));
    this.dS.set(dx, dy, dz).multiplyScalar(1 / this.s0);
    // the entry direction: the start's bearing seen from T, at the entry angle
    const h = Math.max(1e-6, Math.sqrt(dx * dx + dz * dz));
    const el = (entryDeg * Math.PI) / 180;
    this.u.set((dx / h) * Math.cos(el), Math.sin(el), (dz / h) * Math.cos(el));
    this.sF = Math.min(this.s0 * 0.5, Math.max(2000, o.finalSpeed * this.finalT));
    const tA = Math.max(0.5, eta - this.finalT - this.crackT);
    this.k = Math.log(this.s0 / this.sF) / tA;
    // Hermite start slope = the approach's end speed (k·sF) in units of sF / finalT; capped so s stays monotonic
    this.a = Math.min(2.5, this.k * this.finalT);
    this.b = Math.max(0.5, o.endSpeedK * (o.finalSpeed * this.finalT) / this.sF);
    this.lnS0 = Math.log(this.s0);
    this.lnBlend = Math.log(Math.min(this.s0 * 0.5, 60000));
  }

  /** Distance (m) from T at game time t. */
  dist(t: number): number {
    if (t <= this.crackT) return this.s0;
    if (t >= this.eta) return 0;
    const tA = this.eta - this.finalT;
    if (t < tA) return this.s0 * Math.exp(-this.k * (t - this.crackT));
    const x = Math.min(1, Math.max(0, (t - tA) / this.finalT));
    const x2 = x * x, x3 = x2 * x;
    const h = this.a * (x3 - 2 * x2 + x) + (-2 * x3 + 3 * x2) + this.b * (x3 - x2);
    return Math.max(0, this.sF * (1 - Math.min(1, Math.max(0, h))));
  }

  /** Unit direction T → fragment at distance s. */
  dir(s: number, out: THREE.Vector3): THREE.Vector3 {
    const ls = Math.log(Math.max(1, s));
    let w = (this.lnS0 - ls) / Math.max(1e-3, this.lnS0 - this.lnBlend);
    w = w <= 0 ? 0 : w >= 1 ? 1 : w * w * (3 - 2 * w);
    out.copy(this.dS).multiplyScalar(1 - w).addScaledVector(this.u, w);
    const l = out.length();
    return l > 1e-6 ? out.multiplyScalar(1 / l) : out.copy(this.u);
  }

  /** Fragment centre relative to T (m) at game time t. */
  rel(t: number, out: THREE.Vector3): THREE.Vector3 {
    const s = this.dist(t);
    return this.dir(s, out).multiplyScalar(s);
  }

  /** Velocity (m/s, game time) at t (central difference). */
  vel(t: number, out: THREE.Vector3, tmp: THREE.Vector3): THREE.Vector3 {
    const h = 0.05;
    const t0 = Math.max(0, t - h), t1 = Math.min(this.eta, t + h);
    if (t1 - t0 < 1e-4) return out.set(0, 0, 0);
    this.rel(t1, out);
    this.rel(t0, tmp);
    return out.sub(tmp).multiplyScalar(1 / (t1 - t0));
  }

  /** Game time when the distance first drops below s (bisection; for the phase schedule). */
  timeAt(s: number): number {
    if (s >= this.s0) return this.crackT;
    let lo = this.crackT, hi = this.eta;
    for (let i = 0; i < 40; i++) {
      const m = (lo + hi) / 2;
      if (this.dist(m) > s) lo = m;
      else hi = m;
    }
    return hi;
  }
}
