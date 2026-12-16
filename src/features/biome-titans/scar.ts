/**
 * B16 × W06 · the scars a falling titan leaves (ASK-T3-mxq1fr5z). `terrain.addModifier` (ABSOLUTE metres; profiles in
 * src/terrain/gen/mods.ts — they SUM where they overlap) cuts:
 *  - a bed (trench) where the lying trunk meets the ground: from the first fall-line sample whose underside comes within
 *    `plough` × depth of the natural ground to the trunk top, so the trunk comes to rest IN it;
 *  - a crater under the crown when the crown comes down on the ground (not over a valley), centred just past the trunk
 *    top so its rim never props the trunk up;
 *  - pits where long snapped limbs spear in (NearTitan.landLimb).
 * NearTitan.fell() plans it in two landing passes (natural ground → where it ploughs → the landing tilt with the bed
 * dug) and cuts it `lead` s before the trunk lands (the tiles regenerate meanwhile; the landing dust hides the swap).
 *
 * Landing geometry (fixed with this change: the old atan2(x, ground + rr) left the axis on the pivot and stood a fallen
 * titan's crown ~400 m up on flat ground): the trunk hinges about its front edge at base level (pivot c = 0.75 R0 ahead
 * of the axis), so after a tilt θ (rad from vertical) the axis lies c / sin θ + x cot θ above the base at horizontal
 * distance x from the pivot. Its underside (rr = 0.8 × the trunk radius below the axis: the bark sinks a little)
 * touches ground a (relative to the base) when (a + rr) sin θ − x cos θ = c, i.e.
 *   θ = atan2(x, a + rr) + asin(c / √((a + rr)² + x²)).
 */
import type { TitanLayout, TitanSite } from '../../terrain/titans/gen';
import { trunkRadius, TRUNK_TOP } from '../../terrain/titans/gen';
import type { TerrainMod } from '../../terrain/gen/mods';
import { TITANS } from './config';

/** Fall-line samples per landing pass (0.15 … 0.9 H). */
export const FALL_N = 8;

export interface ScarPlan {
  on: boolean;
  /** The bed along the fall line (horizontal m from the pivot; x1 ≤ x0 = none), half-width, depth, rim (m). */
  x0: number;
  x1: number;
  hw: number;
  depth: number;
  rim: number;
  /** Crown crater: centre on the fall line, radius (0 = none), depth, rim (m). */
  xc: number;
  rc: number;
  dc: number;
  rimc: number;
}

export const newScarPlan = (): ScarPlan => ({ on: false, x0: 0, x1: 0, hw: 0, depth: 0, rim: 0, xc: 0, rc: 0, dc: 0, rimc: 0 });

/** Landing tilt for one sample (x: horizontal m from the pivot, a: ground − base + rr, c: pivot offset). */
export function contactTilt(x: number, a: number, c: number): number {
  const R = Math.sqrt(a * a + x * x);
  return Math.atan2(x, a) + Math.asin(Math.min(1, c / Math.max(1e-6, R)));
}

/** Axis height above the base at horizontal x from the pivot for a tilt θ. */
export function axisHeight(x: number, theta: number, c: number): number {
  const s = Math.max(1e-3, Math.sin(theta));
  return (c + x * Math.cos(theta)) / s;
}

/** One profile at distance d (m dug: > 0 in the bowl, < 0 on the rim): mirrors mods.ts `delta` (crater / trench). */
function dug(d: number, r: number, depth: number, rim: number): number {
  if (r <= 0 || d >= r * 1.9) return 0;
  const u = d / r;
  let out = u < 1 ? depth * (1 - u * u) : 0;
  if (rim > 0) {
    const e = (d - r) / (0.3 * r);
    out -= rim * Math.exp(-e * e);
  }
  return out;
}

/** How deep the planned scars dig on the fall line at horizontal x from the pivot (m; < 0 = on a rim). */
export function scarDepthAt(p: ScarPlan, x: number): number {
  if (!p.on) return 0;
  let d = 0;
  if (p.x1 > p.x0) d += dug(x < p.x0 ? p.x0 - x : x > p.x1 ? x - p.x1 : 0, p.hw, p.depth, p.rim);
  if (p.rc > 0) d += dug(Math.abs(x - p.xc), p.rc, p.dc, p.rimc);
  return d;
}

