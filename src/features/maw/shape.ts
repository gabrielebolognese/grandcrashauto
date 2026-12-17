/**
 * T4-N02 · the funnel's surface (PURE; the vertex shader in Funnel.ts computes the same numbers). All LOCAL metres.
 *
 * base(x, z) = still − dipB(x, z)   (dipB = the drain dip: lake drained / sea pulled back)
 * rel(r)     = min(funnel(r), −dipA(r)) + lip(r)
 *   funnel(r) = −D·(1 − ((r − r0)/(R − r0))^e) inside R (−D at the throat), 0 outside
 *   dipA(r)   = the O01 dip that lowers the sea around it: dA·(1 − r²/RA²)² (the ocean shader's own formula)
 *   lip(r)    = a white crest on the rim: L·exp(−((r − R)/0.035R)²)
 * surface(x, z) = base + rel(r) · (D, dA and L already carry the spin 0..1).
 */
export interface MawShape {
  /** LOCAL centre */
  cx: number;
  cz: number;
  /** still water level (sea 0 / the lake's level) */
  still: number;
  R: number;
  r0: number;
  /** current depth (full depth × spin) */
  D: number;
  e: number;
  /** dip A (the sea around the funnel): radius, current depth */
  aR: number;
  aD: number;
  /** current lip height */
  lip: number;
  /** dip B (drain): LOCAL centre, radius, current depth (0 = none) */
  bx: number;
  bz: number;
  bR: number;
  bD: number;
}

export function newShape(): MawShape {
  return { cx: 0, cz: 0, still: 0, R: 1, r0: 0.06, D: 0, e: 0.45, aR: 1, aD: 0, lip: 0, bx: 0, bz: 0, bR: 1, bD: 0 };
}

export function dipB(s: MawShape, x: number, z: number): number {
  if (s.bD <= 0) return 0;
  const ex = x - s.bx;
  const ez = z - s.bz;
  const w = Math.min(1, Math.max(0, 1 - (ex * ex + ez * ez) / (s.bR * s.bR)));
  return s.bD * w * w;
}

export function rel(s: MawShape, r: number): number {
  const R = s.R;
  const r0 = s.r0;
  let f = 0;
  if (r <= r0) f = -s.D;
  else if (r < R) f = -s.D * (1 - Math.pow((r - r0) / (R - r0), s.e));
  const w = Math.min(1, Math.max(0, 1 - (r * r) / (s.aR * s.aR)));
  const a = -s.aD * w * w;
  const q = (r - R) / (0.035 * R);
  return Math.min(f, a) + s.lip * Math.exp(-q * q);
}

/** The funnel surface height at a LOCAL point. */
export function surfaceY(s: MawShape, x: number, z: number): number {
  const dx = x - s.cx;
  const dz = z - s.cz;
  return s.still - dipB(s, x, z) + rel(s, Math.sqrt(dx * dx + dz * dz));
}

/** Tangential speed of the flow (m/s) at radius r (Γ = gammaK·R), spin applied by the caller. */
export function vTangent(gamma: number, r: number, vmax: number): number {
  return Math.min(gamma / (2 * Math.PI * Math.max(1, r)), vmax);
}
