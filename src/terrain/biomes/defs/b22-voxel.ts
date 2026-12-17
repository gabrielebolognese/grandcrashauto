import { BIOME, SURF } from '../../gen/codes';
import type { Noise2 } from '../../gen/noise';
import { PTOWER, VOX_COL, nearTower, stairHeight, terraces, towerSite } from '../../gen/voxel';
import { registerGiantModel, type GiantPart } from '../../giants/models';
import { defineBiome } from '../define';
import type { GenSample, ModelPart, ShadeIn, ShadeOut } from '../types';

/**
 * B22 · Voxel lands · ring 4 (absurd), home bearing 90° (east). The world snaps to a 4 m grid: terraced block hills
 * 100–500 m (12 m terraces, 4 m steps: gen/voxel.ts + the T4 hook in gen/height.ts quantise every point to its
 * column), pixel-step cliffs, flat blue cube lakes (levels on 4 m multiples), snow-capped tops above 380 m, the Stair
 * Mountains (perfect 700 m step pyramids, 30 tiers), flat pads under the Pixel Towers (cube castles, built by the live
 * module src/features/biome-voxel). Near tiles are meshed as blocks (gen/voxelTile.ts), the ground shader's `voxel`
 * style draws the block seams and bevels. Scatter: block trees 6–20 m, tall block trees, cube bushes, cube flowers,
 * stone blocks (everything POPS into cubes); cluster: the cube village. W04 giants: floating cube islands 300 m up and
 * 150 m cube trees. Pastel palette, no textures.
 */

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];

/** Pastel pixels (sRGB). */
export const VOXEL_PAL = {
  grassTop: 0x7ed46a,
  grassSide: 0x5fb04a,
  meadowTop: 0xa8e07a,
  soil: 0xc89a6a,
  stone: 0x9aa0aa,
  stoneDark: 0x7a808a,
  sand: 0xf4e0a0,
  snow: 0xf4f8ff,
  water: 0x4ac0e8,
  waterMid: 0x2a90c8,
  waterDeep: 0x1a60a0,
  leaf: 0x4fb85a,
  leafLight: 0x8ad06a,
  trunk: 0xa0703a,
  flowerPink: 0xff6a8a,
  flowerYellow: 0xffd84a,
  road: 0x8a94a8,
};
const P = VOXEL_PAL;
const GRASS = hex(P.grassTop);
const MEADOW = hex(P.meadowTop);
const MINTY = hex(0x8ee0a0);
const SOIL = hex(P.soil);
const STONE = hex(P.stone);
const STONE_D = hex(P.stoneDark);
const SAND = hex(P.sand);
const LAKEBED = hex(0x8ad0d8);

// ─────────────────────────────── land ───────────────────────────────

/** Smooth block-hill land (before terracing) from coordinates only, so a pad can sample its centre. */
function land(n: Noise2, ax: number, az: number): number {
  const wx = ax + 420 * n.fbm(ax / 3100 + 7.7, az / 3100 - 3.3, 2);
  const wz = az + 420 * n.fbm(ax / 3100 - 1.9, az / 3100 + 5.4, 2);
  const base = 120 + 45 * n.fbm(wx / 6200 + 3.3, wz / 6200 - 7.1, 2);
  const sw = 0.5 + 0.5 * n.fbm(wx / 1800 + 1.9, wz / 1800 + 4.4, 4);
  const valley = 0.35 + 0.65 * Math.min(1, Math.abs(n.n(wx / 5200 - 4.4, wz / 5200 + 8.1)) * 2.6);
  const hs = sw < 0.3 ? 0 : sw > 0.95 ? 1 : (sw - 0.3) / 0.65;
  const hills = 300 * Math.pow(hs * hs * (3 - 2 * hs), 1.4) * valley;
  const r = n.ridged(wx / 2600 + 5.1, wz / 2600 - 2.2, 4);
  const pm = n.n(ax / 9000 - 2.7, az / 9000 + 1.3);
  const peaks = pm > -0.1 ? 190 * Math.max(0, (r - 0.45) / 0.55) ** 2 * Math.min(1, (pm + 0.1) / 0.5) : 0;
  const detail = 9 * n.fbm(ax / 230 + 5.5, az / 230 + 2.2, 2);
  return base + hills + peaks + detail;
}

