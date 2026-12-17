import type { CorridorSegment } from '../../core/genTypes';
import { CONFIG } from '../../config';
import { countryEdgesNearRect, nodeAny } from '../../highway/net/country';
import { edgesNearRect, getNode, nearHome } from '../../highway/net/lattice';
import { hash2 } from '../../terrain/gen/noise';
import { nameOf, registerStructureType, sitesInRect } from '../structures/lattice';
import type { StructureProbe, StructureSite } from '../structures/types';
import { len2 } from '../../core/math';

/**
 * S06 · Stadiums & arenas: the PURE part (worker-safe: no three.js, no DOM, no main-thread state).
 *  - three S01 lattice types (`arena.stadium`, `arena.track`, `arena.derby`) with their footprints, `accept` rules
 *    (dry, flat enough, clear of every road chord) and a road gate (R01-c spurs reach every arena);
 *  - `arenaPadSegments`: each footprint as level corridor strips (highway/net/corridors.ts): the terrain workers cut /
 *    fill a flat pad under the arena (no trees on it);
 *  - the fixed layouts (site frame, metres): the stadium bowl numbers, the racetrack's closed spline + speed profile,
 *    the derby ring.
 * Every thread that builds terrain or the road network imports this file (highway/net/siteGates.ts), so the workers
 * and the main thread see the same sites. ABSOLUTE metres; facing `yaw` (THREE convention): site-local +X →
 * (cos yaw, −sin yaw), local +Z (the front, toward the gate) → (sin yaw, cos yaw).
 */

export type ArenaKind = 'stadium' | 'track' | 'derby';
export const ARENA_KINDS: readonly ArenaKind[] = ['stadium', 'track', 'derby'];

/** Footprint half extents (m, site frame) incl. the plaza / run-off, the terrain tolerance and the road clearances. */
export const ARENA_SIZE: Record<ArenaKind, { hx: number; hz: number; maxRange: number; hwClear: number; cClear: number }> = {
  stadium: { hx: 150, hz: 150, maxRange: 14, hwClear: 140, cClear: 60 },
  track: { hx: 468, hz: 250, maxRange: 20, hwClear: 160, cClear: 40 },
  derby: { hx: 88, hz: 88, maxRange: 9, hwClear: 90, cClear: 40 },
};

export const ARENA_LABEL: Record<ArenaKind, string> = { stadium: 'Stadium', track: 'Racetrack', derby: 'Derby arena' };
export const ARENA_ICON: Record<ArenaKind, string> = { stadium: '🏟️', track: '🏁', derby: '💥' };

export const arenaTypeId = (k: ArenaKind) => `arena.${k}`;
export const ARENA_TYPE_IDS: readonly string[] = ARENA_KINDS.map(arenaTypeId);
export function arenaKindOf(type: string): ArenaKind | null {
  const k = type.startsWith('arena.') ? type.slice(6) : '';
  return (ARENA_KINDS as readonly string[]).includes(k) ? (k as ArenaKind) : null;
}

/** The pad / floor sits this far under the arena floor (my own floor collider is the driving surface). */
export const PAD_SINK = 0.15;

// ─────────────────────────────── accept ───────────────────────────────
/** Distance from a segment to the site rectangle (site frame), sampled (≤ 24 probes). */
function chordClear(ax: number, az: number, cs: number, sn: number, hx: number, hz: number, x0: number, z0: number, x1: number, z1: number, clear: number): boolean {
  const L = Math.sqrt((x1 - x0) * (x1 - x0) + (z1 - z0) * (z1 - z0));
  const n = Math.min(24, Math.max(2, Math.ceil(L / 60)));
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const dx = x0 + (x1 - x0) * t - ax, dz = z0 + (z1 - z0) * t - az;
    // world → site frame: u along local +X (cos, −sin), v along local +Z (sin, cos)
    const u = dx * cs - dz * sn, v = dx * sn + dz * cs;
    if (Math.abs(u) < hx + clear && Math.abs(v) < hz + clear) return false;
  }
  return true;
}

