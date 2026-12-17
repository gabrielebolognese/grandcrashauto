import { BIOME, SURF } from '../../gen/codes';
import { FALLS_LAST, fallsCarve, KARST, KARST_LAST, towerKarst } from '../../gen/jungleFalls';
import { ravineCarve } from '../../gen/jungleSites';
import { mix, sstep } from '../../gen/noise';
import { temperateHeight, temperateHeightWith } from '../../gen/temperate';
import { defineBiome } from '../define';
import type { GenSample, ModelPart, ShadeIn, ShadeOut } from '../types';

/**
 * B06 · Jungle & waterfalls · ring 1 (dramatic), south of the Halcyon Sea. A green ocean: humid rolling hills (×1.25,
 * mountains ×0.35, eased under ~300 m) under a closed canopy (canopy trees 20–30 m, kapok giants 45–70 m rising out of
 * it on buttress roots, palms along the water, tree ferns, flowering shrubs, ferns, mossy boulders, mangroves on stilt
 * roots in the deltas, stilt huts by the rivers), broken by:
 *  - TOWER KARST (gen/jungleFalls.ts `towerKarst`): limestone mogotes 150–300 m tall in ~35 % of the biome;
 *  - FALLS MASSIFS (gen/jungleFalls.ts): table hills with a creek running to a lip and a plunge pool at the foot
 *    (one per 3 km cell), and THUNDER FALLS: a 360–420 m table mountain whose 150–190 m curtain hides a cave;
 *  - RAVINES with rope bridges (gen/jungleSites.ts, B06-rope).
 * Rivers ×2 (jade water), lakes ×0.6, seas ×1.2 (deltas). The live module (src/features/biome-jungle) draws the falls
 * water, builds the stepped temples, the rope bridges, the stone balls and the canopy burst.
 */

const PAL = {
  deepCanopy: 0x1f5e3a,
  canopy: 0x2f7d45,
  brightLeaf: 0x57a646,
  palm: 0x4f9a5a,
  fern: 0x3e8a4a,
  mossStone: 0x7a8a63,
  limestone: 0xc9c3a6,
  templeStone: 0xa59a7c,
  jade: 0x3fa58c,
  gold: 0xe8b84a,
  redFlower: 0xe0503c,
  orangeFlower: 0xf29a3a,
  mud: 0x6b5638,
};

/** Height wrapper options: hills × 1.25, mountains × 0.35, eased toward ≤ ~300 m. */
export const JUNGLE_LAND = { mountains: 0.35, hills: 1.25, cap: 260, capSoft: 70 } as const;

/**
 * The jungle's land (PURE): humid rolling hills + tower karst (faded near coasts, the city flats and the falls
 * massifs) + the falls massifs (plateaus, creeks, pools, the great cave) − the ravines.
 */
export function jungleHeight(g: GenSample): number {
  let h = temperateHeightWith(g, JUNGLE_LAND.mountains, JUNGLE_LAND.hills, JUNGLE_LAND.cap, JUNGLE_LAND.capSoft);
  const falls = fallsCarve(g.ax, g.az, g.seed, g.c, g.flat);
  const infl = FALLS_LAST.infl;
  if (infl < 1) {
    const fade = (1 - infl) * sstep(80, 450, g.c) * sstep(1200, 2600, g.flat);
    if (fade > 0) {
      const nk = g.n.n(g.ax / KARST.maskScale + 17.3, g.az / KARST.maskScale - 5.9);
      h += towerKarst(g.ax, g.az, g.seed, nk) * fade;
    } else {
      KARST_LAST.side = 0;
      KARST_LAST.top = 0;
    }
  } else {
    KARST_LAST.side = 0;
    KARST_LAST.top = 0;
  }
  h += falls;
  return ravineCarve(h, g.ax, g.az, g.seed, g.river, g.c, g.flat);
}

