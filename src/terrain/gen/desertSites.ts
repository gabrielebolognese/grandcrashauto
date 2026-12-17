import { hash2, type Noise2 } from './noise';

/**
 * B05 · Red desert sites (PURE, worker-safe, ABSOLUTE metres, deterministic from the seed; NO imports beyond noise:
 * the desert def imports this file while the biome registry is still initialising). Everything here is placed from
 * hashes and noise only (no terrain sampling), so the def's `height()` can shape the land around it:
 *  - SALT BASINS: one candidate per 30 km cell (70 %): a wobbly ellipse 6–25 km long, 4–12 km wide, flattened to a
 *    constant floor (±0.3 m crust) with a dead-straight road along its long axis (the "salt highway"), a lonely gas
 *    station + diner + motel at the middle of the road.
 *  - OPEN-PIT MINES: one per 18 km cell (65 %): a terraced pit 1.4 km wide, 7 benches of 43 m (301 m deep), a spiral
 *    haul ramp (one ramp per wall, each 300 m long), a flat pad 250 m around the rim (crusher, conveyor, explosives
 *    store: src/features/biome-desert).
 *  - CRATERS: one per 36 km cell (45 %): a meteor crater 0.9–1.5 km across with a raised rim.
 * The height function asks `desertSitesAt(ax, az, seed, noise)` once per sample (3×3 memoized cells per kind).
 */

export interface SaltBasin {
  id: string;
  i: number;
  j: number;
  /** Centre (ABSOLUTE). */
  cx: number;
  cz: number;
  /** Semi-axes (m): a along (ux, uz) = the road, b across. */
  a: number;
  b: number;
  ux: number;
  uz: number;
  /** Flat floor height (m). */
  floorY: number;
}

export interface MineSite {
  id: string;
  i: number;
  j: number;
  cx: number;
  cz: number;
  /** Rim radius (m), bench height (m), bench count, floor radius (m). */
  R: number;
  step: number;
  benches: number;
  rFloor: number;
  /** Start angle of the first ramp (rad, atan2(dz, dx) convention). */
  theta0: number;
  /** Per wall k: ramp start angle and angular length (rad, θ grows counter-clockwise in atan2(dz, dx)). */
  rampA: number[];
  rampL: number[];
  /** Where the pad's gate / the store / the crusher sit (unit direction from the centre). */
  gx: number;
  gz: number;
}

export interface CraterSite {
  id: string;
  cx: number;
  cz: number;
  /** Bowl radius to the rim crest (m), bowl depth below the plain (m), rim height (m). */
  R: number;
  depth: number;
  rim: number;
}

export const DESERT_SITES = {
  basin: { cell: 30000, chance: 0.7, salt: 5501, aMin: 3000, aMax: 12500, bMin: 2000, bMax: 6000, floor: [255, 320] as [number, number], edge: [0.82, 1.0] as [number, number], relief: [1.0, 1.4] as [number, number], roadHalf: 7 },
  mine: { cell: 18000, chance: 0.65, salt: 5521, R: 700, step: 43, benches: 7, rFloor: 110, wallShare: 0.38, rampLen: 300, pad: 260, padFade: 300, reliefFade: [1100, 2200] as [number, number] },
  crater: { cell: 36000, chance: 0.45, salt: 5541, rMin: 450, rMax: 750, reliefFade: 2.4 },
};

const cellKey = (i: number, j: number) => (i + 1048576) * 2097152 + (j + 1048576);

let memoSeed = NaN;
const BASINS = new Map<number, SaltBasin | null>();
const MINES = new Map<number, MineSite | null>();
const CRATERS = new Map<number, CraterSite | null>();

/** Forget every computed site (a new seed / a forced biome). */
export function resetDesertSites(): void {
  lastAx = NaN;
  BASINS.clear();
  MINES.clear();
  CRATERS.clear();
}

function seedCheck(seed: number): void {
  if (memoSeed !== seed || BASINS.size + MINES.size + CRATERS.size > 30000) {
    resetDesertSites();
    memoSeed = seed;
  }
}

