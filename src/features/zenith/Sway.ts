import { ZEN } from './config';

/**
 * T5-N12 · Zenith sway: a 2-DOF (x / z) modal oscillator for the roof displacement u, coupled to the tuned mass
 * damper (the ball's swing v relative to the tower at the atrium). Forcing: the wind's mean lean (∝ w²), gusts near
 * the mode (vortex shedding), blast / impact kicks (Δv at the roof). Displacement at height h = u · (h / H)².
 * No allocations; ~40 flops a step.
 */
export class Sway {
  /** Roof displacement (m) and velocity (m/s), x / z. */
  ux = 0;
  uz = 0;
  vux = 0;
  vuz = 0;
  /** Damper ball offset (m) relative to the tower, and velocity. */
  dx = 0;
  dz = 0;
  dvx = 0;
  dvz = 0;
  /** 1 = damper hung and tuned; 0..1 while anchors are cut; 0 = gone. */
  damper = 1;
  /** Extra damper damping scale (each cut anchor lowers it). */
  dZetaK = 1;
  /** Time (s) for the gust phase. */
  private t = 0;
  private ph = 0;
  /** Peak |u| over the last seconds (HUD). */
  peak = 0;

  get amp(): number {
    return Math.sqrt(this.ux * this.ux + this.uz * this.uz);
  }

  /** Δv kick at the roof (m/s), e.g. a blast. */
  kick(vx: number, vz: number): void {
    this.vux += vx;
    this.vuz += vz;
  }

  reset(): void {
    this.ux = this.uz = this.vux = this.vuz = 0;
    this.dx = this.dz = this.dvx = this.dvz = 0;
    this.damper = 1;
    this.dZetaK = 1;
    this.peak = 0;
  }

  /** Force a sway amplitude (m) now (`zenith sway N`): a phase-matched kick. */
  setAmp(a: number): void {
    const w = (2 * Math.PI) / ZEN.sway.period;
    this.ux = a;
    this.uz = 0;
    this.vux = 0;
    this.vuz = a * w * 0.6;
  }

  /** windX/windZ: unit-less direction × speed (m/s). */
  step(dt: number, windX: number, windZ: number): void {
    const S = ZEN.sway;
    const wt = (2 * Math.PI) / S.period, wd = (2 * Math.PI) / S.damperPeriod;
    const zt = S.zeta, zd = S.damperZeta * this.dZetaK;
    const mu = S.mu * this.damper;
    this.t += dt;
    // gust phase drifts slowly round the mode: resonance builds when nothing damps it
    this.ph += dt * (0.07 * Math.sin(this.t * 0.031) + 0.05 * Math.sin(this.t * 0.0137 + 1.3));
    const w2 = windX * windX + windZ * windZ;
    const w = Math.sqrt(w2);
    const lean = S.windK * w2;
    const ex = w > 1e-3 ? windX / w : 1, ez = w > 1e-3 ? windZ / w : 0;
    const g = S.gustK * lean * Math.sin(wt * this.t + this.ph);
    // across-wind shedding (perpendicular to the wind) + along-wind gusts
    const fx = wt * wt * (lean * ex + g * (-ez * 0.8 + ex * 0.3));
    const fz = wt * wt * (lean * ez + g * (ex * 0.8 + ez * 0.3));
    // tower
    const ax = -2 * zt * wt * this.vux - wt * wt * this.ux + fx + mu * (2 * zd * wd * this.dvx + wd * wd * this.dx);
    const az = -2 * zt * wt * this.vuz - wt * wt * this.uz + fz + mu * (2 * zd * wd * this.dvz + wd * wd * this.dz);
    // damper (relative to the tower): only while it hangs
    if (this.damper > 0) {
      const bx = -2 * zd * wd * this.dvx - wd * wd * this.dx - ax;
      const bz = -2 * zd * wd * this.dvz - wd * wd * this.dz - az;
      this.dvx += bx * dt;
      this.dvz += bz * dt;
      this.dx += this.dvx * dt;
      this.dz += this.dvz * dt;
    }
    this.vux += ax * dt;
    this.vuz += az * dt;
    this.ux += this.vux * dt;
    this.uz += this.vuz * dt;
    // clamp (energy out at the limit: the glass pays)
    const a = this.amp;
    if (a > S.max) {
      const k = S.max / a;
      this.ux *= k;
      this.uz *= k;
      this.vux *= 0.9;
      this.vuz *= 0.9;
    }
    this.peak = Math.max(a, this.peak - dt * 0.3);
  }
}
