import type { CorridorSegment } from '../../core/genTypes';
import { CONFIG } from '../../config';
import { countryEdgesNearRect, nodeAny } from '../../highway/net/country';
import { edgesNearRect, getNode, nearHome } from '../../highway/net/lattice';
import { hash2 } from '../../terrain/gen/noise';
import { PROBE, nameOf, registerStructureType, sitesInRect } from '../structures/lattice';
import { airportSitesInRect, padDistance, type AirportSite } from '../airports/gen';
import { sampleBiome } from '../../terrain/gen/field';
import { BIOMES } from '../../terrain/biomes/registry';
import type { StructureProbe, StructureSite } from '../structures/types';
import { launchSiteClear, LAUNCH_SITE_BIOMES } from './siteFilter';

/**
 * S12 · Rocket launch site: the PURE part (worker-safe: no three.js, no DOM, no main-thread state).
 *  - the S01 lattice type `place.rocket` (B05 red desert + B11 salt flats, rings 1–3, one per 60 km cell, plus one
 *    guaranteed within 25 km of the start in any biome), its `accept` (dry, flat enough, clear of road chords, clear
 *    of B05 salt basins / mines through `launchSiteClear`) and its road gate (R01-c spur to the viewing stands);
 *  - the fixed layout in the site frame (metres): pad + launch table, flame trench, service tower, tank farm, stacking
 *    hall + crawlerway, viewing stands;
 *  - `rocketPadSegments`: the whole complex as level corridor strips (highway/net/corridors.ts): the terrain workers
 *    cut / fill a flat pad (level 'mean') under it, no trees.
 * ABSOLUTE metres; facing `yaw` (THREE convention): site-local +X → (cos yaw, −sin yaw), local +Z (the front: the
 * stands and the gate) → (sin yaw, cos yaw).
 * Decision (S12): the spec's 1.4 km pad is a 0.62 × 0.98 km rectangle (hall → stands): a square that size never
 * clears the 1.6 km country-road lattice near the start.
 */

export const ROCKET_TYPE = 'place.rocket';

/** Footprint half extents (site frame), terrain tolerance (m), road clearances (m). */
export const SITE = { hx: 310, hz: 490, maxRange: 150, hwClear: 160, cClear: 50 } as const;

/** The layout (site frame, metres, y up from the pad floor). */
export const LAYOUT = {
  /** Launch table: top height, half size; the rocket stands on it at (0, tableY, 0). */
  tableY: 12,
  tableH: 14,
  /** Flame trench along +X: from x0 to x1, half width, wall height. */
  trench: { x0: 10, x1: 170, hw: 12, wall: 4.5 },
  /** Service tower: centre (x, z), half width, height, sections. */
  tower: { x: -24, z: 0, hw: 6.5, h: 140, n: 8 },
  /** Swing arms (heights above the pad floor). */
  arms: [44, 78, 104] as readonly number[],
  /** Tank farm (S07 chain fuel farm) centre + its yaw offset. */
  tanks: { x: -210, z: -150 },
  /** Stacking hall: centre, half extents, height, sections. */
  hall: { x: 0, z: -400, hx: 52, hz: 40, h: 160, n: 4 },
  /** Crawlerway (two gravel strips) from the hall door to the pad. */
  crawler: { z0: -358, z1: -26, gap: 9, w: 7 },
  /** Viewing stands: centres along X at z, rows, row depth, rise, width (rows rise away from the pad: +Z). */
  stands: { xs: [-110, 0, 110] as readonly number[], z: 400, rows: 14, depth: 1.1, rise: 0.62, w: 84 },
  /** Lightning / flood-light masts round the pad. */
  masts: [[-60, -60], [60, -60], [60, 60], [-60, 60]] as readonly (readonly [number, number])[],
} as const;