function voxelHeight(g: GenSample): number {
  const n = g.n;
  let h = terraces(land(n, g.ax, g.az), 12, 1.0);
  h = 2 + (h - 2) * g.relief;
  // a flat pad under a Pixel Tower (its centre's terrace height)
  if (nearTower(g.seed, g.ax, g.az)) {
    const t = towerSite(g.seed, Math.floor(g.ax / PTOWER.cell), Math.floor(g.az / PTOWER.cell));
    if (t) {
      const r = t.w * VOX_COL + PTOWER.clear;
      const d = Math.max(Math.abs(g.ax - t.x), Math.abs(g.az - t.z));
      const pad = 2 + (terraces(land(n, t.x, t.z), 12, 1.0) - 2) * g.relief;
      const k = d < r - 24 ? 1 : 1 - (d - (r - 24)) / 24;
      h += (pad - h) * k;
    }
  }
  // Stair Mountains: perfect step pyramids
  const st = stairHeight(g.seed, g.ax, g.az);
  if (st > h) h = st;
  return h;
}

// ─────────────────────────────── ground ───────────────────────────────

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
  const k = t > 1 ? 1 : t;
  cr += (c[0] - cr) * k;
  cg += (c[1] - cg) * k;
  cb += (c[2] - cb) * k;
}
const sst = (a: number, b: number, v: number) => {
  const t = v <= a ? 0 : v >= b ? 1 : (v - a) / (b - a);
  return t * t * (3 - 2 * t);
};

/**
 * Block tops: grass with broad meadow / mint patches (one colour per column, the mesher samples column centres),
 * sand round the lakes, stone tops high up (the shader's snow line paints the caps). Block sides (ny < 0.5, the mesher
 * asks with 0.25): soil, stone above ~240 m, dark stone on the high cliffs and the Stair Mountains.
 */
function voxelShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const h = s.h;
  let surf: number = SURF.grass;
  const pat = n.n(g.ax / 900 + 3.1, g.az / 900 - 0.7);
  const stoneH = 250 + 40 * n.n(g.ax / 700 - 5.5, g.az / 700 + 2.2);
  const stair = stairHeight(g.seed, g.ax, g.az) > -1e8;
  if (s.ny < 0.5) {
    set(SOIL);
    blend(STONE, sst(stoneH - 30, stoneH + 10, h));
    blend(STONE_D, sst(stoneH + 120, stoneH + 200, h));
    if (stair) set(h > 400 ? STONE_D : STONE);
    surf = h > stoneH ? SURF.rock : SURF.dirt;
  } else {
    set(GRASS);
    blend(MEADOW, sst(0.1, 0.4, pat) * 0.9);
    blend(MINTY, sst(0.35, 0.6, n.n(g.ax / 2300 - 6.1, g.az / 2300 + 2.9)) * 0.6);
    if (h > stoneH + 60) {
      blend(STONE, sst(stoneH + 60, stoneH + 110, h) * 0.85);
      surf = SURF.rock;
    }
    if (stair) {
      set((Math.round((h - 100) / 20) & 1) === 0 ? STONE : hex(0xb4bac4));
      surf = SURF.rock;
    }
    // sand round the lakes, the lake beds pale aqua
    if (s.lake === s.lake) {
      const above = h - s.lake;
      if (above < 0) {
        set(LAKEBED);
        surf = SURF.sand;
      } else if (above < 5) {
        set(SAND);
        surf = SURF.sand;
      }
    }
  }
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = BIOME.voxel;
  out.surf = surf;
}

// ─────────────────────────────── scatter masks ───────────────────────────────

const clear = (g: GenSample) => (nearTower(g.seed, g.ax, g.az) || stairHeight(g.seed, g.ax, g.az) > -1e8 ? 0 : 1);
const grove = (g: GenSample) => sst(-0.12, 0.38, g.n.n(g.ax / 650 + 2.4, g.az / 650 - 8.1)) * clear(g);
const meadow = (g: GenSample) => (0.3 + 0.7 * sst(-0.1, 0.4, g.n.n(g.ax / 900 + 3.1, g.az / 900 - 0.7))) * clear(g);
const open = (g: GenSample) => (0.25 + 0.75 * sst(0.1, -0.3, g.n.n(g.ax / 650 + 2.4, g.az / 650 - 8.1))) * clear(g);
const village = (g: GenSample) => sst(0.3, 0.55, g.n.n(g.ax / 1700 + 5.5, g.az / 1700 + 9.9)) * clear(g);

// ─────────────────────────────── models (4 m-ish blocks, base at y = 0) ───────────────────────────────

