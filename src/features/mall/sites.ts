import type { CorridorSegment } from '../../core/genTypes';
import { CONFIG } from '../../config';
import { countryEdgesNearRect, nodeAny } from '../../highway/net/country';
import { edgesNearRect, getNode, nearHome } from '../../highway/net/lattice';
import { hash2 } from '../../terrain/gen/noise';
import { nameOf, registerStructureType, sitesInRect } from '../structures/lattice';
import type { StructureProbe, StructureSite } from '../structures/types';

/**
 * T5-N05 · highway malls: the PURE site part (worker-safe: no three.js, no DOM). One S01 lattice type `mall.highway`
 * (about one per 25 km cell of dry, flat-enough land clear of every road chord, ≥ 900 m out of the start city), a road
 * gate in front (R01-c spurs give every mall an access road from the nearest junction), a guaranteed one 4–11 km from
 * the start, and the level pad (corridor strips, no trees). Every thread that builds terrain or the network imports
 * this file (highway/net/siteGates.ts) so workers and the main thread see the same sites.
 *
 * Site frame (THREE yaw): local +X → (cos yaw, −sin yaw), local +Z (front, toward the gate) → (sin yaw, cos yaw).
 * The building (highwayLayout) stands at site (MALL_X, MALL_Z) with the same yaw; the lot fills the +X side.
 */

export const MALL_TYPE = 'mall.highway';
/** Footprint half extents (site frame, m): building + ramp + the 900-car lot + the deck. */
export const SITE_HX = 170;
export const SITE_HZ = 130;
/** The building's centre in the site frame. */
export const MALL_X = -105;
export const MALL_Z = -10;
/** The pad sits this far under the mall's ground-floor level (the lot slab is 10 cm under the floor). */
export const PAD_SINK = 0.15;
const MAX_RANGE = 20;

function chordClear(ax: number, az: number, cs: number, sn: number, hx: number, hz: number, x0: number, z0: number, x1: number, z1: number, clear: number): boolean {
  const L = Math.sqrt((x1 - x0) * (x1 - x0) + (z1 - z0) * (z1 - z0));
  const n = Math.min(24, Math.max(2, Math.ceil(L / 60)));
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const dx = x0 + (x1 - x0) * t - ax, dz = z0 + (z1 - z0) * t - az;
    const u = dx * cs - dz * sn, v = dx * sn + dz * cs;
    if (Math.abs(u) < hx + clear && Math.abs(v) < hz + clear) return false;
  }
  return true;
}

function clearOfRoads(ax: number, az: number, yaw: number): boolean {
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  const R = Math.sqrt(SITE_HX * SITE_HX + SITE_HZ * SITE_HZ);
  try {
    const RH = R + 320;
    for (const e of edgesNearRect(ax - RH, az - RH, ax + RH, az + RH, 0)) {
      const A = getNode(e.a), B = getNode(e.b);
      if (A && B && !chordClear(ax, az, cs, sn, SITE_HX, SITE_HZ, A.x, A.z, B.x, B.z, 120)) return false;
    }
    const RC = R + 250;
    for (const e of countryEdgesNearRect(ax - RC, az - RC, ax + RC, az + RC, 0)) {
      const A = nodeAny(e.a), B = nodeAny(e.b);
      if (A && B && !chordClear(ax, az, cs, sn, SITE_HX, SITE_HZ, A.x, A.z, B.x, B.z, 45)) return false;
    }
  } catch {
    return false;
  }
  return true;
}

/** The mall floor height (m) or NaN: dry, flat within ±10 m over the footprint, clear of the city and the roads. */
function acceptMall(ax: number, az: number, yaw: number, p: StructureProbe): number {
  const R = Math.sqrt(SITE_HX * SITE_HX + SITE_HZ * SITE_HZ);
  if (nearHome(ax, az, R + 900)) return NaN;
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  let lo = Infinity, hi = -Infinity, sum = 0, n = 0;
  for (let a = -2; a <= 2; a++)
    for (let b = -1; b <= 1; b++) {
      const u = (a / 2) * SITE_HX, v = b * SITE_HZ;
      const x = ax + u * cs + v * sn, z = az - u * sn + v * cs;
      if (!p.dry(x, z, 120)) return NaN;
      const h = p.height(x, z);
      if (!(h > 1.5)) return NaN;
      if (h < lo) lo = h;
      if (h > hi) hi = h;
      sum += h;
      n++;
    }
  if (hi - lo > MAX_RANGE) return NaN;
  if (!clearOfRoads(ax, az, yaw)) return NaN;
  return Math.round((sum / n) * 10) / 10;
}

const KIND = ['Galleria', 'Mall', 'Shopping Centre', 'Plaza', 'Arcade', 'Outlet Park'];
export function mallName(seed: number): string {
  return `${nameOf(seed, 21)} ${KIND[Math.floor(hash2(seed, 7, 3, 77) * KIND.length)]}`;
}

registerStructureType({
  id: MALL_TYPE, family: 'place', rings: [0, 3], weight: 0.7, spacing: 25000, radius: 230, priority: 9,
  gate: { dist: SITE_HZ + 40 }, guarantee: { minR: 4000, maxR: 11000 },
  accept: (ax, az, yaw, p) => acceptMall(ax, az, yaw, p),
  name: mallName,
});

// ─────────────────────────────── terrain pads ───────────────────────────────
const SCRATCH: StructureSite[] = [];
const TYPES = [MALL_TYPE];
const PAD_MARGIN = 16;
let busy = false;

/** Highway malls as level formation strips (corridorsInRect, terrain workers): cut / fill to the lot, no trees. */
export function mallPadSegments(minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[], cachedOnly = false): void {
  if (busy) return;
  busy = true;
  try {
    const reach = 260;
    const list = sitesInRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, CONFIG.game.seed, SCRATCH, TYPES, cachedOnly);
    for (const s of list) {
      if (s.type !== MALL_TYPE) continue;
      const hx = SITE_HX + PAD_MARGIN, hz = SITE_HZ + PAD_MARGIN;
      const r = Math.sqrt(hx * hx + hz * hz);
      if (s.ax + r < minX || s.ax - r > maxX || s.az + r < minZ || s.az - r > maxZ) continue;
      const cs = Math.cos(s.yaw), sn = Math.sin(s.yaw);
      const N = Math.max(1, Math.ceil(hz / 45));
      const hs = hz / N;
      const u = hx - hs;
      const y = s.ay - PAD_SINK;
      for (let q = 0; q < N; q++) {
        const v = -hz + hs * (2 * q + 1);
        out.push({
          ax: s.ax - u * cs + v * sn, az: s.az + u * sn + v * cs,
          bx: s.ax + u * cs + v * sn, bz: s.az - u * sn + v * cs,
          ya: y, yb: y, halfWidth: hs, kind: 'road',
        });
      }
    }
  } catch {
    /* never break terrain generation */
  } finally {
    busy = false;
  }
}

/** Highway-mall sites in an ABSOLUTE rect (cachedOnly: never places a cell). */
export function mallSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: StructureSite[] = [], cachedOnly = false): StructureSite[] {
  return sitesInRect(minX, minZ, maxX, maxZ, CONFIG.game.seed, out, TYPES, cachedOnly);
}

/** Site frame → ABSOLUTE (x, z). */
export function siteToAbs(s: { ax: number; az: number; yaw: number }, u: number, v: number, out: { x: number; z: number }): { x: number; z: number } {
  const cs = Math.cos(s.yaw), sn = Math.sin(s.yaw);
  out.x = s.ax + u * cs + v * sn;
  out.z = s.az - u * sn + v * cs;
  return out;
}