/** The rocket ("Aurora" class, original): stage lengths / radii (m), stacked from the table. Total 110 m. */
export const ROCKET_DIMS = {
  r: 4.6,
  /** Stage 1 (with the engine skirt + fins), stage 2 (with the interstage), stage 3 (+ the fairing / nose). */
  len: [58, 32, 20] as readonly number[],
  /** Bottom of each stage from the rocket's base. */
  base: [0, 58, 90] as readonly number[],
  total: 110,
} as const;

// ─────────────────────────────── accept ───────────────────────────────
/** Distance from a segment to the site rectangle (site frame), sampled. */
function chordClear(ax: number, az: number, cs: number, sn: number, x0: number, z0: number, x1: number, z1: number, clear: number): boolean {
  const L = Math.sqrt((x1 - x0) * (x1 - x0) + (z1 - z0) * (z1 - z0));
  const n = Math.min(32, Math.max(2, Math.ceil(L / 60)));
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const dx = x0 + (x1 - x0) * t - ax, dz = z0 + (z1 - z0) * t - az;
    const u = dx * cs - dz * sn, v = dx * sn + dz * cs;
    if (Math.abs(u) < SITE.hx + clear && Math.abs(v) < SITE.hz + clear) return false;
  }
  return true;
}

function clearOfRoads(ax: number, az: number, yaw: number): boolean {
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  const R = Math.sqrt(SITE.hx * SITE.hx + SITE.hz * SITE.hz);
  try {
    const RH = R + SITE.hwClear + 200;
    for (const e of edgesNearRect(ax - RH, az - RH, ax + RH, az + RH, 0)) {
      const A = getNode(e.a), B = getNode(e.b);
      if (A && B && !chordClear(ax, az, cs, sn, A.x, A.z, B.x, B.z, SITE.hwClear)) return false;
    }
    const RC = R + SITE.cClear + 200;
    for (const e of countryEdgesNearRect(ax - RC, az - RC, ax + RC, az + RC, 0)) {
      const A = nodeAny(e.a), B = nodeAny(e.b);
      if (A && B && !chordClear(ax, az, cs, sn, A.x, A.z, B.x, B.z, SITE.cClear)) return false;
    }
  } catch {
    return false;
  }
  return true;
}

/** Last rejection reason of acceptSite (debug / `rocketWhy`). */
let why = '';

/** Why a pad centre is rejected ('' = accepted): home, wet, low, steep <range>, basin/mine, roads. */
export function rocketWhy(ax: number, az: number, yaw: number, p: StructureProbe): string {
  const y = acceptSite(ax, az, yaw, p);
  return y === y ? '' : why;
}

/** Relief over the footprint (5 × 3 probes): lo / hi / mean into RELIEF, false when a probe is wet. */
const RELIEF = { lo: 0, hi: 0, mean: 0 };
function reliefOf(ax: number, az: number, yaw: number, p: StructureProbe): boolean {
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  let lo = Infinity, hi = -Infinity, sum = 0, n = 0;
  for (let a = -1; a <= 1; a++)
    for (let b = -2; b <= 2; b++) {
      const u = a * SITE.hx, v = (b / 2) * SITE.hz;
      const x = ax + u * cs + v * sn, z = az - u * sn + v * cs;
      if (!p.dry(x, z, 150)) return false;
      const h = p.height(x, z);
      if (!(h > -400)) return false; // B11 salt flats may sit below sea level: dry is what counts
      if (h < lo) lo = h;
      if (h > hi) hi = h;
      sum += h;
      n++;
    }
  RELIEF.lo = lo;
  RELIEF.hi = hi;
  RELIEF.mean = sum / n;
  return true;
}

/** The guaranteed spot picked by `guaranteePlace` (its relief may exceed maxRange: the flattest near the start). */
let approved: { ax: number; az: number } | null = null;