/** No highway chord within hwClear m and no country chord within cClear m of the footprint rectangle. */
function clearOfRoads(ax: number, az: number, yaw: number, hx: number, hz: number, hwClear: number, cClear: number): boolean {
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  const R = Math.sqrt(hx * hx + hz * hz);
  try {
    const RH = R + hwClear + 200;
    for (const e of edgesNearRect(ax - RH, az - RH, ax + RH, az + RH, 0)) {
      const A = getNode(e.a), B = getNode(e.b);
      if (A && B && !chordClear(ax, az, cs, sn, hx, hz, A.x, A.z, B.x, B.z, hwClear)) return false;
    }
    const RC = R + cClear + 200;
    for (const e of countryEdgesNearRect(ax - RC, az - RC, ax + RC, az + RC, 0)) {
      const A = nodeAny(e.a), B = nodeAny(e.b);
      if (A && B && !chordClear(ax, az, cs, sn, hx, hz, A.x, A.z, B.x, B.z, cClear)) return false;
    }
  } catch {
    return false;
  }
  return true;
}

/** The arena floor height (m), or NaN: dry + flat enough over the footprint, clear of the city and of every road. */
function acceptArena(kind: ArenaKind, ax: number, az: number, yaw: number, p: StructureProbe): number {
  const S = ARENA_SIZE[kind];
  const R = Math.sqrt(S.hx * S.hx + S.hz * S.hz);
  if (nearHome(ax, az, R + 900)) return NaN;
  const cs = Math.cos(yaw), sn = Math.sin(yaw);
  let lo = Infinity, hi = -Infinity, sum = 0, n = 0;
  const N = kind === 'track' ? 2 : 1; // 5 × 3 probes on the long track pad, 3 × 3 elsewhere
  for (let a = -N; a <= N; a++)
    for (let b = -1; b <= 1; b++) {
      const u = (a / N) * S.hx, v = b * S.hz;
      const x = ax + u * cs + v * sn, z = az - u * sn + v * cs;
      if (!p.dry(x, z, 120)) return NaN;
      const h = p.height(x, z);
      if (!(h > 1.5)) return NaN;
      if (h < lo) lo = h;
      if (h > hi) hi = h;
      sum += h;
      n++;
    }
  if (hi - lo > S.maxRange) return NaN;
  if (!clearOfRoads(ax, az, yaw, S.hx, S.hz, S.hwClear, S.cClear)) return NaN;
  // the floor sits at the mean (the pad cuts as much as it fills), on a 10 cm grid
  return Math.round((sum / n) * 10) / 10;
}

const TEAM_A = ['Rovers', 'United', 'Athletic', 'Wanderers', 'Albion', 'City', 'Rangers', 'Harbour', 'Comets', 'Mariners'];
const NAMES: Record<ArenaKind, (s: number) => string> = {
  stadium: (s) => `${nameOf(s)} ${['Stadium', 'Arena', 'Park', 'Bowl'][Math.floor(hash2(s, 3, 1, 61) * 4)]}`,
  track: (s) => `${nameOf(s)} ${['Raceway', 'Motor Circuit', 'Speedway', 'Grand Prix Circuit'][Math.floor(hash2(s, 3, 2, 62) * 4)]}`,
  derby: (s) => `${nameOf(s)} Derby Bowl`,
};

/** The home / away team names of a stadium (seeded). */
export function teamsOf(seed: number): [string, string] {
  const a = `${nameOf(seed, 3)} ${TEAM_A[Math.floor(hash2(seed, 5, 1, 63) * TEAM_A.length)]}`;
  let b = `${nameOf(seed, 7)} ${TEAM_A[Math.floor(hash2(seed, 5, 2, 64) * TEAM_A.length)]}`;
  if (b === a) b = `${nameOf(seed, 9)} Town`;
  return [a, b];
}

