import { CONFIG } from '../../config';
import { newSeaInfo, seaSigned } from './geo';
import { mix, noiseFor, sstep, type Noise2 } from './noise';
import { len2 } from '../../core/math';

/**
 * W01 Slice C · Rivers. PURE + worker-safe, ABSOLUTE coordinates.
 *
 * Rivers run along the zero-lines of the terrain's long-valley noise (the same field that flattens the hills into
 * valley floors in height.ts), so they wind along real valley floors; a regional density mask keeps about one river
 * every 8–12 km. Pseudo-distance to the centreline dR = |n| / |∇n| (analytic gradient). Half width w widens toward
 * the seas (70 m) and narrows inland (18 m); the water level L is a smooth low envelope of the land (≤ ~0.2 % slope)
 * that drops to 0.6 m at the mouth, the bed sits `depth` below it, and the valley walls open up with the cut depth
 * (wide valleys in hills, gorges where a river crosses mountains). Within 600 m of a sea the channel splits in two
 * (a delta) around sand bars. Rendering of the water is O01's (Slice C); until then the riverbed is tinted.
 */

export interface RiverInfo {
  /** distance to the (nearest delta) channel centreline (m), 1e9 when there is no river here */
  d: number;
  /** channel half width w (m) */
  halfWidth: number;
  /** water level (m, absolute y), NaN when none */
  level: number;
  /** bed height under the centreline (m) */
  bed: number;
  /** 0..1 river strength (density mask / city / coast fades) */
  weight: number;
  /** unit flow direction (downstream, toward the sea), XZ */
  flowX: number;
  flowZ: number;
  /** signed distance across the river (m, + on one side), before the delta split */
  across: number;
}

export function newRiverInfo(): RiverInfo {
  return { d: 1e9, halfWidth: 0, level: NaN, bed: NaN, weight: 0, flowX: 0, flowZ: 0, across: 0 };
}

const NONE = 1e9;

/**
 * River channel at a land (or near-shore) point. `wx, wz` = the terrain's ridge-warped coordinates, `c` = signed sea
 * distance, `flat` = distance to the city/airport rectangles, `hillAmp` = regional hill amplitude, `relief` = 0..1.
 * Fills `out` (d = 1e9 when no river). Cheap: one analytic simplex + one mask simplex.
 */
export function riverField(n: Noise2, ax: number, az: number, wx: number, wz: number, c: number, flat: number, hillAmp: number, relief: number, old: number, out: RiverInfo): RiverInfo {
  const R = CONFIG.terrain.river;
  out.d = NONE;
  out.level = NaN;
  out.weight = 0;
  if (c < -R.mouthOffshore || flat < R.flatClear * 0.5) return out;
  const r2 = ax * ax + az * az;
  if (r2 < R.cityClear * R.cityClear) return out;
  // regional density mask (smooth: rivers fade into dry valleys where it ends)
  const m = sstep(R.maskLo, R.maskHi, n.n(ax / R.maskScale + 5.5, az / R.maskScale - 9.1));
  if (m <= 0) return out;
  // the valley noise zero-line (same field as height.ts' `valley`) with its analytic gradient (warp Jacobian ignored)
  const S = R.scale;
  const v = n.nd(wx / S + 21.1, wz / S - 8.8);
  const gl = Math.sqrt(n.gx * n.gx + n.gy * n.gy + 0.09);
  const across = (S * v) / gl;
  const ad = across < 0 ? -across : across;
  const inland = c > 0 ? c : 0;
  const tIn = sstep(0, R.narrowAt, inland);
  const w = mix(R.widthMouth, R.widthInland, tIn);
  if (ad > w * R.valleyMax + 40) return out;
  // the part-3 city coastline (old = 1) stays exactly as it was: rivers dry out 1.5–3.5 km before reaching it
  const keepOld = old > 0 ? 1 - old * (1 - sstep(1500, 3500, inland)) : 1;
  const weight = m * keepOld * sstep(R.cityClear, R.cityClear + 1500, Math.sqrt(r2)) * sstep(R.flatClear * 0.5, R.flatClear, flat) * (c < 0 ? sstep(-R.mouthOffshore, 0, c) : 1);
  if (weight <= 0) return out;
  // delta: two channels around a sand bar near the sea
  let d = ad;
  const fd = 1 - sstep(R.deltaStart * 0.25, R.deltaStart, inland);
  if (fd > 0) {
    const off = fd * w * (0.55 + 0.45 * n.n(ax / 380 + 13.1, az / 380 - 2.7));
    const d1 = across - off;
    const d2 = across + off;
    d = Math.min(d1 < 0 ? -d1 : d1, d2 < 0 ? -d2 : d2);
  }
  // level: smooth low envelope of the land, 0.6 m at the mouth
  const env = 1 + 1.2 * relief + R.envHill * hillAmp;
  const L = Math.max(0.6, Math.min(env, 0.6 + R.slope * inland));
  const depth = mix(R.depthMouth, R.depthInland, tIn);
  out.d = d;
  out.across = across;
  out.halfWidth = w * (1 + 0.6 * fd);
  out.level = L;
  out.bed = L - depth;
  out.weight = weight;
  // flow direction: along the zero-line, downstream = toward the sea (level falls with c)
  let tx = -n.gy;
  let tz = n.gx;
  const tl = len2(tx, tz) || 1;
  tx /= tl;
  tz /= tl;
  out.flowX = tx;
  out.flowZ = tz;
  return out;
}

