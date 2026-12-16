/**
 * S08 slice C · arch dams: PURE site rule + flood path (ABSOLUTE coordinates, seeded, worker-safe: no DOM / scene).
 *
 * A W01 lake gets a dam (`place.dam`) when the ground beyond its lowest rim falls ≥ `minDrop` m within 2 km (a
 * mountain lake above a valley). The dam is a concrete arch across that outlet: apex just past the shore, bulging
 * toward the lake, crest = lake level + 3, 24 columns from the crest down to the valley floor (300–900 m wide).
 * `floodPathSteps` walks steepest descent from the dam's toe (≤ 15 km, 200 samples of 75 m), sampling the valley
 * width on both sides: the flood sheet and the wave front ride it.
 */
import { CONFIG } from '../../config';
import { hash32 } from '../../core/rng';
import { baseHeight, coastDistance, lakesInRect, rectDist, type Lake } from '../../terrain/gen/height';
import { lakeName } from '../../terrain/gen/water';

export const DAM_GEN = {
  chance: 0.85,
  /** spec: 120 m within 2 km; the lakes near the start are lowland (levels 40–95 m) → 40 m (lane decision) */
  minDrop: 40,
  minHeight: 36,
  dropWithin: 2600,
  maxSide: 450,
  /** the valley sides must reach crest − closeSlack (the dam's wing ends cover the rest) */
  closeSlack: 15,
  cols: 24,
  minW: 300,
  maxW: 900,
  crestOver: 3,
  /** crest thickness / base thickness = TOP; base thickness = T0 + TK · height */
  T0: 8,
  TK: 0.34,
  TOP: 0.25,
  /** the split between the lower and upper segment (fraction of the column height from its base) */
  SPLIT: 0.55,
  pathDs: 75,
  pathN: 200,
};

export interface DamSite {
  /** 'dam-<lake key>' */
  id: string;
  lakeKey: number;
  lake: Lake;
  name: string;
  /** downstream unit direction (the outlet), right = (dz, −dx) */
  dx: number;
  dz: number;
  /** arch: centre of curvature (downstream of the apex), radius, half angle */
  ox: number;
  oz: number;
  rArc: number;
  half: number;
  /** apex (crest centre line, ABSOLUTE) */
  ax: number;
  az: number;
  crest: number;
  width: number;
  height: number;
  cols: number;
  /** per column: base y (ABSOLUTE height) and base thickness */
  base: Float64Array;
  thick: Float64Array;
  /** the toe of the highest column (flood start), the ground drop below it within 2 km */
  tx: number;
  tz: number;
  drop: number;
  /** a viewpoint (ABSOLUTE) ~1.1 km down the valley looking up at the dam */
  vx: number;
  vz: number;
  /**
   * The reservoir: the flooded valley between the lake and the dam (at the lake level): a strip of centre points
   * (ABSOLUTE) with half widths left / right (until the ground stands over the level), lake shore → the dam's face.
   */
  resX: Float64Array;
  resZ: Float64Array;
  resL: Float32Array;
  resR: Float32Array;
  /** deepest point of the reservoir under the level (m): the drain empties it */
  resDepth: number;
}

const memo = new Map<number, DamSite | null>();
let memoSeed = NaN;

function rnd(seed: number, key: number, salt: number): number {
  return hash32(seed, key, salt) / 4294967296;
}

/** The dam of a lake, or null (memoized per lake key; ~300–1500 height samples the first time: prefer the steps). */
export function damOfLake(L: Lake, seed = CONFIG.game.seed): DamSite | null {
  const g = damOfLakeSteps(L, seed);
  let r = g.next();
  while (!r.done) r = g.next();
  return r.value;
}

/** Same, as a generator (yields every few dozen height samples): the main thread's sliced scan. */
export function* damOfLakeSteps(L: Lake, seed = CONFIG.game.seed): Generator<void, DamSite | null, void> {
  if (memoSeed !== seed || memo.size > 4000) {
    memo.clear();
    memoSeed = seed;
  }
  const hit = memo.get(L.key);
  if (hit !== undefined) return hit;
  let res: DamSite | null = null;
  try {
    res = yield* siteSteps(L, seed);
  } catch {
    res = null;
  }
  memo.set(L.key, res);
  return res;
}

/** Memo only (no sampling): undefined = not decided yet. */
export function damOfLakeCached(key: number): DamSite | null | undefined {
  return memo.get(key);
}

/** Why the last lake got no dam (debug: `dams why`). */
export let damWhy = '';
function why(r: string): null {
  damWhy = r;
  return null;
}