/** Today's temperate land with the ravines only (B06-rope's land: kept for benches). */
export function jungleHeightLegacy(g: GenSample): number {
  return ravineCarve(temperateHeight(g), g.ax, g.az, g.seed, g.river, g.c, g.flat);
}

// ─────────────────────────────── fields (pure) ───────────────────────────────

/** 0..1 canopy cover: closed almost everywhere, a few clearings (fbm 600 m), thinning on the karst sides and cliffs. */
function canopyAt(g: GenSample, ny: number): number {
  const f = g.n.fbm(g.ax / 600 + 12.7, g.az / 600 - 31.1, 3);
  return sstep(-0.42, -0.2, f) * sstep(0.62, 0.8, ny);
}
/** 0..1 delta / mangrove ground: low, near the sea or a river mouth. */
function deltaAt(g: GenSample, h: number): number {
  const sea = 1 - sstep(250, 900, g.c);
  const river = 1 - sstep(60, 220, g.river);
  return sstep(9, 2.5, h) * Math.max(sea, river * (1 - sstep(1500, 4000, g.c)));
}

// per-candidate memo: the cascade asks several rules about the same point
let mX = NaN;
let mZ = NaN;
let mH = NaN;
const M = { can: 0, delta: 0, wet: 0, river: 0 };
function fields(g: GenSample, h: number, ny: number): typeof M {
  if (g.ax === mX && g.az === mZ && h === mH) return M;
  mX = g.ax;
  mZ = g.az;
  mH = h;
  M.can = canopyAt(g, ny);
  M.delta = deltaAt(g, h);
  // river banks: the scatter keeps 90 m off every river centreline (gen/scatter.ts excluded), so the bank band starts there
  M.river = 1 - sstep(95, 240, g.river);
  M.wet = Math.max(M.delta, M.river);
  return M;
}

const canopyMask = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return F.can * (1 - F.delta) * (1 - 0.6 * F.river);
};
const kapokMask = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return F.can * (1 - F.delta) * (1 - F.river) * sstep(3, 12, h);
};
const palmMask = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  // along the water and in the clearings
  return Math.max(F.river * (1 - F.delta) * 0.9, (1 - F.can) * 0.5, sstep(600, 150, g.c) * (1 - F.delta) * 0.7) * sstep(1.5, 3, h);
};
const underMask = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return (0.35 + 0.65 * F.can) * (1 - F.delta);
};
const bloomMask = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  const patch = sstep(0.05, 0.4, g.n.n(g.ax / 140 + 3.9, g.az / 140 - 7.7));
  return (0.25 + 0.75 * patch) * (1 - F.delta) * (0.4 + 0.6 * (1 - F.can) + 0.5 * F.river);
};
const mangroveMask = (g: GenSample, h: number, ny: number) => fields(g, h, ny).delta;
const boulderMask = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h, ny);
  return (0.3 + 0.7 * sstep(0.92, 0.7, ny) + 0.6 * F.river) * (1 - F.delta);
};
/** Stilt huts by the rivers: the first dry band past the scatter's 90 m river clearance (+ the footprint), low ground. */
const hutAccept = (g: GenSample, h: number) => g.river > 106 && g.river < 175 && h > 2 && h < 45;

// ─────────────────────────────── ground ───────────────────────────────

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];
const DEEP = hex(PAL.deepCanopy);
const CANOPY = hex(PAL.canopy);
const BRIGHT = hex(PAL.brightLeaf);
const FERN = hex(PAL.fern);
const MUD = hex(PAL.mud);
const MUD_WET = hex(0x4e3f2a);
const LIME = hex(PAL.limestone);
const MOSS = hex(PAL.mossStone);
const STAIN = hex(0x6d6a58);
const LATERITE = hex(0xa65a3a);
const JADE_ROCK = hex(0x5f8a6e);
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
 * Jungle floor: canopy greens from above (deep → bright leaf patches: the ground reads as forest roof between the
 * crowns), fern patches, red laterite in the clearings, dark mud along the rivers and in the deltas, pale limestone
 * cliffs streaked with moss and rain stains on the karst towers and the falls walls, wet jade rock in the creeks.
 */
function jungleShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const h = s.h;
  const ny = s.ny;
  const tone = n.n(g.ax / 320 + 5.1, g.az / 320 - 8.3);
  cr = mix(DEEP[0], CANOPY[0], 0.5 + 0.5 * tone);
  cg = mix(DEEP[1], CANOPY[1], 0.5 + 0.5 * tone);
  cb = mix(DEEP[2], CANOPY[2], 0.5 + 0.5 * tone);
  blend(BRIGHT, sstep(0.3, 0.62, n.n(g.ax / 85 + 1.9, g.az / 85 + 6.4)) * 0.4);
  blend(FERN, sstep(0.1, 0.5, n.n(g.ax / 40 - 3.3, g.az / 40 + 2.1)) * 0.3);
  const can = canopyAt(g, ny);
  // clearings: red laterite earth showing through
  blend(LATERITE, (1 - can) * sstep(0.2, 0.55, n.n(g.ax / 55 + 7.3, g.az / 55 - 1.2)) * 0.45);
  let cover: number = BIOME.jungle;
  let surf: number = SURF.grass;
  // mud: river banks, deltas
  const delta = deltaAt(g, h);
  const riv = 1 - sstep(22, 110, g.river);
  const mud = Math.max(delta * 0.85, riv * 0.75);
  if (mud > 0.02) {
    blend(MUD, mud);
    blend(MUD_WET, mud * sstep(0.1, 0.5, n.n(g.ax / 18 + 4.4, g.az / 18 - 9.9)) * 0.6);
    if (mud > 0.55) {
      cover = BIOME.mud;
      surf = SURF.dirt;
    }
  }
  // cliffs: karst sides, falls walls, ravine walls (pale limestone, vertical moss + rain streaks)
  const steep = 1 - sstep(0.45, 0.8, ny);
  if (steep > 0.02) {
    const streak = n.n(g.ax / 5.5 + 13.3, g.az / 5.5 - 2.9);
    const moss = sstep(-0.1, 0.45, streak + 0.25 * n.n(g.ax / 30, g.az / 30));
    let rr = mix(LIME[0], MOSS[0], moss * 0.75);
    let rg = mix(LIME[1], MOSS[1], moss * 0.75);
    let rb = mix(LIME[2], MOSS[2], moss * 0.75);
    const stain = sstep(0.35, 0.7, -streak) * 0.5;
    rr = mix(rr, STAIN[0], stain);
    rg = mix(rg, STAIN[1], stain);
    rb = mix(rb, STAIN[2], stain);
    // ledges hold green: less rock where the face eases
    const k = steep * (0.85 + 0.15 * Math.cos(h / 9));
    cr += (rr - cr) * k;
    cg += (rg - cg) * k;
    cb += (rb - cb) * k;
    if (steep > 0.55) {
      cover = BIOME.rock;
      surf = SURF.rock;
    }
  }
  // creeks / pools / outflows of the falls: wet jade rock (the live module draws the water)
  fallsCarve(g.ax, g.az, g.seed, g.c, g.flat);
  if (FALLS_LAST.wet > 0.05 && s.carve === 0) blend(JADE_ROCK, FALLS_LAST.wet * 0.7);
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = cover;
  out.surf = surf;
}

// ─────────────────────────────── models ───────────────────────────────

