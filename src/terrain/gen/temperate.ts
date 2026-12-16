import { CONFIG } from '../../config';
import type { FieldOptions, GenSample, ScatterRule, ShadeIn, ShadeOut } from '../biomes/types';
import { BIOME, SURF } from './codes';
import { hash2, mix, noiseFor, sstep } from './noise';

/**
 * W03 · Today's land (the pre-part-4 temperate world), moved here VERBATIM from height.ts / biome.ts so every biome def
 * can reuse or reshape it: `temperateHeight` (hills, valleys, ridged mountains, mesas), `temperateShade` (meadows,
 * suburb lawns, the crop patchwork, forests, dry hills, alpine meadows, rock faces) and `TEMPERATE_SCATTER` (the
 * marker for the legacy scatter generator: trees, palms, bushes, rocks, farmsteads, suburb houses, cabins, wind
 * turbines, power lines, pasture fences). PURE + worker-safe, ABSOLUTE coordinates. Ring 0 renders byte-identical
 * to the pre-W03 world: keep every expression and its evaluation order when editing.
 */

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];

export const PAL = {
  sand: hex(0xf3dcb2), wetSand: hex(0xdcc49a), dune: hex(0xecd3a2), duneGrass: hex(0xc8c98c),
  seabed: hex(0xe6cfa2), seabedDeep: hex(0xb3a284), lakeBed: hex(0x9c9a78), mud: hex(0xb5a07c),
  grassCoast: hex(0xa2ce70), grass: hex(0x8bc25c), grassLush: hex(0x6eaf52), meadowDry: hex(0xc3c26a),
  lawn: hex(0x9acd6a), hedge: hex(0x548a46),
  forest: hex(0x5e9a52), forestDark: hex(0x4c8749), pine: hex(0x4d7c4e), pineDark: hex(0x3f6a46),
  rockyHill: hex(0xb4a791), rock: hex(0x9b978c), rockDark: hex(0x7e7a70), cliff: hex(0xccb08e), cliffDark: hex(0xab9176),
  alpine: hex(0xa6c47f), alpineDry: hex(0xbab987),
  dirt: hex(0xb8936a), cut: hex(0xb69e80), gravel: hex(0xbdb6aa),
  // W01 rivers: tinted bed (reads as water from the air until O01 renders the surface), shingle banks
  riverShallow: hex(0x63b8b4), riverDeep: hex(0x2f86a0), shingle: hex(0xc9bfa8),
};

// Crop palette + weights. User request: only shades of green, yellows, and browns mixed with green (no purple).
export const CROPS: RGB[] = [
  hex(0xd6bd5c), // wheat (yellow)
  hex(0x86bf55), // green crop
  hex(0xe2c94a), // canola (yellow)
  hex(0x6fa64a), // deep green rows
  hex(0x8f7f4f), // ploughed (brown, a little green)
  hex(0x8ec463), // pasture
  hex(0xaaa569), // fallow (khaki green-brown)
  hex(0xa2bd55), // corn
  hex(0xb9b65c), // olive meadow (rare)
];
const CROP_W = [0.22, 0.2, 0.09, 0.08, 0.12, 0.15, 0.07, 0.05, 0.02];
const CROP_CUM: number[] = [];
{
  let s = 0;
  for (const w of CROP_W) CROP_CUM.push((s += w));
}
export const CROP_STRIPED = [false, false, false, true, true, false, false, true, false];

/** Farmland block: fields are a rotated grid per 1.4 km block (shared by colours, fences and hay). */
export interface FieldBlock {
  bi: number;
  bj: number;
  angle: number;
  cos: number;
  sin: number;
  W: number;
  L: number;
  salt: number;
}
export const FIELD_BLOCK = 1408; // multiple of 16 m
export function fieldBlock(seed: number, bi: number, bj: number, out: FieldBlock = { bi: 0, bj: 0, angle: 0, cos: 1, sin: 0, W: 48, L: 96, salt: 0 }): FieldBlock {
  // grid-aligned (0° / 90°) fields with sizes that are multiples of 16 m: crisp edges at every LOD up to 16 m cells
  const turn = hash2(seed, bi, bj, 901) < 0.5;
  out.bi = bi;
  out.bj = bj;
  out.angle = turn ? Math.PI / 2 : 0;
  out.cos = turn ? 0 : 1;
  out.sin = turn ? 1 : 0;
  out.W = 16 * (3 + Math.floor(hash2(seed, bi, bj, 902) * 4)); // 48–96 m
  out.L = 16 * (5 + Math.floor(hash2(seed, bi, bj, 903) * 6)); // 80–160 m
  out.salt = (bi * 7 + bj * 13) | 0;
  return out;
}
/** Crop index of field (fi, fj) in a block. */
export function cropOf(seed: number, B: FieldBlock, fi: number, fj: number): number {
  const r = hash2(seed, fi, fj, 904 + B.salt);
  let crop = 0;
  while (crop < CROP_CUM.length - 1 && r > CROP_CUM[crop]) crop++;
  return crop;
}
export const CROP_PASTURE = 5;
export const CROP_WHEAT = 0;
export const CROP_FALLOW = 6;

