import { BIOME, SURF } from '../../gen/codes';
import { sstep } from '../../gen/noise';
import { bowlDelta, bowlU, fulguriteField, STORM, TREE_HIT, treeDist } from '../../storm/kit';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type ModelPart, type ShadeIn, type ShadeOut } from '../types';

/**
 * B25 · Storm realm · ring 4 (absurd), home bearing 135° (south-east). A thunderstorm that never ends (W07 `storm` sky:
 * storm floor, rain, anvils on the horizon; `env.stormEffective` = 1 inside) over black wet plains: ±15 m swells
 * (gloss ground), low basalt ridges, puddle pans (lakes × 1.5, mirror-black water), fulgurite fields streaked with
 * glass and crowded with glass sculptures, blasted trees, lightning rods, iron debris, and the Glass Bowls (400 m
 * pre-fused craters, src/terrain/storm/kit.ts). Around every lightning tree the ground is scorched and veined with glass
 * Lichtenberg streaks. The big things (floating anvils + their arcs, the lightning trees, the tesla lines, glass
 * craters from superbolts, the realm strike scheduler feeding E03) are the live module src/features/biome-storm.
 */

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];
const PLAIN = hex(STORM.plain);
const WET = hex(STORM.wet);
const BASALT = hex(STORM.basalt);
const SCORCH: RGB = [9, 8, 10];
const VEIN: RGB = [58, 96, 168];
const GLASS_DEEP = hex(STORM.glassDeep);
const GLASS_EDGE = hex(STORM.glassEdge);
const ST_GLOSS = GROUND_STYLES.indexOf('gloss');
const ST_CRYSTAL = GROUND_STYLES.indexOf('crystal');

// ─────────────────────────────── land ───────────────────────────────