function* siteSteps(L: Lake, seed: number): Generator<void, DamSite | null, void> {
  const G = DAM_GEN;
  if (rnd(seed, L.key, 9101) > G.chance) return why('chance');
  if (rectDist(L.x, L.z, CONFIG.world.cityBounds) < 3000 || rectDist(L.x, L.z, CONFIG.world.airportBounds) < 2500) return why('city');
  const level = L.level;
  const crest = level + G.crestOver;
  // ── outlet direction: the biggest fall 0.6–1.8 km out (tie-break: the lowest rim) ──
  const rRim = (L.R + L.W) * 1.3 + 40;
  let aMin = 0;
  let hMin = Infinity;
  let bestFall = -Infinity;
  for (let k = 0; k < 24; k++) {
    const a = (k / 24) * Math.PI * 2;
    const c = Math.cos(a), sn = Math.sin(a);
    const hr = baseHeight(L.x + c * rRim, L.z + sn * rRim, seed);
    let far = Infinity;
    for (const d of [600, 1200, 1800]) far = Math.min(far, baseHeight(L.x + c * (rRim + d), L.z + sn * (rRim + d), seed));
    const fall = level - far - Math.max(0, hr - level) * 1.5;
    if (fall > bestFall) {
      bestFall = fall;
      aMin = a;
      hMin = hr;
    }
  }
  if (hMin > crest + 25) return why('basin'); // a closed basin: no outlet
  yield;
  const ox0 = Math.cos(aMin), oz0 = Math.sin(aMin);
  // ── downhill walk from the rim (100 m steps): the outlet valley ──
  const WX: number[] = [], WZ: number[] = [], WY: number[] = [], HX: number[] = [], HZ: number[] = [];
  let x = L.x + ox0 * rRim, z = L.z + oz0 * rRim, y = hMin, hx = ox0, hz = oz0;
  WX.push(x); WZ.push(z); WY.push(y); HX.push(hx); HZ.push(hz);
  let gMin = y;
  const steps = Math.round(G.dropWithin / 100);
  for (let st = 0; st < steps; st++) {
    let by = Infinity, bx = 0, bz = 0;
    for (let c = -3; c <= 3; c++) {
      const ang = c * 0.35;
      const cs = Math.cos(ang), sn = Math.sin(ang);
      const cx = hx * cs - hz * sn;
      const cz = hx * sn + hz * cs;
      const h = baseHeight(x + cx * 100, z + cz * 100, seed) + Math.abs(c) * 0.5;
      if (h < by) {
        by = h;
        bx = cx;
        bz = cz;
      }
    }
    if (by > y + 10) break; // momentum: over a 10 m lip, not out of a basin
    const nx = hx * 0.3 + bx * 0.7, nz = hz * 0.3 + bz * 0.7;
    const l = Math.sqrt(nx * nx + nz * nz) || 1;
    hx = nx / l;
    hz = nz / l;
    x += bx * 100;
    z += bz * 100;
    y = by;
    WX.push(x); WZ.push(z); WY.push(y); HX.push(hx); HZ.push(hz);
    gMin = Math.min(gMin, y);
    if ((st & 7) === 7) yield;
  }
  const drop = level - gMin;
  if (drop < G.minDrop) return why(`drop ${Math.round(drop)}`);
  // ── the dam: the walk point with the tallest wall whose valley sides reach the crest within maxSide ──
  const sideTo = (px: number, pz: number, sx: number, sz: number, top: number): number => {
    for (let d = 20; d <= G.maxSide; d += 20) if (baseHeight(px + sx * d, pz + sz * d, seed) >= top) return d;
    return Infinity;
  };
  let best = -1, bestScore = -Infinity, bL = 0, bR = 0;
  // tight valleys first (sides within 15 m of the crest), then open ones (long wing walls, sides ≥ 40 m under it)
  for (const slack of [G.closeSlack, 40]) {
    for (let i = 1; i < WX.length; i++) {
      if ((i & 1) === 0) yield;
      const Hc = crest - WY[i];
      if (Hc < G.minHeight) continue;
      const px = HZ[i], pz = -HX[i];
      const wR = sideTo(WX[i], WZ[i], px, pz, crest - slack);
      if (wR === Infinity) continue;
      const wL = sideTo(WX[i], WZ[i], -px, -pz, crest - slack);
      if (wL === Infinity) continue;
      const score = Hc - 0.012 * i * 100 - 0.03 * (wL + wR);
      if (score > bestScore) {
        bestScore = score;
        best = i;
        bL = wL;
        bR = wR;
      }
    }
    if (best >= 0) break;
  }
  if (best < 0) return why(`closure (walk ${WX.length}, drop ${Math.round(drop)})`);
  const dx = HX[best], dz = HZ[best];
  const px = dz, pz = -dx; // right
  // centre the arch in the gap (+ 25 m into each hillside)
  const shift = (bR - bL) / 2;
  const ax = WX[best] + px * shift;
  const az = WZ[best] + pz * shift;
  const width = Math.max(G.minW, Math.min(G.maxW, bL + bR + 50));
  const rArc = width * 0.8;
  const half = width / 2 / rArc;
  const ox = ax + dx * rArc;
  const oz = az + dz * rArc;
  // ── columns ──
  const n = G.cols;
  const base = new Float64Array(n);
  const thick = new Float64Array(n);
  let height = 0;
  let kMax = n >> 1;
  for (let k = 0; k < n; k++) {
    const th = -half + ((k + 0.5) / n) * 2 * half;
    const cs = Math.cos(th), sn = Math.sin(th);
    const qx = ox + rArc * (-dx * cs + px * sn);
    const qz = oz + rArc * (-dz * cs + pz * sn);
    const rx = (ox - qx) / rArc, rz = (oz - qz) / rArc;
    let T = G.T0 + G.TK * 40;
    let b = crest - 40;
    for (let it = 0; it < 3; it++) {
      let g = Infinity;
      for (const f of [0.05, 0.5, 1.0]) g = Math.min(g, baseHeight(qx + rx * T * f, qz + rz * T * f, seed));
      b = Math.min(crest - 10, g - 6);
      T = G.T0 + G.TK * (crest - b);
    }
    base[k] = b;
    thick[k] = T;
    if ((k & 7) === 7) yield;
    if (crest - b > height) {
      height = crest - b;
      kMax = k;
    }
  }
  if (height < G.minHeight) return why(`height ${Math.round(height)}`);
  const thM = -half + ((kMax + 0.5) / n) * 2 * half;
  const qx = ox + rArc * (-dx * Math.cos(thM) + px * Math.sin(thM));
  const qz = oz + rArc * (-dz * Math.cos(thM) + pz * Math.sin(thM));
  const tx = qx + dx * (thick[kMax] + 25);
  const tz = qz + dz * (thick[kMax] + 25);
  if (coastDistance(tx, tz, seed) < 600) return why('coast'); // the flood would be a puddle on the beach
  // ── reservoir strip: lake shore → rim → walk points → the dam's upstream face ──
  const RX: number[] = [], RZ: number[] = [], RL: number[] = [], RR: number[] = [];
  let resDepth = 0;
  const addRes = (cx: number, cz: number, hx2: number, hz2: number) => {
    const sx = hz2, sz = -hx2;
    const g = baseHeight(cx, cz, seed);
    resDepth = Math.max(resDepth, level - g);
    const wr = g < level ? Math.min(G.maxSide, sideTo(cx, cz, sx, sz, level + 1)) : 10;
    const wl = g < level ? Math.min(G.maxSide, sideTo(cx, cz, -sx, -sz, level + 1)) : 10;
    RX.push(cx);
    RZ.push(cz);
    RL.push(wl + 12);
    RR.push(wr + 12);
  };
  addRes(L.x + ox0 * L.R * 0.8, L.z + oz0 * L.R * 0.8, ox0, oz0);
  for (let i = 0; i < best; i++) {
    addRes(WX[i], WZ[i], HX[i], HZ[i]);
    if ((i & 3) === 3) yield;
  }
  addRes(ax - dx * 2, az - dz * 2, dx, dz);
  const nm = lakeName(L, seed).replace(/^(Lake |The )/, '');
  return {
    id: `dam-${L.key}`,
    lakeKey: L.key,
    lake: L,
    name: `${nm} Dam`,
    dx, dz, ox, oz, rArc, half, ax, az, crest, width, height, cols: n, base, thick, tx, tz,
    drop,
    vx: tx + dx * 1100,
    vz: tz + dz * 1100,
    resX: Float64Array.from(RX),
    resZ: Float64Array.from(RZ),
    resL: Float32Array.from(RL),
    resR: Float32Array.from(RR),
    resDepth,
  };
}