function treeFernParts(): ModelPart[] {
  const parts: ModelPart[] = [
    { prim: 'cyl', size: [0.14, 0.2, 4.2], color: 0x4a3d30, seg: 5 },
    { prim: 'ico', size: [0.32, 0.3, 0.32], at: [0, 4.2, 0], color: 0x5b4a36 },
  ];
  const N = 7;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 + 0.2 * Math.sin(i * 3.1);
    const droop = 0.32 + 0.12 * Math.sin(i * 1.7);
    const len = 2.6 + 0.4 * Math.cos(i * 2.3);
    const r = len * 0.5 * Math.cos(droop);
    parts.push({ prim: 'box', size: [len, 0.05, 0.62], at: [Math.cos(a) * r, 4.2 - len * 0.5 * Math.sin(droop) + 0.15, Math.sin(a) * r], rot: [0, -a, -droop], color: i % 2 ? PAL.fern : 0x4f9a48, minor: i % 3 === 2 });
  }
  return parts;
}

function bloomParts(): ModelPart[] {
  return [
    { prim: 'ico', size: [1.3, 0.95, 1.2], at: [0, 0.8, 0], color: 0x3f7f3e, jitter: 0.4 },
    { prim: 'ico', size: [0.95, 0.75, 0.9], at: [0.9, 0.62, 0.4], color: 0x4f9a48, jitter: 0.4 },
    { prim: 'ico', size: [0.85, 0.7, 0.8], at: [-0.8, 0.6, -0.5], color: 0x2f6f3a, jitter: 0.4, minor: true },
    { prim: 'box', size: [0.42, 0.3, 0.42], at: [0.4, 1.68, 0.3], rot: [0.3, 0.5, 0.2], color: PAL.redFlower },
    { prim: 'box', size: [0.38, 0.28, 0.38], at: [-0.5, 1.5, 0.5], rot: [0.2, 1.1, 0.4], color: PAL.orangeFlower },
    { prim: 'box', size: [0.4, 0.3, 0.4], at: [1.3, 1.2, 0.2], rot: [0.5, 0.3, 0.1], color: PAL.redFlower },
    { prim: 'box', size: [0.36, 0.26, 0.36], at: [-0.2, 1.62, -0.7], rot: [0.1, 0.8, 0.3], color: PAL.orangeFlower, minor: true },
  ];
}

function stiltHutParts(): ModelPart[] {
  const parts: ModelPart[] = [];
  for (const [x, z] of [[-1.9, -1.9], [1.9, -1.9], [-1.9, 1.9], [1.9, 1.9], [0, 2.4]] as const) parts.push({ prim: 'cyl', size: [0.13, 0.15, 2.6], at: [x, 0, z], color: 0x5d4a36, seg: 4 });
  parts.push(
    { prim: 'box', size: [4.6, 0.28, 5.4], at: [0, 2.5, 0.3], color: 0x8a6a46 },
    { prim: 'box', size: [3.7, 2.1, 3.7], at: [0, 3.69, 0], color: 0xa58456 },
    { prim: 'box', size: [0.9, 1.5, 0.08], at: [0, 3.4, 1.86], color: 0x3a2e24 },
    { prim: 'cone', size: [3.6, 2.3], at: [0, 4.74, 0], rot: [0, Math.PI / 4, 0], color: 0xc9a56a, seg: 4 },
    // a ladder down to the water
    { prim: 'box', size: [0.6, 2.6, 0.08], at: [0, 1.25, 2.95], rot: [0.32, 0, 0], color: 0x6e5a40, minor: true },
  );
  return parts;
}

