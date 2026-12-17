import { BIOME, SURF } from '../../gen/codes';
import { sstep } from '../../gen/noise';
import { ARCOLOGY, ARCOLOGY_PROXY, BLOCK, TRENCH, WALL_HIT, gridBlock, trenchCut, wallFamilies, wallLineDist } from '../../gen/walls';
import { GIANT_RULES, registerGiantModel, type GiantModel, type GiantPart } from '../../giants/models';
import { defineBiome } from '../define';
import type { GenSample, GiantRule, ModelPart, ShadeIn, ShadeOut } from '../types';

/**
 * B19 · Megastructure wastes · ring 3 (fantasy), home bearing 240° (south-west). Grey concrete plains ruled by straight
 * lines: 3 km concrete walls run across the plain for tens of kilometres (src/terrain/gen/walls.ts lattice, drawn by
 * the live module src/features/biome-mega), dead-flat plateau blocks and drained reservoirs on the wall grid, square
 * trenches 200 m deep midway between the walls, rubble fields; black monoliths (1 in 5 hovering) and stepped
 * arcologies stand between them (W04 giant rules, models registered here), the rusting carcasses of colossal machines
 * lie frozen mid-task (the live module). Overcast, dusty, droning.
 */

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];

/** B19 palette (sRGB). */
export const MEGA = {
  concrete: 0xa8a6a0,
  concreteDark: 0x6e6c68,
  stain: 0x8a867a,
  rust: 0x8a4a2a,
  dust: 0xb8b0a0,
  monolith: 0x0c0c10,
  warning: 0xff8a2a,
  windowDark: 0x2a2e36,
  cold: 0xe8f0ff,
  sodium: 0xffb05a,
  beacon: 0xff2a2a,
  road: 0x9a9890,
} as const;

const CONC = hex(MEGA.concrete);
const DARK = hex(MEGA.concreteDark);
const STAIN = hex(MEGA.stain);
const RUST = hex(MEGA.rust);
const DUST = hex(MEGA.dust);
const PALE = hex(0xc4c2bc);
const SILT = hex(0x7a7468);
const OIL = hex(0x4a4a48);
const WARN = hex(MEGA.warning);

/** Base plain level (m): high enough for the 200 m trenches to keep their floors above the sea. */
const BASE = 240;

// ─────────────────────────────── land ───────────────────────────────

function megaHeight(g: GenSample): number {
  const n = g.n;
  const seed = g.seed;
  let h = BASE + 26 * n.fbm(g.ax / 9000 + 3.3, g.az / 9000 - 1.9, 3) + 2.2 * n.fbm(g.ax / 320 - 7.1, g.az / 320 + 2.2, 2);
  // rubble fields: low humps of broken concrete
  const rub = sstep(0.25, 0.6, n.n(g.ax / 1600 + 9.1, g.az / 1600 - 3.3));
  if (rub > 0) h += rub * 5 * Math.abs(n.n(g.ax / 46 + 1.7, g.az / 46 - 8.8));
  // walls stand on the plain: plateaus / trenches / reservoirs keep 260–700 m away from every wall line
  const dw = wallLineDist(seed, g.ax, g.az);
  const free = sstep(260, 700, dw);
  if (free > 0) {
    h += gridBlock(seed, g.ax, g.az) * free;
    const cut = trenchCut(seed, g.ax, g.az);
    if (cut > 0) h -= cut * free;
  }
  return 3 + (h - 3) * (0.35 + 0.65 * g.relief);
}

// ─────────────────────────────── ground ───────────────────────────────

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
function set(c: RGB): void {
  cr = c[0];
  cg = c[1];
  cb = c[2];
}

/** Concrete plains with expansion joints on the wall grid, stains, dust drifts, rubble, rust; plateau slabs, trench
 *  walls, reservoir silt, the wall aprons (a faded orange warning line 90 m out). */
function megaShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const seed = g.seed;
  set(CONC);
  let cover: number = BIOME.rock;
  let surf: number = SURF.concrete;
  // big slab tones, stains and dust drifts
  blend(DARK, sstep(0.2, 0.7, n.n(g.ax / 2200 + 4.4, g.az / 2200 - 9.1)) * 0.55);
  blend(STAIN, sstep(0.0, 0.6, n.n(g.ax / 600 - 2.7, g.az / 600 + 5.3)) * 0.5);
  blend(DUST, sstep(0.15, 0.55, n.n(g.ax / 900 + 7.7, g.az / 900 + 1.1)) * 0.6);
  const tone = n.n(g.ax / 70 - 3.3, g.az / 70 + 8.1);
  cr *= 1 + tone * 0.05;
  cg *= 1 + tone * 0.05;
  cb *= 1 + tone * 0.05;
  // rubble fields: speckled light / dark chips, gravel underfoot
  const rub = sstep(0.25, 0.6, n.n(g.ax / 1600 + 9.1, g.az / 1600 - 3.3));
  if (rub > 0.05) {
    const sp = n.n(g.ax / 7 + 3.1, g.az / 7 - 1.9);
    blend(sp > 0 ? PALE : DARK, rub * Math.abs(sp) * 1.4);
    if (rub > 0.5) surf = SURF.gravel;
  }
  // rust bleeding out of buried machine scrap
  const rs = n.n(g.ax / 380 - 11.3, g.az / 380 + 6.6);
  if (rs > 0.55) blend(RUST, sstep(0.55, 0.8, rs) * 0.6);
  // expansion joints on the wall grid (near tiles only): 24 m slabs, 60 m on plateaus
  const F = wallFamilies(seed)[0];
  const u = g.ax * F.dx + g.az * F.dz;
  const v = g.ax * F.nx + g.az * F.nz;
  // plateau / reservoir / trench state
  const dw = wallLineDist(seed, g.ax, g.az);
  const wallF = WALL_HIT.f;
  const free = sstep(260, 700, dw);
  let joint = 24;
  if (free > 0) {
    gridBlock(seed, g.ax, g.az);
    if (BLOCK.kind === 1 && BLOCK.w > 0.5) {
      joint = 60;
      if (s.ny > 0.9) blend(PALE, 0.35 * BLOCK.w);
    } else if (BLOCK.kind === 2 && BLOCK.w > 0.05) {
      // drained reservoir: silt floor cracked into plates, water marks on the sloped sides
      if (BLOCK.w > 0.95) {
        set(SILT);
        const ck = Math.abs(n.n(g.ax / 14 + 2.2, g.az / 14 - 6.6));
        if (ck < 0.05) blend(OIL, 0.7);
        cover = BIOME.mud;
        surf = SURF.dirt;
      } else {
        const band = (s.h * 0.25) % 1;
        blend(band < 0.12 ? STAIN : PALE, 0.5);
      }
    }
    trenchCut(seed, g.ax, g.az);
    if (TRENCH.inside > 0.02) {
      if (s.ny < 0.7) {
        // trench walls: dark poured concrete with long rain streaks
        set(DARK);
        const st = n.n(g.ax / 9 + 1.3, s.h / 120 - 4.4);
        blend(STAIN, Math.abs(st) * 0.6);
      } else if (TRENCH.inside > 0.98) {
        set(STAIN);
        blend(OIL, sstep(0.3, 0.7, n.n(g.ax / 140 - 5.5, g.az / 140 + 2.1)) * 0.6);
      }
    }
  }
  // steep risers (plateau cliffs, trench walls): poured concrete
  if (s.ny < 0.6) {
    blend(DARK, 0.6);
    surf = SURF.concrete;
  }
  if (s.cell <= 8) {
    const ju = Math.abs(((u % joint) + joint) % joint - joint / 2);
    const jv = Math.abs(((v % joint) + joint) % joint - joint / 2);
    const j = Math.max(ju, jv) > joint / 2 - 0.45 ? 1 : 0;
    if (j) {
      cr *= 0.72;
      cg *= 0.72;
      cb *= 0.72;
    }
  }
  // wall aprons: lighter concrete, oil stains, a faded orange warning line 90 m out from the wall centre
  if (dw < 400) {
    const ap = 1 - sstep(160, 400, dw);
    blend(PALE, ap * 0.35);
    if (Math.abs(dw - 90) < 2.2 && s.cell <= 16) blend(WARN, 0.55);
    // oil stains at the foot
    const oil = n.n(g.ax / 35 + 7.1, g.az / 35 - 3.9);
    if (dw < 140 && oil > 0.45) blend(OIL, (oil - 0.45) * 1.5);
    void wallF;
  }
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = cover;
  out.surf = surf;
  out.style = 0;
}

