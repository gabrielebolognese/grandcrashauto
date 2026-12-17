import { CONFIG } from '../../config';
import type { GenSample } from '../biomes/types';
import { hash2, mix, sstep, noiseFor, type Noise2 } from './noise';

/**
 * B09 · Volcanic lands: PURE land helpers (noise + hash + CONFIG only: def-safe, worker-safe, no terrain sampling, no
 * registry). ABSOLUTE coordinates, deterministic from the seed. Salts 4800–4849.
 *  - BASALT PLAINS 50–400 m with old lava-flow ridges (ridged noise ×12 m, running DOWNSLOPE: radial around the big
 *    cones, along a slow direction field elsewhere);
 *  - BIG VOLCANOES (1–2 per 12 km cell, ≥ 6 km apart, kept off the W01 river lines): concave stratovolcano
 *    `H·(1 − d/R)^1.4`, R 6–9 km, peak 2,000–3,500 m, 8 gullies (fall lines), a wobbly rim with a breach, a sharp
 *    lip, and a crater (R 300–600 m) whose flat floor lies 250 m below the rim (the lava lake: floor + 5 m);
 *  - CINDER CONES (Worley, ~1 per 2 km², 50–200 m) with small craters, also parasitic on the lower flanks;
 *  - FISSURES: zero-lines of a warped noise inside fissure zones, cut in segments: 8 m wide, 3 m deep glowing slots
 *    between low spatter ramparts.
 * The def's height (`volcanicLand`) and shade (`volcanicMasks`) read the same functions, so the lava style, sulfur
 * and cinder colours agree with the shape. Sites are hash-only: the live module (src/features/biome-volcanic) keeps
 * the ones whose centre is volcanic-dominant and dry as REGISTERED volcanoes (hooks for E01 / E02).
 */

export const VOLC = {
  cell: 12000,
  salt: 4800,
  /** chance of the first / second candidate in a cell */
  chance: [0.95, 0.6] as [number, number],
  coneR: [6000, 9000] as [number, number],
  /** peak (absolute, m) */
  peak: [2000, 3500] as [number, number],
  craterR: [300, 600] as [number, number],
  craterDepth: 250,
  lavaAbove: 5,
  minSep: 6000,
  pow: 1.4,
  gullies: 8,
  gullyDepth: 60,
  /** a big cone's centre keeps this far (m, pseudo-distance) from a W01 river line (no gorge through the crater) */
  riverClear: 2400,
  plains: { lo: 50, hi: 400, scale: 9000 },
  ridges: 12,
  cinder: { cell: 1400, chance: 0.72, hMin: 50, hMax: 200, salt: 4820 },
  fissure: { scale: 2600, zone: 14000, halfW: 4, depth: 3, rampart: 1.4, salt: 4830 },
};

export type VolcanoPhase = 'dormant' | 'rumbling' | 'erupting' | 'blown';

/** One big volcano (hash site). ABSOLUTE x/z, heights in metres (absolute y). */
export interface VolcanoSite {
  /** 'v<i>_<j>_<k>' */
  id: string;
  name: string;
  i: number;
  j: number;
  k: number;
  ax: number;
  az: number;
  coneR: number;
  /** cone height above the plain at the centre */
  H: number;
  baseY: number;
  peakY: number;
  craterR: number;
  rimY: number;
  craterFloorY: number;
  lavaY: number;
  /** gully phase, rim wobble phases, breach bearing (rad, atan2(dz, dx) convention) */
  phi: number;
  w1: number;
  w2: number;
  breach: number;
  /** separation priority */
  pri: number;
}

const NAMES = [
  'Emberhorn', 'Mount Vesk', 'Ashcrown', 'Pyrelight', 'Mount Calder', 'Smoulder Peak', 'Cinderveil', 'Mount Orrin',
  'Scorchspire', 'Blackhearth', 'Mount Tarrow', 'Glowmaw', 'Kilnspire', 'Mount Sable', 'Furnace Crown', 'Mount Ignar',
  'Redcairn', 'Mount Haldor', 'Slagpeak', 'Brandhorn', 'Mount Corvel', 'Ashmantle', 'Mount Vulkar', 'Charhelm',
];

