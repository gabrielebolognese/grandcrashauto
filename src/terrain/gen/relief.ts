/**
 * W06 · Relief toolkit (PURE, worker-safe, ABSOLUTE metres). Building blocks for biome `height()` / `shade()`
 * functions that need real scale: alps 2–5 km high with rare 6 km needles, canyons 1 km deep, terraced mesas and
 * plateaus, banded rock strata.
 *
 *  - `megaMountains(g, peak, scale)`: a domain-warped ridged multifractal (6 octaves) with derivative damping (detail
 *    fades on steep slopes, like erosion) → `peak · ridge^1.8 · rangeMask` (+ needle peaks: `hash > 0.97` per 6 km cell
 *    adds a +900 m spike). Cost ≈ 1 µs.
 *  - `canyon(g, depth, width, wall, top?)`: carve (m, ≥ 0) of a canyon along W01's river channels or its own warped
 *    zero-line: flat floor `width` wide, walls of steepness `wall` (0.8 = near vertical) with strata ledges every
 *    40–90 m. `CANYON` keeps the last call's depth / distance (shading reads it).
 *  - `terraces(h, step, sharp)`: quantise with a smooth riser (sharp 0..1) → mesas, plateaus, step cliffs.
 *  - `plateau(g, top, edge, scale)`: 0..top table-land mask from warped noise with soft `edge`.
 *  - `cliffBand(h, ny, step)`: 0..1 exposed-rock amount on steep slopes (banded), for shading.
 *  - `strataColor(h, palette, out, wob)`: banded rock colour (layered sandstone / granite) into `out`.
 *
 * Everything is continuous (no steps between tiles / LODs / colliders): distances use the noise-sea trick
 * |f| / √(|∇f|² + g₀²), every cut is smooth.
 */
import type { GenSample } from '../biomes/types';
import { hash2, mix, sstep, type Noise2 } from './noise';

export type RGB = [number, number, number];

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

// ─────────────────────────────── eroded ridges ───────────────────────────────

/**
 * Ridged multifractal with derivative damping: each octave's amplitude is divided by 1 + k·|Σ∇|² (the accumulated
 * slope so far, in input units), so steep flanks stay smooth and detail gathers on the ridges and in the valleys.
 * 0..~1.
 */
export function erodedRidges(n: Noise2, x: number, y: number, octaves: number, damp = 1.2, gain = 0.46): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let weight = 1;
  let fx = x;
  let fy = y;
  // (fx, fy) = M·(x, y) — the octave rotation/scale, to bring every gradient back to input units
  let a = 1;
  let b = 0;
  let c = 0;
  let d = 1;
  let dsx = 0;
  let dsy = 0;
  const lac = 2.1;
  for (let o = 0; o < octaves; o++) {
    const v = n.nd(fx + o * 31.7, fy + o * 13.3);
    // gradient of v in input units
    const gx = n.gx * a + n.gy * c;
    const gy = n.gx * b + n.gy * d;
    const s = v < 0 ? -1 : 1;
    const r = 1 - v * s;
    let rv = r * r;
    // d(rv) = 2 r · (−s) · ∇v
    const k = -2 * r * s;
    const damped = 1 / (1 + damp * (dsx * dsx + dsy * dsy));
    const w = amp * weight * damped;
    rv *= weight;
    sum += rv * amp * damped;
    dsx += w * k * gx;
    dsy += w * k * gy;
    norm += amp;
    weight = rv * 1.8;
    if (weight > 1) weight = 1;
    amp *= gain;
    const nx = (fx * 0.8 - fy * 0.6) * lac;
    const ny = (fx * 0.6 + fy * 0.8) * lac;
    fx = nx;
    fy = ny;
    const a2 = (a * 0.8 - c * 0.6) * lac;
    const b2 = (b * 0.8 - d * 0.6) * lac;
    const c2 = (a * 0.6 + c * 0.8) * lac;
    const d2 = (b * 0.6 + d * 0.8) * lac;
    a = a2;
    b = b2;
    c = c2;
    d = d2;
  }
  return sum / norm;
}