/** Pad floor height (m) or NaN: dry, flat enough, clear of basins / mines and every road chord. */
function acceptSite(ax: number, az: number, yaw: number, p: StructureProbe): number {
  why = '';
  const R = Math.sqrt(SITE.hx * SITE.hx + SITE.hz * SITE.hz);
  if (nearHome(ax, az, R + 1500)) return (why = 'home'), NaN;
  if (!reliefOf(ax, az, yaw, p)) return (why = 'wet'), NaN;
  const ok = approved !== null && Math.abs(approved.ax - ax) < 1 && Math.abs(approved.az - az) < 1;
  if (!ok && RELIEF.hi - RELIEF.lo > SITE.maxRange) return (why = `steep ${Math.round(RELIEF.hi - RELIEF.lo)}`), NaN;
  try {
    if (!launchSiteClear(ax, az, CONFIG.game.seed, R)) return (why = 'basin/mine'), NaN;
  } catch {
    /* desert sites off: nothing to keep clear of */
  }
  if (!clearOfRoads(ax, az, yaw)) return (why = 'roads'), NaN;
  return Math.round(RELIEF.mean * 10) / 10; // level 'mean', 10 cm grid
}

/** Airports win (S02 pads + their blend): same rule as S01's settle. */
const AIRPORTS: AirportSite[] = [];
function nearAirport(ax: number, az: number): boolean {
  const r = 600 + 400;
  AIRPORTS.length = 0;
  airportSitesInRect(ax - r - 3000, az - r - 3000, ax + r + 3000, az + r + 3000, AIRPORTS);
  for (let k = 0; k < AIRPORTS.length; k++) if (padDistance(AIRPORTS[k], ax, az) < r + (AIRPORTS[k].blend ?? 300)) return true;
  return false;
}

const GUAR = new Map<number, { ax: number; az: number; yaw: number } | null>();
const GUAR_R = [8000, 10800, 13600, 16400, 19200, 22000];

/**
 * W05-style slot override (S01 `guaranteePlace` hook): the flattest legal pad 8–22 km from the start. Every candidate
 * (6 radii × 36 bearings × 2 facings) gets its relief (15 probes); the flattest are then checked against the
 * expensive rules (home, basins / mines, airports, road chords, the other guaranteed sites) until one passes.
 * Pure + memoized per seed (one-time ~1–2 k terrain probes).
 */
function guaranteePlace(seed: number, taken: readonly StructureSite[]): { ax: number; az: number; yaw: number } | null {
  const got = GUAR.get(seed);
  if (got !== undefined) return got;
  const C: { ax: number; az: number; yaw: number; score: number }[] = [];
  const R = Math.sqrt(SITE.hx * SITE.hx + SITE.hz * SITE.hz);
  for (let ri = 0; ri < GUAR_R.length; ri++) {
    const rr = GUAR_R[ri];
    for (let k = 0; k < 36; k++) {
      const th = (k / 36) * Math.PI * 2 + ri * 0.37 + hash2(seed, ri, k, 7341) * 0.1;
      const ax = Math.sin(th) * rr, az = -Math.cos(th) * rr;
      if (nearHome(ax, az, R + 1500)) continue;
      const face = Math.atan2(-ax, -az); // the stands (+Z) face the start
      for (const yaw of [face, face + Math.PI / 2]) {
        if (!reliefOf(ax, az, yaw, PROBE)) continue;
        // flatter wins; desert / salt flats get a 25 m bonus, nearer a small one
        let score = RELIEF.hi - RELIEF.lo + rr / 1000;
        try {
          const b = biomeAt(ax, az, seed);
          if (b === 'desert' || b === 'saltflats') score -= 25;
        } catch {
          /* biomes off */
        }
        C.push({ ax, az, yaw, score });
      }
    }
  }
  C.sort((a, b) => a.score - b.score);
  let out: { ax: number; az: number; yaw: number } | null = null;
  for (let k = 0; k < C.length && k < 60 && !out; k++) {
    const c = C[k];
    let clash = false;
    for (const o of taken) if (Math.sqrt((o.ax - c.ax) ** 2 + (o.az - c.az) ** 2) < 600 + 2500 + 600) clash = true;
    if (clash || nearAirport(c.ax, c.az)) continue;
    try {
      if (!launchSiteClear(c.ax, c.az, seed, R)) continue;
    } catch {
      /* desert sites off */
    }
    if (!clearOfRoads(c.ax, c.az, c.yaw)) continue;
    out = { ax: c.ax, az: c.az, yaw: c.yaw };
  }
  GUAR.set(seed, out);
  approved = out;
  return out;
}

