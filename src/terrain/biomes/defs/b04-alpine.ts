import { GIANT_RULES } from '../../giants/models';
import { alpineClear, alpineResortDist } from '../../gen/alpineSites';
import { BIOME, SURF } from '../../gen/codes';
import { mix, sstep } from '../../gen/noise';
import { megaMountains, rgb } from '../../gen/relief';
import { temperateShade } from '../../gen/temperate';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type ShadeIn, type ShadeOut } from '../types';

/**
 * B04 · Alpine peaks · ring 1 (dramatic). W06 relief: a 600 m plateau with `megaMountains(g, 5000, 14000)` ranges
 * (2–5 km, rare 6 km needles), U-shaped valleys from the W01 valley mask (floors 600–1,400 m, rivers cut gorges in
 * them), the snow line at 2,200 m, glacier ice in the hollows above 3 km, scree and rock above the tree line.
 * B04: dark pines and golden-green larches in the shade's forest patches below the tree line (~2 km), dwarf pines at
 * the tree line, boulders on the scree, rock outcrops on the steep faces, mountain huts on the high meadows, piste
 * markers and snow fences around the ski resorts. The resorts (chalets, hotels, the car ski jump, the cable car) come
 * from `gen/alpineSites.ts` (the masks keep their footprints clear) and are built by src/features/biome-alpine, which
 * also owns the avalanche zones (E05) and the dam shortcuts (S08 builds the dams on the glacial lakes).
 */

const ICE = GROUND_STYLES.indexOf('ice');
const C = {
  meadow: rgb(0x8fb86a),
  meadowDry: rgb(0xa9b47a),
  pine: rgb(0x3d5e44),
  larch: rgb(0xa8b04a),
  scree: rgb(0xa7a196),
  rock: rgb(0x8e8a86),
  rockDark: rgb(0x5f5c5a),
  glacier: rgb(0xbfe6f0),
};

/** Alpine land: plateau + mega ranges, valleys from the W01 valley mask, faded near seas / the flat zones. */
export function alpineHeight(g: GenSample): number {
  const n = g.n;
  const base = 600 + 170 * n.fbm(g.wx / 4200 + 1.7, g.wz / 4200 - 6.1, 3) + 18 * n.fbm(g.ax / 230 + 4.4, g.az / 230 - 9.2, 2);
  const m = megaMountains(g, 5000, 14000);
  // glacial U-valleys along the long-valley noise (floors 600–1,400 m: the valley never fully flattens a massif)
  const v = g.valley;
  const vf = 0.14 + 0.86 * v * v * (3 - 2 * v);
  // the ranges fade toward seas (a 5 km wall at the shore reads wrong) and the city / airport (a forced alpine world)
  const fade = sstep(150, 2600, g.c) * sstep(1500, 9000, g.flat);
  const plate = sstep(0, 1200, g.c) * sstep(300, 3000, g.flat);
  return 1 + (base - 1) * plate + m * vf * fade;
}