function stormHeight(g: GenSample): number {
  const n = g.n;
  // black plains: broad ±15 m swells + fine roughness
  let h = 8 + 11 * n.fbm(g.wx / 2600 + 3.1, g.wz / 2600 - 8.4, 3) + 2.2 * n.fbm(g.ax / 220 - 1.7, g.az / 220 + 4.4, 2);
  // low basalt ridges in bands (10–45 m crests)
  const band = sstep(0.05, 0.4, n.n(g.wx / 9000 - 21.3, g.wz / 9000 + 4.7));
  if (band > 0) {
    const r = n.ridged(g.wx / 1700 + 9.1, g.wz / 1700 - 3.3, 3);
    h += band * 45 * Math.pow(r, 3.2);
  }
  // rare black mesas (the relief range reaches 300 m)
  const mesa = sstep(0.55, 0.62, n.n(g.ax / 6200 + 41.3, g.az / 6200 - 17.9));
  if (mesa > 0) h += mesa * (90 + 120 * sstep(-0.5, 0.8, n.n(g.ax / 3000 - 2.2, g.az / 3000 + 8.8)));
  h *= 0.3 + 0.7 * g.relief;
  // the Glass Bowl (fused crater + thrown rim)
  return h + bowlDelta(g.ax, g.az, g.seed);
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

/**
 * Black plain with wet patches (glossy), basalt on the ridges and steep faces, glass veins in the fulgurite fields,
 * scorched ground + glass Lichtenberg streaks around the lightning trees, the Glass Bowl fused into blue glass
 * (crystal glints).
 */
function stormShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  cr = PLAIN[0];
  cg = PLAIN[1];
  cb = PLAIN[2];
  let style = ST_GLOSS;
  let cover: number = BIOME.rock;
  let surf: number = SURF.rock;
  // wet patches (the puddle sheen everywhere after the rain that never stops)
  blend(WET, sstep(-0.1, 0.45, n.n(g.ax / 260 + 7.7, g.az / 260 - 3.1)) * 0.85);
  const tone = n.n(g.ax / 90 - 2.2, g.az / 90 + 6.6);
  cr *= 1 + tone * 0.08;
  cg *= 1 + tone * 0.08;
  cb *= 1 + tone * 0.1;
  // basalt: ridges, mesas, steep faces
  const steep = sstep(0.93, 0.7, s.ny);
  blend(BASALT, Math.max(steep, sstep(28, 60, s.h) * 0.6));
  // fulgurite fields: glass veins in the black sand
  const ff = fulguriteField(n, g.ax, g.az);
  if (ff > 0.02) {
    const v = Math.abs(n.n(g.ax / 37 + 1.3, g.az / 37 - 9.2)) + 0.4 * Math.abs(n.n(g.ax / 11 - 4.4, g.az / 11 + 2.2));
    const vein = (1 - sstep(0.02, 0.09, v)) * ff;
    if (vein > 0.05) {
      blend(VEIN, vein * 0.8);
      if (vein > 0.5) {
        style = ST_CRYSTAL;
        surf = SURF.glass;
      }
    }
  }
  // around a lightning tree: scorched black ground + glass Lichtenberg streaks running out from its roots
  const td = treeDist(g.ax, g.az, g.seed);
  if (td < 420) {
    blend(SCORCH, (1 - sstep(60, 190, td)) * 0.9);
    const T = TREE_HIT; // treeDist() left the site it measured here
    const dx = g.ax - T.ax;
    const dz = g.az - T.az;
    const a = Math.atan2(dz, dx);
    // streaks: thin bright lines along the radial direction, forking with the log of the distance
    const q = Math.abs(n.n(Math.cos(a) * 7 + Math.log(td + 30) * 0.9, Math.sin(a) * 7 - Math.log(td + 30) * 0.5));
    const streak = (1 - sstep(0.015, 0.06, q)) * (1 - sstep(220, 420, td)) * sstep(25, 45, td);
    if (streak > 0.05) {
      blend(GLASS_DEEP, streak * 0.75);
      if (streak > 0.5) {
        style = ST_CRYSTAL;
        surf = SURF.glass;
      }
    }
  }
  // the Glass Bowl: fused blue glass, deep in the middle, paler toward the edge
  const u = bowlU(g.ax, g.az, g.seed);
  if (u < 1.15) {
    const t = 1 - sstep(0.98, 1.15, u);
    const e = sstep(0.3, 1.0, u);
    const r = GLASS_DEEP[0] + (GLASS_EDGE[0] - GLASS_DEEP[0]) * e;
    const gg = GLASS_DEEP[1] + (GLASS_EDGE[1] - GLASS_DEEP[1]) * e;
    const b = GLASS_DEEP[2] + (GLASS_EDGE[2] - GLASS_DEEP[2]) * e;
    // darken toward the floor (deep glass), cracks
    const crack = 1 - sstep(0.0, 0.05, Math.abs(n.n(g.ax / 24 + 3.3, g.az / 24 - 1.1)));
    const k = (0.45 + 0.55 * e) * (1 + 0.6 * crack);
    cr += (r * k - cr) * t;
    cg += (gg * k - cg) * t;
    cb += (b * k - cb) * t;
    if (t > 0.5) {
      style = ST_CRYSTAL;
      cover = BIOME.glass;
      surf = SURF.glass;
    }
  }
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = cover;
  out.surf = surf;
  out.style = style;
}

// ─────────────────────────────── scatter masks ───────────────────────────────

let mX = NaN;
let mZ = NaN;
const M = { ff: 0, tree: 1e9, bowl: 9 };
function fields(g: GenSample): typeof M {
  if (g.ax === mX && g.az === mZ) return M;
  mX = g.ax;
  mZ = g.az;
  M.ff = fulguriteField(g.n, g.ax, g.az);
  M.tree = treeDist(g.ax, g.az, g.seed);
  M.bowl = bowlU(g.ax, g.az, g.seed);
  return M;
}
/** Nothing stands in the Glass Bowl nor right under a lightning tree's roots. */
const clearOf = (F: typeof M) => sstep(1.05, 1.35, F.bowl) * sstep(70, 140, F.tree);
const fulgMask = (g: GenSample) => {
  const F = fields(g);
  return (0.07 + F.ff + 0.8 * (1 - sstep(150, 500, F.tree))) * clearOf(F);
};
const treeMask = (g: GenSample) => {
  const F = fields(g);
  const grove = sstep(-0.15, 0.5, g.n.n(g.ax / 700 - 13.1, g.az / 700 + 5.5));
  return grove * (1 - 0.8 * F.ff) * clearOf(F) * (0.3 + 0.7 * sstep(250, 700, F.tree));
};
const rodMask = (g: GenSample) => clearOf(fields(g));
const scrapMask = (g: GenSample) => {
  const F = fields(g);
  return (0.4 + 0.6 * sstep(0.1, 0.6, g.n.n(g.ax / 520 + 2.9, g.az / 520 - 6.4))) * clearOf(F);
};
const rockMask = (g: GenSample, h: number, ny: number) => (0.2 + 1.6 * sstep(0.95, 0.75, ny) + sstep(20, 45, h)) * clearOf(fields(g));