const TAU = Math.PI * 2;
const rnd = (seed: number, i: number, j: number, s: number, a: number, b: number): number => a + (b - a) * hash2(seed, i, j, s);

// ─────────────────────────────── plains ───────────────────────────────

/** Basalt plain height at an ABSOLUTE point (before cones, ridges, cinder cones, fissures; inland). */
export function plainAt(n: Noise2, ax: number, az: number): number {
  const P = VOLC.plains;
  const p = n.fbm(ax / P.scale + 2.3, az / P.scale - 7.1, 3);
  return P.lo + (P.hi - P.lo) * sstep(-0.55, 0.65, p) + 22 * n.fbm(ax / 1400 + 1.7, az / 1400 - 3.9, 2);
}

// ─────────────────────────────── big volcanoes ───────────────────────────────

let memoSeed = NaN;
const RAW = new Map<number, VolcanoSite[]>();
const CELLS = new Map<number, VolcanoSite[]>();
const cellKey = (i: number, j: number): number => (i + 32768) * 65536 + (j + 32768);

function resetIfSeed(seed: number): void {
  if (seed === memoSeed) return;
  memoSeed = seed;
  RAW.clear();
  CELLS.clear();
}

/** Is a W01 river line within `clear` m of the point (the river field's pseudo-distance; noise only)? */
function riverNear(n: Noise2, ax: number, az: number, clear: number): boolean {
  const R = CONFIG.terrain.river;
  const m = n.n(ax / R.maskScale + 5.5, az / R.maskScale - 9.1);
  if (m <= R.maskLo) return false;
  const wx = ax + 480 * n.fbm(ax / 2700 + 3.1, az / 2700 - 1.7, 2);
  const wz = az + 480 * n.fbm(ax / 2700 - 7.3, az / 2700 + 4.9, 2);
  const v = n.nd(wx / R.scale + 21.1, wz / R.scale - 8.8);
  const gl = Math.sqrt(n.gx * n.gx + n.gy * n.gy + 0.09);
  return Math.abs((R.scale * v) / gl) < clear;
}

/** The raw candidates of a cell (before the separation / river tests). */
function rawCell(i: number, j: number, seed: number): VolcanoSite[] {
  const key = cellKey(i, j);
  let list = RAW.get(key);
  if (list) return list;
  list = [];
  const C = VOLC.cell;
  const S = VOLC.salt;
  const n = noiseFor(seed);
  for (let k = 0; k < 2; k++) {
    const s = S + k * 16;
    if (hash2(seed, i, j, s) >= VOLC.chance[k]) continue;
    const ax = (i + 0.12 + 0.76 * hash2(seed, i, j, s + 1)) * C;
    const az = (j + 0.12 + 0.76 * hash2(seed, i, j, s + 2)) * C;
    const coneR = rnd(seed, i, j, s + 3, VOLC.coneR[0], VOLC.coneR[1]);
    const baseY = plainAt(n, ax, az);
    const peakY = rnd(seed, i, j, s + 4, VOLC.peak[0], VOLC.peak[1]);
    const H = Math.max(900, peakY - baseY);
    const craterR = rnd(seed, i, j, s + 5, VOLC.craterR[0], VOLC.craterR[1]);
    const rimY = baseY + H * Math.pow(1 - craterR / coneR, VOLC.pow) + LIP;
    const floor = rimY - VOLC.craterDepth;
    const nameIdx = Math.floor(hash2(seed, i, j, s + 9) * NAMES.length) % NAMES.length;
    list.push({
      id: `v${i}_${j}_${k}`,
      name: NAMES[nameIdx],
      i,
      j,
      k,
      ax,
      az,
      coneR,
      H,
      baseY,
      peakY: baseY + H,
      craterR,
      rimY,
      craterFloorY: floor,
      lavaY: floor + VOLC.lavaAbove,
      phi: hash2(seed, i, j, s + 6) * TAU,
      w1: hash2(seed, i, j, s + 7) * TAU,
      w2: hash2(seed, i, j, s + 8) * TAU,
      breach: hash2(seed, i, j, s + 10) * TAU - Math.PI,
      pri: hash2(seed, i, j, s + 11),
    });
  }
  RAW.set(key, list);
  if (RAW.size > 4096) RAW.clear();
  return list;
}