/** Needle peaks: per `cell` m a seeded spike of `height` m where hash > 1 − chance (0 elsewhere). */
export function needlePeaks(g: GenSample, cell = 6000, chance = 0.03, height = 900, radius = 820): number {
  const ci = Math.floor(g.ax / cell);
  const cj = Math.floor(g.az / cell);
  let best = 0;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const i = ci + di;
      const j = cj + dj;
      if (hash2(g.seed, i, j, 6061) < 1 - chance) continue;
      const px = (i + 0.2 + 0.6 * hash2(g.seed, i, j, 6062)) * cell;
      const pz = (j + 0.2 + 0.6 * hash2(g.seed, i, j, 6063)) * cell;
      const dx = g.ax - px;
      const dz = g.az - pz;
      const R = radius * (0.8 + 0.4 * hash2(g.seed, i, j, 6064));
      const d2 = dx * dx + dz * dz;
      if (d2 >= R * R) continue;
      const q = 1 - Math.sqrt(d2) / R;
      // a horn: concave flanks, a sharp tip, a little jagged (fluted ridges around it)
      const ang = Math.atan2(dz, dx);
      const flute = 1 + 0.12 * Math.sin(ang * 5 + i * 1.7) * (1 - q);
      const h = height * (0.85 + 0.3 * hash2(g.seed, i, j, 6065)) * Math.pow(q, 2.1) * flute;
      if (h > best) best = h;
    }
  }
  return best;
}

/** Ridge spacing → noise frequency factor, octaves (8 → ~250 m finest detail at the alps' scale). */
const MEGA_K = 2.6;
const MEGA_OCT = 8;

/** Info about the last `megaMountains` call (shading reads it: needle, ridge value). */
export const MEGA = { ridge: 0, mask: 0, needle: 0 };

/**
 * Domain-warped ridged multifractal mountains: `peak · ridge^1.8 · mask` + needle peaks (+900 m spikes where
 * hash > 0.97 per 6 km cell, only on high ground). `scale` = ridge wavelength (m): alps 14000.
 */
export function megaMountains(g: GenSample, peak: number, scale: number): number {
  const n = g.n;
  // `scale` = the spacing of the main ridges (m); simplex features are ~0.4 units wide, hence the factor
  const s = 1 / (MEGA_K * scale);
  // a second, range-scale warp on top of the shared ±480 m one (ranges bend, valleys snake)
  const wx = g.wx + 0.4 * scale * n.fbm(g.ax * s * 0.5 + 41.3, g.az * s * 0.5 - 17.9, 2);
  const wz = g.wz + 0.4 * scale * n.fbm(g.ax * s * 0.5 - 23.1, g.az * s * 0.5 + 36.4, 2);
  const raw = erodedRidges(n, wx * s + 7.31, wz * s - 2.77, MEGA_OCT);
  const ridge = clamp01((raw - 0.05) / 0.55);
  // ranges: broad massifs with low passes between them
  const rn = n.fbm(g.ax * s * 0.5 + 7.7, g.az * s * 0.5 - 3.3, 3);
  const mask = 0.3 + 0.7 * sstep(-0.5, 0.2, rn);
  let h = peak * Math.pow(ridge, 1.8) * mask;
  const hi = sstep(0.35 * peak, 0.7 * peak, h);
  const needle = hi > 0 ? needlePeaks(g) * hi : 0;
  h += needle;
  MEGA.ridge = ridge;
  MEGA.mask = mask;
  MEGA.needle = needle;
  return h;
}

// ─────────────────────────────── terraces / plateaus ───────────────────────────────

/**
 * Quantise a height into treads of `step` m with a smooth riser (`sharp` 0 = soft swell … 1 = near-vertical cliff
 * bands). Continuous everywhere.
 */