/** Montane meadows and pines below the tree line (~2 km), scree and rock above, glacier ice above 3 km. */
export function alpineShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  temperateShade(g, s, out);
  const h = s.h;
  if (h < 650) return;
  const n = g.n;
  const ny = s.ny;
  const jit = s.jit;
  const tl = 2000 + 140 * n.n(g.ax / 700 + 2.2, g.az / 700 - 5.5) + (jit - 0.5) * 70;
  // montane base: meadow / larch / pine patches by noise and moisture-ish tone
  const pf = n.fbm(g.ax / 900 + 3.3, g.az / 900 - 1.1, 2);
  const forest = sstep(-0.05, 0.3, pf) * (1 - sstep(tl - 260, tl, h)) * sstep(0.7, 0.86, ny);
  const larch = sstep(tl - 500, tl - 150, h) * forest;
  let r = mix(C.meadow[0], C.meadowDry[0], sstep(0.3, -0.3, pf));
  let gg = mix(C.meadow[1], C.meadowDry[1], sstep(0.3, -0.3, pf));
  let b = mix(C.meadow[2], C.meadowDry[2], sstep(0.3, -0.3, pf));
  r = mix(r, mix(C.pine[0], C.larch[0], larch / Math.max(1e-3, forest)), forest * 0.9);
  gg = mix(gg, mix(C.pine[1], C.larch[1], larch / Math.max(1e-3, forest)), forest * 0.9);
  b = mix(b, mix(C.pine[2], C.larch[2], larch / Math.max(1e-3, forest)), forest * 0.9);
  // above the tree line: alpine turf → scree
  const sc = sstep(tl, tl + 600, h) * 0.85;
  r = mix(r, C.scree[0], sc);
  gg = mix(gg, C.scree[1], sc);
  b = mix(b, C.scree[2], sc);
  // rock: steep faces everywhere, everything high (snow is the shader's: above 2.2 km on gentle slopes)
  const rk = sstep(0.25, 0.75, n.n(g.ax / 110 + 4.4, g.az / 110 - 2.2) * 0.5 + 0.5 + (jit - 0.5) * 0.3);
  const rockW = Math.max(1 - sstep(0.58, 0.8, ny), sstep(3200, 3900, h) * (1 - sstep(0.86, 0.96, ny)));
  r = mix(r, mix(C.rock[0], C.rockDark[0], rk), rockW);
  gg = mix(gg, mix(C.rock[1], C.rockDark[1], rk), rockW);
  b = mix(b, mix(C.rock[2], C.rockDark[2], rk), rockW);
  // glaciers: gentle hollows above ~3 km (blue ice where the snow thins on the steeper parts)
  const gl = sstep(2900, 3250, h + (jit - 0.5) * 120) * sstep(0.74, 0.86, ny) * sstep(-0.2, 0.25, n.n(g.ax / 1400 - 7.7, g.az / 1400 + 3.1));
  r = mix(r, C.glacier[0], gl);
  gg = mix(gg, C.glacier[1], gl);
  b = mix(b, C.glacier[2], gl);
  // blend over today's colours from the foothills up
  const w = sstep(650, 1000, h);
  out.r = mix(out.r, r, w);
  out.g = mix(out.g, gg, w);
  out.b = mix(out.b, b, w);
  if (w > 0.5) {
    if (gl > 0.5) {
      out.cover = BIOME.ice;
      out.surf = SURF.snow;
      out.style = ICE;
    } else if (rockW > 0.5) {
      out.cover = BIOME.rock;
      out.surf = SURF.rock;
    } else if (sc > 0.45) {
      out.cover = BIOME.rockyHills;
      out.surf = SURF.gravel;
    } else if (forest > 0.5) {
      out.cover = BIOME.pine;
      out.surf = SURF.grass;
    } else {
      out.cover = BIOME.alpine;
      out.surf = SURF.grass;
    }
  }
}

// ─────────────────────────────── scatter masks (pure) ───────────────────────────────