/**
 * Dams whose lakes touch the ABSOLUTE rect. `cachedOnly` = decided lakes only (no sampling; the main thread's
 * synchronous callers). `budget` = max undecided lakes to decide in this call (the rest stay undecided).
 */
export function damSitesInRect(minX: number, minZ: number, maxX: number, maxZ: number, cachedOnly = false, budget = Infinity, seed = CONFIG.game.seed): { sites: DamSite[]; pending: number } {
  const sites: DamSite[] = [];
  let pending = 0;
  for (const L of lakesInRect(minX, minZ, maxX, maxZ, seed)) {
    let d = memoSeed === seed ? memo.get(L.key) : undefined;
    if (d === undefined) {
      if (cachedOnly || budget <= 0) {
        pending++;
        continue;
      }
      budget--;
      d = damOfLake(L, seed);
    }
    if (d) sites.push(d);
  }
  return { sites, pending };
}

// ─────────────────────────────── flood path ───────────────────────────────

export interface FloodPath {
  n: number;
  ds: number;
  /** ABSOLUTE centre line, ground height, unit direction, half widths left / right (m) */
  x: Float64Array;
  z: Float64Array;
  y: Float32Array;
  hx: Float32Array;
  hz: Float32Array;
  wl: Float32Array;
  wr: Float32Array;
  /** true when the path ran into the sea (the last sample is offshore) */
  sea: boolean;
}