/**
 * First contact (rad from vertical, ≤ π/2 + 0.3) over the fall-line samples: xs = horizontal m from the pivot, gs =
 * ground − base, rs = underside depth below the axis; `plan` = with those scars dug.
 */
export function landTilt(xs: Float64Array, gs: Float64Array, rs: Float64Array, n: number, c: number, plan: ScarPlan | null): number {
  let land = Math.PI / 2 + 0.3;
  for (let i = 0; i < n; i++) {
    const a = gs[i] - (plan ? scarDepthAt(plan, xs[i]) : 0) + rs[i];
    const th = contactTilt(xs[i], a, c);
    if (th < land) land = th;
  }
  return land;
}

/** Radius (m) of the crown cap (the blob on the trunk top). */
export function crownCap(layout: TitanLayout): number {
  for (const b of layout.blobs) if (b.limb === -1 && b.x === 0 && b.z === 0) return b.r;
  return 220 * (layout.site.H / 3000);
}

/**
 * Plan the bed + crown crater from the natural-ground landing tilt θ. `gc` = ground − base under the crown cap (cap
 * centre at TRUNK_TOP·H + cap/4 along the trunk). False = nothing to cut (scars off / no W06 / it hangs over a valley).
 */
export function planScar(
  p: ScarPlan, site: TitanSite, xs: Float64Array, gs: Float64Array, rs: Float64Array, n: number, c: number,
  theta: number, gc: number, cap: number, can: boolean,
): boolean {
  const S = TITANS.scar;
  p.on = false;
  p.x0 = p.x1 = p.rc = 0;
  if (!S.on || !can) return false;
  const H = site.H;
  const top = TRUNK_TOP * H;
  const rMid = trunkRadius(site.R0, H, 0.6 * H);
  p.hw = S.widthK * rMid;
  p.depth = Math.max(S.depthMin, Math.min(S.depthMax, S.depthK * rMid));
  p.rim = p.depth * S.rimK;
  // the crown comes down on the ground: its crater just past the trunk top
  if (axisHeight(top + cap * 0.25, theta, c) - gc < cap * 0.75) {
    p.rc = S.crownK * cap;
    p.xc = top + p.rc * 0.9;
    p.dc = Math.min(S.crownDepthMax, S.crownDepthK * cap);
    p.rimc = p.dc * S.rimK;
  }
  // the bed: where the underside comes within plough × depth of the natural ground
  const lim = S.plough * p.depth;
  let i0 = -1;
  let i1 = -1;
  for (let i = 0; i < n; i++) {
    if (axisHeight(xs[i], theta, c) - rs[i] - gs[i] >= lim) continue;
    if (i0 < 0) i0 = i;
    i1 = i;
  }
  if (i0 >= 0) {
    const step = n > 1 ? xs[1] - xs[0] : 0;
    // never under the stump's roots (≤ 3.2 R0)
    p.x0 = Math.max(site.R0 * 3.4, xs[i0] - step * 0.5);
    p.x1 = i1 === n - 1 ? Math.max(xs[i1], top) : xs[i1] + step * 0.4;
    if (p.x1 <= p.x0) p.x0 = p.x1 = 0;
  }
  p.on = p.x1 > p.x0 || p.rc > 0;
  return p.on;
}

/** Cut the plan into the terrain (ABSOLUTE pivot, unit fall direction). Returns the modifiers added. */
export function cutScar(
  terrain: { addModifier?(m: TerrainMod): number }, p: ScarPlan, ax: number, az: number, dx: number, dz: number, name: string,
): number {
  if (!p.on || !terrain.addModifier) return 0;
  let n = 0;
  if (p.x1 > p.x0) {
    terrain.addModifier({ kind: 'trench', ax: ax + dx * p.x0, az: az + dz * p.x0, dirX: dx, dirZ: dz, len: p.x1 - p.x0, r: p.hw, depth: p.depth, rim: p.rim, source: `titan ${name}` });
    n++;
  }
  if (p.rc > 0) {
    terrain.addModifier({ kind: 'crater', ax: ax + dx * p.xc, az: az + dz * p.xc, r: p.rc, depth: p.dc, rim: p.rimc, source: `titan ${name} crown` });
    n++;
  }
  return n;
}