/** The volcanoes of a cell (separated ≥ minSep by priority, off the river lines). Memoized. */
export function volcanoCell(i: number, j: number, seed: number): VolcanoSite[] {
  resetIfSeed(seed);
  const key = cellKey(i, j);
  let out = CELLS.get(key);
  if (out) return out;
  out = [];
  const n = noiseFor(seed);
  const sep2 = VOLC.minSep * VOLC.minSep;
  for (const v of rawCell(i, j, seed)) {
    let ok = true;
    for (let dj = -1; dj <= 1 && ok; dj++) {
      for (let di = -1; di <= 1 && ok; di++) {
        for (const o of rawCell(i + di, j + dj, seed)) {
          if (o === v) continue;
          const dx = o.ax - v.ax;
          const dz = o.az - v.az;
          if (dx * dx + dz * dz < sep2 && o.pri > v.pri) {
            ok = false;
            break;
          }
        }
      }
    }
    if (ok && riverNear(n, v.ax, v.az, VOLC.riverClear)) ok = false;
    if (ok) out.push(v);
  }
  CELLS.set(key, out);
  if (CELLS.size > 4096) CELLS.clear();
  return out;
}

/** Hash volcano sites whose centre lies in an ABSOLUTE rectangle (no biome test: the live module filters). */
export function volcanoSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed: number, out: VolcanoSite[] = []): VolcanoSite[] {
  out.length = 0;
  const C = VOLC.cell;
  const i0 = Math.floor(minX / C), i1 = Math.floor(maxX / C);
  const j0 = Math.floor(minZ / C), j1 = Math.floor(maxZ / C);
  if ((i1 - i0 + 1) * (j1 - j0 + 1) > 400) return out;
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      for (const v of volcanoCell(i, j, seed)) if (v.ax >= minX && v.ax <= maxX && v.az >= minZ && v.az <= maxZ) out.push(v);
    }
  }
  return out;
}

/** A volcano site by id ('v<i>_<j>_<k>'), or null. */
export function volcanoById(id: string, seed: number): VolcanoSite | null {
  const m = /^v(-?\d+)_(-?\d+)_(\d)$/.exec(id);
  if (!m) return null;
  for (const v of volcanoCell(Number(m[1]), Number(m[2]), seed)) if (v.id === id) return v;
  return null;
}

/** Rim lip height (m) on top of the cone at the rim. */
const LIP = 22;

/** Gully meander (rad·8) at distance d: the 8 gullies wiggle together. */
function gullyWarp(n: Noise2, v: VolcanoSite, d: number): number {
  return 0.9 * n.n(d / 1800 + 7.3, v.phi * 3.1);
}

/**
 * Cone height above the plain at distance d (≥ craterR) and bearing (cos θ, sin θ, θ) from a volcano: the concave
 * profile, rim wobble + breach, the lip, the 8 gullies. Fills CONE.gully (0..1).
 */
export const CONE = { gully: 0 };
function coneOuter(n: Noise2, v: VolcanoSite, d: number, th: number): number {
  const R = v.coneR;
  const q = d / R;
  if (q >= 1) {
    CONE.gully = 0;
    return 0;
  }
  const cr = v.craterR;
  let h = v.H * Math.pow(1 - q, VOLC.pow);
  // the summit: a wobbly rim with a lower breach (where the lava spills), a sharp lip
  const top = 1 - sstep(cr, 4.5 * cr, d);
  if (top > 0) {
    const wob = 30 * Math.sin(3 * th + v.w1) + 14 * Math.sin(7 * th + v.w2);
    const cb = Math.cos(th - v.breach);
    const br = cb > 0 ? cb * cb * cb * cb * cb * cb * cb * cb : 0;
    h += (wob - 85 * br) * top;
  }
  const lu = (d - cr) / (0.14 * cr);
  h += LIP * Math.exp(-lu * lu);
  // 8 gullies (fall lines) down the mid flanks
  const gd = VOLC.gullyDepth * sstep(1.3 * cr, 3.2 * cr, d) * (1 - sstep(0.55 * R, 0.97 * R, d));
  if (gd > 0) {
    const c = Math.cos(VOLC.gullies * (th - v.phi) + gullyWarp(n, v, d));
    if (c > 0) {
      const c2 = c * c;
      const c4 = c2 * c2;
      const g = c4 * c4 * c2;
      CONE.gully = g;
      h -= gd * g;
    } else CONE.gully = 0;
  } else CONE.gully = 0;
  return h;
}