export function terraces(h: number, step: number, sharp: number): number {
  if (step <= 0) return h;
  const q = h / step;
  const f = Math.floor(q);
  const t = q - f;
  const w = mix(1, 0.06, clamp01(sharp));
  const r = t < 1 - w ? 0 : sstep(1 - w, 1, t);
  return (f + r) * step;
}

/** 0..top table land: warped noise above a threshold with soft `edge` (0..0.5, in noise units). */
export function plateau(g: GenSample, top: number, edge: number, scale = 6000, threshold = 0.05): number {
  const n = g.n;
  const v = n.fbm(g.wx / scale + 61.7, g.wz / scale - 14.2, 3);
  return top * sstep(threshold - edge, threshold + edge, v);
}

// ─────────────────────────────── canyons ───────────────────────────────

/** Last `canyon` call: carve depth (m), distance from the centreline (m), its floor half-width (m), 0..1 inside. */
export const CANYON = { carve: 0, d: 1e9, half: 0, inside: 0, depth: 0 };

export interface CanyonOpts {
  /** Own zero-line field scale (m; default 16000 → main canyons ~8 km apart). */
  scale?: number;
  /** Follow W01 river channels too (default true). */
  rivers?: boolean;
  /** Side canyons (half size) on a second field (0..1 share, default 0.5). */
  side?: number;
  /** Lowest floor level (m; default 30). */
  minFloor?: number;
}

/** Main canyon field scale (m): the default of `canyon()` (sites.ts walks onto the same zero-lines). */
export const CANYON_SCALE = 16000;

const OPT: Required<CanyonOpts> = { scale: CANYON_SCALE, rivers: true, side: 0.5, minFloor: 30 };

/** Distance (m) to a warped zero-line of a noise field (|f| / √(|∇f|² + g₀²) · scale). */
function zeroLineDist(n: Noise2, x: number, z: number, scale: number, ox: number, oz: number): number {
  const v = n.nd(x / scale + ox, z / scale + oz);
  const gl = Math.sqrt(n.gx * n.gx + n.gy * n.gy + 0.09);
  const d = (scale * v) / gl;
  return d < 0 ? -d : d;
}

/**
 * W06 overlays: SIGNED distance (m) to the main canyon centreline at an ABSOLUTE point (the same field `canyon()`
 * carves with its default scale, incl. the shared ±480 m warp of height.ts) + the field's gradient direction (world,
 * warp Jacobian ignored). For site finding (Newton steps), not per-sample shading.
 */
export function canyonSigned(n: Noise2, ax: number, az: number, scale: number, out: { s: number; gx: number; gz: number }): void {
  // height.ts rawHeight's shared warp (keep in sync)
  const wx = ax + 480 * n.fbm(ax / 2700 + 3.1, az / 2700 - 1.7, 2);
  const wz = az + 480 * n.fbm(ax / 2700 - 7.3, az / 2700 + 4.9, 2);
  const cx = wx + 900 * n.fbm(ax / 3100 + 5.1, az / 3100 - 8.3, 2);
  const cz = wz + 900 * n.fbm(ax / 3100 - 2.9, az / 3100 + 6.6, 2);
  const v = n.nd(cx / scale + 3.7, cz / scale - 11.2);
  const gl = Math.sqrt(n.gx * n.gx + n.gy * n.gy + 0.09);
  out.s = (scale * v) / gl;
  out.gx = n.gx;
  out.gz = n.gy;
}

/** Wall profile 0 (floor) … 1 (rim) at distance d for a floor half-width `half` and wall run `run`. */
function wallT(d: number, half: number, run: number): number {
  if (d <= half) return 0;
  if (d >= half + run) return 1;
  const u = (d - half) / run;
  // a talus foot, then steepening to a caprock cliff at the rim
  return u * u * (3 - 2 * u) * 0.55 + Math.pow(u, 3) * 0.45;
}

