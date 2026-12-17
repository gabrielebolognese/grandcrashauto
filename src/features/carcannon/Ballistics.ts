/**
 * Y01 · pure ballistics for the Skyshot Cannon (no three, no ctx). Gravity only: the flight is carried along this exact
 * path (Shot.ts), so drag never bends it.
 *   v² = g·R² / (2·cos²θ·(R·tanθ − h))     (R horizontal range, h = target − muzzle height)
 * Absurd mode fixes the apex height instead: vy = √(2·g·H), T = (vy + √(vy² − 2·g·h)) / g, vh = R / T.
 */

export interface ArcPlan {
  /** Launch angle above the horizon (rad), horizontal and vertical muzzle speed (m/s), flight time (s). */
  theta: number;
  vh: number;
  vy: number;
  T: number;
}

/** Muzzle speed for a fixed angle; null = no solution (the target is above the line of the barrel). */
export function solveAngle(g: number, R: number, h: number, theta: number, out: ArcPlan): ArcPlan | null {
  const c = Math.cos(theta);
  const den = 2 * c * c * (R * Math.tan(theta) - h);
  if (den <= 1e-6 || R < 1) return null;
  const v = Math.sqrt((g * R * R) / den);
  out.theta = theta;
  out.vh = v * c;
  out.vy = v * Math.sin(theta);
  out.T = R / Math.max(1e-3, out.vh);
  return out;
}

/** Absurd mode: straight up to `apex` m above the muzzle, then down onto the target. */
export function solveApex(g: number, R: number, h: number, apex: number, out: ArcPlan): ArcPlan {
  const H = Math.max(apex, h + 50);
  const vy = Math.sqrt(2 * g * H);
  const T = (vy + Math.sqrt(Math.max(0, vy * vy - 2 * g * h))) / g;
  const vh = R / Math.max(1e-3, T);
  out.vy = vy;
  out.vh = vh;
  out.T = T;
  out.theta = Math.atan2(vy, Math.max(1e-3, vh));
  return out;
}

/** Try `deg`, then steeper angles until one solves (flat → high → 70 → 80). */
export function solveArc(g: number, R: number, h: number, deg: number, highDeg: number, out: ArcPlan): ArcPlan | null {
  const tries = [deg, highDeg, 70, 80];
  for (const d of tries) if (d >= deg && solveAngle(g, R, h, (d * Math.PI) / 180, out)) return out;
  return null;
}

/** The time the arc peaks (s). */
export function apexTime(p: ArcPlan, g: number): number {
  return p.vy / g;
}

/** Rough flight-time formula for the docs: 2·v·sinθ / g. */
export function flightTime(v: number, thetaDeg: number, g: number): number {
  return (2 * v * Math.sin((thetaDeg * Math.PI) / 180)) / g;
}
