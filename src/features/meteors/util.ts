import type { GameContext } from '../../game/contracts';
import type { FxKit } from '../../fx/kit';

/** F04 small helpers (no per-call allocations). */

export const rr = (a: number, b: number): number => a + Math.random() * (b - a);
export const clamp = (v: number, a: number, b: number): number => (v < a ? a : v > b ? b : v);

/** The fx particle kit (GPU pools, 0 extra draw calls) or null when the fx system runs its fallback. */
export function fxKit(ctx: GameContext): FxKit | null {
  const k = ctx.fx as unknown as Partial<FxKit>;
  return k && k.s && k.glow && k.main && k.decals && typeof k.time === 'number' ? (k as FxKit) : null;
}

/** 'low' | 'medium' | 'high' (phones count as their own level). */
export function qLevel(ctx: GameContext): 'low' | 'medium' | 'high' {
  const l = ctx.quality.level;
  return l === 'low' ? 'low' : l === 'medium' ? 'medium' : 'high';
}

export function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

/** Water surface height at x,z (lakes, seas) or null. */
export function waterAt(ctx: GameContext, x: number, z: number): number | null {
  try {
    const w = ctx.terrain?.waterAt(x, z);
    return w === null || w === undefined || !Number.isFinite(w) ? null : w;
  } catch {
    return null;
  }
}

/** Heading (deg, 0 = north = -Z, 90 = east = +X) → unit XZ direction pointing TOWARD that compass direction. */
export function headingDir(deg: number): { x: number; z: number } {
  const r = (deg * Math.PI) / 180;
  return { x: Math.sin(r), z: -Math.cos(r) };
}

/** Compass words → heading deg (n, ne, e, se, s, sw, w, nw, north…); NaN if not one. */
export function parseHeading(w: string | undefined): number {
  if (!w) return NaN;
  const t: Record<string, number> = {
    n: 0, north: 0, ne: 45, northeast: 45, e: 90, east: 90, se: 135, southeast: 135,
    s: 180, south: 180, sw: 225, southwest: 225, w: 270, west: 270, nw: 315, northwest: 315,
  };
  if (w in t) return t[w];
  const v = parseFloat(w);
  return Number.isFinite(v) ? ((v % 360) + 360) % 360 : NaN;
}