let blkKey = NaN;
const BLK: FieldBlock = { bi: 0, bj: 0, angle: 0, cos: 1, sin: 0, W: 50, L: 90, salt: 0 };

/** Field / crop at an absolute point. */
export interface FieldInfo {
  crop: number;
  edge: number; // m to the nearest field border
  hedge: boolean;
  u: number;
  v: number;
  fi: number;
  fj: number;
  block: FieldBlock;
}
const FIELD: FieldInfo = { crop: 0, edge: 0, hedge: false, u: 0, v: 0, fi: 0, fj: 0, block: BLK };

export function fieldAt(ax: number, az: number, seed = CONFIG.game.seed): FieldInfo {
  const bi = Math.floor(ax / FIELD_BLOCK);
  const bj = Math.floor(az / FIELD_BLOCK);
  const key = bi * 100003 + bj + seed * 7;
  if (key !== blkKey) {
    blkKey = key;
    fieldBlock(seed, bi, bj, BLK);
  }
  const u = ax * BLK.cos + az * BLK.sin;
  const v = -ax * BLK.sin + az * BLK.cos;
  const fi = Math.floor(u / BLK.W);
  const fj = Math.floor(v / BLK.L);
  const fu = u / BLK.W - fi;
  const fv = v / BLK.L - fj;
  const eu = Math.min(fu, 1 - fu) * BLK.W;
  const ev = Math.min(fv, 1 - fv) * BLK.L;
  FIELD.crop = cropOf(seed, BLK, fi, fj);
  FIELD.edge = Math.min(eu, ev);
  FIELD.hedge = hash2(seed, fi, fj, 905 + BLK.salt) < 0.55;
  FIELD.u = u;
  FIELD.v = v;
  FIELD.fi = fi;
  FIELD.fj = fj;
  return FIELD;
}

/** Temperature / moisture (0..1-ish) for biome decisions. */
export function climate(ax: number, az: number, h: number, coast: number, seed = CONFIG.game.seed): { moist: number; temp: number } {
  const n = noiseFor(seed);
  CLIM.moist = 0.5 + 0.38 * n.fbm(ax / 6200 + 200.5, az / 6200 - 300.2, 2) + 0.18 * (1 - sstep(200, 2500, coast));
  CLIM.temp = 0.62 + 0.25 * n.n(ax / 9000 - 40.1, az / 9000 + 70.7) - h / 1150 - Math.max(0, -az) / 60000;
  return CLIM;
}
const CLIM = { moist: 0.5, temp: 0.5 };

/** Forest density field in [0,1] (shared by colours + scatter). */
export function forestAt(ax: number, az: number, moist: number, seed = CONFIG.game.seed): number {
  const n = noiseFor(seed);
  const f = n.fbm(ax / 900 + 31.1, az / 900 - 12.9, 3) + (moist - 0.5) * 0.9;
  return sstep(0.02, 0.32, f);
}

/** Farmland mask in [0,1] (regional). */
export function farmMaskAt(ax: number, az: number, seed = CONFIG.game.seed): number {
  const n = noiseFor(seed);
  return sstep(-0.3, 0.05, n.n(ax / 3800 + 77.7, az / 3800 - 11.1));
}

/**
 * B02 · the farm mask of a def with farm weight `w` (FieldOptions.farm): the regional noise shifted by (w − 1), so
 * 1.35 turns ~90 % of the land into fields. w = 1 is exactly `farmMaskAt` (today's land stays byte-identical).
 */