export function basinAtCell(i: number, j: number, seed: number): SaltBasin | null {
  seedCheck(seed);
  const k = cellKey(i, j);
  const hit = BASINS.get(k);
  if (hit !== undefined) return hit;
  const B = DESERT_SITES.basin;
  let res: SaltBasin | null = null;
  if (hash2(seed, i, j, B.salt) < B.chance) {
    const cx = (i + 0.3 + 0.4 * hash2(seed, i, j, B.salt + 1)) * B.cell;
    const cz = (j + 0.3 + 0.4 * hash2(seed, i, j, B.salt + 2)) * B.cell;
    const yaw = hash2(seed, i, j, B.salt + 3) * Math.PI;
    const a = B.aMin + (B.aMax - B.aMin) * hash2(seed, i, j, B.salt + 4);
    const b = Math.min(a * 0.8, B.bMin + (B.bMax - B.bMin) * hash2(seed, i, j, B.salt + 5));
    const floorY = B.floor[0] + (B.floor[1] - B.floor[0]) * hash2(seed, i, j, B.salt + 6);
    res = { id: `${i}_${j}`, i, j, cx, cz, a, b, ux: Math.cos(yaw), uz: Math.sin(yaw), floorY };
  }
  BASINS.set(k, res);
  return res;
}

export function mineAtCell(i: number, j: number, seed: number): MineSite | null {
  seedCheck(seed);
  const k = cellKey(i, j);
  const hit = MINES.get(k);
  if (hit !== undefined) return hit;
  const M = DESERT_SITES.mine;
  let res: MineSite | null = null;
  if (hash2(seed, i, j, M.salt) < M.chance) {
    const cx = (i + 0.25 + 0.5 * hash2(seed, i, j, M.salt + 1)) * M.cell;
    const cz = (j + 0.25 + 0.5 * hash2(seed, i, j, M.salt + 2)) * M.cell;
    const theta0 = hash2(seed, i, j, M.salt + 3) * Math.PI * 2;
    const dR = (M.R - M.rFloor) / M.benches;
    const rampA: number[] = [];
    const rampL: number[] = [];
    let a = theta0;
    for (let w = 0; w < M.benches; w++) {
      const rMid = M.R - (w + M.wallShare * 0.5) * dR;
      const L = Math.max(0.45, Math.min(1.6, M.rampLen / rMid));
      rampA.push(a);
      rampL.push(L);
      a += L + 0.28;
    }
    const ga = theta0 - 0.35;
    res = { id: `${i}_${j}`, i, j, cx, cz, R: M.R, step: M.step, benches: M.benches, rFloor: M.rFloor, theta0, rampA, rampL, gx: Math.cos(ga), gz: Math.sin(ga) };
  }
  MINES.set(k, res);
  return res;
}

export function craterAtCell(i: number, j: number, seed: number): CraterSite | null {
  seedCheck(seed);
  const k = cellKey(i, j);
  const hit = CRATERS.get(k);
  if (hit !== undefined) return hit;
  const C = DESERT_SITES.crater;
  let res: CraterSite | null = null;
  if (hash2(seed, i, j, C.salt) < C.chance) {
    const cx = (i + 0.3 + 0.4 * hash2(seed, i, j, C.salt + 1)) * C.cell;
    const cz = (j + 0.3 + 0.4 * hash2(seed, i, j, C.salt + 2)) * C.cell;
    const R = C.rMin + (C.rMax - C.rMin) * hash2(seed, i, j, C.salt + 3);
    res = { id: `${i}_${j}`, cx, cz, R, depth: R * (0.22 + 0.06 * hash2(seed, i, j, C.salt + 4)), rim: R * 0.07 };
  }
  CRATERS.set(k, res);
  return res;
}

// ─────────────────────────────── per-sample queries ───────────────────────────────