/** Last `volcanicLand` / `volcanicMasks` call: what the shade / scatter read. */
export const VS = {
  /** nearest big volcano (or null) and the distance to its centre (m) */
  v: null as VolcanoSite | null,
  d: 1e9,
  /** 0..1 inside the crater (1 = floor), < 0 outside */
  crater: 0,
  /** 0..1 on the summit cone (within 4.5 craterR) */
  summit: 0,
  /** 0..1 cone weight (1 − d/R) */
  cone: 0,
  gully: 0,
  /** cinder cone 0..1 (1 at the rim) and its crater 0..1 */
  cinder: 0,
  cinderCrater: 0,
  /** fissure pseudo-distance (m), weight 0..1 */
  fissD: 1e9,
  fissW: 0,
  /** flow ridge 0..1 */
  ridge: 0,
  plain: 0,
};

/** Nearest big volcano to an ABSOLUTE point within its cone (3×3 cells). Fills VS.v / VS.d. */
function nearestCone(ax: number, az: number, seed: number): void {
  const C = VOLC.cell;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  VS.v = null;
  VS.d = 1e9;
  let best = Infinity;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const list = volcanoCell(ci + di, cj + dj, seed);
      for (let k = 0; k < list.length; k++) {
        const v = list[k];
        const dx = ax - v.ax;
        const dz = az - v.az;
        const d2 = dx * dx + dz * dz;
        // the closest in units of its own radius (a bigger cone wins a tie)
        const rel = d2 / (v.coneR * v.coneR);
        if (rel < best) {
          best = rel;
          VS.v = v;
          VS.d = Math.sqrt(d2);
        }
      }
    }
  }
}

/** Max cone height (above the plain) over every volcano reaching the point; handles the crater (absolute → NaN). */
function conesAt(n: Noise2, ax: number, az: number, seed: number, plain: number): number {
  const C = VOLC.cell;
  const ci = Math.floor(ax / C);
  const cj = Math.floor(az / C);
  let best = 0;
  let gully = 0;
  VS.crater = -1;
  VS.summit = 0;
  VS.cone = 0;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const list = volcanoCell(ci + di, cj + dj, seed);
      for (let k = 0; k < list.length; k++) {
        const v = list[k];
        const dx = ax - v.ax;
        const dz = az - v.az;
        const d2 = dx * dx + dz * dz;
        if (d2 >= v.coneR * v.coneR) continue;
        const d = Math.sqrt(d2);
        const th = Math.atan2(dz, dx);
        let h: number;
        if (d < v.craterR) {
          // crater: flat floor (the lava lake) inside 0.42 cr, steep walls up to the rim (continuous at cr)
          const rimH = plain + coneOuter(n, v, v.craterR, th);
          const t = d / v.craterR;
          const w = sstep(0.42, 1, t);
          const abs = v.craterFloorY + (rimH - v.craterFloorY) * Math.pow(w, 1.35);
          h = abs - plain;
          VS.crater = 1 - w;
          VS.summit = 1;
          CONE.gully = 0;
        } else {
          h = coneOuter(n, v, d, th);
          const s = 1 - sstep(v.craterR, 4.5 * v.craterR, d);
          if (s > VS.summit) VS.summit = s;
        }
        if (h > best) {
          best = h;
          gully = CONE.gully;
          VS.cone = 1 - d / v.coneR;
        }
      }
    }
  }
  VS.gully = gully;
  return best;
}

