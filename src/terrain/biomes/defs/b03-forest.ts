import { BIOME, SURF } from '../../gen/codes';
import { campYard, forestClear } from '../../gen/forestSites';
import { mix, sstep } from '../../gen/noise';
import { temperateHeightWith } from '../../gen/temperate';
import { defineBiome } from '../define';
import type { GenSample, ShadeIn, ShadeOut } from '../types';

/**
 * B03 · Temperate forest & hills · ring 0 (realistic), north and north-west of the city. Today's hills folded higher
 * (hills × 1.2, mountains × 0.6, peaks eased under 650 m) under a dense mixed forest: dark spires of pine on the cool
 * slopes and high ground, round oaks and white birches in the valleys and along the rivers (more rivers × 1.6, lakes
 * × 1.3), autumn patches of orange, red and gold (leaf-only tints: the bark keeps its colour), ferns carpeting the
 * floor, mossy rocks, fallen logs that shatter into chips, meadows in the clearings (fireflies at night), cabins by the
 * lakes. Fire lookout towers stand on the hilltops (1 per 2.5 km) and logging camps sit on the gentle slopes above the
 * roads (1 per 4 km): `gen/forestSites.ts` places them, the trees keep clear, the live module
 * src/features/biome-forest builds them (timber slides, lookout collapses, the crown fire at night).
 */

const PAL = {
  pine: 0x3f6a46,
  pineLight: 0x4d7c4e,
  oak: 0x5e9a52,
  birchBark: 0xe9e4d8,
  birchLeaf: 0x9cc46a,
  autumnOrange: 0xd9822b,
  autumnRed: 0xb8452e,
  autumnGold: 0xd4b43c,
  forestFloor: 0x6f8f4a,
  moss: 0x5b7a3e,
  log: 0x8a5a36,
  cutWood: 0xd8b27a,
  cabin: 0x9b6a44,
  riverStone: 0xa39e92,
  rock: 0x8f8a80,
};

/** Height wrapper options: hills × 1.2, mountains × 0.6, eased toward ≤ 650 m. */
export const FOREST_LAND = { mountains: 0.6, hills: 1.2, cap: 560, capSoft: 90 } as const;

// ─────────────────────────────── fields (pure; shared by the shade and the scatter masks) ───────────────────────────────

/** 0..1 canopy: dense forest with meadow clearings (fbm at 700 m), thinning toward the tree line. */
export function forestCanopy(g: GenSample, h: number): number {
  const f = g.n.fbm(g.ax / 700 + 41.3, g.az / 700 - 17.9, 3);
  return sstep(-0.3, -0.06, f) * sstep(650, 560, h);
}
/** 0..1 conifer share: pines on the cool slopes and the high ground, broadleaf in the valleys and by the rivers. */
export function forestConifer(g: GenSample, h: number, ny: number): number {
  const hi = sstep(60, 250, h);
  const steep = sstep(0.975, 0.86, ny);
  const valley = 1 - sstep(0.1, 0.55, g.valley);
  const riv = sstep(450, 140, g.river);
  const nz = g.n.n(g.ax / 1100 - 9.1, g.az / 1100 + 3.7);
  return sstep(0.32, 0.68, 0.3 + 0.5 * hi + 0.35 * steep + 0.45 * nz - 0.4 * valley - 0.45 * riv);
}
/** 0..1 birch share of the broadleaf: along the rivers (within ~300 m) and in lowland groves. */
export function forestBirch(g: GenSample, h: number): number {
  const riv = sstep(320, 110, g.river);
  const grove = 0.6 * sstep(0.22, 0.5, g.n.n(g.ax / 520 + 3.1, g.az / 520 - 6.6)) * (1 - sstep(140, 300, h));
  return Math.max(riv, grove);
}
/** 0..1 autumn patches (~20 % of the broadleaf): orange, red and gold stands. */
export function forestAutumn(g: GenSample): number {
  return sstep(0.2, 0.42, g.n.n(g.ax / 380 + 7.7, g.az / 380 - 2.2));
}

// per-candidate memo: the cascade asks several rules about the same point
let mX = NaN;
let mZ = NaN;
let mH = NaN;
const M = { can: 0, con: 0, bir: 0, aut: 0, clr: 1 };
function fields(g: GenSample, h: number, ny: number): typeof M {
  if (g.ax === mX && g.az === mZ && h === mH) return M;
  mX = g.ax;
  mZ = g.az;
  mH = h;
  M.clr = forestClear(g.ax, g.az, g.seed);
  M.can = M.clr > 0 ? forestCanopy(g, h) : 0;
  M.con = forestConifer(g, h, ny);
  M.bir = forestBirch(g, h);
  M.aut = forestAutumn(g);
  return M;
}