export function farmMaskW(ax: number, az: number, seed: number, w: number): number {
  if (w === 1) return farmMaskAt(ax, az, seed);
  const n = noiseFor(seed);
  return sstep(-0.3, 0.05, n.n(ax / 3800 + 77.7, az / 3800 - 11.1) + (w - 1));
}

/** Today's fields (temperate defs): every B02 option at its neutral value. */
export const TEMPERATE_FIELDS: FieldOptions = { farm: 1, fieldTop: [70, 170], fieldMtn: 1, orchards: 0 };

/** B02 · is field (fi, fj) of block B an orchard (a share `p` of the fields)? Shared by the shade and the scatter. */
export function orchardField(seed: number, B: FieldBlock, fi: number, fj: number, p: number): boolean {
  return p > 0 && hash2(seed, fi, fj, 907 + B.salt) < p;
}
/** B02 · orchard tree lattice inside a field (m): along u every 7 m, rows every 8 m, inset from the field edges. */
export const ORCHARD = { du: 7, dv: 8, inset: 4 } as const;

/**
 * D05 fire data (B02): how well an ABSOLUTE point burns as a field, 0..1: wheat / fallow 1, canola 0.8, corn 0.7, olive
 * meadow 0.6, pasture 0.5, green crops 0.3, ploughed 0. −1 = not a field (no farm mask here: use your own default).
 * `farm` = the farm-mask weight of the biome there (`fieldFuelAt` in gen/fieldFuel.ts looks it up; B02 = 1.35).
 */
export function fieldFuel(ax: number, az: number, seed = CONFIG.game.seed, farm = 1): number {
  if (farmMaskW(ax, az, seed, farm) < 0.5) return -1;
  return CROP_FUEL[fieldAt(ax, az, seed).crop] ?? 0.5;
}
const CROP_FUEL = [1.0, 0.3, 0.8, 0.3, 0, 0.5, 1.0, 0.7, 0.6];

// ─────────────────────────────── height ───────────────────────────────

/**
 * Today's land height (m) before the coast / lake / river / flat-zone shaping: rolling hills along the warped
 * valleys, fine detail, ridged mountains gated by continentalness (+ mesas / plateaus). ~1 µs.
 */
export function temperateHeight(g: GenSample): number {
  const n = g.n;
  const ax = g.ax;
  const az = g.az;
  const wx = g.wx;
  const wz = g.wz;
  const valley = g.valley;
  const relief = g.relief;
  // rolling hills
  let hills = g.hillAmp * (0.5 + 0.5 * n.fbm(wx / 1500, wz / 1500, 5));
  hills *= 0.35 + 0.65 * valley;
  const detail = (0.8 + 2.6 * relief) * n.fbm(ax / 170 + 5.5, az / 170 + 2.2, 3);
  // mountains: ridged multifractal, gated by continentalness and distance from the flat zones
  const mtn = g.mtn;
  let mount = 0;
  if (mtn > 0.001) {
    const r = n.ridged(wx / 3500, wz / 3500, 6);
    mount = 1010 * Math.pow(r, 1.6) * mtn * (0.28 + 0.72 * valley);
    const pm = sstep(0.2, 0.42, n.n(ax / 7200 + 50.5, az / 7200 - 30.1)); // mesas / plateaus
    if (pm > 0) {
      const L = 250 + 160 * n.n(ax / 4000 + 9.9, az / 4000);
      if (mount > L) mount = L + (mount - L) * mix(1, 0.14, pm);
    }
  }
  return 1.0 + 1.2 * relief + hills + detail + mount;
}

/**
 * B02 · today's land reshaped: the mountain mask × `mountains` and the rolling hills × `hills` (g is restored before
 * returning), then heights above `cap` eased toward cap + capSoft (tanh). Farmland: 0.3 / 0.8 / 110 / 70 → rolling
 * country, never above ~180 m.
 */
export function temperateHeightWith(g: GenSample, mountains: number, hills: number, cap = 0, capSoft = 1): number {
  const m = g.mtn;
  const a = g.hillAmp;
  g.mtn = m * mountains;
  g.hillAmp = a * hills;
  let h = temperateHeight(g);
  g.mtn = m;
  g.hillAmp = a;
  if (cap > 0 && h > cap) h = cap + capSoft * Math.tanh((h - cap) / capSoft);
  return h;
}

// ─────────────────────────────── shade ───────────────────────────────