/** Tree line (m): ~2 km, wandering ±140 m (the same field as the shade). */
const treeLine = (g: GenSample): number => 2000 + 140 * g.n.n(g.ax / 700 + 2.2, g.az / 700 - 5.5);
/** 0..1 forest: the shade's pine patches (fbm at 900 m) below the tree line on slopes the trees can hold. */
function forestAmt(g: GenSample, h: number, ny: number, tl: number): number {
  const pf = g.n.fbm(g.ax / 900 + 3.3, g.az / 900 - 1.1, 2);
  return sstep(-0.05, 0.3, pf) * (1 - sstep(tl - 260, tl, h)) * sstep(0.7, 0.86, ny);
}
const larchShare = (h: number, tl: number): number => sstep(tl - 500, tl - 150, h);
function pineMask(g: GenSample, h: number, ny: number): number {
  const tl = treeLine(g);
  const f = forestAmt(g, h, ny, tl);
  return f > 0 ? f * (1 - 0.85 * larchShare(h, tl)) * alpineClear(g.ax, g.az, g.seed) : 0;
}
function larchMask(g: GenSample, h: number, ny: number): number {
  const tl = treeLine(g);
  const f = forestAmt(g, h, ny, tl);
  // larch stands at the top of the forest + lone larches on the high meadows
  const lone = 0.07 * (1 - f) * sstep(1150, 1650, h) * (1 - sstep(tl - 80, tl + 120, h)) * sstep(0.78, 0.9, ny);
  const m = f * larchShare(h, tl) + lone;
  return m > 0 ? m * alpineClear(g.ax, g.az, g.seed) : 0;
}
function dwarfMask(g: GenSample, h: number): number {
  const tl = treeLine(g);
  const band = sstep(tl - 380, tl - 160, h) * (1 - sstep(tl + 180, tl + 460, h));
  if (band <= 0) return 0;
  return band * sstep(-0.2, 0.25, g.n.n(g.ax / 160 - 3.7, g.az / 160 + 8.1)) * alpineClear(g.ax, g.az, g.seed);
}
function boulderMask(g: GenSample, h: number): number {
  const tl = treeLine(g);
  const m = sstep(tl - 150, tl + 220, h) * (1 - sstep(3300, 3900, h));
  return m > 0 ? m * alpineClear(g.ax, g.az, g.seed) : 0;
}
const outcropMask = (g: GenSample, h: number): number => sstep(800, 1100, h) * alpineClear(g.ax, g.az, g.seed);
function markerMask(g: GenSample): number {
  const d = alpineResortDist(g.ax, g.az, g.seed);
  return d < 1500 ? (1 - sstep(900, 1500, d)) * sstep(220, 320, d) * alpineClear(g.ax, g.az, g.seed) : 0;
}
function fenceMask(g: GenSample, h: number): number {
  const d = alpineResortDist(g.ax, g.az, g.seed);
  return d < 2600 ? (1 - sstep(1800, 2600, d)) * sstep(1400, 1600, h) * alpineClear(g.ax, g.az, g.seed) : 0;
}
const hutAccept = (g: GenSample, h: number): boolean => h > 1450 && h < 2650 && alpineClear(g.ax, g.az, g.seed) > 0.5;

const WOOD = 0x8b5a3c;
const ROOF = 0x6b3a2e;
const LARCH = 0xa8b04a;
const PINE = 0x3d5e44;

