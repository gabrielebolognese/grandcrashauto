import { CONFIG } from '../../config';
import * as TH from '../../terrain/gen/height';
import * as TB from '../../terrain/gen/biome';
import * as TF from '../../terrain/gen/field';
import { BIOMES } from '../../terrain/biomes/registry';
import { RING_COLORS } from '../../terrain/biomes/types';
import { noiseFor } from '../../terrain/gen/noise';
import { temperateShade } from '../../terrain/gen/temperate';
import { corridorsInRect } from '../../highway/net/corridors';
import { PAD_STATE } from '../../features/airports/padHook'; // T3 hook (IN rings ×10): no airport pads on far tiles

/**
 * PURE, worker-safe map tile generator (nav owns). A tile at `level` covers (size · 2^level) metres square in
 * ABSOLUTE coordinates, one pixel per 2^level metres, starting at (tx, tz) · tileWorld. Colours come from the seeded
 * terrain functions (the same ones the 3D terrain uses — its sampler incl. lakes and its vertex palette when
 * available, else the plain height function + our palette): sea depth, lakes, beaches, farmland, forest, rock, snow,
 * with hillshading, contour lines and a foam coast line. Highway corridors (seeded, order-independent) come from a
 * separate request (genRoads) because the highway generator can be slow on its first queries.
 *
 * U02 · biome map: the land is painted with the W02 biome field (each biome's `farColor`, blended where biomes meet):
 * barely at street zoom (the detailed palette stays), dominant when zoomed out and everywhere in the weird rings
 * (ring ≥ 1), with a few biome signatures drawn in absolute coordinates (neon grid, voxel checker, candy stripes, salt
 * polygons, crystal sparkles, lava veins) and the ring borders (warped radius = CONFIG.terrain.rings.radii, 40 / 120
 * / 300 / 700 km since the ×10 rings) as dashed lines in the ring colours. Uniform 16-sample blocks skip the per-sample
 * biome lookup (biomeFieldForRect).
 */

export interface TileRequest {
  level: number;
  tx: number;
  tz: number;
  size: number;
}

// The terrain module's richer samplers are looked up dynamically so a rename on their side degrades to the plain
// height function + our palette instead of breaking the build.
type SampleFn = (ax: number, az: number, out: Record<string, number>, seed?: number) => number;
type ShadeFn = (ax: number, az: number, info: Record<string, number>, ny: number, carve: number, cell: number, jit: number, seed?: number) => { r: number; g: number; b: number };
const TH_ = TH as unknown as Record<string, unknown>;
const TB_ = TB as unknown as Record<string, unknown>;
const pick = <T>(m: Record<string, unknown>, k: string): T | null => (typeof m[k] === 'function' ? (m[k] as T) : null);

const KIND_CODE: Record<string, number> = { road: 0, bridge: 1, tunnel: 2, gallery: 3 };

// palette (sRGB 0..255)
const C_SHALLOW = [126, 214, 228];
const C_SEA = [42, 163, 196];
const C_DEEP = [20, 108, 148];
const C_FOAM = [236, 251, 255];
const C_LAKE = [104, 200, 216];
const C_LAKE_D = [46, 150, 186];
const C_SAND = [243, 220, 178];
const C_MEADOW = [194, 222, 146];
const C_FIELDS = [
  [214, 226, 150],
  [186, 214, 132],
  [232, 214, 152],
  [170, 204, 126],
  [222, 232, 170],
];
const C_FOREST = [111, 168, 98];
const C_PINE = [79, 138, 92];
const C_ALPINE = [158, 176, 132];
const C_ROCK = [168, 160, 146];
const C_SNOW = [244, 247, 251];