let cr = 0;
let cg = 0;
let cb = 0;
function set(c: RGB): void {
  cr = c[0];
  cg = c[1];
  cb = c[2];
}
function blend(c: RGB, t: number): void {
  if (t <= 0) return;
  if (t >= 1) {
    cr = c[0];
    cg = c[1];
    cb = c[2];
    return;
  }
  cr += (c[0] - cr) * t;
  cg += (c[1] - cg) * t;
  cb += (c[2] - cb) * t;
}

/**
 * Today's land colours (sRGB 0..255) + cover + surface: meadows by moisture, suburb lawns, the crop patchwork with
 * hedges and striped rows, forests (pine where cold), dry rocky hills, alpine meadows, rock on steep slopes / high
 * peaks / sea cliffs. Beaches, dunes, rivers, lakes and road corridors are the shared branches in biome.ts.
 */
export function temperateShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  temperateShadeWith(g, s, out, TEMPERATE_FIELDS);
}

/** B02 · `temperateShade` with a def's own fields (farm weight, field top, mountain factor, orchards). */
const ORCHARD_GRASS: RGB = hex(0x7fae55);
/**
 * B02 · what the last `temperateShadeWith` call found under the vertex (read it right after the call: a def's shade
 * wrapper picks a ground style from it, e.g. the farmland's wind-waved wheat). farm = field weight, crop = CROPS index.
 */