/**
 * Canyon carve (m, ≥ 0) at a point whose (un-carved) ground is `top` m: subtract it. `depth` up to 1000, `width` the
 * floor width (300–800), `wall` 0..1 steepness (0.8 = near vertical). The floor is flat at `floorRef − depth` (never
 * below `minFloor`; pass a SMOOTH reference when `top` has terraces / mesas, or the floor steps with them), strata
 * ledges every 40–90 m on the walls.
 */
export function canyon(g: GenSample, depth: number, width: number, wall: number, top: number, opts?: CanyonOpts, floorRef = top): number {
  const scale = opts?.scale ?? OPT.scale;
  const rivers = opts?.rivers ?? OPT.rivers;
  const side = opts?.side ?? OPT.side;
  const minFloor = opts?.minFloor ?? OPT.minFloor;
  const n = g.n;
  // meanders: a canyon-scale warp on top of the shared one
  const cx = g.wx + 900 * n.fbm(g.ax / 3100 + 5.1, g.az / 3100 - 8.3, 2);
  const cz = g.wz + 900 * n.fbm(g.ax / 3100 - 2.9, g.az / 3100 + 6.6, 2);
  // width / depth vary along the system
  const vary = n.n(g.ax / 7000 + 31.3, g.az / 7000 - 12.9);
  const half = 0.5 * width * (0.75 + 0.35 * vary);
  const dep = depth * (0.82 + 0.18 * n.n(g.ax / 5200 - 4.4, g.az / 5200 + 9.9));
  const step = 40 + 50 * (0.5 + 0.5 * n.n(g.ax / 2600 + 11.1, g.az / 2600 - 3.3));
  const d = zeroLineDist(n, cx, cz, scale, 3.7, -11.2);
  let carve = carveOne(d, half, dep, top, floorRef, wall, step, minFloor);
  let inside = CUT.inside;
  CANYON.d = d;
  CANYON.half = half;
  CANYON.depth = dep;
  // W01: every river runs at the bottom of its own canyon, cut down to near its level (the river carves the rest)
  if (rivers && g.river < 1e8) {
    const rDep = Math.max(dep, floorRef - 14);
    const rc = carveOne(g.river, half * 0.8, rDep, top, floorRef, wall, step, 6);
    if (rc > carve) {
      carve = rc;
      inside = CUT.inside;
      CANYON.d = g.river;
      CANYON.half = half * 0.8;
      CANYON.depth = rDep;
    }
  }
  // side canyons (narrower, shallower) where their own mask says so; the deeper cut wins (max: continuous)
  if (side > 0) {
    const sm = sstep(0.55 - side, 0.75 - side * 0.5, n.n(g.ax / 6000 + 2.2, g.az / 6000 + 19.4));
    if (sm > 0) {
      const ds = zeroLineDist(n, cx, cz, scale * 0.3, -17.7, 4.1);
      const sc = carveOne(ds, half * 0.55, dep * 0.6 * sm, top, floorRef, wall, step, minFloor);
      if (sc > carve) {
        carve = sc;
        inside = CUT.inside;
        CANYON.d = ds;
        CANYON.half = half * 0.55;
        CANYON.depth = dep * 0.6 * sm;
      }
    }
  }
  CANYON.carve = carve;
  CANYON.inside = inside;
  return carve;
}

const CUT = { inside: 0 };

/** One canyon's carve at distance d from its centreline (sets CUT.inside). */
function carveOne(d: number, half: number, dep: number, top: number, ref: number, wall: number, step: number, minFloor: number): number {
  CUT.inside = 0;
  const floor = Math.min(top, Math.max(minFloor, ref - dep));
  const cut = top - floor;
  if (cut <= 0) return 0;
  const run = Math.max(30, cut * (1 - clamp01(wall)) * 1.7 + 25);
  if (d >= half + run) return 0;
  const t = wallT(d, half, run);
  // wall height above the floor, with strata ledges (step 40–90 m, varying slowly)
  let wh = cut * t;
  if (t > 0 && t < 1) {
    const terr = terraces(wh + 0.37 * step, step, 0.8) - 0.37 * step;
    wh = Math.min(cut, Math.max(0, mix(wh, terr, 0.75 * sstep(0, 0.08, t) * (1 - sstep(0.92, 1, t)))));
  }
  CUT.inside = 1 - t;
  return cut - wh;
}