/** Result of `desertSitesAt` (REUSED scratch: read, never keep). */
export const DSITE = {
  /** Basin: weight 0..1 of the flat floor, relief keep factor 0..1 (0 = no mesas / canyons), floor height, the
   *  distance across the road axis (m, ≥ 0), the basin. */
  basinW: 0,
  basinRelief: 1,
  floorY: 0,
  roadD: 1e9,
  basin: null as SaltBasin | null,
  /** Mine: the nearest whose influence covers the point (null = none), distance and angle from its centre. */
  mine: null as MineSite | null,
  mineD: 1e9,
  mineA: 0,
  /** Crater: the covering one, distance from its centre. */
  crater: null as CraterSite | null,
  craterD: 1e9,
  /** Product of every site's relief fade (1 = untouched). */
  relief: 1,
};

const sst = (a: number, b: number, v: number) => {
  const t = v <= a ? 0 : v >= b ? 1 : (v - a) / (b - a);
  return t * t * (3 - 2 * t);
};

/** Normalised elliptical distance of a point from a basin (1 = the floor's edge), with a wobbly shore. */
export function basinQ(B: SaltBasin, ax: number, az: number, n: Noise2 | null): number {
  const dx = ax - B.cx;
  const dz = az - B.cz;
  const u = dx * B.ux + dz * B.uz;
  const v = -dx * B.uz + dz * B.ux;
  const q = Math.sqrt((u / B.a) * (u / B.a) + (v / B.b) * (v / B.b));
  return n ? q * (1 + 0.13 * n.n(ax / 3300 + 4.7, az / 3300 - 8.1) + 0.05 * n.n(ax / 900 - 2.2, az / 900 + 6.6)) : q;
}

/** Everything a desert sample needs from the sites (fills DSITE). ~0.2 µs warm. */
let lastAx = NaN;
let lastAz = NaN;
let lastSeed = NaN;
export function desertSitesAt(ax: number, az: number, seed: number, n: Noise2): typeof DSITE {
  const D = DSITE;
  // the shade asks for the same point 2–3 times (desertRef, the shade itself, the masks)
  if (ax === lastAx && az === lastAz && seed === lastSeed) return D;
  lastAx = ax;
  lastAz = az;
  lastSeed = seed;
  D.basinW = 0;
  D.basinRelief = 1;
  D.basin = null;
  D.roadD = 1e9;
  D.mine = null;
  D.mineD = 1e9;
  D.crater = null;
  D.craterD = 1e9;
  D.relief = 1;
  // basins (3×3 cells: centre in the cell's middle 40 %, reach ≤ 1.4 × 12.5 km = 17.5 km < 9 km + 30 km)
  const BC = DESERT_SITES.basin;
  const bi = Math.floor(ax / BC.cell);
  const bj = Math.floor(az / BC.cell);
  for (let j = bj - 1; j <= bj + 1; j++) {
    for (let i = bi - 1; i <= bi + 1; i++) {
      const B = basinAtCell(i, j, seed);
      if (!B) continue;
      const dx = ax - B.cx;
      const dz = az - B.cz;
      const lim = B.a * BC.relief[1] * 1.25;
      if (dx * dx + dz * dz > lim * lim) continue;
      const q = basinQ(B, ax, az, n);
      const w = 1 - sst(BC.edge[0], BC.edge[1], q);
      const rel = sst(BC.relief[0], BC.relief[1], q);
      if (w > D.basinW || rel < D.basinRelief) {
        if (w >= D.basinW) {
          D.basinW = w;
          D.floorY = B.floorY;
          D.basin = B;
          D.roadD = Math.abs(-dx * B.uz + dz * B.ux);
        }
        D.basinRelief = Math.min(D.basinRelief, rel);
      }
    }
  }
  D.relief *= D.basinRelief;
  // mines (centre in the middle half of an 18 km cell: reach 2.2 km < 4.5 km → own cell only)
  const MC = DESERT_SITES.mine;
  const M = mineAtCell(Math.floor(ax / MC.cell), Math.floor(az / MC.cell), seed);
  if (M) {
    const dx = ax - M.cx;
    const dz = az - M.cz;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d < M.R + MC.reliefFade[1]) {
      D.mine = M;
      D.mineD = d;
      D.mineA = Math.atan2(dz, dx);
      D.relief *= sst(M.R + MC.reliefFade[0], M.R + MC.reliefFade[1], d);
    }
  }
  // craters
  const CC = DESERT_SITES.crater;
  const C = craterAtCell(Math.floor(ax / CC.cell), Math.floor(az / CC.cell), seed);
  if (C) {
    const dx = ax - C.cx;
    const dz = az - C.cz;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d < C.R * (CC.reliefFade + 0.6)) {
      D.crater = C;
      D.craterD = d;
      D.relief *= sst(C.R * 1.5, C.R * CC.reliefFade, d);
    }
  }
  return D;
}