// ─────────────────────────────── scatter masks ───────────────────────────────

const rubbleMask = (g: GenSample) => 0.15 + 0.85 * sstep(0.2, 0.55, g.n.n(g.ax / 1600 + 9.1, g.az / 1600 - 3.3));
const apronMask = (g: GenSample) => {
  const d = wallLineDist(g.seed, g.ax, g.az);
  return d > 75 && d < 420 ? 1 : 0;
};
const awayMask = (g: GenSample) => (wallLineDist(g.seed, g.ax, g.az) > 200 ? 1 : 0);
const scrapMask = (g: GenSample) => sstep(0.35, 0.65, g.n.n(g.ax / 380 - 11.3, g.az / 380 + 6.6)) * awayMask(g);
const sparseMask = (g: GenSample) => 0.3 + 0.7 * sstep(-0.2, 0.4, g.n.n(g.ax / 3000 - 4.4, g.az / 3000 + 2.2));

// ─────────────────────────────── models ───────────────────────────────

const rubble: ModelPart[] = [
  { prim: 'box', size: [1.6, 0.9, 1.2], at: [0, 0.45, 0], color: 0xa8a6a0, jitter: 0.12 },
  { prim: 'box', size: [0.9, 0.6, 0.8], at: [0.9, 0.3, 0.5], rot: [0.2, 0.6, 0.3], color: 0x8a867a, jitter: 0.15, minor: true },
  { prim: 'cyl', size: [0.03, 0.03, 1.4], at: [0.3, 0.7, -0.2], rot: [0.7, 0, 0.4], color: 0x8a4a2a, seg: 3, minor: true },
];
const rebar: ModelPart[] = [
  { prim: 'box', size: [1.4, 0.5, 1.4], at: [0, 0.25, 0], color: 0x8a867a, jitter: 0.1 },
  ...[-0.4, -0.1, 0.25, 0.5].flatMap((x, i) => [
    { prim: 'cyl' as const, size: [0.035, 0.035, 3.2 + i * 0.4], at: [x, 0.3, (i % 2) * 0.4 - 0.2] as [number, number, number], rot: [0.25 * (i - 1.5), 0, 0.3 * (1.5 - i)] as [number, number, number], color: 0x8a4a2a, seg: 3 },
  ]),
];
const mast: ModelPart[] = [
  // a lattice mast lying toppled on its side (three chords + a few diagonals), the dish torn off beside it
  { prim: 'cyl', size: [0.25, 0.25, 40], at: [-20, 0.6, -0.9], rot: [0, 0, -1.5708], color: 0x9a3a2a, seg: 4 },
  { prim: 'cyl', size: [0.25, 0.25, 40], at: [-20, 0.6, 0.9], rot: [0, 0, -1.5708], color: 0xc8c4bc, seg: 4 },
  { prim: 'cyl', size: [0.25, 0.25, 40], at: [-20, 2.1, 0], rot: [0, 0, -1.5708], color: 0x9a3a2a, seg: 4 },
  ...[-15, -5, 5, 15].map((x) => ({ prim: 'box' as const, size: [0.2, 1.8, 2.0], at: [x, 1.3, 0] as [number, number, number], color: 0xc8c4bc, minor: true })),
  { prim: 'cyl', size: [2.2, 0.4, 0.9], at: [22, 1.2, 1.5], rot: [1.2, 0, 0.3], color: 0xb8b4ac, seg: 10, minor: true },
];
const barrier: ModelPart[] = [
  { prim: 'box', size: [4, 0.35, 0.8], at: [0, 0.18, 0], color: 0xb8b6b0 },
  { prim: 'box', size: [4, 0.75, 0.32], at: [0, 0.7, 0], color: 0xb8b6b0 },
  { prim: 'box', size: [4.02, 0.12, 0.34], at: [0, 0.95, 0], color: 0xff8a2a, minor: true },
];
const lamp: ModelPart[] = [
  { prim: 'cyl', size: [0.14, 0.2, 14], color: 0x6e6c68, seg: 5 },
  { prim: 'box', size: [2.6, 0.18, 0.18], at: [1.2, 13.8, 0], color: 0x6e6c68 },
  { prim: 'box', size: [0.9, 0.25, 0.45], at: [2.4, 13.6, 0], color: 0x3a3a38, minor: true },
];
const scrap: ModelPart[] = [
  { prim: 'box', size: [9, 4.5, 6], at: [0, 2.0, 0], rot: [0.08, 0.2, 0.12], color: 0x8a4a2a, jitter: 0.08 },
  { prim: 'cyl', size: [1.8, 1.8, 7], at: [5, 1.6, -2], rot: [1.5708, 0, 0.4], color: 0x6a3a22, seg: 8 },
  { prim: 'box', size: [5, 0.5, 4], at: [-4, 0.4, 3], rot: [0.3, 0.5, 0.2], color: 0x9a5a32, minor: true },
  { prim: 'torus', size: [2.2, 0.5], at: [-2, 1.0, -3.5], rot: [1.3, 0, 0.2], color: 0x5a3020, seg: 10, minor: true },
];
const antenna: ModelPart[] = [
  { prim: 'cyl', size: [0.5, 1.6, 70], color: 0xc8c4bc, seg: 4 },
  { prim: 'box', size: [4.5, 0.4, 0.4], at: [0, 35, 0], color: 0x9a3a2a, minor: true },
  { prim: 'box', size: [3.2, 0.4, 0.4], at: [0, 55, 0], color: 0x9a3a2a, minor: true },
  { prim: 'sphere', size: [0.9], at: [0, 70.5, 0], color: 0xff2a2a, glow: 1, seg: 6 },
];
const bunker: ModelPart[] = [
  { prim: 'box', size: [14, 5, 10], at: [0, 2.5, 0], color: 0x8a867a, jitter: 0.04 },
  { prim: 'box', size: [15, 0.8, 11], at: [0, 5.4, 0], color: 0x6e6c68 },
  { prim: 'box', size: [6, 0.8, 0.3], at: [0, 3.4, 5.05], color: 0x1a1a1c },
  { prim: 'box', size: [3, 3, 0.3], at: [-4.5, 1.5, 5.05], color: 0x2a2e36, minor: true },
];