export default defineBiome({
  id: 'B04',
  key: 'alpine',
  name: 'Alpine peaks',
  icon: '🏔️',
  ring: 1,
  homeBearingDeg: 0,
  weight: 1,
  relief: { min: 300, max: 6000 },
  farColor: 0xb8c2d4,
  palette: {
    rock: 0x8e8a86,
    rockDark: 0x5f5c5a,
    snow: 0xf4f7fb,
    snowShade: 0xc9d6ee,
    scree: 0xa7a196,
    meadow: 0x8fb86a,
    larch: LARCH,
    pine: PINE,
    glacier: 0xbfe6f0,
    chaletWood: WOOD,
    roof: ROOF,
    damConcrete: 0xc8c4bc,
  },
  height: alpineHeight,
  shade: alpineShade,
  snowLine: 2200,
  shore: 'cliff',
  // fewer noise seas inside the massifs (the ranges need room); glacial lakes and milky rivers
  seas: 0.6,
  lakes: 1.5,
  rivers: 1.2,
  water: { shallow: 0x62d1cf, mid: 0x3aa7b8, deep: 0x1d6f8c, foam: 0xeef6f4, waves: 0.7 },
  models: {
    // golden-green larch: a slim trunk under tiers of soft cones (the leaf tint turns stands gold)
    larch: {
      mat: 'foliage',
      lods: 3,
      height: 16,
      breaks: 'topple',
      collider: 'trunk',
      ignite: 50,
      leafTint: true,
      parts: [
        { prim: 'cyl', size: [0.18, 0.36, 15.5], color: 0x6b4a32, seg: 6 },
        { prim: 'cone', size: [3.1, 6.2], at: [0, 3.2, 0], color: LARCH, seg: 8, jitter: 0.25 },
        { prim: 'cone', size: [2.4, 5.4], at: [0, 6.8, 0], color: 0xb0b852, seg: 8, jitter: 0.25 },
        { prim: 'cone', size: [1.6, 4.6], at: [0, 10.1, 0], color: 0xa3ac46, seg: 7, jitter: 0.2 },
        { prim: 'cone', size: [0.8, 3.2], at: [0, 13.1, 0], color: 0xb8be5c, seg: 6, minor: true },
      ],
    },
    // a granite outcrop: three grey blobs, a darker one stacked
    outcrop: {
      mat: 'rock',
      height: 8,
      breaks: 'shatter',
      collider: 'hull',
      tough: 4,
      parts: [
        { prim: 'blob', size: [5.5, 4.2, 4.6], at: [0, 2.2, 0], color: 0x8e8a86, jitter: 0.5 },
        { prim: 'blob', size: [3.8, 3.4, 3.6], at: [3.6, 2.8, 1.2], color: 0x7a7672, jitter: 0.5 },
        { prim: 'blob', size: [2.6, 3.6, 2.4], at: [-1.6, 5.6, -0.8], color: 0x5f5c5a, jitter: 0.45 },
        { prim: 'blob', size: [2.2, 1.4, 2], at: [-4.2, 0.6, 2.1], color: 0xa7a196, jitter: 0.4, minor: true },
      ],
    },
    // a piste marker: an orange pole with a black tip (they snap)
    marker: {
      mat: 'solid',
      height: 2,
      breaks: 'pop',
      parts: [
        { prim: 'cyl', size: [0.045, 0.05, 1.6], color: 0xf07a20, seg: 5 },
        { prim: 'cyl', size: [0.05, 0.05, 0.38], at: [0, 1.6, 0], color: 0x1c1c20, seg: 5 },
      ],
    },
    // a snow fence: weathered slats between two posts, 8 m long
    fence: {
      mat: 'solid',
      height: 2.2,
      breaks: 'shatter',
      collider: 'box',
      parts: [
        { prim: 'cyl', size: [0.09, 0.1, 2.3], at: [-4, 0, 0], color: 0x6e6256, seg: 5 },
        { prim: 'cyl', size: [0.09, 0.1, 2.3], at: [4, 0, 0], color: 0x6e6256, seg: 5 },
        { prim: 'box', size: [8.2, 0.1, 0.06], at: [0, 0.6, 0], color: 0x857868 },
        { prim: 'box', size: [8.2, 0.1, 0.06], at: [0, 1.7, 0], color: 0x857868 },
        ...[-3.3, -2.2, -1.1, 0, 1.1, 2.2, 3.3].map((x, k) => ({ prim: 'box' as const, size: [0.32, 1.9, 0.04], at: [x, 1.15, 0.05] as [number, number, number], rot: [0, 0, (k % 3) * 0.04 - 0.04] as [number, number, number], color: k % 2 ? 0x9a8c7a : 0x8a7c6c, minor: k % 2 === 1 })),
      ],
    },
    // a mountain hut: stone base, timber storey, wide gable roof, balcony (builders/chalet.ts)
    hut: { builder: 'chalet', mat: 'solid', height: 7.5, breaks: 'squash', collider: 'box', ignite: 26, tough: 2.5 },
  },
  scatter: [
    // 0 · dark pines in the forest patches
    { model: 'pine', density: 46, mask: pineMask, scale: [1.2, 2.1], yScale: [1, 1.3], tints: [0xd0e0d0, 0xb8d0bc, 0xc8d8c0, 0xa8c4b0], radius: 1300, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 50, slope: [0.7, 1.01] },
    // 1 · larches at the top of the forest (some stands already gold) + lone larches on the high meadows
    { model: 'larch', density: 38, mask: larchMask, scale: [0.75, 1.2], tintsLin: [[1, 1, 1], [1.05, 1.02, 0.9], [1.35, 1.0, 0.45], [1.6, 1.05, 0.3]], radius: 1100, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 50, slope: [0.74, 1.01] },
    // 2 · dwarf pines / alpine roses at the tree line
    { model: 'bush', density: 16, mask: dwarfMask, scale: [0.9, 1.7], tints: [0x9ab88a, 0x8aa87c, 0xb0b890], radius: 450, breaks: 'pop', slope: [0.62, 1.01] },
    // 3 · boulders on the scree
    { model: 'boulder', density: 3.2, grid: 'coarse', mask: boulderMask, scale: [0.7, 2.6], yScale: [0.7, 1.1], tints: [0xd0ccc4, 0xb8b4ae, 0xe0dcd4], radius: 1200, breaks: 'shatter', collider: 'hull', slope: [0.55, 0.96], sink: 0.4, tilt: 0.3 },
    // 4 · granite outcrops on the steep faces
    { model: 'outcrop', density: 1.1, grid: 'coarse', mask: outcropMask, scale: [0.8, 2.4], tints: [0xffffff, 0xe8e4de, 0xd4d0ca], radius: 1600, breaks: 'shatter', collider: 'hull', slope: [0.4, 0.8], sink: 1.2, tilt: 0.35 },
    // 5 · piste markers on the slopes around the resorts
    { model: 'marker', density: 1.4, mask: markerMask, scale: [0.9, 1.15], radius: 260, breaks: 'pop', collider: 'none', slope: [0.8, 0.99] },
    // 6 · snow fences on the high slopes around the resorts
    { model: 'fence', density: 0.35, grid: 'coarse', mask: fenceMask, scale: [0.9, 1.1], radius: 520, breaks: 'shatter', collider: 'box', slope: [0.72, 0.95] },
  ],
  clusters: [
    // mountain huts on the high meadows (smoke from the chimney: the live module)
    { id: 'hut', chance: 0.02, footprint: 11, flatTol: 3.2, accept: hutAccept, parts: [{ model: 'hut', at: [0, 0] }] },
  ],
  // W04 granite sentinels (800 m needles, D03 topple)
  giants: [GIANT_RULES.sentinel],
  // W05: with BIOME_LANDMARKS' ski-jump towers / radio masts / observation towers: rock needles, a stone viaduct
  landmarks: [
    { type: 'rockSpire', weight: 2 },
    { type: 'stoneViaduct', weight: 1 },
  ],
  structures: [
    { id: 'alpine.resort', family: 'B04', note: 'gen/alpineSites.ts: 1 per 12 km cell (85 %), 12–20 chalets + 2 hotels, the car ski jump, live: src/features/biome-alpine' },
    { id: 'alpine.cablecar', family: 'B04', note: 'valley + peak stations, 3 pylons 40–70 m, 2 gondolas on a 1.5–2.5 km catenary' },
    { id: 'alpine.dam', family: 'B04', note: 'S08 builds the arch dams on the glacial lakes (src/features/dams)' },
  ],
  fauna: [{ species: 'cow', herdsPerKm2: 0.6, size: [3, 9] }],
  // R02 (T5): the pass road — grey asphalt, yellow centre line, snow poles, stone-coloured parapets
  road: { id: 'alpine', name: 'Alpine pass', icon: '🏔️', surface: 0x5a5c62, centre: 'yellow', barrier: 'snowPoles', bridge: 'girder', structure: 0xb8b2a8, lamps: 'none', hairpins: true, galleries: true },
  // W07: deep blue zenith, crisp pale horizon, warm sun, alpenglow, more stars, moonlit snow
  sky: { zenith: 0x2a6fd6, horizon: 0xd7ecfb, haze: 0xd7ecfb, sun: 0xfff6e8, glow: 0xff9a8a, tintStrength: 0.45, fogFarMul: 1.6, starsMul: 1.3, colors: { hemiGround: 0x6f7fae }, nightDim: 0.16, edge: 0.6 },
  fog: { color: 0xd7ecfb, distanceMul: 1.3, ground: 0.25 },
  // light spindrift
  particles: { kind: 'snow', density: 0.2 },
  weather: { clear: 30, fewClouds: 20, cloudy: 12, overcast: 8, lightRain: 4, heavyRain: 2, storm: 3, fog: 6, snow: 15 },
  ambience: { bed: ['mountainWind', 'meadow'], birds: 0.3, insects: 0.2, night: 'wind', wind: 0.9, music: 'alpine-air' },
  explosionStyle: 'default',
  live: 'biome-alpine',
});
