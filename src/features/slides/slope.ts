import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { SC, type SlideKind } from './config';

/**
 * E05 · ground queries in ABSOLUTE metres (the slide simulation lives in absolute coordinates: nothing to shift).
 * `terrain.heightAt` is a bilinear lookup near the player and the exact function far away (a few µs): callers keep
 * their sample counts small (5×5 for a trigger, 3 per front point per step).
 */

const RAD = 180 / Math.PI;

export function hAbs(ctx: GameContext, ax: number, az: number): number {
  const o = ctx.origin.offset;
  try {
    const t = ctx.terrain;
    const h = t ? t.heightAt(ax - o.x, az - o.z) : ctx.world.groundHeightAt(ax - o.x, az - o.z);
    return Number.isFinite(h) ? h : 0;
  } catch {
    return 0;
  }
}

/** Water surface above the ground at an ABSOLUTE point (≥ 0.5 m deep), else null. */
export function wetAbs(ctx: GameContext, ax: number, az: number, ground: number): number | null {
  const o = ctx.origin.offset;
  try {
    const w = ctx.terrain?.waterAt(ax - o.x, az - o.z);
    return w !== null && w !== undefined && Number.isFinite(w) && w > ground + 0.5 ? w : null;
  } catch {
    return null;
  }
}

export interface SlopeOut {
  /** Height gradient (dh/dx, dh/dz), slope (deg), centre height. */
  gx: number;
  gz: number;
  deg: number;
  h: number;
}

/** Least-squares plane over 5×5 samples `step` m apart (the spec's slope test). */
export function slopeFit(ctx: GameContext, ax: number, az: number, out: SlopeOut, step = SC.sampleStep): SlopeOut {
  let sx = 0, sz = 0, sum = 0;
  for (let i = -2; i <= 2; i++) {
    for (let j = -2; j <= 2; j++) {
      const h = hAbs(ctx, ax + i * step, az + j * step);
      sx += i * h;
      sz += j * h;
      sum += h;
    }
  }
  const den = 50 * step; // Σ i² over the 25 samples = 50, × step (gradient per metre)
  out.gx = sx / den;
  out.gz = sz / den;
  out.h = sum / 25;
  out.deg = Math.atan(Math.sqrt(out.gx * out.gx + out.gz * out.gz)) * RAD;
  return out;
}

/** Cheap slope (4 samples ±d). */
export function slopeQuick(ctx: GameContext, ax: number, az: number, out: SlopeOut, d = 20): SlopeOut {
  const hx1 = hAbs(ctx, ax + d, az), hx0 = hAbs(ctx, ax - d, az);
  const hz1 = hAbs(ctx, ax, az + d), hz0 = hAbs(ctx, ax, az - d);
  out.gx = (hx1 - hx0) / (2 * d);
  out.gz = (hz1 - hz0) / (2 * d);
  out.h = (hx1 + hx0 + hz1 + hz0) / 4;
  out.deg = Math.atan(Math.sqrt(out.gx * out.gx + out.gz * out.gz)) * RAD;
  return out;
}

/** Snow at an ABSOLUTE point (surface 'snow' or above the live snow line, which drops in snowy weather). */
export function isSnow(ctx: GameContext, ax: number, az: number, h: number): boolean {
  const line = GLOBAL_UNIFORMS.uSnowLine.value - GLOBAL_UNIFORMS.uSnow.value * 420;
  if (h > line) return true;
  const o = ctx.origin.offset;
  try {
    return ctx.terrain?.surfaceAt(ax - o.x, az - o.z) === 'snow';
  } catch {
    return false;
  }
}

export function thresholdOf(kind: SlideKind): number {
  return kind === 'snow' ? SC.snowSlope : SC.rockSlope;
}

export interface SteepHit {
  ax: number;
  az: number;
  deg: number;
  kind: SlideKind;
  /** Downhill unit direction. */
  dx: number;
  dz: number;
}

const _s: SlopeOut = { gx: 0, gz: 0, deg: 0, h: 0 };

/**
 * The best release point within `radius` m of an ABSOLUTE point: rings every 30 m, the steepest that passes its
 * kind's threshold wins (a small distance penalty keeps it close). `kind` forces the threshold; null = by the snow.
 * `minDeg` overrides the threshold (commands accept gentler slopes when nothing passes). Null when none.
 */
export function findSteep(ctx: GameContext, ax: number, az: number, radius: number, kind: SlideKind | null, out: SteepHit, minDeg = -1): SteepHit | null {
  let best = -Infinity;
  let found = false;
  const rings = Math.max(0, Math.ceil(radius / 30));
  for (let r = 0; r <= rings; r++) {
    const rr = r * 30;
    const na = r === 0 ? 1 : Math.min(28, Math.max(6, Math.round((2 * Math.PI * rr) / 45)));
    for (let a = 0; a < na; a++) {
      const ang = (a / na) * Math.PI * 2 + r * 0.37;
      const x = ax + Math.cos(ang) * rr, z = az + Math.sin(ang) * rr;
      slopeQuick(ctx, x, z, _s);
      const k: SlideKind = kind ?? (isSnow(ctx, x, z, _s.h) ? 'snow' : 'rock');
      const need = minDeg >= 0 ? minDeg : thresholdOf(k);
      if (_s.deg < need) continue;
      const score = _s.deg - rr * 0.02;
      if (score <= best) continue;
      const g = Math.sqrt(_s.gx * _s.gx + _s.gz * _s.gz) || 1;
      best = score;
      found = true;
      out.ax = x;
      out.az = z;
      out.deg = _s.deg;
      out.kind = k;
      out.dx = -_s.gx / g;
      out.dz = -_s.gz / g;
    }
  }
  return found ? out : null;
}