/**
 * Depth of the mine pit below its pad (m, ≥ 0 inside; negative outside the rim = "above the pad", so `min` leaves the
 * natural ground) at a distance `d` / angle `a` from the centre: 7 benches with 55° walls, one ramp per wall cut along
 * the angle (continuous everywhere: max / min of continuous terms).
 */
export function minePitDepth(M: MineSite, d: number, a: number): number {
  const MC = DESERT_SITES.mine;
  if (d >= M.R) return -(d - M.R) * 2;
  const dR = (M.R - M.rFloor) / M.benches;
  const s = (M.R - d) / dR;
  const ws = MC.wallShare;
  let depth: number;
  if (s >= M.benches) depth = M.step * M.benches;
  else {
    const k = Math.floor(s);
    const f = s - k;
    depth = M.step * (k + Math.min(1, f / ws));
  }
  // the wall bands crossed by ramps (each ramp only in its own band): depth = min(wall, ramp)
  const k = Math.floor(s);
  if (k >= 0 && k < M.benches) {
    let r = rampDepth(M, k, s, a, dR);
    if (r < depth) depth = r;
    // the band of the wall above (s just past the band's outer edge falls back onto it smoothly)
    if (k > 0) {
      r = rampDepth(M, k - 1, s, a, dR);
      if (r < depth) depth = r;
    }
  }
  return depth;
}

function rampDepth(M: MineSite, w: number, s: number, a: number, dR: number): number {
  const ws = DESERT_SITES.mine.wallShare;
  let da = a - M.rampA[w];
  da -= Math.round(da / (Math.PI * 2)) * Math.PI * 2; // (−π, π]
  const L = M.rampL[w];
  let r = M.step * (w + (da <= 0 ? 0 : da >= L ? 1 : da / L));
  if (da < 0) r += 1600 * -da; // the ramp's upper end: a steep side
  // radial: only across the wall band [w, w + ws] (steep sides beyond it)
  if (s > w + ws) r += (s - (w + ws)) * dR * 2.6;
  else if (s < w) r += (w - s) * dR * 2.6;
  return r;
}

/** The haul road down the pit (ABSOLUTE x, z + depth below the pad), from the pad's gate to the pit floor. */
export function mineHaulPath(M: MineSite, out: number[] = []): number[] {
  out.length = 0;
  const MC = DESERT_SITES.mine;
  const dR = (M.R - M.rFloor) / M.benches;
  const push = (r: number, a: number, depth: number) => out.push(M.cx + Math.cos(a) * r, M.cz + Math.sin(a) * r, depth);
  // from the gate on the pad to the rim
  const a0 = M.rampA[0];
  push(M.R + 180, a0 - 0.18, 0);
  push(M.R + 40, a0 - 0.06, 0);
  for (let w = 0; w < M.benches; w++) {
    const rWall = M.R - (w + MC.wallShare * 0.5) * dR;
    const A = M.rampA[w];
    const L = M.rampL[w];
    const n = Math.max(3, Math.ceil((L * rWall) / 40));
    for (let k = 0; k <= n; k++) push(rWall, A + (L * k) / n, M.step * (w + k / n));
    if (w === M.benches - 1) break;
    // along the bench to the next ramp (on the bench's outer half)
    const rB = M.R - (w + MC.wallShare + 0.18) * dR;
    const a1 = A + L;
    const a2 = M.rampA[w + 1];
    const m = Math.max(1, Math.ceil(((a2 - a1) * rB) / 40));
    for (let k = 1; k < m; k++) push(rB, a1 + ((a2 - a1) * k) / m, M.step * (w + 1));
  }
  return out;
}

/** The blast line of bench `b` (1 … benches − 1): `count` holes 8 m inside the crest of the wall below it, centred on
 *  angle `a` (ABSOLUTE x, z + depth). */