/** 0..1 ridged flow-ridge field running downslope (radial around the nearest big cone). */
function flowRidges(n: Noise2, ax: number, az: number): number {
  // a slow direction field elsewhere (old flows from cones long gone)
  const a = 3.1 * n.n(ax / 22000 - 5.5, az / 22000 + 1.3);
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  const along = ax * ca + az * sa;
  const across = -ax * sa + az * ca;
  let r = n.ridged(across / 120 + 3.3, along / 900 - 1.1, 2);
  const v = VS.v;
  if (v) {
    const d = VS.d;
    const w = (1 - sstep(1.05 * v.coneR, 1.5 * v.coneR, d)) * sstep(2 * v.craterR, 4 * v.craterR, d);
    if (w > 0) {
      const dx = ax - v.ax;
      const dz = az - v.az;
      const t1 = Math.atan2(dz, dx);
      const t2 = Math.atan2(-dz, -dx);
      const k = v.coneR / 240;
      const r1 = n.ridged(t1 * k + 11.3, d / 700 + 4.4, 2);
      const r2 = n.ridged(t2 * k - 6.7, d / 700 - 2.2, 2);
      const sw = 0.5 - 0.5 * Math.cos(t1);
      r = mix(r, mix(r1, r2, sw), w);
    }
  }
  return r;
}

/** Cinder cones (Worley, 1400 m cells): height added (m); fills VS.cinder / cinderCrater. */
function cinderCones(ax: number, az: number, seed: number): number {
  const P = VOLC.cinder;
  const ci = Math.floor(ax / P.cell);
  const cj = Math.floor(az / P.cell);
  let best = 0;
  VS.cinder = 0;
  VS.cinderCrater = 0;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const i = ci + di;
      const j = cj + dj;
      if (hash2(seed, i, j, P.salt) >= P.chance) continue;
      const px = (i + 0.2 + 0.6 * hash2(seed, i, j, P.salt + 1)) * P.cell;
      const pz = (j + 0.2 + 0.6 * hash2(seed, i, j, P.salt + 2)) * P.cell;
      const t = hash2(seed, i, j, P.salt + 3);
      const H = P.hMin + (P.hMax - P.hMin) * t * t;
      const R = 2.5 * H + 60;
      const dx = ax - px;
      const dz = az - pz;
      const d2 = dx * dx + dz * dz;
      if (d2 >= R * R) continue;
      const u = Math.sqrt(d2) / R;
      // steep sides, a flat top ring at 0.3 R, a bowl crater inside it
      let h = H * Math.pow(Math.min(1, (1 - u) / 0.7), 1.2) * sstep(1, 0.88, u);
      if (u < 0.3) {
        const k = 1 - u / 0.3;
        h -= H * 0.32 * (1 - (1 - k) * (1 - k)) * sstep(0, 0.35, k);
        VS.cinderCrater = Math.max(VS.cinderCrater, k);
      }
      if (h > best) {
        best = h;
        VS.cinder = 1 - Math.abs(u - 0.3) / 0.7;
      }
    }
  }
  return best;
}

/** Fissure field at an ABSOLUTE point: pseudo-distance to the crack line (m) in FISS.d, weight 0..1 in FISS.w. */
export const FISS = { d: 1e9, w: 0, gx: 0, gz: 0, s: 0 };
export function fissureAt(n: Noise2, ax: number, az: number): typeof FISS {
  const F = VOLC.fissure;
  FISS.d = 1e9;
  FISS.w = 0;
  const zone = n.n(ax / F.zone - 2.2, az / F.zone + 8.8);
  if (zone < 0.08) return FISS;
  const seg = n.n(ax / 760 + 13.1, az / 760 - 4.7);
  if (seg < -0.2) return FISS;
  const fx = ax + 240 * n.n(ax / 1100 + 9.1, az / 1100 - 3.3);
  const fz = az + 240 * n.n(ax / 1100 - 4.4, az / 1100 + 6.2);
  const v = n.nd(fx / F.scale + 41.3, fz / F.scale - 17.9);
  const gl = Math.sqrt(n.gx * n.gx + n.gy * n.gy + 0.04);
  FISS.gx = n.gx / gl;
  FISS.gz = n.gy / gl;
  FISS.s = (F.scale * v) / gl;
  FISS.d = Math.abs(FISS.s);
  FISS.w = sstep(0.08, 0.3, zone) * sstep(-0.2, 0.05, seg);
  return FISS;
}

