/**
 * S12 · The flight as PURE functions of the time since lift-off (no state, no three.js): the rocket's base point
 * relative to its pad (metres, x = downrange toward ABSOLUTE +X, y up), its velocity and its pitch from vertical.
 * Same t → same pose on every frame, so origin shifts never jump it (callers add the pad's ABSOLUTE position).
 *  - acceleration ramps a0 + a1·t (12 → 30 m/s²), path speed v = a0·t + a1·t²/2;
 *  - vertical for `vertical` s, then a gravity turn toward +X: pitch = turnMax · smoothstep(vertical, turnEnd, t).
 * The path is integrated once into a 0.25 s table per parameter set (≤ 1000 samples) and interpolated.
 * The stage-1 fall: a quadratic Bézier from the separation point (tangent = the velocity) to the impact point
 * `fallKm` downrange, tumbling.
 */

export interface TrajParams {
  vertical: number;
  turnMax: number;
  turnEnd: number;
  a0: number;
  a1: number;
}

export interface TrajPose {
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** Pitch from vertical toward +X (rad). */
  pitch: number;
  speed: number;
}

const DT = 0.25;
const N = 1000; // 250 s
let kV = NaN, kT = NaN, kE = NaN, kA0 = NaN, kA1 = NaN;
const TX = new Float64Array(N + 1);
const TY = new Float64Array(N + 1);

const sstep = (a: number, b: number, v: number) => {
  const t = v <= a ? 0 : v >= b ? 1 : (v - a) / (b - a);
  return t * t * (3 - 2 * t);
};

export const pitchAt = (P: TrajParams, t: number): number => P.turnMax * sstep(P.vertical, P.turnEnd, t);
export const speedAt = (P: TrajParams, t: number): number => (t <= 0 ? 0 : P.a0 * t + 0.5 * P.a1 * t * t);

function table(P: TrajParams): void {
  if (P.vertical === kV && P.turnMax === kT && P.turnEnd === kE && P.a0 === kA0 && P.a1 === kA1) return;
  kV = P.vertical;
  kT = P.turnMax;
  kE = P.turnEnd;
  kA0 = P.a0;
  kA1 = P.a1;
  let x = 0, y = 0;
  TX[0] = 0;
  TY[0] = 0;
  for (let i = 1; i <= N; i++) {
    // midpoint rule
    const tm = (i - 0.5) * DT;
    const v = speedAt(P, tm), th = pitchAt(P, tm);
    x += v * Math.sin(th) * DT;
    y += v * Math.cos(th) * DT;
    TX[i] = x;
    TY[i] = y;
  }
}

/** The pose at t s after lift-off (t ≤ 0 = on the pad). */
export function trajectory(P: TrajParams, t: number, out: TrajPose): TrajPose {
  table(P);
  if (t <= 0) {
    out.x = out.y = out.vx = out.vy = out.pitch = out.speed = 0;
    return out;
  }
  const f = Math.min(N - 1e-6, t / DT);
  const i = Math.floor(f), u = f - i;
  out.x = TX[i] + (TX[i + 1] - TX[i]) * u;
  out.y = TY[i] + (TY[i + 1] - TY[i]) * u;
  if (t > N * DT) {
    // beyond the table: straight on (never seen: the flyer is gone at T+125)
    const v = speedAt(P, N * DT), th = pitchAt(P, N * DT);
    out.x += v * Math.sin(th) * (t - N * DT);
    out.y += v * Math.cos(th) * (t - N * DT);
  }
  const v = speedAt(P, t), th = pitchAt(P, t);
  out.pitch = th;
  out.speed = v;
  out.vx = v * Math.sin(th);
  out.vy = v * Math.cos(th);
  return out;
}

/**
 * Stage-1 fall (u = 0..1 over the fall time): Bézier from S (separation, relative to the pad) with tangent V·k to
 * the impact point L (downrange, y = ground − pad floor ≈ 0). Writes x / y into out; returns out.
 */
export function fallPoint(sx: number, sy: number, vx: number, vy: number, lx: number, ly: number, u: number, out: { x: number; y: number }): { x: number; y: number } {
  // control point: 12 s along the separation velocity (keeps the climb going a little before it arcs over)
  const cx = sx + vx * 12, cy = sy + vy * 6;
  const a = (1 - u) * (1 - u), b = 2 * (1 - u) * u, c = u * u;
  out.x = a * sx + b * cx + c * lx;
  out.y = a * sy + b * cy + c * ly;
  return out;
}