const pineMask = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return F.can * F.clr * (0.08 + 0.92 * F.con);
};
const broad = (F: typeof M) => F.can * F.clr * (1 - F.con) * 0.92;
const oakAutumn = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return broad(F) * (1 - F.bir) * F.aut;
};
const oakGreen = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return broad(F) * (1 - F.bir) * (1 - F.aut);
};
const birchAutumn = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return broad(F) * F.bir * F.aut;
};
const birchGreen = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return broad(F) * F.bir * (1 - F.aut);
};
const fernMask = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return F.can * F.clr;
};
/** Bushes at the forest edges and scattered in the meadows. */
const bushMask = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return F.clr * (0.25 + 0.75 * sstep(0.15, 0.5, F.can) * sstep(0.98, 0.6, F.can)) * sstep(640, 560, h);
};
const rockMask = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return F.clr * (0.35 + 0.65 * sstep(0.95, 0.8, ny) + 0.5 * sstep(260, 60, g.river));
};
const logMask = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return F.can * F.clr;
};
/** Cabins by the lakes: a shore band (lakeR 1.05–1.6) on dry ground. */
const cabinAccept = (g: GenSample, h: number) => {
  const r = g.lakeR ?? 9;
  return r > 1.04 && r < 1.7 && h > 3 && forestClear(g.ax, g.az, g.seed) > 0.99;
};

// ── autumn tints: linear multipliers on the leaf colours (leafTint models: the bark keeps its colour) ──
const OAK_SUMMER: [number, number, number][] = [[1, 1, 1], [0.9, 1.04, 0.92], [1.06, 1, 0.88], [0.84, 0.92, 0.86]];
// oak green (0.112, 0.323, 0.084) → autumn orange #d9822b, red #b8452e, gold #d4b43c, and a rust brown
const OAK_AUTUMN: [number, number, number][] = [[6.2, 0.69, 0.29], [4.28, 0.19, 0.32], [5.9, 1.41, 0.54], [3.6, 0.55, 0.3], [6.0, 1.0, 0.35]];
const BIRCH_SUMMER: [number, number, number][] = [[1, 1, 1], [0.94, 1.03, 0.94], [1.05, 1.02, 0.9]];
// birch green (0.333, 0.552, 0.144) → gold, yellow, and a few orange
const BIRCH_AUTUMN: [number, number, number][] = [[1.98, 0.83, 0.31], [2.1, 1.02, 0.3], [2.08, 0.6, 0.2], [1.8, 0.95, 0.4]];

// ─────────────────────────────── ground ───────────────────────────────

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];
const FLOOR = hex(PAL.forestFloor);
const MOSS = hex(PAL.moss);
const NEEDLES = hex(0x4a6340);
const MEADOW = hex(0x86b65a);
const MEADOW_DRY = hex(0xa8b46a);
const LITTER = hex(0xa0662e);
const HEATH = hex(0x9aa07a);
const ROCK = hex(PAL.rock);
const ROCK_DARK = hex(0x6f6b63);
const STONE = hex(PAL.riverStone);
const YARD = hex(0x9a8466);
const SAWDUST = hex(0xc9a774);
let cr = 0;
let cg = 0;
let cb = 0;
function blend(c: RGB, t: number): void {
  if (t <= 0) return;
  const k = t > 1 ? 1 : t;
  cr += (c[0] - cr) * k;
  cg += (c[1] - cg) * k;
  cb += (c[2] - cb) * k;
}

/**
 * Forest floor: fresh meadow green in the clearings, dark loam and moss under the broadleaf, needle-brown under the
 * pines, leaf litter in the autumn stands, river stones on the banks, heath toward the bare tops, rock on the steep
 * faces, packed dirt and sawdust in the logging camps.
 */
function forestShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const h = s.h;
  const ny = s.ny;
  const can = forestCanopy(g, h);
  const con = forestConifer(g, h, ny);
  // meadow base (clearings), drier on the high ground
  cr = MEADOW[0];
  cg = MEADOW[1];
  cb = MEADOW[2];
  blend(MEADOW_DRY, sstep(200, 520, h) * 0.6);
  const tone = n.n(g.ax / 260 + 9.1, g.az / 260 - 3.3);
  cr *= 1 + tone * 0.05;
  cg *= 1 + tone * 0.07;
  // under the canopy: loam + moss patches, needles under the pines, leaf litter in the autumn stands
  if (can > 0.02) {
    const moss = sstep(0.05, 0.45, n.n(g.ax / 60 + 3.3, g.az / 60 - 8.1));
    let fr = mix(FLOOR[0], MOSS[0], moss * 0.7);
    let fg = mix(FLOOR[1], MOSS[1], moss * 0.7);
    let fb = mix(FLOOR[2], MOSS[2], moss * 0.7);
    fr = mix(fr, NEEDLES[0], con * 0.85);
    fg = mix(fg, NEEDLES[1], con * 0.85);
    fb = mix(fb, NEEDLES[2], con * 0.85);
    const lit = forestAutumn(g) * (1 - con) * 0.55;
    fr = mix(fr, LITTER[0], lit);
    fg = mix(fg, LITTER[1], lit);
    fb = mix(fb, LITTER[2], lit);
    const t = can * 0.95;
    cr += (fr - cr) * t;
    cg += (fg - cg) * t;
    cb += (fb - cb) * t;
  }
  let cover: number = can > 0.5 ? (con > 0.5 ? BIOME.pine : BIOME.forest) : BIOME.meadow;
  let surf: number = SURF.grass;
  // river stones on the banks
  if (g.river < 40) blend(STONE, (1 - sstep(14, 40, g.river)) * 0.55);
  // heath toward the bare tops
  blend(HEATH, sstep(520, 640, h + (s.jit - 0.5) * 40) * 0.8);
  // rock on the steep faces
  const steep = sstep(0.8, 0.6, ny);
  if (steep > 0.02) {
    const rk = sstep(0.3, 0.75, n.n(g.ax / 90 + 4.4, g.az / 90 - 2.2) * 0.5 + 0.5);
    const rr = mix(ROCK[0], ROCK_DARK[0], rk);
    const rg = mix(ROCK[1], ROCK_DARK[1], rk);
    const rb = mix(ROCK[2], ROCK_DARK[2], rk);
    cr += (rr - cr) * steep;
    cg += (rg - cg) * steep;
    cb += (rb - cb) * steep;
    if (steep > 0.5) {
      cover = BIOME.rock;
      surf = SURF.rock;
    }
  }
  // logging camp yards: packed dirt with sawdust drifts
  const yard = campYard(g.ax, g.az, g.seed);
  if (yard > 0.02) {
    blend(YARD, yard * 0.9);
    blend(SAWDUST, yard * sstep(0.1, 0.5, n.n(g.ax / 14 + 1.7, g.az / 14 - 9.3)) * 0.5);
    if (yard > 0.5) surf = SURF.dirt;
  }
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = cover;
  out.surf = surf;
}