export default defineBiome({
  id: 'B06',
  key: 'jungle',
  name: 'Jungle',
  icon: '🌴',
  ring: 1,
  homeBearingDeg: 195,
  weight: 1,
  relief: { min: 0, max: 900 },
  farColor: 0x3f7a4c,
  palette: { ...PAL, sand: 0xd8c9a0 },
  height: jungleHeight,
  shade: jungleShade,
  snowLine: null,
  shore: 'beach',
  rivers: 2,
  lakes: 0.6,
  seas: 1.2,
  // jade rivers and lagoons
  water: { shallow: 0x57b39a, mid: 0x2f8a7a, deep: 0x1d5e58, foam: 0xe6f2e4, waves: 0.55 },
  models: {
    // the canopy tree 20–30 m (builders/jungleTree.ts), the kapok giant 45–70 m on buttress roots (builders/kapok.ts)
    jtree: { builder: 'jungleTree', mat: 'foliage', lods: 3, height: 25, breaks: 'topple', collider: 'trunk', ignite: 60, leafTint: true },
    kapok: { builder: 'kapok', mat: 'foliage', lods: 3, height: 55, breaks: 'topple', collider: 'trunk', ignite: 70, leafTint: true, tough: 3.2 },
    treeFern: { mat: 'foliage', height: 4.6, breaks: 'topple', collider: 'trunk', parts: treeFernParts(), lowRadius: 0 },
    bloom: { mat: 'foliage', height: 1.9, breaks: 'pop', parts: bloomParts() },
    fern: { builder: 'fern', mat: 'foliage', height: 1.1, breaks: 'pop', lowRadius: 0 },
    // delta mangroves on stilt roots (builders/mangrove.ts): squash flat under a car
    mangrove: { builder: 'mangrove', mat: 'foliage', height: 9, breaks: 'squash', collider: 'trunk', ignite: 80 },
    stiltHut: { mat: 'solid', height: 5.9, breaks: 'squash', collider: 'box', tough: 1.2, parts: stiltHutParts() },
  },
  scatter: [
    // 0 · the canopy: a closed roof of broad crowns (tinted deep → bright)
    { model: 'jtree', density: 34, mask: canopyMask, scale: [0.85, 1.2], yScale: [0.9, 1.12], tints: [0xffffff, 0xd0e8c8, 0xe8f8d0, 0xc0dcc0, 0xf0ffd8], radius: 950, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 60, slope: [0.66, 1.01], clear: 7 },
    // 1 · kapok giants 45–70 m rising out of it (coarse grid)
    { model: 'kapok', density: 1.1, grid: 'coarse', mask: kapokMask, scale: [0.82, 1.27], yScale: [0.95, 1.1], tints: [0xffffff, 0xe8f4e0, 0xd8ecd0], radius: 2400, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 70, slope: [0.8, 1.01], clear: 12 },
    // 2 · palms along the rivers, the coasts and in the clearings
    { model: 'palm', density: 8, mask: palmMask, scale: [0.85, 1.35], tints: [0xffffff, 0xe0f0d0, 0xf0f8e0], radius: 700, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 55, slope: [0.78, 1.01], tilt: 0.12 },
    // 3 · tree ferns in the understorey
    { model: 'treeFern', density: 7, mask: underMask, scale: [0.75, 1.3], tints: [0xffffff, 0xe0f0d0, 0xd0e8c0], radius: 300, breaks: 'topple', collider: 'trunk', slope: [0.72, 1.01] },
    // 4 · flowering shrubs (red / orange blooms)
    { model: 'bloom', density: 8, mask: bloomMask, scale: [0.7, 1.4], tints: [0xffffff, 0xf0f8e8, 0xe8f0d8], radius: 260, breaks: 'pop', slope: [0.72, 1.01] },
    // 5 · ferns carpeting the floor near the camera (none on low)
    { model: 'fern', density: 24, mask: underMask, scale: [0.9, 1.8], tints: [0xffffff, 0xd8f0c8, 0xc0e0b0, 0xe8f0c0], radius: 180, breaks: 'pop', collider: 'none', slope: [0.7, 1.01] },
    // 6 · mangroves on stilt roots in the deltas and river mouths
    { model: 'mangrove', density: 26, mask: mangroveMask, scale: [0.7, 1.3], tints: [0xffffff, 0xe0f0d8, 0xd0e4c8], radius: 520, breaks: 'squash', collider: 'trunk', shadow: true, ignite: 80, slope: [0.85, 1.01], alt: [-1.5, 9] },
    // 7 · mossy boulders (steeper ground, river banks)
    { model: 'boulder', density: 2.4, grid: 'coarse', mask: boulderMask, scale: [0.7, 2.4], yScale: [0.6, 1.0], tints: [0xa8c890, 0x98b880, 0xb8d0a0, 0x90a878], radius: 800, breaks: 'shatter', collider: 'hull', slope: [0.5, 1.01], sink: 0.4, tilt: 0.3 },
  ],
  clusters: [
    // stilt huts on the river banks (S05 style: the village grows from one hut + its neighbours)
    { id: 'stiltHuts', chance: 0.05, footprint: 14, flatTol: 3.2, accept: hutAccept, parts: [{ model: 'stiltHut', at: [0, 0] }, { model: 'stiltHut', at: [7.5, 2.5], yaw: 0.4, scale: 0.9 }, { model: 'stiltHut', at: [-6.5, 4], yaw: -0.3, scale: 0.85 }] },
  ],
  // W05: the Great Temple stand-in (stepped pyramid), a karst needle, the Sky Bridge (a natural arch), a glyph stele.
  // Thunder Falls and the jungle temples are this biome's own sites (gen/jungleFalls.ts, src/features/biome-jungle).
  landmarks: [
    { type: 'templePyramid', weight: 3 },
    { type: 'rockSpire', weight: 2 },
    { type: 'rockArch', weight: 1 },
    { type: 'stele', weight: 1 },
  ],
  structures: [
    { id: 'jungle.temple', family: 'B06', note: 'stepped temple ruins on the hill tops (src/features/biome-jungle/temple.ts): 4–7 tiers of 4 m blocks, 30–80 m (the Great Temple 110 m), golden shrine → stone balls' },
    { id: 'jungle.ropebridge', family: 'B06', note: 'verlet rope bridges over the ravines (gen/jungleSites.ts, biome-jungle/ropebridge.ts)' },
    { id: 'jungle.falls', family: 'B06', note: 'falls massifs per 3 km cell + Thunder Falls per 14 km cell (gen/jungleFalls.ts, biome-jungle/falls.ts)' },
    { id: 'jungle.stiltVillage', family: 'B06', note: 'stilt huts on the river banks (cluster stiltHuts)' },
  ],
  fauna: [{ species: 'parrot', herdsPerKm2: 0.4, size: [6, 20] }],
  // R02 (T5): red laterite dirt roads with puddles and mud ruts, plank bridges, no markings
  road: { id: 'jungle', name: 'Laterite track', icon: '🌴', surface: 0xa65a3a, centre: 'none', edge: 'none', barrier: 'none', bridge: 'plank', dirt: 0xa65a3a, puddles: true, ruts: true, lamps: 'none' },
  // W07: humid green haze, a soft pale horizon, dim hazy stars, a green-blue night
  sky: { horizon: 0xe4efe0, haze: 0xd8e6d0, tintStrength: 0.45, fogFarMul: 0.7, cloudsMul: 1.25, starsMul: 0.55, nightDim: 0.1, colors: { hemiGround: 0x4a6a48 }, edge: 0.6 },
  fog: { color: 0xd8e6d0, distanceMul: 0.7, ground: 0.8 },
  particles: { kind: 'fireflies', density: 0.8, color: 0xd8ff7a, nightOnly: true },
  weather: { clear: 12, fewClouds: 18, cloudy: 18, overcast: 10, lightRain: 15, heavyRain: 12, storm: 10, fog: 5, snow: 0 },
  // B06-b: storms build after 14:00 (the env weather hook climbs the cloud ladder; most days)
  stormHours: { build: 14, peak: 16.5, clear: 18.5, chance: 0.8 },
  ambience: { bed: ['jungle', 'rainLeaves'], birds: 1.0, insects: 1.0, night: 'frogs', wind: 0.2, music: 'green-drums' },
  explosionStyle: 'default',
  surface: { grip: 0.92 },
  live: 'biome-jungle',
});