// ─────────────────────────────── giants (W04 rules, models registered here) ───────────────────────────────

/** Black glossy slab, seam of cold light at its base (proportions per model: the rules pick them). */
function slab(w: number, h: number, d: number, seams: boolean): GiantModel {
  const parts: GiantPart[] = [{ k: 'box', c: [0, h / 2 - 4, 0], s: [w, h, d], color: MEGA.monolith }];
  if (seams) parts.push({ k: 'box', c: [0, h * 0.62, 0], s: [w + 1.5, 2.2, d + 1.5], color: 0x8ab8ff, glow: 0.6, col: false, minor: true });
  return {
    height: h,
    radius: Math.max(w, d) / 2,
    parts,
    glowAt: [0, h, 0],
    glowColor: 0x8ab8ff,
    glowSize: 120,
    material: 'crystal',
    surface: 'glass',
    lieDrop: d / 2,
    column: { y: [-10, h * 0.05, h * 0.08, h * 0.35, h * 0.65, h], half: [[w / 2, d / 2], [w / 2, d / 2], [w / 2, d / 2], [w / 2, d / 2], [w / 2, d / 2]] },
  };
}

/** Ziggurat arcology: `tiers` stepped hives, dark window bands, sparse lit floors (glow), antenna crown. */
function arcology(tiers: number, H: number, R: number): GiantModel {
  const parts: GiantPart[] = [];
  const th = H / tiers;
  for (let i = 0; i < tiers; i++) {
    const r = R * (1 - (i / tiers) * 0.82);
    const y = i * th;
    parts.push({ k: 'box', c: [0, y + th / 2, 0], s: [r * 2, th, r * 2], color: i % 2 ? 0x8a8882 : 0x7a7872 });
    // window band (dark) and a few lit floors (sodium / cold)
    parts.push({ k: 'box', c: [0, y + th * 0.55, 0], s: [r * 2 + 2, th * 0.5, r * 2 + 2], color: MEGA.windowDark, col: false, minor: i > 1 });
    if (i % 2 === 0) parts.push({ k: 'box', c: [0, y + th * 0.7, 0], s: [r * 2 + 3, th * 0.04, r * 2 + 3], color: i % 4 === 0 ? MEGA.sodium : MEGA.cold, glow: 0.8, col: false, minor: true });
    // terrace ledge
    parts.push({ k: 'box', c: [0, y + th - 4, 0], s: [r * 2 + 16, 8, r * 2 + 16], color: 0xa8a6a0, col: false, minor: true });
  }
  const top = H;
  parts.push({ k: 'tube', a: [0, top, 0], b: [0, top + H * 0.12, 0], r0: R * 0.03, r1: R * 0.01, seg: 4, color: 0xc8c4bc, col: false });
  parts.push({ k: 'tube', a: [R * 0.08, top, R * 0.05], b: [R * 0.08, top + H * 0.07, R * 0.05], r0: R * 0.02, r1: R * 0.008, seg: 4, color: 0x9a3a2a, col: false, minor: true });
  const y: number[] = [-20];
  const half: [number, number][] = [];
  for (let i = 0; i < tiers; i++) {
    y.push((i + 1) * th);
    const r = R * (1 - (i / tiers) * 0.82);
    half.push([r, r]);
  }
  return { height: H * 1.12, radius: R, parts, glowAt: [0, H * 1.12, 0], glowColor: MEGA.beacon, glowSize: 260, material: 'concrete', surface: 'concrete', lieDrop: R * 0.3, column: { y, half } };
}