export default defineBiome({
  id: 'B03',
  key: 'forest',
  name: 'Temperate forest',
  icon: '🌲',
  ring: 0,
  homeBearingDeg: 330,
  weight: 1,
  relief: { min: 0, max: 650 },
  farColor: 0x5f8a5c,
  palette: { ...PAL, sand: 0xd9caa4 },
  height: (g) => temperateHeightWith(g, FOREST_LAND.mountains, FOREST_LAND.hills, FOREST_LAND.cap, FOREST_LAND.capSoft),
  shade: forestShade,
  snowLine: 600,
  shore: 'beach',
  rivers: 1.6,
  lakes: 1.3,
  water: { shallow: 0x6fb0a0, mid: 0x3f8a86, deep: 0x1f5a62, foam: 0xe4efe6, waves: 0.75 },
  models: {
    oak: { builder: 'oak', mat: 'foliage', lods: 3, height: 15, breaks: 'topple', collider: 'trunk', ignite: 55, leafTint: true },
    birch: { builder: 'birch', mat: 'foliage', lods: 3, height: 13, breaks: 'topple', collider: 'trunk', ignite: 55, leafTint: true },
    fern: { builder: 'fern', mat: 'foliage', height: 1.1, breaks: 'pop', lowRadius: 0 },
    log: {
      mat: 'solid',
      height: 1,
      breaks: 'shatter',
      collider: 'box',
      parts: [
        { prim: 'cyl', size: [0.42, 0.46, 9], at: [4.5, 0.44, 0], rot: [0, 0, Math.PI / 2], color: PAL.log, seg: 7 },
        { prim: 'cyl', size: [0.4, 0.4, 0.06], at: [4.53, 0.44, 0], rot: [0, 0, -Math.PI / 2], color: PAL.cutWood, seg: 7 },
        { prim: 'cyl', size: [0.18, 0.11, 1.6], at: [1.2, 0.7, 0.2], rot: [0.9, 0, 0.3], color: 0x6e4a2e, seg: 4, minor: true },
        { prim: 'blob', size: [1.4, 0.32, 0.5], at: [-1.6, 0.86, 0], color: PAL.moss, minor: true },
        { prim: 'blob', size: [0.9, 0.26, 0.45], at: [2.2, 0.84, -0.05], color: 0x6b8a44, minor: true },
      ],
    },
  },
  scatter: [
    // 0 · dark spires of pine (the core pine, tall and slim) on the cool slopes and the high ground
    { model: 'pine', density: 52, mask: pineMask, scale: [1.45, 2.3], yScale: [1.0, 1.35], tints: [0xffffff, 0xd8e8d8, 0xc0d8c4, 0xe8f0e0], radius: 1300, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 55, slope: [0.72, 1.01] },
    // 1–2 · oaks: autumn stands, then green
    { model: 'oak', density: 48, mask: oakAutumn, scale: [0.85, 1.3], tintsLin: OAK_AUTUMN, radius: 950, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 55, slope: [0.8, 1.01] },
    { model: 'oak', density: 48, mask: oakGreen, scale: [0.85, 1.3], tintsLin: OAK_SUMMER, radius: 950, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 55, slope: [0.8, 1.01] },
    // 3–4 · white birches along the rivers and in the lowland groves: gold in the autumn stands
    { model: 'birch', density: 56, mask: birchAutumn, scale: [0.8, 1.25], tintsLin: BIRCH_AUTUMN, radius: 950, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 55, slope: [0.8, 1.01] },
    { model: 'birch', density: 56, mask: birchGreen, scale: [0.8, 1.25], tintsLin: BIRCH_SUMMER, radius: 950, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 55, slope: [0.8, 1.01] },
    // 5 · ferns carpeting the floor near the camera (none on low quality)
    { model: 'fern', density: 26, mask: fernMask, scale: [0.8, 1.6], tints: [0xffffff, 0xe0f0d0, 0xc8e0b0, 0xf0e8c0], radius: 220, breaks: 'pop', collider: 'none', slope: [0.75, 1.01] },
    // 6 · bushes at the forest edges and in the meadows
    { model: 'bush', density: 14, mask: bushMask, scale: [0.8, 1.5], tints: [0xd8f0c8, 0xc0dcb0, 0xe8f0c8], radius: 450, breaks: 'pop', slope: [0.7, 1.01] },
    // 7 · mossy rocks (steeper ground, river banks)
    { model: 'rock', density: 6, mask: rockMask, scale: [0.6, 1.9], tints: [0xb8d0a0, 0xa8c090, 0xd0d8c0], radius: 600, breaks: 'shatter', slope: [0.6, 1.01] },
    // 8 · fallen logs on the forest floor (they shatter into chips)
    { model: 'log', density: 1.4, mask: logMask, scale: [0.75, 1.2], radius: 700, breaks: 'shatter', collider: 'box', slope: [0.85, 1.01] },
  ],
  clusters: [
    // cabins by the lakes (the legacy cabin; the live module puffs smoke from the chimneys)
    { id: 'lakeCabin', chance: 0.32, footprint: 12, flatTol: 2.2, accept: cabinAccept, parts: [{ model: 'cabin', at: [0, 0] }] },
  ],
  // W05 (data until W05 lands): the Old Giant sequoia, a stone viaduct over a gorge, a radio mast, a timber dam
  landmarks: [
    { type: 'oldGiant', weight: 2 },
    { type: 'stoneViaduct', weight: 2 },
    { type: 'radioMast', weight: 1 },
    { type: 'timberDam', weight: 1 },
  ],
  structures: [
    { id: 'forest.loggingCamp', family: 'B03', note: 'src/terrain/gen/forestSites.ts: 1 per 4 km on 5–15° slopes, chute toward the road below' },
    { id: 'forest.lookout', family: 'B03', note: 'src/terrain/gen/forestSites.ts: 30 m towers on hilltops, 1 per 2.5 km' },
  ],
  fauna: [{ species: 'deer', herdsPerKm2: 0.8, size: [2, 7] }],
  // R02 (T5): narrow winding asphalt with a yellow centre line, gravel logging roads with switchbacks, wooden rails,
  // timber bridges
  road: { id: 'forest', surface: 0x55585e, centre: 'yellow', track: 0xa8987c, switchbacks: true, rails: 'wood', bridges: 'timber' },
  // W07: day haze tinted green-blue, darker nights (hemi × 0.8 at night), more stars
  sky: { horizon: 0xcfe3df, haze: 0xcfe3df, tintStrength: 0.3, starsMul: 1.25, mul: { hemiIntensity: 0.9 }, nightDim: 0.12, edge: 0.6 },
  fog: { color: 0xcfe3df, distanceMul: 0.95, ground: 0.6 },
  particles: { kind: 'fireflies', density: 0.4, color: 0xd8ff7a, nightOnly: true },
  weather: { clear: 20, fewClouds: 22, cloudy: 18, overcast: 12, lightRain: 12, heavyRain: 6, storm: 4, fog: 9, snow: 1 },
  ambience: { bed: ['forest', 'creek'], birds: 0.9, insects: 0.5, night: 'owls', wind: 0.6, music: 'woodland' },
  explosionStyle: 'default',
  live: 'biome-forest',
});