export function newFloodPath(): FloodPath {
  const N = DAM_GEN.pathN;
  return {
    n: 0, ds: DAM_GEN.pathDs, sea: false,
    x: new Float64Array(N), z: new Float64Array(N), y: new Float32Array(N), hx: new Float32Array(N), hz: new Float32Array(N),
    wl: new Float32Array(N), wr: new Float32Array(N),
  };
}

/**
 * Steepest descent from the dam's toe, as a generator (yields every few samples: ~40 height samples per sample).
 * Water keeps some momentum: it may climb ≤ 8 m over a lip, a basin deeper than that ends the path (the flood pools).
 */
export function* floodPathSteps(site: DamSite, out: FloodPath, seed = CONFIG.game.seed): Generator<void, FloodPath, void> {
  const G = DAM_GEN;
  const ds = G.pathDs;
  let x = site.tx, z = site.tz, hx = site.dx, hz = site.dz;
  let y = baseHeight(x, z, seed);
  let yLow = y;
  out.n = 0;
  out.sea = false;
  for (let i = 0; i < G.pathN; i++) {
    out.x[i] = x;
    out.z[i] = z;
    out.y[i] = y;
    out.hx[i] = hx;
    out.hz[i] = hz;
    // valley width both sides (until the ground stands 14 m over the bed)
    const px = hz, pz = -hx;
    let wr = 160, wl = 160;
    for (let d = 12; d <= 160; d += 12) {
      if (baseHeight(x + px * d, z + pz * d, seed) > y + 14) {
        wr = d;
        break;
      }
    }
    for (let d = 12; d <= 160; d += 12) {
      if (baseHeight(x - px * d, z - pz * d, seed) > y + 14) {
        wl = d;
        break;
      }
    }
    out.wl[i] = Math.max(24, wl);
    out.wr[i] = Math.max(24, wr);
    out.n = i + 1;
    if (coastDistance(x, z, seed) < -30) {
      out.sea = true;
      break;
    }
    // next step: the lowest of 11 headings within ±90° (with a look-ahead), a small penalty for turning
    let by = Infinity, bx = hx, bz = hz, bh = y;
    for (let c = -5; c <= 5; c++) {
      const ang = c * 0.3;
      const cs = Math.cos(ang), sn = Math.sin(ang);
      const cx = hx * cs - hz * sn;
      const cz = hx * sn + hz * cs;
      const h = baseHeight(x + cx * ds, z + cz * ds, seed);
      const h2 = baseHeight(x + cx * ds * 2, z + cz * ds * 2, seed);
      const score = h * 0.6 + h2 * 0.4 + Math.abs(c) * 0.8;
      if (score < by) {
        by = score;
        bx = cx;
        bz = cz;
        bh = h;
      }
    }
    // the wave climbs out of pits up to `climb` m over the lowest bed it reached; a deeper basin ends it (it pools)
    if (bh > yLow + 34) break;
    yLow = Math.min(yLow, bh);
    // momentum: blend the heading
    const nx = hx * 0.35 + bx * 0.65;
    const nz = hz * 0.35 + bz * 0.65;
    const l = Math.sqrt(nx * nx + nz * nz) || 1;
    hx = nx / l;
    hz = nz / l;
    x += bx * ds;
    z += bz * ds;
    y = bh;
    if ((i & 3) === 3) yield;
  }
  // smooth the bed heights a little (no stair steps under the sheet), never above the raw ground
  for (let k = 0; k < 2; k++) {
    for (let i = 1; i < out.n - 1; i++) out.y[i] = Math.min(out.y[i], (out.y[i - 1] + out.y[i] * 2 + out.y[i + 1]) / 4 + 0.5);
  }
  return out;
}