// ─────────────────────────────── models ───────────────────────────────

const CH = STORM.charred;
const CH2 = 0x1c1412;
const deadTree: ModelPart[] = [
  { prim: 'cyl', size: [0.22, 0.48, 6.2], at: [0, 0, 0], color: CH, seg: 6, jitter: 0.15 },
  // the split top: two charred spikes torn apart by the strike
  { prim: 'cone', size: [0.2, 2.6], at: [0.08, 6.1, 0], rot: [0, 0, -0.32], color: CH2, seg: 5 },
  { prim: 'cone', size: [0.16, 1.9], at: [-0.08, 6.1, 0.02], rot: [0.1, 0, 0.42], color: CH2, seg: 5 },
  // two broken limbs
  { prim: 'cyl', size: [0.06, 0.14, 2.6], at: [0.1, 3.6, 0], rot: [0.2, 0, -1.05], color: CH, seg: 4 },
  { prim: 'cyl', size: [0.05, 0.12, 2.0], at: [-0.1, 4.6, 0.05], rot: [-0.3, 0.8, 0.95], color: CH, seg: 4, minor: true },
  // a glowing scar down the trunk (the current's path, faintly blue)
  { prim: 'box', size: [0.08, 3.4, 0.08], at: [0.2, 3.2, 0.05], rot: [0, 0, 0.05], color: 0x3a6ad0, minor: true },
];
const rod: ModelPart[] = [
  { prim: 'box', size: [1.2, 0.6, 1.2], at: [0, 0.3, 0], color: 0x26262e },
  { prim: 'cyl', size: [0.07, 0.13, 13.5], at: [0, 0.6, 0], color: 0x6a707e, seg: 5 },
  { prim: 'cone', size: [0.1, 1.2], at: [0, 14.1, 0], color: 0xa0a8b8, seg: 4 },
  { prim: 'torus', size: [0.38, 0.05], at: [0, 12.4, 0], rot: [Math.PI / 2, 0, 0], color: 0x6a707e, seg: 8, minor: true },
  { prim: 'ico', size: [0.22], at: [0, 15.2, 0], color: STORM.tesla, glow: 1 },
];
const scrap: ModelPart[] = [
  { prim: 'box', size: [2.6, 0.18, 1.6], at: [0, 0.35, 0], rot: [0.35, 0.2, 0.12], color: STORM.iron },
  { prim: 'box', size: [1.4, 0.14, 2.2], at: [0.9, 0.5, 0.6], rot: [-0.5, 0.9, 0.3], color: STORM.rust },
  { prim: 'box', size: [0.24, 2.4, 0.24], at: [-0.8, 0.9, -0.4], rot: [0.4, 0, 0.5], color: STORM.iron },
  { prim: 'cyl', size: [0.35, 0.35, 1.8], at: [0.2, 0.2, -0.9], rot: [Math.PI / 2, 0.6, 0], color: STORM.rust, seg: 6, minor: true },
];

// ─────────────────────────────── the def ───────────────────────────────