registerStructureType({
  id: 'arena.stadium', family: 'place', rings: [0, 2], weight: 0.6, spacing: 15000, radius: 215, priority: 11,
  gate: { dist: ARENA_SIZE.stadium.hz + 40 }, guarantee: { minR: 3200, maxR: 9000 },
  accept: (ax, az, yaw, p) => acceptArena('stadium', ax, az, yaw, p),
  name: NAMES.stadium,
});
registerStructureType({
  id: 'arena.track', family: 'place', rings: [0, 2], weight: 0.65, spacing: 30000, radius: 540, priority: 10,
  biomes: ['farmland', 'savanna', 'saltflats', 'desert', 'lakecity'],
  gate: { dist: ARENA_SIZE.track.hz + 45 }, guarantee: { minR: 7000, maxR: 17000 },
  accept: (ax, az, yaw, p) => acceptArena('track', ax, az, yaw, p),
  name: NAMES.track,
});
registerStructureType({
  id: 'arena.derby', family: 'place', rings: [0, 3], weight: 0.6, spacing: 20000, radius: 125, priority: 10,
  gate: { dist: ARENA_SIZE.derby.hz + 30 }, guarantee: { minR: 2400, maxR: 7500 },
  accept: (ax, az, yaw, p) => acceptArena('derby', ax, az, yaw, p),
  name: NAMES.derby,
});

// ─────────────────────────────── terrain pads ───────────────────────────────
const SCRATCH: StructureSite[] = [];
const PAD_MARGIN = 18;
let busy = false;

/**
 * Arenas as flat formation strips (corridorsInRect, terrain workers): the terrain is cut / filled level to the floor
 * (minus PAD_SINK: my floor collider + meshes sit on top) under the footprint + a margin; no trees grow there.
 */