registerGiantModel('megaSlab', slab(220, 760, 46, true));
registerGiantModel('megaSlabWide', slab(420, 300, 60, true));
for (const [k, a] of Object.entries(ARCOLOGY)) registerGiantModel(k, arcology(a.tiers, a.H, a.R));

const offWalls = (g: GenSample) => wallLineDist(g.seed, g.ax, g.az) > 1500;

/**
 * W04 rules. Index 0 replaces the old `monolith` rule in place (other biomes' rule salts / ids stay); the others are
 * `late` (appended after every rule in the global table: no other biome's ids shift).
 */
const MEGA_GIANTS: GiantRule[] = [
  // 0 · standing black slabs 250–1,000 m, shatter into obsidian-like slabs
  { ...GIANT_RULES.monolith, model: 'megaSlab', cell: 5000, chance: 0.42, scale: [0.33, 1.3], collider: 'segments', breaks: 'shatter', hp: 150000, glow: 0x8ab8ff, glowShare: 0.4, accept: offWalls },
  // 1 · 1 in 5: the wide hovering slabs (5–40 m above the plain, humming: the live module)
  { model: 'megaSlabWide', cell: 11000, chance: 0.5, scale: [0.6, 1.4], collider: 'segments', breaks: 'shatter', hp: 150000, float: [5, 40], glow: 0x8ab8ff, accept: offWalls, late: true },
  // 2 · ziggurat arcologies 800–2,000 m: W04 draws the far proxy, the live module (arcology.ts) builds them within
  //     ARCOLOGY_PROXY (tiers that pancake one by one) and marks the proxy a ruin when one comes down
  { model: 'megaArcology', mid: 'megaArcology', cell: 14000, chance: 0.4, scale: [0.55, 1.3], collider: 'none', breaks: 'none', glow: MEGA.beacon, slope: 0.3, accept: offWalls, late: true, proxyHide: ARCOLOGY_PROXY, ruinable: true },
  { model: 'megaArcologyTall', cell: 26000, chance: 0.35, scale: [0.8, 1.0], collider: 'none', breaks: 'none', glow: MEGA.beacon, slope: 0.3, accept: offWalls, late: true, proxyHide: ARCOLOGY_PROXY, ruinable: true },
];