/**
 * Carve the river valley into a terrain height `h` (only lowers). The valley walls open with the cut depth (wide
 * valleys through hills, gorges through mountains); the bed is flat across the channel.
 */
export function riverCarve(h: number, R: RiverInfo): number {
  if (R.d >= NONE || R.weight <= 0) return h;
  const C = CONFIG.terrain.river;
  const w = R.halfWidth;
  const bed = R.bed;
  if (h <= bed) return h;
  // channel profile: flat bed to 0.7 w, banks up to the level at w
  let ch: number;
  if (R.d < 0.7 * w) ch = bed;
  else ch = mix(bed, R.level + 0.6, sstep(0.7 * w, w, R.d));
  // valley walls: slope ≤ ~1:wallRun in hills, capped width (→ gorges through mountains)
  const W = Math.min(C.valleyMax * w, Math.max(C.valleyMin * w, (h - bed) * C.wallRun));
  const target = mix(ch, h, sstep(w, W, R.d));
  const t = target < h ? target : h;
  return mix(h, t, R.weight);
}

// ─────────────────────────────── standalone queries ───────────────────────────────

const SEA = newSeaInfo();

/** Terrain-consistent inputs for riverField at a point (the same warp / hill amplitude as height.ts). */
function inputs(n: Noise2, ax: number, az: number, c: number, out: { wx: number; wz: number; hillAmp: number; relief: number; flat: number; old: number }): void {
  out.old = SEA.old;
  const W = CONFIG.world;
  out.wx = ax + 480 * n.fbm(ax / 2700 + 3.1, az / 2700 - 1.7, 2);
  out.wz = az + 480 * n.fbm(ax / 2700 - 7.3, az / 2700 + 4.9, 2);
  const city = rectDist(ax, az, W.cityBounds);
  const air = rectDist(ax, az, W.airportBounds);
  out.flat = city < air ? city : air;
  out.relief = sstep(40, 2300, out.flat);
  const cont = n.fbm(ax / 11000 + 13.7, az / 11000 - 4.1, 3);
  out.hillAmp = (9 + 78 * sstep(300, 4200, Math.max(0, c) + cont * 1400)) * out.relief;
}

function rectDist(ax: number, az: number, r: { minX: number; maxX: number; minZ: number; maxZ: number }): number {
  const dx = Math.max(r.minX - ax, ax - r.maxX);
  const dz = Math.max(r.minZ - az, az - r.maxZ);
  if (dx <= 0 && dz <= 0) return Math.max(dx, dz);
  const ox = dx > 0 ? dx : 0;
  const oz = dz > 0 ? dz : 0;
  return Math.sqrt(ox * ox + oz * oz);
}

const IN = { wx: 0, wz: 0, hillAmp: 0, relief: 0, flat: 0, old: 0 };

/** River at an ABSOLUTE point (same numbers the terrain is carved with). Flow points downstream. */
export function riverAt(ax: number, az: number, seed = CONFIG.game.seed, out: RiverInfo = newRiverInfo()): RiverInfo {
  const n = noiseFor(seed);
  const c = seaSigned(ax, az, seed, SEA).c;
  inputs(n, ax, az, c, IN);
  riverField(n, ax, az, IN.wx, IN.wz, c, IN.flat, IN.hillAmp, IN.relief, IN.old, out);
  if (out.d < NONE) orientDownstream(ax, az, seed, out);
  return out;
}

/** Flip the flow direction so it points toward lower sea distance (downstream). */
function orientDownstream(ax: number, az: number, seed: number, R: RiverInfo): void {
  const e = 60;
  const c1 = seaSigned(ax + R.flowX * e, az + R.flowZ * e, seed, SEA).c;
  const c0 = seaSigned(ax - R.flowX * e, az - R.flowZ * e, seed, SEA).c;
  if (c1 > c0) {
    R.flowX = -R.flowX;
    R.flowZ = -R.flowZ;
  }
}

export interface RiverSample {
  x: number;
  z: number;
  halfWidth: number;
  level: number;
  flowX: number;
  flowZ: number;
  weight: number;
}

const TMP = newRiverInfo();