const box = (w: number, h: number, d: number, x: number, y: number, z: number, color: number, minor = false): ModelPart => ({
  prim: 'box',
  size: [w, h, d],
  at: [x, y, z],
  color,
  minor,
});
// block tree ~10 m at scale 1: trunk column + a cubic crown + a smaller offset blob
const tree: ModelPart[] = [
  box(1.2, 6, 1.2, 0, 3, 0, P.trunk),
  box(5, 4, 5, 0, 7.6, 0, P.leaf),
  box(3, 2.6, 3, 1.1, 10.4, -0.7, P.leafLight, true),
];
// tall block tree ~15 m: three stacked crowns
const tallTree: ModelPart[] = [
  box(1.4, 9, 1.4, 0, 4.5, 0, P.trunk),
  box(5.6, 3.4, 5.6, 0, 8.4, 0, P.leaf),
  box(4.2, 3, 4.2, -0.4, 11.4, 0.5, P.leafLight),
  box(2.6, 2.4, 2.6, 0.3, 14, -0.2, P.leaf, true),
];
const bush: ModelPart[] = [box(2.2, 1.6, 2.2, 0, 0.8, 0, P.leaf), box(1.2, 1, 1.2, 0.5, 1.9, 0.3, P.leafLight, true)];
const flower = (head: number): ModelPart[] => [box(0.16, 0.7, 0.16, 0, 0.35, 0, 0x4fa04a), box(0.5, 0.5, 0.5, 0, 0.95, 0, head)];
const stone: ModelPart[] = [box(2.4, 1.8, 2.2, 0, 0.9, 0, P.stone), box(1.2, 1, 1.2, 0.6, 2.3, -0.3, P.stoneDark, true)];
const house: ModelPart[] = [
  box(8, 6, 8, 0, 3, 0, 0xfff4e0),
  box(9, 1, 9, 0, 6.5, 0, 0xff7a6b),
  box(1.6, 2.8, 0.3, 0, 1.4, 4.05, 0x8a5a3a),
  box(1.4, 1.4, 0.3, -2.3, 3.8, 4.05, 0x8fd0ec),
  box(1.4, 1.4, 0.3, 2.3, 3.8, 4.05, 0x8fd0ec),
  box(2, 2.2, 2, 2.4, 8.1, -2.4, 0xd9d2c5, true),
];
const tower: ModelPart[] = [
  box(6, 12, 6, 0, 6, 0, 0xb8a6e8),
  box(7, 1, 7, 0, 12.5, 0, 0xffe39a),
  box(1.4, 1.4, 0.3, 0, 9, 3.05, 0x8fd0ec),
  box(1.6, 2.8, 0.3, 0, 1.4, 3.05, 0x8a5a3a),
];
const well: ModelPart[] = [box(4, 1.2, 4, 0, 0.6, 0, P.stone), box(3, 0.3, 3, 0, 1.1, 0, P.water), box(0.4, 3, 0.4, 1.7, 1.5, 1.7, P.trunk, true)];
const post: ModelPart[] = [box(0.8, 2.4, 0.8, 0, 1.2, 0, 0xfff4e0), box(1, 0.8, 1, 0, 2.8, 0, 0xffe39a)];

// ─────────────────────────────── W04 giants ───────────────────────────────

const gbox = (c: [number, number, number], s: [number, number, number], color: number, glow?: number, minor?: boolean): GiantPart => ({ k: 'box', c, s, color, glow, minor });
/** A floating cube island (base = the tip of its stepped underside, ~110 m tall at scale 1): W04 floats it 260–340 m up. */
registerGiantModel('voxelIsle', {
  height: 112,
  radius: 60,
  material: 'stone',
  surface: 'rock',
  glowAt: [0, 100, 0],
  glowColor: 0xffe39a,
  glowSize: 26,
  parts: [
    gbox([0, 8, 0], [16, 16, 16], P.stoneDark),
    gbox([-4, 24, 4], [36, 16, 36], P.stoneDark),
    gbox([4, 40, 0], [60, 16, 56], P.stone),
    gbox([0, 56, 0], [88, 16, 84], 0xb08458),
    gbox([0, 70, 0], [112, 12, 108], P.soil),
    gbox([0, 80, 0], [120, 8, 116], P.grassTop),
    gbox([22, 90, 12], [4, 12, 4], P.trunk),
    gbox([22, 100, 12], [16, 10, 16], P.leaf),
    gbox([-30, 92, -20], [4, 16, 4], P.trunk),
    gbox([-30, 104, -20], [14, 12, 14], P.leafLight),
    gbox([-6, 88, 30], [14, 8, 12], 0xfff4e0, 0.5),
    gbox([-6, 92.5, 30], [15, 1, 13], 0xff7a6b),
    gbox([62, 44, -8], [6, 72, 10], P.water, 0.15, true),
  ],
});
/** A 150 m cube tree (trunk columns, stepped crown blocks). */
registerGiantModel('voxelTree', {
  height: 152,
  radius: 14,
  material: 'wood',
  surface: 'foliage',
  glowAt: [0, 120, 0],
  glowColor: 0xb8f0a0,
  glowSize: 30,
  parts: [
    gbox([0, 40, 0], [16, 80, 16], P.trunk),
    gbox([10, 70, 0], [24, 8, 8], P.trunk),
    gbox([-8, 84, 6], [8, 8, 20], P.trunk),
    gbox([0, 100, 0], [64, 28, 64], P.leaf),
    gbox([14, 124, -6], [44, 20, 44], P.leafLight),
    gbox([-12, 140, 8], [28, 16, 28], P.leaf),
    gbox([30, 82, 8], [24, 16, 24], P.leafLight, undefined, true),
  ],
});