// ─────────────────────────────── the def ───────────────────────────────

export default defineBiome({
  id: 'B19',
  key: 'mega',
  name: 'Megastructure wastes',
  icon: '🏗️',
  ring: 3,
  homeBearingDeg: 240,
  weight: 1,
  relief: { min: 0, max: 500 },
  farColor: 0x8a8a88,
  palette: {
    sand: MEGA.dust,
    rock: MEGA.concreteDark,
    concrete: MEGA.concrete,
    concreteDark: MEGA.concreteDark,
    stain: MEGA.stain,
    rust: MEGA.rust,
    dust: MEGA.dust,
    monolith: MEGA.monolith,
    warning: MEGA.warning,
    windowDark: MEGA.windowDark,
    cold: MEGA.cold,
    sodium: MEGA.sodium,
    beacon: MEGA.beacon,
  },
  height: megaHeight,
  shade: megaShade,
  groundStyle: 'standard',
  snowLine: 1500,
  shore: 'cliff',
  seas: 0.5,
  lakes: 0.5,
  rivers: 0.4,
  // dark still water
  water: { shallow: 0x5a6670, mid: 0x3a4650, deep: 0x222a32, foam: 0x9a9a98, waves: 0.4 },
  models: {
    rubble: { mat: 'rock', height: 1.2, breaks: 'shatter', collider: 'box', parts: rubble },
    rebar: { mat: 'solid', height: 3.4, breaks: 'shatter', collider: 'none', parts: rebar },
    mast: { mat: 'solid', height: 3, breaks: 'shatter', collider: 'box', tough: 3, parts: mast },
    barrier: { mat: 'solid', height: 1, breaks: 'shatter', collider: 'box', tough: 1.5, parts: barrier },
    lamp: { mat: 'solid', height: 14, breaks: 'topple', collider: 'trunk', parts: lamp },
    scrap: { mat: 'solid', height: 6, breaks: 'collapse', collider: 'box', tough: 4, parts: scrap },
    antenna: { mat: 'glow', height: 71, breaks: 'topple', collider: 'trunk', tree: false, parts: antenna },
    bunker: { mat: 'solid', height: 6, breaks: 'collapse', collider: 'box', tough: 6, parts: bunker },
  },
  scatter: [
    // 0 · rubble blocks (shatter)
    { model: 'rubble', density: 9, mask: rubbleMask, scale: [0.6, 3.2], yScale: [0.7, 1.3], tints: [0xffffff, 0xe8e6e0, 0xd0ccc4, 0xc8c0b0], radius: 600, breaks: 'shatter', collider: 'box', tilt: 0.25, sink: 0.15, slope: [0.6, 1.01] },
    // 1 · rebar thickets
    { model: 'rebar', density: 2.5, mask: rubbleMask, scale: [0.7, 1.6], radius: 420, breaks: 'shatter', collider: 'none', tilt: 0.12, slope: [0.7, 1.01] },
    // 2 · toppled antenna masts
    { model: 'mast', grid: 'coarse', density: 0.12, mask: awayMask, scale: [0.7, 1.4], radius: 1400, breaks: 'shatter', collider: 'box', shadow: true, slope: [0.9, 1.01], clear: 30 },
    // 3 · concrete barriers along the wall aprons
    { model: 'barrier', density: 3, mask: apronMask, scale: [0.9, 1.15], radius: 520, breaks: 'shatter', collider: 'box', slope: [0.85, 1.01] },
    // 4 · dead lamp posts
    { model: 'lamp', density: 0.35, mask: sparseMask, scale: [0.8, 1.3], radius: 1100, breaks: 'topple', collider: 'trunk', tilt: 0.18, shadow: true, slope: [0.8, 1.01] },
    // 5 · scraps of machine (coarse, collapse)
    { model: 'scrap', grid: 'coarse', density: 0.5, mask: scrapMask, scale: [0.8, 3], yScale: [0.7, 1.2], tints: [0xffffff, 0xe0c8b0, 0xc8b8a8], radius: 1500, breaks: 'collapse', collider: 'box', shadow: true, tilt: 0.1, slope: [0.8, 1.01], clear: 20 },
    // 6 · standing antenna masts with a red light on top (the night skyline)
    { model: 'antenna', grid: 'coarse', density: 0.05, mask: awayMask, scale: [0.6, 1.5], radius: 4200, breaks: 'topple', collider: 'trunk', shadow: true, slope: [0.9, 1.01], clear: 30 },
  ],
  clusters: [
    // a checkpoint at a wall apron: bunker, barriers, lamp posts
    {
      id: 'checkpoint',
      chance: 0.03,
      footprint: 30,
      flatTol: 4,
      accept: (g) => {
        const d = wallLineDist(g.seed, g.ax, g.az);
        return d > 160 && d < 600;
      },
      parts: [
        { model: 'bunker', at: [0, 0] },
        { model: 'barrier', at: [-10, 12], yaw: 0 },
        { model: 'barrier', at: [-5.5, 12], yaw: 0 },
        { model: 'barrier', at: [5.5, 12], yaw: 0 },
        { model: 'barrier', at: [10, 12], yaw: 0 },
        { model: 'lamp', at: [-14, 8] },
        { model: 'lamp', at: [14, 8], yaw: 3.14 },
        { model: 'antenna', at: [0, -12], scale: 0.4 },
      ],
    },
  ],
  giants: MEGA_GIANTS,
  structures: [{ id: 'mega.walls' }, { id: 'mega.crawlers' }],
  landmarks: [
    { type: 'coolingTowers', weight: 2 },
    { type: 'stormMast', weight: 1 },
    { type: 'stele', weight: 1 },
  ],
  // R02 (T5): cracked concrete slabs with expansion joints, faded orange lanes, sodium lamps
  road: { id: 'mega', name: 'Concrete causeway', icon: '🏗️', surface: MEGA.road, line: 0xc8823a, tyres: 'concrete', barrier: 'posts', lamps: 'street', lightColor: MEGA.sodium, structure: 0x8a8880, verge: 0x8a867a, skirt: 0x7a7872 },
  // W07: brutal overcast
  sky: {
    zenith: 0x6a7480,
    skyMid: 0x9aa0a6,
    horizon: 0xc8c8c4,
    haze: 0xa8a8a4,
    sun: 0xf0eee8,
    glow: 0xd8d4cc,
    cloudLit: 0xc8c8c4,
    cloudShade: 0x70747a,
    sunIntensityMul: 0.7,
    starsMul: 0.4,
    fogFarMul: 0.85,
    tintStrength: 0.85,
    nightDim: 0.4,
  },
  fog: { color: 0xa8a8a4, distanceMul: 0.85 },
  particles: { kind: 'dust', density: 0.4, color: MEGA.dust },
  weather: { clear: 10, fewClouds: 10, cloudy: 20, overcast: 30, lightRain: 10, heavyRain: 3, storm: 8, fog: 15, snow: 4, sandstorm: 3 },
  ambience: { bed: ['concreteWind', 'lowDrone'], birds: 0.05, insects: 0, night: 'drone', wind: 0.6, hum: 0.4, music: 'brutal-drone' },
  explosionStyle: 'default',
  surface: { grip: 1 },
  live: 'biome-mega',
});