export const LAST_FIELD = { farm: 0, crop: 0, hedge: false, orchard: false };
export function temperateShadeWith(g: GenSample, s: ShadeIn, out: ShadeOut, o: FieldOptions): void {
  const n = g.n;
  const ax = g.ax;
  const az = g.az;
  const h = s.h;
  const c = g.c;
  const ny = s.ny;
  const cell = s.cell;
  const jit = s.jit;
  const seed = g.seed;
  let biome: number = BIOME.meadow;
  let surf: number = SURF.grass;
  const cl = climate(ax, az, h, c, seed);
  const moist = cl.moist;
  const temp = cl.temp;

  // ── base grass ──
  set(PAL.meadowDry);
  blend(PAL.grass, sstep(0.2, 0.55, moist));
  blend(PAL.grassLush, sstep(0.55, 0.85, moist) * 0.8);
  blend(PAL.grassCoast, (1 - sstep(150, 900, c)) * 0.55);
  // large-scale tonal patches
  const tone = n.n(ax / 320 + 9.1, az / 320 - 3.3) + 0.5 * n.n(ax / 95 - 4.4, az / 95 + 6.6);
  cr *= 1 + tone * 0.06;
  cg *= 1 + tone * 0.075;
  cb *= 1 - tone * 0.03;

  // ── suburbs (lawns) / farmland patchwork ──
  const sub = (1 - sstep(450, 1700, g.city)) * sstep(0.95, 0.99, ny);
  const farm = farmMaskW(ax, az, seed, o.farm) * sstep(0.955, 0.985, ny) * (1 - sstep(o.fieldTop[0], o.fieldTop[1], h)) * sstep(110, 260, c) * (1 - g.mtn * o.fieldMtn) * (1 - sub);
  if (sub > 0.05) {
    blend(PAL.lawn, sub * 0.8);
    if (sub > 0.5) biome = BIOME.suburbs;
  }
  LAST_FIELD.farm = farm;
  LAST_FIELD.hedge = false;
  LAST_FIELD.orchard = false;
  if (farm > 0.02) {
    const f = fieldAt(ax, az, seed);
    LAST_FIELD.crop = f.crop;
    let crop = CROPS[f.crop];
    let cropSurf: number = f.crop === 4 ? SURF.dirt : SURF.grass;
    const orchard = o.orchards > 0 && orchardField(seed, f.block, f.fi, f.fj, o.orchards);
    if (orchard) {
      crop = ORCHARD_GRASS;
      cropSurf = SURF.grass;
    }
    const hedge = f.hedge && cell <= 4 && f.edge < cell * 0.55 + 0.2;
    if (hedge) {
      crop = PAL.hedge;
      cropSurf = SURF.grass;
    }
    LAST_FIELD.hedge = hedge;
    LAST_FIELD.orchard = orchard;
    blend(crop, farm);
    if (orchard && !hedge && cell <= 4 && farm > 0.5) {
      // darker mown strips under the tree rows
      const rv = (f.v - f.fj * f.block.L - ORCHARD.inset) / ORCHARD.dv;
      if (Math.abs(rv - Math.round(rv)) < 0.2) {
        cr *= 0.9;
        cg *= 0.9;
        cb *= 0.9;
      }
    } else if (!hedge && cell <= 4 && CROP_STRIPED[f.crop] && farm > 0.5) {
      const row = (f.u / 3.2) - Math.floor(f.u / 3.2);
      if (row < 0.5) {
        cr *= 0.93;
        cg *= 0.93;
        cb *= 0.93;
      }
    }
    if (farm > 0.5) {
      biome = BIOME.farmland;
      surf = cropSurf;
    }
  }

  // ── forests ──
  const fw = forestAt(ax, az, moist, seed) * sstep(0.7, 0.86, ny) * (1 - farm * 0.95) * (1 - sub * 0.75) * (1 - sstep(640, 760, h)) * sstep(30, 160, c);
  if (fw > 0.02) {
    const pineT = sstep(0.44, 0.24, temp);
    let fr = mix(PAL.forest[0], PAL.pine[0], pineT);
    let fg = mix(PAL.forest[1], PAL.pine[1], pineT);
    let fb = mix(PAL.forest[2], PAL.pine[2], pineT);
    const dk = sstep(0.4, 0.9, fw) * 0.6;
    fr = mix(fr, mix(PAL.forestDark[0], PAL.pineDark[0], pineT), dk);
    fg = mix(fg, mix(PAL.forestDark[1], PAL.pineDark[1], pineT), dk);
    fb = mix(fb, mix(PAL.forestDark[2], PAL.pineDark[2], pineT), dk);
    const t = fw * 0.9;
    cr += (fr - cr) * t;
    cg += (fg - cg) * t;
    cb += (fb - cb) * t;
    if (fw > 0.45) biome = pineT > 0.5 ? BIOME.pine : BIOME.forest;
  }

  // ── dry rocky hills ──
  const dry = sstep(0.4, 0.24, moist) * sstep(70, 210, h) * (1 - farm);
  if (dry > 0.02) {
    blend(PAL.rockyHill, dry * 0.75);
    if (dry > 0.55 && biome === BIOME.meadow) biome = BIOME.rockyHills;
  }

  // ── alpine meadows ──
  const alp = sstep(470, 640, h + (jit - 0.5) * 40);
  if (alp > 0.02) {
    blend(PAL.alpine, alp * 0.85);
    blend(PAL.alpineDry, alp * sstep(0.45, 0.2, moist) * 0.6);
    if (alp > 0.5) biome = BIOME.alpine;
  }

  // ── rock: steep slopes, high peaks, sea cliffs ──
  const steep = sstep(0.82, 0.62, ny);
  const high = sstep(760, 900, h + (jit - 0.5) * 60) * sstep(0.95, 0.8, ny);
  const rockW = Math.max(steep, high);
  if (rockW > 0.02) {
    const coastal = (1 - sstep(60, 260, c)) * Math.max(g.cliff, 0.4);
    const rk = sstep(0.3, 0.75, n.n(ax / 90 + 4.4, az / 90 - 2.2) * 0.5 + 0.5 + (jit - 0.5) * 0.3);
    const rr = mix(mix(PAL.rock[0], PAL.rockDark[0], rk), mix(PAL.cliff[0], PAL.cliffDark[0], rk), coastal);
    const rg = mix(mix(PAL.rock[1], PAL.rockDark[1], rk), mix(PAL.cliff[1], PAL.cliffDark[1], rk), coastal);
    const rb = mix(mix(PAL.rock[2], PAL.rockDark[2], rk), mix(PAL.cliff[2], PAL.cliffDark[2], rk), coastal);
    cr += (rr - cr) * rockW;
    cg += (rg - cg) * rockW;
    cb += (rb - cb) * rockW;
    if (rockW > 0.5) {
      biome = coastal > 0.5 ? BIOME.cliffs : BIOME.rock;
      surf = SURF.rock;
    }
  }
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = biome;
  out.surf = surf;
}

// ─────────────────────────────── scatter ───────────────────────────────

/**
 * Marker: the def scatters today's temperate set with the legacy generator (gen/scatter.ts `buildScatter`: the tree
 * → palm → bush → rock cascade on the fine grid, farmsteads, suburb houses, cabins, turbines, power lines, fences).
 * Compared by identity; never mutate it.
 */
export const TEMPERATE_SCATTER: ScatterRule[] = [];