/**
 * Volcanic land height (before the sea / lake / river shaping). ABSOLUTE; fills VS. Plains + flow ridges + the big
 * cones (crater, gullies) + cinder cones − fissure slots + spatter ramparts.
 */
export function volcanicLand(g: GenSample): number {
  const n = g.n;
  const ax = g.ax;
  const az = g.az;
  const inland = sstep(0, 2600, g.c);
  const plain = 2 + (plainAt(n, ax, az) - 2) * inland;
  VS.plain = plain;
  nearestCone(ax, az, g.seed);
  const cone = conesAt(n, ax, az, g.seed, plain);
  // old flows: ridges across the plains, radial on the cones (not on the summit)
  const rid = flowRidges(n, ax, az);
  VS.ridge = rid;
  let h = plain + cone + VOLC.ridges * rid * (0.35 + 0.65 * inland) * (1 - VS.summit);
  memoX = ax;
  memoZ = az;
  memoS = g.seed;
  memoC = g.c;
  if (VS.crater >= 0) {
    VS.cinder = VS.cinderCrater = 0;
    VS.fissD = 1e9;
    VS.fissW = 0;
    return h;
  }
  // cinder cones (off the summits)
  const v = VS.v;
  const off = v ? sstep(3 * v.craterR, 5.5 * v.craterR, VS.d) : 1;
  if (off > 0) h += cinderCones(ax, az, g.seed) * off * inland;
  else VS.cinder = VS.cinderCrater = 0;
  // fissures: glowing slots between low spatter ramparts (plains + the lower flanks)
  const F = fissureAt(n, ax, az);
  VS.fissD = F.d;
  VS.fissW = 0;
  if (F.w > 0) {
    const fw = F.w * (v ? sstep(0.35 * v.coneR, 0.6 * v.coneR, VS.d) : 1) * sstep(200, 600, g.c);
    if (fw > 0) {
      const P = VOLC.fissure;
      const slot = 1 - sstep(P.halfW * 0.55, P.halfW, F.d);
      const ramp = sstep(P.halfW, P.halfW + 3, F.d) * (1 - sstep(P.halfW + 3, P.halfW + 16, F.d));
      h += (P.rampart * ramp - P.depth * slot) * fw;
      VS.fissW = fw * slot;
    }
  }
  return h;
}

/** Shade / scatter masks only (no height), same expressions as volcanicLand. Fills VS. */
let memoX = NaN;
let memoZ = NaN;
let memoS = NaN;
let memoC = NaN;
export function volcanicMasks(g: GenSample): void {
  const n = g.n;
  const ax = g.ax;
  const az = g.az;
  // the scatter rules / shade ask for the same point several times in a row
  if (ax === memoX && az === memoZ && g.seed === memoS && g.c === memoC) return;
  memoX = ax;
  memoZ = az;
  memoS = g.seed;
  memoC = g.c;
  nearestCone(ax, az, g.seed);
  conesAt(n, ax, az, g.seed, 0);
  VS.ridge = 0;
  VS.cinder = VS.cinderCrater = 0;
  VS.fissD = 1e9;
  VS.fissW = 0;
  if (VS.crater >= 0) return;
  const v = VS.v;
  const off = v ? sstep(3 * v.craterR, 5.5 * v.craterR, VS.d) : 1;
  if (off > 0) {
    cinderCones(ax, az, g.seed);
    VS.cinder *= off;
    VS.cinderCrater *= off;
  }
  const F = fissureAt(n, ax, az);
  VS.fissD = F.d;
  if (F.w > 0) {
    const P = VOLC.fissure;
    VS.fissW = F.w * (v ? sstep(0.35 * v.coneR, 0.6 * v.coneR, VS.d) : 1) * sstep(200, 600, g.c) * (1 - sstep(P.halfW * 0.55, P.halfW, F.d));
  }
}

// ─────────────────────────────── queries (main thread) ───────────────────────────────

/** Approximate ground (plain + cone) at an ABSOLUTE point next to a volcano (fall lines, vents; no coast / ridges). */
export function coneGround(v: VolcanoSite, ax: number, az: number, seed: number): number {
  const n = noiseFor(seed);
  const dx = ax - v.ax;
  const dz = az - v.az;
  const d = Math.sqrt(dx * dx + dz * dz);
  const plain = plainAt(n, ax, az);
  if (d < v.craterR) return v.craterFloorY;
  return plain + coneOuter(n, v, d, Math.atan2(dz, dx));
}

