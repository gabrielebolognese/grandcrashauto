import { CONFIG } from '../../config';

/**
 * W04 · Fell fallback (W04-b: fell giants topple through D03's `ctx.collapse` when it is there, see Giants.ts
 * registerD03; this rod runs with `?no=collapse` or CONFIG.terrain.giants.d03 = false): a rigid rod hinged at its base, θ'' = (3g / 2L)·sin θ, from a small kick (θ0, ω0 in CONFIG.terrain.giants.fall) so
 * a 3 km giant takes ~30 s, a 260 m mushroom ~12 s. The giant lands when its tip (minus the crown's thickness)
 * reaches the ground under it (sampled along the fall line at the start). Pure state + step; Giants.ts applies the
 * pose to its instances, the kinematic collider body and the crush / domino checks.
 */
export interface Fall {
  /** Site id (number). */
  id: number;
  /** Horizontal fall direction (unit, ABSOLUTE frame). */
  dirX: number;
  dirZ: number;
  /** Rod length (the giant's height, m). */
  L: number;
  /** Angle from vertical (rad) and angular speed (rad/s). */
  theta: number;
  omega: number;
  /** Seconds since the start. */
  t: number;
  /** Ground height along the fall line: samples every L / (n − 1) from the base (ABSOLUTE heights, m). */
  ground: Float32Array;
  /** Base height (m). */
  baseY: number;
  /** Crown thickness: the rod lands this much above the ground. */
  lift: number;
  landed: boolean;
  /** Ids already struck by this fall (dominoes). */
  struck: number[];
  /** Next crush sample time (s). */
  crushT: number;
}

export const FALL_SAMPLES = 13;

export function newFall(id: number, dirX: number, dirZ: number, L: number, baseY: number, ground: Float32Array, lift: number, kick = 1): Fall {
  const F = CONFIG.terrain.giants.fall;
  return { id, dirX, dirZ, L, theta: F.theta0, omega: F.omega0 * kick, t: 0, ground, baseY, lift, landed: false, struck: [], crushT: 0 };
}

/** Ground height under a point s metres along the fall line (linear between samples). */
export function groundAlong(f: Fall, s: number): number {
  const n = f.ground.length;
  const x = Math.max(0, Math.min(n - 1, (s / f.L) * (n - 1)));
  const i = Math.min(n - 2, Math.floor(x));
  const t = x - i;
  return f.ground[i] * (1 - t) + f.ground[i + 1] * t;
}

/** Advance the rod (game time). Returns true on the step it lands. */
export function stepFall(f: Fall, dt: number): boolean {
  if (f.landed) return false;
  const g = 9.81 * CONFIG.terrain.giants.fall.gravityMul;
  // a few sub-steps: stable at any frame time
  const n = Math.max(1, Math.ceil(dt / (1 / 120)));
  const h = dt / n;
  for (let k = 0; k < n; k++) {
    const a = ((1.5 * g) / f.L) * Math.sin(f.theta);
    f.omega += a * h;
    f.theta += f.omega * h;
    f.t += h;
    // the tip: horizontal reach L·sinθ, height baseY + L·cosθ; it lands on the ground there (+ the crown's thickness)
    const s = f.L * Math.sin(f.theta);
    const tipY = f.baseY + f.L * Math.cos(f.theta);
    if (f.theta > 0.5 && tipY <= groundAlong(f, s) + f.lift) {
      f.landed = true;
      return true;
    }
    if (f.theta >= Math.PI * 0.62) {
      f.theta = Math.PI * 0.62;
      f.landed = true;
      return true;
    }
  }
  return false;
}