/** Last `buttes` call: 0..1 how much the point is on a butte (shading). */
export const BUTTE = { on: 0 };

/**
 * Buttes / hoodoo towers: per `cell` m a seeded flat-topped tower (chance per cell) of radius rMin..rMax and height
 * hMin..hMax with near-vertical, wobbling sides and a talus apron. Returns the height added (m).
 */
export function buttes(g: GenSample, cell: number, chance: number, hMin: number, hMax: number, rMin: number, rMax: number): number {
  const ci = Math.floor(g.ax / cell);
  const cj = Math.floor(g.az / cell);
  let best = 0;
  BUTTE.on = 0;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const i = ci + di;
      const j = cj + dj;
      if (hash2(g.seed, i, j, 6071) >= chance) continue;
      const px = (i + 0.2 + 0.6 * hash2(g.seed, i, j, 6072)) * cell;
      const pz = (j + 0.2 + 0.6 * hash2(g.seed, i, j, 6073)) * cell;
      const R = rMin + (rMax - rMin) * hash2(g.seed, i, j, 6074);
      const dx = g.ax - px;
      const dz = g.az - pz;
      const d2 = dx * dx + dz * dz;
      const lim = R * 1.9;
      if (d2 >= lim * lim) continue;
      const d = Math.sqrt(d2);
      const ang = Math.atan2(dz, dx);
      const wob = 1 + 0.16 * Math.sin(ang * 3 + i * 2.1) + 0.08 * Math.sin(ang * 7 - j * 1.3);
      const u = d / (R * wob);
      const H = hMin + (hMax - hMin) * hash2(g.seed, i, j, 6075);
      // vertical-ish sides (0.92 → 1.04 R), a talus apron to 1.8 R
      const tower = 1 - sstep(0.92, 1.04, u);
      const apron = 0.16 * (1 - sstep(1.0, 1.8, u));
      const h = H * Math.max(tower, apron);
      if (h > best) {
        best = h;
        BUTTE.on = tower;
      }
    }
  }
  return best;
}

// ─────────────────────────────── shading helpers ───────────────────────────────

/** 0..1 exposed rock on steep ground: full below ny 0.6, banded (strata ledges hold a little soil) up to ny 0.85. */
export function cliffBand(h: number, ny: number, step = 55): number {
  const steep = 1 - sstep(0.6, 0.86, ny);
  if (steep <= 0) return 0;
  const band = 0.5 + 0.5 * Math.cos((h / step) * Math.PI * 2);
  return clamp01(steep * (0.78 + 0.22 * band));
}

/**
 * Banded rock colour by height: layers of `bandH` m (± `wob` m of waviness) cycling through `palette`, softly
 * blended at their contacts. sRGB 0..255 into `out`.
 */
export function strataColor(h: number, palette: readonly RGB[], out: RGB, wob = 0, bandH = 38): RGB {
  const P = palette.length;
  if (!P) return out;
  const q = (h + wob) / bandH;
  const f = Math.floor(q);
  const t = q - f;
  // pseudo-random layer order (deterministic per band index), not a plain cycle
  const i0 = ((f * 7 + ((f * f) % 5)) % P + P) % P;
  const i1 = (((f + 1) * 7 + (((f + 1) * (f + 1)) % 5)) % P + P) % P;
  const a = palette[i0];
  const b = palette[i1];
  const k = sstep(0.82, 1, t);
  out[0] = a[0] + (b[0] - a[0]) * k;
  out[1] = a[1] + (b[1] - a[1]) * k;
  out[2] = a[2] + (b[2] - a[2]) * k;
  return out;
}

/** sRGB 0..255 triple from a hex colour. */
export function rgb(hex: number): RGB {
  return [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255];
}