export default defineBiome({
  id: 'B25',
  key: 'storm',
  name: 'Storm realm',
  icon: '⛈️',
  ring: 4,
  homeBearingDeg: 135,
  weight: 1,
  relief: { min: 0, max: 300 },
  farColor: 0x1e2230,
  palette: { sand: STORM.wet, wetSand: STORM.plain, rock: STORM.basalt, glass: STORM.fulgurite },
  height: stormHeight,
  shade: stormShade,
  groundStyle: 'gloss',
  snowLine: null,
  shore: 'none',
  seas: 0.4,
  lakes: 1.5,
  rivers: 0.6,
  // puddle pans: mirror-black water that reflects every flash
  water: { shallow: 0x1a1c24, mid: 0x0e1018, deep: 0x05060a, foam: 0x9fb0d0, waves: 0.7 },
  models: {
    fulgurite: { builder: 'fulgurite', mat: 'glass', lods: 3, height: 8, breaks: 'shatter', collider: 'hull', parts: [{ prim: 'box', size: [1], color: STORM.fulgurite }] },
    deadTree: { mat: 'foliage', lods: 3, height: 8.5, breaks: 'topple', collider: 'trunk', ignite: 25, ash: 0x141010, parts: deadTree },
    rod: { mat: 'glow', height: 15.4, breaks: 'topple', collider: 'trunk', bounce: 0.2, parts: rod },
    scrap: { mat: 'rock', height: 2.6, breaks: 'squash', collider: 'box', parts: scrap },
  },
  scatter: [
    // 0 · fulgurite sculptures (2–15 m), crowded in the fields and around the lightning trees
    { model: 'fulgurite', density: 1.6, mask: fulgMask, scale: [0.3, 1.9], tints: [0xffffff, 0xd8e8ff, 0xc0d8ff, 0xe8e0ff], radius: 800, breaks: 'shatter', collider: 'hull', tilt: 0.12, sink: 0.3, slope: [0.8, 1.01] },
    // 1 · blasted trees: charred, split, struck again and again (they topple and burn)
    { model: 'deadTree', density: 2.4, mask: treeMask, scale: [0.7, 1.6], tints: [0xffffff, 0xd8d0d0, 0xb8b0b0], radius: 900, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 25, tilt: 0.1, slope: [0.82, 1.01] },
    // 2 · lightning rods (coarse grid): E03 targets, the bolts walk from rod to rod
    { model: 'rod', grid: 'coarse', density: 0.35, mask: rodMask, scale: [0.85, 1.3], radius: 1400, breaks: 'topple', collider: 'trunk', shadow: true, slope: [0.85, 1.01] },
    // 3 · iron debris half sunk in the black sand
    { model: 'scrap', density: 0.6, mask: scrapMask, scale: [0.7, 1.8], tints: [0xffffff, 0xe0d0c0, 0xc8b8a8], radius: 450, breaks: 'squash', collider: 'box', sink: 0.25, slope: [0.75, 1.01] },
    // 4 · basalt boulders on the ridges
    { model: 'boulder', density: 1.2, mask: rockMask, scale: [0.6, 2.4], tints: [0x4a4a58, 0x3a3a48, 0x52505e], radius: 700, breaks: 'shatter', slope: [0.6, 1.01] },
  ],
  // W04 giants: none from W04 (the anvils, lightning trees and tesla towers are the live module's)
  giants: [],
  // W05 (data until W05 lands): the live module builds and lists them (places storm.tree / tesla / anvilGate / bowl)
  landmarks: [
    { type: 'storm.lightningTree', weight: 2 },
    { type: 'storm.teslaLine', weight: 1 },
    { type: 'storm.anvilGate', weight: 1 },
    { type: 'storm.glassBowl', weight: 1 },
  ],
  // R02 (T5): black wet asphalt, cyan studs; lightning rods every 100 m are the live module's (E03 targets)
  road: { id: 'storm', name: 'Storm road', surface: STORM.road, edges: STORM.tesla, studs: STORM.tesla, rods: 100 },
  // W07: the never-ending storm (storm floor cover 1 / rain 0.9 / storm 1, fog far × 0.55, anvils on the horizon)
  sky: { preset: 'storm' },
  particles: { kind: 'sparks', density: 0.25, color: 0x9fd0ff },
  weather: { storm: 85, heavyRain: 15 },
  ambience: { bed: ['heavyRain', 'gale'], birds: 0, insects: 0, night: 'gale', wind: 1, hum: 0.3, music: 'tempest' },
  explosionStyle: 'storm',
  surface: { grip: 0.85 },
  live: 'biome-storm',
});