/**
 * Centreline samples (≈ every `step` m, default 24) of every river crossing an ABSOLUTE rectangle — zero crossings
 * of the river field on a grid, interpolated — for O01's water strips and the video maker. Unordered points.
 */
export function riversInRect(minX: number, minZ: number, maxX: number, maxZ: number, seed = CONFIG.game.seed, out: RiverSample[] = [], step = 24): RiverSample[] {
  const n = noiseFor(seed);
  const nx = Math.max(1, Math.ceil((maxX - minX) / step));
  const nz = Math.max(1, Math.ceil((maxZ - minZ) / step));
  let prevRow: Float64Array | null = null;
  const row = new Float64Array(nx + 1);
  for (let j = 0; j <= nz; j++) {
    const z = minZ + j * step;
    for (let i = 0; i <= nx; i++) {
      const x = minX + i * step;
      const c = seaSigned(x, z, seed, SEA).c;
      inputs(n, x, z, c, IN);
      riverField(n, x, z, IN.wx, IN.wz, c, IN.flat, IN.hillAmp, IN.relief, IN.old, TMP);
      row[i] = TMP.d < NONE && TMP.weight > 0.25 ? TMP.across : NaN;
      // zero crossing along x (and along z with the previous row) → centreline sample
      const a = i > 0 ? row[i - 1] : NaN;
      const b = row[i];
      const p = prevRow ? prevRow[i] : NaN;
      let hit = false;
      let hx = 0;
      let hz = 0;
      if (a === a && b === b && (a < 0) !== (b < 0)) {
        const t = a / (a - b);
        hx = x - step + t * step;
        hz = z;
        hit = true;
      } else if (p === p && b === b && (p < 0) !== (b < 0)) {
        const t = p / (p - b);
        hx = x;
        hz = z - step + t * step;
        hit = true;
      }
      if (hit) {
        const R = riverAt(hx, hz, seed, TMP);
        if (R.d < NONE) out.push({ x: hx, z: hz, halfWidth: R.halfWidth, level: R.level, flowX: R.flowX, flowZ: R.flowZ, weight: R.weight });
      }
    }
    if (!prevRow) prevRow = new Float64Array(nx + 1);
    prevRow.set(row);
  }
  return out;
}

/**
 * Nearest river to an ABSOLUTE point within `radius` (coarse 200 m scan, then the closest sample refined).
 * Returns null when none.
 */
export function riverNear(ax: number, az: number, radius = 12000, seed = CONFIG.game.seed): RiverHit | null {
  const g = riverNearSteps(ax, az, radius, seed);
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}

export type RiverHit = { x: number; z: number; dist: number; info: RiverInfo };

/**
 * ASK-T1-mxr54yp3 (Z09-h): `riverNear` as steps (yields after every scan row, ~1 ms): a 12 km search far from home
 * is 60–120 ms of cold lattice work, sliced by lazy place providers. Scratch is only read inside one step.
 */
export function* riverNearSteps(ax: number, az: number, radius = 12000, seed = CONFIG.game.seed): Generator<void, RiverHit | null, void> {
  const n = noiseFor(seed);
  const step = 200;
  const k = Math.ceil(radius / step);
  let best = Infinity;
  let bx = 0;
  let bz = 0;
  for (let j = -k; j <= k; j++) {
    if (j > -k) yield;
    for (let i = -k; i <= k; i++) {
      const x = ax + i * step;
      const z = az + j * step;
      const d2 = (x - ax) ** 2 + (z - az) ** 2;
      if (d2 > radius * radius || d2 >= best) continue;
      const c = seaSigned(x, z, seed, SEA).c;
      if (c < 0) continue;
      inputs(n, x, z, c, IN);
      riverField(n, x, z, IN.wx, IN.wz, c, IN.flat, IN.hillAmp, IN.relief, IN.old, TMP);
      if (TMP.d < NONE && TMP.weight > 0.5 && TMP.d < TMP.halfWidth + step) {
        best = d2;
        bx = x;
        bz = z;
      }
    }
  }
  if (best === Infinity) return null;
  // slide onto the centreline (across distance is signed; its gradient points across the river)
  const info = newRiverInfo();
  for (let it = 0; it < 4; it++) {
    riverAt(bx, bz, seed, info);
    if (info.d >= NONE) break;
    // across-direction = perpendicular to the flow
    const px = -info.flowZ;
    const pz = info.flowX;
    const a0 = info.across;
    riverAt(bx + px * 5, bz + pz * 5, seed, TMP);
    const g = (TMP.across - a0) / 5;
    if (Math.abs(g) < 1e-3) break;
    bx -= px * (a0 / g);
    bz -= pz * (a0 / g);
  }
  riverAt(bx, bz, seed, info);
  return { x: bx, z: bz, dist: len2(bx - ax, bz - az), info };
}