/**
 * The 8 fall lines of a volcano (ABSOLUTE [x, y, z, …] polylines, rim → base, a point every `step` m along each
 * gully centreline, then on out to 1.15 R).
 */
export function fallLines(v: VolcanoSite, seed: number, step = 50): number[][] {
  const n = noiseFor(seed);
  const out: number[][] = [];
  const N = VOLC.gullies;
  for (let k = 0; k < N; k++) {
    const line: number[] = [];
    for (let d = v.craterR * 1.05; d <= v.coneR * 1.15; d += step) {
      const th = v.phi + (TAU * k - gullyWarp(n, v, d)) / N;
      const x = v.ax + Math.cos(th) * d;
      const z = v.az + Math.sin(th) * d;
      line.push(x, coneGround(v, x, z, seed), z);
    }
    out.push(line);
  }
  return out;
}

/** Vent points: the crater (lava lake centre) + 3 flank vents between the gullies (ABSOLUTE x, y, z triplets). */
export function ventPoints(v: VolcanoSite, seed: number): number[] {
  const out = [v.ax, v.lavaY, v.az];
  for (let k = 0; k < 3; k++) {
    const th = v.phi + (TAU * (k * 3 + 1.5)) / VOLC.gullies;
    const d = v.coneR * (0.28 + 0.08 * k);
    const x = v.ax + Math.cos(th) * d;
    const z = v.az + Math.sin(th) * d;
    out.push(x, coneGround(v, x, z, seed), z);
  }
  return out;
}

/**
 * Trace a fissure from near an ABSOLUTE point along its crack line (both ways, `len` m in total, a point every `step`
 * m): [x, z, …] (ABSOLUTE), or null when no fissure is within `reach` m.
 */
export function traceFissure(seed: number, ax: number, az: number, len: number, reach = 60, step = 20): number[] | null {
  const n = noiseFor(seed);
  // project onto the crack line (Newton steps on the signed pseudo-distance)
  let x = ax;
  let z = az;
  for (let it = 0; it < 8; it++) {
    const F = fissureAt(n, x, z);
    if (F.w <= 0) return null;
    if (F.d < 1) break;
    const s = Math.max(-80, Math.min(80, F.s));
    x -= F.gx * s;
    z -= F.gz * s;
  }
  {
    const F = fissureAt(n, x, z);
    if (F.w <= 0 || F.d > 3) return null;
  }
  if ((x - ax) * (x - ax) + (z - az) * (z - az) > reach * reach) return null;
  const half = Math.max(1, Math.round(len / 2 / step));
  const fwd: number[] = [];
  const back: number[] = [];
  for (let side = 0; side < 2; side++) {
    let px = x;
    let pz = z;
    let tx = 0;
    let tz = 0;
    const arr = side === 0 ? fwd : back;
    for (let k = 0; k < half; k++) {
      const F = fissureAt(n, px, pz);
      if (F.w <= 0.05) break;
      // tangent = the gradient turned 90°, kept pointing the same way
      let ux = -F.gz;
      let uz = F.gx;
      if (k === 0) {
        if (side === 1) {
          ux = -ux;
          uz = -uz;
        }
      } else if (ux * tx + uz * tz < 0) {
        ux = -ux;
        uz = -uz;
      }
      tx = ux;
      tz = uz;
      // step along, then pull back onto the line
      px += ux * step;
      pz += uz * step;
      const G = fissureAt(n, px, pz);
      const s = Math.max(-step, Math.min(step, G.s));
      px -= G.gx * s;
      pz -= G.gz * s;
      arr.push(px, pz);
    }
  }
  const out: number[] = [];
  for (let i = back.length - 2; i >= 0; i -= 2) out.push(back[i], back[i + 1]);
  out.push(x, z);
  for (let i = 0; i < fwd.length; i += 2) out.push(fwd[i], fwd[i + 1]);
  return out.length >= 4 ? out : null;
}