// ─────────────────────────────── the def ───────────────────────────────

export default defineBiome({
  id: 'B22',
  key: 'voxel',
  name: 'Voxel lands',
  icon: '🟩',
  ring: 4,
  homeBearingDeg: 90,
  weight: 1,
  relief: { min: 0, max: 600 },
  farColor: 0x86c47a,
  palette: {
    sand: P.sand,
    wetSand: 0xe8cc88,
    rock: P.stone,
    grassTop: P.grassTop,
    grassSide: P.grassSide,
    meadowTop: P.meadowTop,
    soil: P.soil,
    stone: P.stone,
    stoneDark: P.stoneDark,
    snow: P.snow,
    leaf: P.leaf,
    leafLight: P.leafLight,
    trunk: P.trunk,
    flowerPink: P.flowerPink,
    flowerYellow: P.flowerYellow,
  },
  height: voxelHeight,
  shade: voxelShade,
  groundStyle: 'voxel',
  snowLine: 380, // cube snow caps
  shore: 'beach',
  seas: 0.5,
  lakes: 1.6,
  rivers: 0, // rivers would cut smooth channels through the blocks: flat cube lakes only
  water: { shallow: P.water, mid: P.waterMid, deep: P.waterDeep, foam: 0xffffff, waves: 0.35 },
  models: {
    tree: { mat: 'foliage', lods: 3, height: 11.7, breaks: 'pop', collider: 'trunk', parts: tree },
    tallTree: { mat: 'foliage', lods: 3, height: 15.2, breaks: 'pop', collider: 'trunk', parts: tallTree },
    bush: { mat: 'foliage', height: 2.4, breaks: 'pop', collider: 'none', parts: bush },
    flowerPink: { mat: 'foliage', height: 1.2, breaks: 'pop', collider: 'none', lowRadius: 0, parts: flower(P.flowerPink) },
    flowerYellow: { mat: 'foliage', height: 1.2, breaks: 'pop', collider: 'none', lowRadius: 0, parts: flower(P.flowerYellow) },
    stone: { mat: 'rock', height: 2.8, breaks: 'pop', collider: 'box', tough: 2, parts: stone },
    house: { mat: 'solid', height: 9.2, breaks: 'pop', collider: 'box', tough: 3, parts: house },
    tower: { mat: 'solid', height: 13, breaks: 'pop', collider: 'box', tough: 3, parts: tower },
    well: { mat: 'solid', height: 3, breaks: 'pop', collider: 'box', parts: well },
    post: { mat: 'solid', height: 3.2, breaks: 'pop', collider: 'trunk', parts: post },
  },
  scatter: [
    // 0 · block trees 6–20 m in groves (pop into leaf / wood cubes)
    { model: 'tree', density: 3.2, mask: grove, scale: [0.55, 1.7], tints: [0xffffff, 0xe8ffe0, 0xf0ffd0, 0xe0f4ff], radius: 950, breaks: 'pop', collider: 'trunk', shadow: true, slope: [0.9, 1.01] },
    // 1 · tall block trees
    { model: 'tallTree', density: 0.9, mask: grove, scale: [0.8, 1.35], tints: [0xffffff, 0xf0ffe0, 0xfff0d8], radius: 1100, breaks: 'pop', collider: 'trunk', shadow: true, slope: [0.9, 1.01] },
    // 2 · cube bushes
    { model: 'bush', density: 5, mask: open, scale: [0.7, 1.6], tints: [0xffffff, 0xe0ffd8, 0xf8ffe0], radius: 420, breaks: 'pop', slope: [0.9, 1.01] },
    // 3 · cube flowers (1 m), pink and yellow
    { model: 'flowerPink', density: 22, mask: meadow, scale: [0.8, 1.3], radius: 170, breaks: 'pop', slope: [0.92, 1.01], clear: 4 },
    { model: 'flowerYellow', density: 22, mask: meadow, scale: [0.8, 1.3], radius: 170, breaks: 'pop', slope: [0.92, 1.01], clear: 4 },
    // 5 · stone blocks
    { model: 'stone', density: 0.9, mask: open, scale: [0.6, 2.2], tints: [0xffffff, 0xe8ecf4, 0xf4f0e8], radius: 650, breaks: 'pop', collider: 'box', slope: [0.85, 1.01] },
    // 6 · lone block houses in the village belts
    { model: 'house', grid: 'coarse', density: 0.25, mask: village, scale: [0.9, 1.25], tints: [0xffffff, 0xffe0d8, 0xe0fff0, 0xe8e0ff, 0xfff0c0], radius: 1200, breaks: 'pop', collider: 'box', shadow: true, slope: [0.93, 1.01] },
  ],
  clusters: [
    // the cube village: block houses with flat roofs round a well, a lilac tower, posts
    {
      id: 'cubeVillage',
      chance: 0.03,
      footprint: 34,
      flatTol: 4.5,
      accept: (g) => clear(g) > 0,
      parts: [
        { model: 'well', at: [0, 0] },
        { model: 'house', at: [-14, -6], yaw: 1.5708 },
        { model: 'house', at: [14, -4], yaw: -1.5708, scale: 1.1 },
        { model: 'house', at: [-10, 14], yaw: 3.1416, scale: 0.9 },
        { model: 'house', at: [12, 16], yaw: 3.1416 },
        { model: 'tower', at: [0, -20] },
        { model: 'tree', at: [-22, 6], scale: 1.2 },
        { model: 'tree', at: [24, 4], scale: 0.9 },
        { model: 'post', at: [-4, 26] },
        { model: 'post', at: [4, 26] },
      ],
    },
  ],
  giants: [
    { model: 'voxelIsle', cell: 4200, chance: 0.45, scale: [0.7, 1.3], float: [260, 340], collider: 'segments', breaks: 'shatter', hp: 120000, glow: 0xffe39a, glowShare: 0.7, late: true },
    { model: 'voxelTree', cell: 3000, chance: 0.35, scale: [0.8, 1.15], collider: 'segments', breaks: 'shatter', hp: 90000, slope: 0.6, late: true },
  ],
  structures: [{ id: 'voxel.tower' }, { id: 'voxel.village' }, { id: 'voxel.stair' }],
  // W05 picks its block towers; the Pixel Tower / Stair Mountain / cube rain are the live module's
  landmarks: [{ type: 'voxelTower', weight: 3 }, { type: 'stele', weight: 1 }],
  // R02 (T5): smooth grey-blue slab roads with white dashed pixels and cube posts
  road: { id: 'voxel', surface: P.road, dash: 0xffffff, dashStyle: 'pixels', posts: 'cube', postColor: 0xfff4e0 },
  townStyle: 'voxel',
  // W07: crisp pixel sky
  sky: {
    zenith: 0x4a9aff,
    skyMid: 0x7ab8ff,
    horizon: 0xc8ecff,
    haze: 0xd8f0ff,
    sun: 0xfff6d8,
    cloudLit: 0xffffff,
    cloudShade: 0xc8dcf0,
    fogFarMul: 1.3,
    tintStrength: 0.85,
    nightDim: 0.5,
    starSquare: 1,
    // the pixel sky (T4 hooks in src/world/env): square sun and moon, 8 flat colour bands (striped sunsets), cube
    // clouds while it dominates, stepped lightning bolts (E03)
    pixelSky: 1,
  },
  fog: { color: 0xd8f0ff, distanceMul: 1.3 },
  particles: { kind: 'pollen', density: 0.15, color: 0xfff4a0 },
  weather: { clear: 45, fewClouds: 30, cloudy: 10, overcast: 2, lightRain: 8, snow: 3, storm: 2 },
  ambience: { bed: ['softWind'], birds: 0.4, insects: 0.1, night: 'crickets', wind: 0.3, music: 'pixel-meadow' },
  explosionStyle: 'voxel',
  surface: { grip: 1 },
  live: 'biome-voxel',
});