function biomeAt(ax: number, az: number, seed: number): string {
  return BIOMES[sampleBiome(ax, az, seed).a]?.key ?? '';
}

const SUFFIX = ['Launch Complex', 'Spaceport', 'Launch Complex', 'Rocket Range'];
export const siteName = (s: number): string => `${nameOf(s, 5)} ${SUFFIX[Math.floor(hash2(s, 9, 1, 71) * SUFFIX.length)]}`;

registerStructureType({
  // spacing 20 km: rugged desert rejects most candidates, so about one site per 60 km survives (the spec's density)
  id: ROCKET_TYPE, family: 'place', rings: [1, 3], biomes: [...LAUNCH_SITE_BIOMES], weight: 1, spacing: 20000,
  radius: 600, priority: 16, gate: { dist: SITE.hz + 60 }, guarantee: { minR: 8000, maxR: 22000 },
  accept: (ax, az, yaw, p) => acceptSite(ax, az, yaw, p),
  guaranteePlace,
  name: siteName,
});

// ─────────────────────────────── terrain pads ───────────────────────────────
const SCRATCH: StructureSite[] = [];
const PAD_MARGIN = 24;
let busy = false;

/** The complex as level formation strips (corridorsInRect, terrain workers): cut / fill to the pad floor, no trees. */
export function rocketPadSegments(minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[], cachedOnly = false): void {
  if (busy) return;
  busy = true;
  try {
    const reach = 640;
    const list = sitesInRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, CONFIG.game.seed, SCRATCH, [ROCKET_TYPE], cachedOnly);
    for (const s of list) {
      const hx = SITE.hx + PAD_MARGIN, hz = SITE.hz + PAD_MARGIN;
      const r = Math.sqrt(hx * hx + hz * hz);
      if (s.ax + r < minX || s.ax - r > maxX || s.az + r < minZ || s.az - r > maxZ) continue;
      const cs = Math.cos(s.yaw), sn = Math.sin(s.yaw);
      // strips along site Z (long axis), stacked across X
      const N = Math.max(1, Math.ceil(hx / 45));
      const hs = hx / N;
      const v = hz - hs;
      const y = s.ay - 0.1;
      for (let q = 0; q < N; q++) {
        const u = -hx + hs * (2 * q + 1);
        out.push({
          ax: s.ax + u * cs - v * sn, az: s.az - u * sn - v * cs,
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

/** Launch sites in an ABSOLUTE rect (cachedOnly: never places a cell; menus / place lists). */
export function rocketSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: StructureSite[] = [], cachedOnly = false): StructureSite[] {
  return sitesInRect(minX, minZ, maxX, maxZ, CONFIG.game.seed, out, [ROCKET_TYPE], cachedOnly);
}

/** Site frame → ABSOLUTE x / z. */
export function siteToAbs(s: { ax: number; az: number; yaw: number }, x: number, z: number, out: { x: number; z: number }): { x: number; z: number } {
  const c = Math.cos(s.yaw), n = Math.sin(s.yaw);
  out.x = s.ax + x * c + z * n;
  out.z = s.az - x * n + z * c;
  return out;
}

/** Seeded cycle phase (s) of a site. */
export const sitePhase = (s: StructureSite, period: number): number => hash2(s.seed, 3, 7, 7311) * period;