function hash2(x: number, z: number): number {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(z | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const smooth = (a: number, b: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function mix(out: number[], a: number[], b: number[], t: number): void {
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
}

/** Fallback palette from height + slope only. */
function fallbackColor(col: number[], h: number, slope: number, ax: number, az: number, mpp: number): void {
  if (h < 2.2 && slope < 0.25) {
    col[0] = C_SAND[0];
    col[1] = C_SAND[1];
    col[2] = C_SAND[2];
  } else if (h < 160) {
    mix(col, C_MEADOW, C_FOREST, smooth(60, 160, h));
    if (mpp <= 8 && h > 3 && h < 150 && slope < 0.12) {
      const f = C_FIELDS[Math.floor(hash2(Math.floor(ax / 62), Math.floor(az / 47)) * C_FIELDS.length)];
      mix(col, col, f, 0.55 * (1 - smooth(110, 150, h)));
    }
    if (h < 4) mix(col, C_SAND, col, smooth(2.2, 4, h));
  } else if (h < 380) mix(col, C_FOREST, C_PINE, smooth(160, 380, h));
  else if (h < 560) mix(col, C_PINE, C_ALPINE, smooth(380, 560, h));
  else mix(col, C_ALPINE, C_ROCK, smooth(560, 640, h));
  const steep = smooth(0.45, 0.9, slope);
  if (steep > 0) mix(col, col, C_ROCK, steep);
}

// ─────────────────────────────── U02 · biome layer ───────────────────────────────

type MixLike = { a: number; b: number; t: number; c: number; u: number; ring: number };
type SampleBiomeFn = (ax: number, az: number, seed?: number, out?: MixLike) => MixLike;
type RectFn = (minX: number, minZ: number, maxX: number, maxZ: number, seed?: number) => { uniform: boolean; a: number; ring: number };
const TF_ = TF as unknown as Record<string, unknown>;

/** Biome signature patterns drawn on the map (absolute coordinates, so they continue across tiles). */
const PAT_NONE = 0;
const PAT_NEON = 1;
const PAT_VOXEL = 2;
const PAT_CANDY = 3;
const PAT_SALT = 4;
const PAT_SPARKLE = 5;
const PAT_LAVA = 6;
const PAT_BY_KEY: Record<string, number> = { neon: PAT_NEON, neoncity: PAT_NEON, neontitan: PAT_NEON, voxel: PAT_VOXEL, candy: PAT_CANDY, saltflats: PAT_SALT, crystals: PAT_SPARKLE, volcanic: PAT_LAVA };
/** W03 ground styles → map signature, for biomes without a keyed one (new biome files get theirs for free). */
const PAT_BY_STYLE: Record<string, number> = { grid: PAT_NEON, voxel: PAT_VOXEL, lava: PAT_LAVA, crystal: PAT_SPARKLE, veins: PAT_LAVA };

/** Per-biome tables (index = biome index): far colour, "weird" (strong tint) and pattern. Built once per thread. */
let bTab: { r: Float32Array; g: Float32Array; b: Float32Array; weird: Float32Array; pat: Uint8Array } | null = null;
function biomeTables() {
  if (bTab) return bTab;
  const n = Math.max(1, BIOMES.length);
  const T = { r: new Float32Array(n), g: new Float32Array(n), b: new Float32Array(n), weird: new Float32Array(n), pat: new Uint8Array(n) };
  for (let i = 0; i < BIOMES.length; i++) {
    const d = BIOMES[i];
    const c = typeof d.farColor === 'number' ? d.farColor : 0x888888;
    T.r[i] = (c >> 16) & 255;
    T.g[i] = (c >> 8) & 255;
    T.b[i] = c & 255;
    // a weird-ring biome still on the temperate stub look shows its colour at every zoom; once its B-spec paints its
    // own ground (W03 shade), the detailed palette shows up close like the realistic ring
    T.weird[i] = d.ring >= 1 && (d as { shade?: unknown }).shade === temperateShade ? 1 : 0;
    const style = (d as { groundStyle?: string }).groundStyle;
    T.pat[i] = PAT_BY_KEY[d.key] ?? (style ? PAT_BY_STYLE[style] : undefined) ?? PAT_NONE;
  }
  return (bTab = T);
}

const RING_RGB = RING_COLORS.map((h) => {
  const v = parseInt(h.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
});

/** Per-sample biome data of one tile grid (G × G samples, sample (i, j) at x0 + (i − 0.5)·mpp). */
interface BiomeGrid {
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
  weird: Float32Array;
  /** Dominant biome (−1 unknown) and its weight. */
  pa: Int16Array;
  pw: Float32Array;
  ring: Uint8Array;
}

/**
 * Biome grid from the terrain sampler's own mix (W03: TerrainInfo carries ba/bb/bt/bc/bu per sample, already cached
 * in `fields`), so only the ring is looked up (ringAt: the warped radius, far cheaper than a second biome sample).
 * null when the info has no mix (the sampleBiome path then).
 */
function biomesFromInfo(x0: number, z0: number, mpp: number, G: number, seed: number, fields: Float32Array, keys: string[]): BiomeGrid | null {
  const K = keys.length;
  const ia = keys.indexOf('ba');
  const ib = keys.indexOf('bb');
  const it = keys.indexOf('bt');
  const ic = keys.indexOf('bc');
  const iu = keys.indexOf('bu');
  const ringAt = pick<(ax: number, az: number, seed?: number) => number>(TF_, 'ringAt');
  if (ia < 0 || ib < 0 || it < 0 || ic < 0 || iu < 0 || !ringAt || !BIOMES.length) return null;
  const T = biomeTables();
  const nB = T.r.length;
  const N = G * G;
  const out: BiomeGrid = { r: new Float32Array(N), g: new Float32Array(N), b: new Float32Array(N), weird: new Float32Array(N), pa: new Int16Array(N).fill(-1), pw: new Float32Array(N), ring: new Uint8Array(N) };
  for (let j = 0; j < G; j++) {
    const az = z0 + (j - 0.5) * mpp;
    for (let i = 0; i < G; i++) {
      const k = j * G + i;
      const o = k * K;
      const a = fields[o + ia] | 0;
      const b = fields[o + ib] | 0;
      const c = fields[o + ic] | 0;
      if (a < 0 || a >= nB || b < 0 || b >= nB || c < 0 || c >= nB) return null;
      const t = fields[o + it] > 0 ? fields[o + it] : 0;
      const u = fields[o + iu] > 0 ? fields[o + iu] : 0;
      const wa = 1 - t - u;
      out.r[k] = T.r[a] * wa + T.r[b] * t + T.r[c] * u;
      out.g[k] = T.g[a] * wa + T.g[b] * t + T.g[c] * u;
      out.b[k] = T.b[a] * wa + T.b[b] * t + T.b[c] * u;
      out.weird[k] = T.weird[a] * wa + T.weird[b] * t + T.weird[c] * u;
      out.pa[k] = a;
      out.pw[k] = wa;
      out.ring[k] = ringAt(x0 + (i - 0.5) * mpp, az, seed);
    }
  }
  return out;
}

function fillBiomes(x0: number, z0: number, mpp: number, G: number, seed: number): BiomeGrid | null {
  if (!BIOMES.length) return null;
  const sample = pick<SampleBiomeFn>(TF_, 'sampleBiome');
  const rect = pick<RectFn>(TF_, 'biomeFieldForRect');
  const colorAt = pick<(ax: number, az: number, seed?: number) => number>(TF_, 'biomeColorAt');
  const ringAt = pick<(ax: number, az: number, seed?: number) => number>(TF_, 'ringAt');
  if (!sample && !colorAt) return null;
  const T = biomeTables();
  const N = G * G;
  const out: BiomeGrid = { r: new Float32Array(N), g: new Float32Array(N), b: new Float32Array(N), weird: new Float32Array(N), pa: new Int16Array(N).fill(-1), pw: new Float32Array(N), ring: new Uint8Array(N) };
  const mixNew = pick<() => MixLike>(TF_, 'newBiomeMix');
  const mix = mixNew ? mixNew() : undefined;
  const B = 16;
  for (let bj = 0; bj < G; bj += B) {
    const j1 = Math.min(G, bj + B);
    for (let bi = 0; bi < G; bi += B) {
      const i1 = Math.min(G, bi + B);
      // a uniform block (one biome, guaranteed by the field's Lipschitz margin) skips the per-sample lookups
      let uni = -1;
      let uniRing = 0;
      if (rect && sample) {
        try {
          const rf = rect(x0 + (bi - 0.5) * mpp, z0 + (bj - 0.5) * mpp, x0 + (i1 - 1.5) * mpp, z0 + (j1 - 1.5) * mpp, seed);
          if (rf.uniform && rf.a >= 0 && rf.a < T.r.length) {
            uni = rf.a;
            uniRing = rf.ring;
          }
        } catch {
          uni = -1;
        }
      }
      for (let j = bj; j < j1; j++) {
        const az = z0 + (j - 0.5) * mpp;
        for (let i = bi; i < i1; i++) {
          const k = j * G + i;
          if (uni >= 0) {
            out.r[k] = T.r[uni];
            out.g[k] = T.g[uni];
            out.b[k] = T.b[uni];
            out.weird[k] = T.weird[uni];
            out.pa[k] = uni;
            out.pw[k] = 1;
            out.ring[k] = uniRing;
            continue;
          }
          const ax = x0 + (i - 0.5) * mpp;
          if (sample) {
            const m = sample(ax, az, seed, mix);
            const a = m.a, b = m.b, c = m.c;
            const t = m.t > 0 ? m.t : 0;
            const u = m.u > 0 ? m.u : 0;
            const wa = 1 - t - u;
            out.r[k] = T.r[a] * wa + T.r[b] * t + T.r[c] * u;
            out.g[k] = T.g[a] * wa + T.g[b] * t + T.g[c] * u;
            out.b[k] = T.b[a] * wa + T.b[b] * t + T.b[c] * u;
            out.weird[k] = T.weird[a] * wa + T.weird[b] * t + T.weird[c] * u;
            out.pa[k] = a;
            out.pw[k] = wa;
            out.ring[k] = m.ring;
          } else if (colorAt) {
            const col = colorAt(ax, az, seed);
            out.r[k] = (col >> 16) & 255;
            out.g[k] = (col >> 8) & 255;
            out.b[k] = col & 255;
            const rg = ringAt ? ringAt(ax, az, seed) : 0;
            out.ring[k] = rg;
            out.weird[k] = rg >= 1 ? 1 : 0;
          }
        }
      }
    }
  }
  return out;
}

const frac = (v: number) => v - Math.floor(v);
/** Does the pixel [v − h, v + h) contain a multiple of `S`? (1-pixel grid lines at absolute positions) */
const onLine = (v: number, h: number, S: number) => Math.floor((v + h) / S) !== Math.floor((v - h) / S);

/** Surface signatures (before hillshade): voxel checker, candy stripes, salt polygons. */
function surfacePattern(col: number[], pat: number, w: number, ax: number, az: number, mpp: number, level: number): void {
  if (pat === PAT_VOXEL) {
    const S = Math.max(32, Math.pow(2, level + 3));
    const bx = Math.floor(ax / S);
    const bz = Math.floor(az / S);
    const f = ((bx + bz) & 1 ? 0.9 : 1.06) * (0.92 + 0.16 * hash2(bx * 7 + 3, bz * 13 + 1));
    const k = 1 + (f - 1) * w;
    col[0] *= k;
    col[1] *= k;
    col[2] *= k;
  } else if (pat === PAT_CANDY) {
    const P = Math.max(64, Math.pow(2, level + 4));
    if (frac((ax + az) / P) < 0.5) {
      const t = 0.38 * w;
      col[0] += (255 - col[0]) * t;
      col[1] += (244 - col[1]) * t;
      col[2] += (250 - col[2]) * t;
    }
  } else if (pat === PAT_SALT) {
    const S = Math.max(96, Math.pow(2, level + 4));
    const h = mpp * 0.5;
    const v = ax * 0.5 + az * 0.8660254;
    const q = ax * 0.5 - az * 0.8660254;
    if (onLine(ax, h, S) || onLine(v, h, S) || onLine(q, h, S)) {
      const t = 0.42 * w;
      col[0] += (176 - col[0]) * t;
      col[1] += (182 - col[1]) * t;
      col[2] += (194 - col[2]) * t;
    }
  }
}

/** Glowing signatures (after hillshade, on the final pixel): neon grid, crystal sparkles, lava veins. */
const GLOW = [0, 0, 0];
function glowPattern(px: Uint8ClampedArray, o: number, pat: number, w: number, ax: number, az: number, mpp: number, level: number, seed: number): void {
  let t = 0;
  if (pat === PAT_NEON) {
    const S = Math.max(128, Math.pow(2, level + 4));
    const h = mpp * 0.5;
    const lx = onLine(ax, h, S);
    const lz = onLine(az, h, S);
    if (!lx && !lz) return;
    setRgb(GLOW, lx && lz ? 0xfff0ff : lx ? 0xff2fa0 : 0x36e0ff);
    t = 0.85 * w;
  } else if (pat === PAT_SPARKLE) {
    const hsh = hash2(Math.floor(ax / mpp) * 3 + 11, Math.floor(az / mpp) * 5 + 7);
    if (hsh > 0.05) return;
    setRgb(GLOW, hsh < 0.02 ? 0xecfcff : 0xaad6ff);
    t = 0.8 * w;
  } else if (pat === PAT_LAVA) {
    const v = Math.abs(noiseFor(seed).fbm(ax / 2200 + 3.7, az / 2200 - 8.1, 3));
    const core = Math.max(0.035, (mpp * 0.5) / 2200);
    if (v > core * 2.2) return;
    const hot = v < core;
    setRgb(GLOW, hot ? 0xff8430 : 0xbe3e22);
    t = (hot ? 0.9 : 0.45) * w;
  } else return;
  px[o] += (GLOW[0] - px[o]) * t;
  px[o + 1] += (GLOW[1] - px[o + 1]) * t;
  px[o + 2] += (GLOW[2] - px[o + 2]) * t;
}

function setRgb(out: number[], hex: number): void {
  out[0] = (hex >> 16) & 255;
  out[1] = (hex >> 8) & 255;
  out[2] = hex & 255;
}

/** RGBA pixels of a terrain tile (size × size). */
export function genTerrainTile(req: TileRequest): Uint8ClampedArray {
  const { level, tx, tz, size } = req;
  const mpp = Math.pow(2, level);
  const tw = size * mpp;
  const x0 = tx * tw;
  const z0 = tz * tw;
  const seed = CONFIG.game.seed;
  const sample = pick<SampleFn>(TH_, 'sampleTerrain');
  const mkInfo = pick<() => Record<string, number>>(TH_, 'newInfo');
  // the detailed vertex palette matters at street zoom; zoomed far out the biome colours cover it (cheaper fallback)
  const shadeFn = level <= 8 ? pick<ShadeFn>(TB_, 'shadeAt') : null;
  const base = pick<(ax: number, az: number, seed?: number) => number>(TH_, 'baseHeight');
  const info: Record<string, number> | null = sample && mkInfo ? mkInfo() : null;
  // numeric info fields, cached per grid sample so every pixel is sampled once
  const keys = info ? Object.keys(info).filter((k) => typeof info[k] === 'number') : [];
  const K = keys.length;
  const iLake = keys.indexOf('lake');
  const iCoast = keys.indexOf('coast');
  const G = size + 2;
  const hgt = new Float32Array(G * G);
  const fields = K ? new Float32Array(G * G * K) : null;
  // T3 hook (IN rings ×10): from 1 km per pixel the airport pads are sub-pixel, and the pad hook places the airports of
  // every 9 km cell around each sample (thousands per 130–2,100 km tile at the ×10 world zoom): natural ground there
  const noPads = level >= 10;
  if (noPads) PAD_STATE.off++;
  try {
    for (let j = 0; j < G; j++) {
      const az = z0 + (j - 0.5) * mpp;
      for (let i = 0; i < G; i++) {
        const ax = x0 + (i - 0.5) * mpp;
        let h: number;
        if (sample && info) {
          h = sample(ax, az, info, seed);
          if (fields) {
            const o = (j * G + i) * K;
            for (let k = 0; k < K; k++) fields[o + k] = info[keys[k]];
          }
        } else h = base ? base(ax, az, seed) : 0;
        hgt[j * G + i] = Number.isFinite(h) ? h : 0;
      }
    }
  } finally {
    if (noPads) PAD_STATE.off--;
  }
  let bio: BiomeGrid | null = null;
  try {
    bio = (fields ? biomesFromInfo(x0, z0, mpp, G, seed, fields, keys) : null) ?? fillBiomes(x0, z0, mpp, G, seed);
  } catch {
    bio = null; // the biome field failed: the plain palette
  }
  // biome tint: the realistic ring keeps its detailed palette up close, the weird rings show their colours always
  const wReal = 0.12 + 0.68 * smooth(3, 8, level);
  const wWeird = 0.62 + 0.3 * smooth(1, 6, level);
  const wl = CONFIG.world.waterLevel ?? 0;
  const px = new Uint8ClampedArray(size * size * 4);
  const col = [0, 0, 0];
  const tmp = [0, 0, 0];
  const ex = 1.4 + level * 0.18; // relief exaggeration grows when zoomed out
  const lx = -0.55;
  const ly = 0.72;
  const lz = -0.42;
  const contour = level <= 1 ? 50 : level <= 4 ? 100 : level <= 8 ? 200 : 400;
  const dashM = 14 * mpp; // ring border dash period (m)
  for (let j = 0; j < size; j++) {
    const az = z0 + (j + 0.5) * mpp;
    for (let i = 0; i < size; i++) {
      const ax = x0 + (i + 0.5) * mpp;
      const k = (j + 1) * G + (i + 1);
      const h = hgt[k];
      const hl = hgt[k - 1];
      const hr = hgt[k + 1];
      const hu = hgt[k - G];
      const hd = hgt[k + G];
      let lake = NaN;
      let coastD = 1e9;
      if (fields && info) {
        const o = k * K;
        for (let q = 0; q < K; q++) info[keys[q]] = fields[o + q];
        if (iLake >= 0) lake = fields[o + iLake];
        if (iCoast >= 0 && Number.isFinite(fields[o + iCoast])) coastD = fields[o + iCoast];
      }
      const inLake = lake === lake && h < lake - 0.02;
      const water = !inLake && h < wl && (info ? coastD < 60 : true);
      let shade = 1;
      let pat = PAT_NONE;
      let patW = 0;
      if (inLake) {
        mix(col, C_LAKE, C_LAKE_D, smooth(0.5, 8, lake - h));
        if (hl >= lake || hr >= lake || hu >= lake || hd >= lake) mix(col, col, C_FOAM, 0.6);
      } else if (water) {
        const depth = wl - h;
        // shallow → sea → deep; uniform beyond ~18 m so the seabed's large-scale shapes don't band the open ocean
        if (depth < 5) mix(col, C_SHALLOW, C_SEA, smooth(0, 5, depth));
        else mix(col, C_SEA, C_DEEP, smooth(5, 18, depth));
        if (hl >= wl || hr >= wl || hu >= wl || hd >= wl) mix(col, col, C_FOAM, 0.75);
      } else {
        const dx = (hr - hl) / (2 * mpp);
        const dz = (hd - hu) / (2 * mpp);
        const slope = Math.sqrt(dx * dx + dz * dz);
        let shaded = false;
        if (shadeFn && info) {
          try {
            const sh = shadeFn(ax, az, info, 1 / Math.sqrt(1 + slope * slope), 0, mpp, hash2(i + tx * 977, j + tz * 911), seed);
            if (Number.isFinite(sh.r)) {
              col[0] = sh.r;
              col[1] = sh.g;
              col[2] = sh.b;
              shaded = true;
            }
          } catch {
            /* fall back to our palette */
          }
        }
        if (!shaded) fallbackColor(col, h, slope, ax, az, mpp);
        // snow above ~600 m (less on steep faces)
        const snow = smooth(600, 660, h) * (1 - 0.6 * smooth(0.45, 0.9, slope));
        if (snow > 0) mix(col, col, C_SNOW, snow);
        // U02: the biome's own colour (+ its signature pattern)
        if (bio) {
          const wd = bio.weird[k];
          tmp[0] = bio.r[k];
          tmp[1] = bio.g[k];
          tmp[2] = bio.b[k];
          mix(col, col, tmp, wReal * (1 - wd) + wWeird * wd);
          const pa = bio.pa[k];
          if (pa >= 0 && bTab) {
            pat = bTab.pat[pa];
            patW = bio.pw[k];
            if (pat !== PAT_NONE && patW > 0.25) surfacePattern(col, pat, patW, ax, az, mpp, level);
          }
        }
        // hillshade (light from the north-west)
        let nx = -dx * ex;
        let ny = 1;
        let nz = -dz * ex;
        const nl = Math.sqrt(nx * nx + ny * ny + nz * nz);
        nx /= nl;
        ny /= nl;
        nz /= nl;
        const d = nx * lx + ny * ly + nz * lz;
        shade = Math.min(1.25, Math.max(0.55, 0.42 + 0.58 * (d / ly)));
        // contour lines
        if (h > 20 && (Math.floor(h / contour) !== Math.floor(hr / contour) || Math.floor(h / contour) !== Math.floor(hd / contour))) {
          tmp[0] = col[0] * 0.86;
          tmp[1] = col[1] * 0.86;
          tmp[2] = col[2] * 0.88;
          mix(col, col, tmp, 0.7);
        }
      }
      const o = (j * size + i) * 4;
      px[o] = col[0] * shade;
      px[o + 1] = col[1] * shade;
      px[o + 2] = col[2] * shade;
      px[o + 3] = 255;
      if (pat !== PAT_NONE && patW > 0.25) glowPattern(px, o, pat, patW, ax, az, mpp, level, seed);
      // ring borders: where the dominant ring changes between neighbouring samples (2 px wide, dashed along the arc)
      if (bio) {
        const rg = bio.ring;
        const rk = rg[k];
        const rn = Math.max(rg[k - 1], rg[k + 1], rg[k - G], rg[k + G]);
        const rm = Math.min(rg[k - 1], rg[k + 1], rg[k - G], rg[k + G]);
        if (rn !== rk || rm !== rk) {
          const outer = Math.max(rn, rk);
          const r = Math.sqrt(ax * ax + az * az);
          const s = Math.atan2(ax, -az) * r;
          if (frac(s / dashM) < 0.62) {
            const c = RING_RGB[Math.min(RING_RGB.length - 1, outer)] ?? RING_RGB[0];
            // outer side bright, inner side a darker rim: a bevelled glowing seam
            const f = rk === outer ? 1 : 0.62;
            px[o] += (c[0] * f - px[o]) * 0.9;
            px[o + 1] += (c[1] * f - px[o + 1]) * 0.9;
            px[o + 2] += (c[2] * f - px[o + 2]) * 0.9;
          }
        }
      }
    }
  }
  return px;
}

/**
 * Seeded highway corridors in (and slightly around) a tile, as tile-pixel segments:
 * x0, y0, x1, y1, width (px), kind (0 road, 1 bridge, 2 tunnel, 3 gallery).
 */
export function genRoads(req: TileRequest): Float32Array {
  const { level, tx, tz, size } = req;
  const mpp = Math.pow(2, level);
  const tw = size * mpp;
  const x0 = tx * tw;
  const z0 = tz * tw;
  const pad = 40;
  const list = corridorsInRect(x0 - pad, z0 - pad, x0 + tw + pad, z0 + tw + pad);
  if (!list || !list.length) return new Float32Array(0);
  const segs = new Float32Array(list.length * 6);
  let n = 0;
  for (const s of list) {
    if (!s || !Number.isFinite(s.ax) || !Number.isFinite(s.bx)) continue;
    segs[n++] = (s.ax - x0) / mpp;
    segs[n++] = (s.az - z0) / mpp;
    segs[n++] = (s.bx - x0) / mpp;
    segs[n++] = (s.bz - z0) / mpp;
    segs[n++] = Math.max(1.6, (2 * (s.halfWidth || 10)) / mpp);
    segs[n++] = KIND_CODE[s.kind] ?? 0;
  }
  return n < segs.length ? segs.slice(0, n) : segs;
}