export function arenaPadSegments(minX: number, minZ: number, maxX: number, maxZ: number, out: CorridorSegment[], cachedOnly = false): void {
  if (busy) return;
  busy = true;
  try {
    const reach = 560;
    const list = sitesInRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, CONFIG.game.seed, SCRATCH, ARENA_TYPE_IDS, cachedOnly);
    for (const s of list) {
      const k = arenaKindOf(s.type);
      if (!k) continue;
      const S = ARENA_SIZE[k];
      const hx = S.hx + PAD_MARGIN, hz = S.hz + PAD_MARGIN;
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

/** Arena sites in an ABSOLUTE rect (cachedOnly: never places a cell; menus / place lists). */
export function arenaSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: StructureSite[] = [], cachedOnly = false): StructureSite[] {
  return sitesInRect(minX, minZ, maxX, maxZ, CONFIG.game.seed, out, ARENA_TYPE_IDS, cachedOnly);
}

// ─────────────────────────────── stadium layout (site frame) ───────────────────────────────
/**
 * The bowl: pitch 105 × 68 along X; four stands (long sides ±Z, ends ±X) of 16 sections each, 28 rows rising from
 * the front wall to 28 m, a roof canopy at 31–32.5 m; four corner fans (the stand profile revolved about the inner
 * corner, static); four 60 m floodlight towers outside the corners; the scoreboard over the centre circle.
 */
export const STADIUM = {
  pitchHX: 52.5,
  pitchHZ: 34,
  /** Stand front edges: long stands at |z| = frontZ, end stands at |x| = frontX. */
  frontZ: 42,
  frontX: 62,
  /** Stand profile (local depth d from the front wall, height y): front wall, rows, back. */
  wallH: 2.6,
  walk: 3,
  rows: 28,
  rowD: 1.25,
  rowH: 0.9,
  depth: 40,
  backH: 30,
  roofY: 31,
  roofT: 1.4,
  roofFrom: 9,
  sections: 16,
  /** Floodlight towers (site frame) + height. */
  towers: [[98, 78], [-98, 78], [-98, -78], [98, -78]] as [number, number][],
  towerH: 60,
  /** Scoreboard: centre height, size (m). */
  boardY: 46,
  boardW: 30,
  boardH: 10,
  boardT: 1.6,
  /** Plaza (paved ring) out to the pad. */
  plaza: 148,
} as const;

/** Seat (card base) of row r at depth d / height y on the stand profile. */
export function rowDepth(r: number): number {
  return STADIUM.walk + STADIUM.rowD * (r + 0.5);
}
export function rowTop(r: number): number {
  return STADIUM.wallH + STADIUM.rowH * (r + 1);
}

/**
 * Stand s (0 = +Z long, 1 = +X end, 2 = −Z long, 3 = −X end), section i (0..15): the section's frame in the site frame:
 * front-centre point (fx, fz), outward normal angle `out` (rad about +Y, THREE yaw: 0 = +Z), width w (m) and the
 * along-stand direction. Fills `o` (reused).
 */
export function standSection(s: number, i: number, o: { fx: number; fz: number; yaw: number; w: number; ax: number; az: number }): typeof o {
  const S = STADIUM;
  const long = s % 2 === 0;
  const len = long ? S.frontX * 2 : S.frontZ * 2;
  const w = len / S.sections;
  const t = -len / 2 + w * (i + 0.5);
  if (s === 0) {
    o.fx = t; o.fz = S.frontZ; o.yaw = 0; o.ax = 1; o.az = 0;
  } else if (s === 1) {
    o.fx = S.frontX; o.fz = -t; o.yaw = Math.PI / 2; o.ax = 0; o.az = -1;
  } else if (s === 2) {
    o.fx = -t; o.fz = -S.frontZ; o.yaw = Math.PI; o.ax = -1; o.az = 0;
  } else {
    o.fx = -S.frontX; o.fz = t; o.yaw = -Math.PI / 2; o.ax = 0; o.az = 1;
  }
  o.w = w;
  return o;
}

// ─────────────────────────────── racetrack layout (site frame) ───────────────────────────────
/** Control points of the closed circuit (site frame, m): main straight along +Z side heading +X, two hairpins. */
const TRACK_PTS: [number, number][] = [
  [-340, 150], [0, 150], [340, 150],
  [405, 142], [432, 118], [425, 92], [395, 80],
  [300, 80], [180, 80],
  [120, 72], [95, 48], [110, 22], [150, 12],
  [260, 12], [340, -10],
  [385, -70], [360, -140], [290, -175],
  [150, -185], [-80, -185], [-260, -180],
  [-360, -160], [-415, -100], [-430, -10],
  [-420, 80], [-395, 130],
];

export interface TrackPath {
  /** Samples (uniform arc length `ds`): position, heading (THREE yaw of the travel direction), curvature (1/m, signed). */
  n: number;
  ds: number;
  length: number;
  x: Float64Array;
  z: Float64Array;
  yaw: Float64Array;
  curv: Float64Array;
  /** Speed profile (m/s) at the band's top speed; cars scale it by their pace. */
  v: Float64Array;
  /** Arc length of the start / finish line (main straight, x = 0). */
  sStart: number;
}

let pathMemo: TrackPath | null = null;
let pathKey = '';

/** Centripetal Catmull-Rom point of segment p1 → p2 at t. */
function cr(p0: [number, number], p1: [number, number], p2: [number, number], p3: [number, number], t: number, out: [number, number]): void {
  const k = (a: [number, number], b: [number, number]) => Math.pow(Math.max(1e-6, len2(a[0] - b[0], a[1] - b[1])), 0.5);
  const t0 = 0, t1 = t0 + k(p0, p1), t2 = t1 + k(p1, p2), t3 = t2 + k(p2, p3);
  const tt = t1 + (t2 - t1) * t;
  for (let c = 0; c < 2; c++) {
    const a1 = ((t1 - tt) * p0[c] + (tt - t0) * p1[c]) / (t1 - t0);
    const a2 = ((t2 - tt) * p1[c] + (tt - t1) * p2[c]) / (t2 - t1);
    const a3 = ((t3 - tt) * p2[c] + (tt - t2) * p3[c]) / (t3 - t2);
    const b1 = ((t2 - tt) * a1 + (tt - t0) * a2) / (t2 - t0);
    const b2 = ((t3 - tt) * a2 + (tt - t1) * a3) / (t3 - t1);
    out[c] = ((t2 - tt) * b1 + (tt - t1) * b2) / (t2 - t1);
  }
}

/**
 * The circuit, sampled every `ds` m (memoized; the same for every track). Speed profile: v ≤ √(latG·g / |κ|) capped at
 * the top speed, then forward (accel) and backward (brake) passes around the closed loop.
 */
export function trackPath(topKmh: number, latG: number, accel: number, brake: number, ds = 2): TrackPath {
  const key = `${topKmh}|${latG}|${accel}|${brake}|${ds}`;
  if (pathMemo && pathKey === key) return pathMemo;
  const P = TRACK_PTS;
  const m = P.length;
  // dense polyline
  const px: number[] = [], pz: number[] = [];
  const tmp: [number, number] = [0, 0];
  for (let i = 0; i < m; i++) {
    const p0 = P[(i - 1 + m) % m], p1 = P[i], p2 = P[(i + 1) % m], p3 = P[(i + 2) % m];
    for (let k = 0; k < 40; k++) {
      cr(p0, p1, p2, p3, k / 40, tmp);
      px.push(tmp[0]);
      pz.push(tmp[1]);
    }
  }
  const dn = px.length;
  const cum = new Float64Array(dn + 1);
  for (let i = 0; i < dn; i++) {
    const j = (i + 1) % dn;
    cum[i + 1] = cum[i] + len2(px[j] - px[i], pz[j] - pz[i]);
  }
  const length = cum[dn];
  const n = Math.max(16, Math.round(length / ds));
  const step = length / n;
  const x = new Float64Array(n), z = new Float64Array(n);
  let seg = 0;
  for (let k = 0; k < n; k++) {
    const s = k * step;
    while (seg < dn - 1 && cum[seg + 1] < s) seg++;
    const j = (seg + 1) % dn;
    const t = (s - cum[seg]) / Math.max(1e-9, cum[seg + 1] - cum[seg]);
    x[k] = px[seg] + (px[j] - px[seg]) * t;
    z[k] = pz[seg] + (pz[j] - pz[seg]) * t;
  }
  const yaw = new Float64Array(n), curv = new Float64Array(n), v = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const a = (k - 1 + n) % n, b = (k + 1) % n;
    yaw[k] = Math.atan2(x[b] - x[a], z[b] - z[a]);
  }
  // curvature over ±4 samples (smooth), signed: + = turning toward +X of the travel frame (left in THREE terms)
  const W = 4;
  for (let k = 0; k < n; k++) {
    let d = yaw[(k + W) % n] - yaw[(k - W + n) % n];
    d = Math.atan2(Math.sin(d), Math.cos(d));
    curv[k] = d / (2 * W * step);
  }
  const g = 9.81;
  const top = topKmh / 3.6;
  for (let k = 0; k < n; k++) {
    const c = Math.abs(curv[k]);
    v[k] = c > 1e-5 ? Math.min(top, Math.sqrt((latG * g) / c)) : top;
  }
  // forward (accel) + backward (brake) passes, twice around the loop
  for (let pass = 0; pass < 2; pass++) {
    for (let k = 0; k < n; k++) {
      const p = (k - 1 + n) % n;
      v[k] = Math.min(v[k], Math.sqrt(v[p] * v[p] + 2 * accel * step));
    }
    for (let k = n - 1; k >= 0; k--) {
      const q = (k + 1) % n;
      v[k] = Math.min(v[k], Math.sqrt(v[q] * v[q] + 2 * brake * step));
    }
  }
  // start line: the sample on the main straight nearest x = 0 with z > 100
  let sStart = 0, best = Infinity;
  for (let k = 0; k < n; k++) {
    if (z[k] < 100) continue;
    if (Math.abs(x[k]) < best) {
      best = Math.abs(x[k]);
      sStart = k * step;
    }
  }
  pathMemo = { n, ds: step, length, x, z, yaw, curv, v, sStart };
  pathKey = key;
  return pathMemo;
}

/** Track constants (site frame). */
export const TRACK = {
  halfW: 6,
  kerbW: 1.3,
  verge: 4,
  barrier: 11,
  /** Main grandstand (outside the main straight, facing −Z) and the back grandstand (outside the back straight, facing +Z). */
  standA: { x0: -150, x1: 150, z: 168 },
  standB: { x0: -230, x1: 70, z: -203 },
  /** Pit building (infield, between the main straight and the infield straight). */
  pit: { x0: -150, x1: 150, z0: 100, z1: 122, laneZ: 132 },
  gantryX: 0,
} as const;

// ─────────────────────────────── derby layout (site frame) ───────────────────────────────
export const DERBY = {
  /** Dirt floor radius, the ring wall (tyres + concrete) radius, wall height; bleachers outside. */
  floorR: 60,
  wallR: 61.5,
  wallH: 1.6,
  standFront: 66,
  standSections: 12,
  gateAngle: 0,
} as const;