export function mineBlastLine(M: MineSite, b: number, a: number, count: number, spacing: number, out: number[] = []): number[] {
  out.length = 0;
  const dR = (M.R - M.rFloor) / M.benches;
  const r = M.R - b * dR + 10;
  const da = spacing / r;
  for (let k = 0; k < count; k++) {
    const t = a + (k - (count - 1) / 2) * da;
    out.push(M.cx + Math.cos(t) * r, M.cz + Math.sin(t) * r, M.step * b);
  }
  return out;
}

/** Crater shape: height offset (m) at distance d (bowl below, raised rim). Continuous; 0 far away. */
export function craterOffset(C: CraterSite, d: number): number {
  const x = d / C.R;
  const rimW = 0.28;
  const rim = C.rim * Math.exp(-((x - 1) * (x - 1)) / (rimW * rimW));
  const bowl = x < 1 ? C.depth * (1 - x * x) * (1 - x * x * 0.25) : 0;
  return rim - bowl;
}

/** Sites near an ABSOLUTE point (commands / the live module): nearest first. */
export function basinsNear(ax: number, az: number, r: number, seed: number, out: SaltBasin[] = []): SaltBasin[] {
  out.length = 0;
  const C = DESERT_SITES.basin.cell;
  for (let j = Math.floor((az - r) / C); j <= Math.floor((az + r) / C); j++) {
    for (let i = Math.floor((ax - r) / C); i <= Math.floor((ax + r) / C); i++) {
      const B = basinAtCell(i, j, seed);
      if (B && (B.cx - ax) ** 2 + (B.cz - az) ** 2 <= r * r) out.push(B);
    }
  }
  out.sort((p, q) => (p.cx - ax) ** 2 + (p.cz - az) ** 2 - ((q.cx - ax) ** 2 + (q.cz - az) ** 2));
  return out;
}

export function minesNear(ax: number, az: number, r: number, seed: number, out: MineSite[] = []): MineSite[] {
  out.length = 0;
  const C = DESERT_SITES.mine.cell;
  for (let j = Math.floor((az - r) / C); j <= Math.floor((az + r) / C); j++) {
    for (let i = Math.floor((ax - r) / C); i <= Math.floor((ax + r) / C); i++) {
      const M = mineAtCell(i, j, seed);
      if (M && (M.cx - ax) ** 2 + (M.cz - az) ** 2 <= r * r) out.push(M);
    }
  }
  out.sort((p, q) => (p.cx - ax) ** 2 + (p.cz - az) ** 2 - ((q.cx - ax) ** 2 + (q.cz - az) ** 2));
  return out;
}

export function cratersNear(ax: number, az: number, r: number, seed: number, out: CraterSite[] = []): CraterSite[] {
  out.length = 0;
  const C = DESERT_SITES.crater.cell;
  for (let j = Math.floor((az - r) / C); j <= Math.floor((az + r) / C); j++) {
    for (let i = Math.floor((ax - r) / C); i <= Math.floor((ax + r) / C); i++) {
      const S = craterAtCell(i, j, seed);
      if (S && (S.cx - ax) ** 2 + (S.cz - az) ** 2 <= r * r) out.push(S);
    }
  }
  out.sort((p, q) => (p.cx - ax) ** 2 + (p.cz - az) ** 2 - ((q.cx - ax) ** 2 + (q.cz - az) ** 2));
  return out;
}

/** The salt road's middle stop (gas station + motel): ABSOLUTE, 40 m off the road's left side (+v). */
export function basinStop(B: SaltBasin): { x: number; z: number; fx: number; fz: number; ox: number; oz: number } {
  // a little off-centre along the road (seeded by the cell so it isn't always dead centre)
  const t = ((B.i * 7 + B.j * 13) % 5) / 5 - 0.4;
  const along = t * B.a * 0.4;
  const ox = -B.uz;
  const oz = B.ux;
  return { x: B.cx + B.ux * along + ox * 40, z: B.cz + B.uz * along + oz * 40, fx: B.ux, fz: B.uz, ox, oz };
}
