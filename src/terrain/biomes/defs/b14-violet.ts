import { BIOME, SURF } from '../../gen/codes';
import { mix, sstep } from '../../gen/noise';
import { temperateHeightWith } from '../../gen/temperate';
import { GLOW, groveAt, PILLAR, pillarAt, VIOLET, violetCanopy, violetPetals, violetVeil } from '../../gen/violet';
import { violetClear } from '../../gen/violetSites';
import { registerGiantModel, type GiantModel, type GiantPart } from '../../giants/models';
import { defineBiome } from '../define';
import type { GenSample, ShadeIn, ShadeOut } from '../types';

/**
 * B14 · Violet forest · ring 2 (uncanny), home bearing 30° (north-east). The first place that is clearly NOT normal:
 * rounded hills (temperate land, mountains × 0.3, smooth dome hills, eased under ~510 m) under round violet canopies,
 * weeping veil trees trailing strands that glow cyan at night along the rivers and lake shores, spindly lantern trees
 * hung with luminous pods (dense in the lantern groves: gen/violet.ts), lilac grass tufts with glowing flowers,
 * lavender boulders, lavender stone PILLARS rising 30–90 m out of the woods (Worley cones, 1 per ~2 km²), lakes ×1.3,
 * and the Mother Tree: a 140 m glowing violet giant (W04 rule, `fell`). Pink sky, golden pollen, pink fog mornings.
 * At night the canopy glows pink and cyan in slow breathing waves (glow material codes). The live module
 * src/features/biome-violet adds the bloom-pod chains, the light-painting pollen trail, places and commands.
 */

const PAL = { ...VIOLET, rock: VIOLET.stone };
/** Purple ash: what fire and blasts leave of the violet trees (dark enough that they stop glowing). */
const ASH = 0x332140;

// ─────────────────────────────── land ───────────────────────────────

/** Temperate land, mountains × 0.3 and hills × 1.4, smooth dome hills up to ~240 m, eased above 430 m, + pillars. */
function violetHeight(g: GenSample): number {
  let h = temperateHeightWith(g, 0.3, 1.4);
  const d = g.n.fbm(g.wx / 2300 + 13.7, g.wz / 2300 - 7.3, 3);
  const dome = sstep(-0.2, 0.7, d);
  h += 240 * dome * dome * g.relief;
  if (h > 430) h = 430 + 80 * Math.tanh((h - 430) / 80);
  return h + pillarAt(g.ax, g.az, g.seed, g.n) * g.relief;
}

// ─────────────────────────────── ground ───────────────────────────────

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];
const GRASS = hex(VIOLET.grass);
const PALE = hex(VIOLET.paleLilac);
const FLOOR = hex(VIOLET.floor);
const MOSS = hex(VIOLET.moss);
const PETAL = hex(VIOLET.petals);
const STONE = hex(VIOLET.stone);
const STONE_D = hex(VIOLET.stoneDark);
const HEATH = hex(0xc8b4d8);
const BANK = hex(0xb4a8c0);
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
 * Lilac grass with pale-lilac meadows, dark violet loam and moss under the canopy, fallen-petal drifts, stone banks on
 * the rivers, pale heath on the bare tops, lavender stone on the pillars and the steep faces.
 */
function violetShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const h = s.h;
  const can = violetCanopy(n, g.ax, g.az, h);
  cr = GRASS[0];
  cg = GRASS[1];
  cb = GRASS[2];
  blend(PALE, sstep(0.1, 0.6, n.n(g.ax / 300 + 5.3, g.az / 300 - 8.8)) * 0.55);
  const tone = n.n(g.ax / 140 - 2.2, g.az / 140 + 7.7);
  cr *= 1 + tone * 0.05;
  cb *= 1 + tone * 0.04;
  if (can > 0.02) {
    const moss = sstep(0.05, 0.5, n.n(g.ax / 55 + 1.1, g.az / 55 - 3.3)) * 0.6;
    const t = can * 0.88;
    cr += (mix(FLOOR[0], MOSS[0], moss) - cr) * t;
    cg += (mix(FLOOR[1], MOSS[1], moss) - cg) * t;
    cb += (mix(FLOOR[2], MOSS[2], moss) - cb) * t;
  }
  blend(PETAL, violetPetals(n, g.ax, g.az) * 0.5 * (0.4 + 0.6 * can));
  let cover: number = can > 0.5 ? BIOME.forest : BIOME.meadow;
  let surf: number = SURF.grass;
  if (g.river < 40) blend(BANK, (1 - sstep(14, 40, g.river)) * 0.55);
  blend(HEATH, sstep(430, 520, h + (s.jit - 0.5) * 30) * 0.7);
  pillarAt(g.ax, g.az, g.seed, n);
  const steep = Math.max(sstep(0.8, 0.6, s.ny), PILLAR.stone);
  if (steep > 0.02) {
    const rk = sstep(0.25, 0.75, n.n(g.ax / 24 + 4.4, g.az / 24 - 2.2) * 0.5 + 0.5);
    const t = Math.min(1, steep);
    cr += (mix(STONE[0], STONE_D[0], rk) - cr) * t;
    cg += (mix(STONE[1], STONE_D[1], rk) - cg) * t;
    cb += (mix(STONE[2], STONE_D[2], rk) - cb) * t;
    if (steep > 0.5) {
      cover = BIOME.rock;
      surf = SURF.rock;
    }
  }
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = cover;
  out.surf = surf;
}

// ─────────────────────────────── scatter masks (memoized per candidate: the cascade asks several rules) ───────────────────────────────

let mX = NaN;
let mZ = NaN;
let mH = NaN;
const M = { can: 0, veil: 0, grove: 0, stone: 0, clear: 1 };
function fields(g: GenSample, h: number): typeof M {
  if (g.ax === mX && g.az === mZ && h === mH) return M;
  mX = g.ax;
  mZ = g.az;
  mH = h;
  M.can = violetCanopy(g.n, g.ax, g.az, h);
  M.veil = violetVeil(g.n, g.ax, g.az, g.river, g.valley, g.lakeR ?? 9);
  M.grove = groveAt(g.ax, g.az, g.seed);
  pillarAt(g.ax, g.az, g.seed, g.n);
  M.stone = PILLAR.stone;
  // B14-b: walkways, lodges, domes, arches and pillar gardens stand in clearings (gen/violetSites.ts)
  M.clear = violetClear(g.ax, g.az, g.seed);
  return M;
}
const treeMask = (g: GenSample, h: number) => {
  const F = fields(g, h);
  return F.can * (1 - 0.75 * F.veil) * (1 - 0.7 * F.grove) * (1 - F.stone) * F.clear;
};
const veilMask = (g: GenSample, h: number) => {
  const F = fields(g, h);
  return (0.25 + 0.75 * F.can) * F.veil * (1 - F.stone) * F.clear;
};
const lanternMask = (g: GenSample, h: number) => {
  const F = fields(g, h);
  return (0.06 + 0.94 * F.grove) * (1 - F.stone) * F.clear;
};
const tuftMask = (g: GenSample, h: number) => {
  const F = fields(g, h);
  return (0.3 + 0.7 * (1 - 0.6 * F.can)) * (1 - F.stone) * F.clear;
};
const rockMask = (g: GenSample, h: number, ny: number) => {
  const F = fields(g, h);
  return (0.25 + 2.2 * F.stone + 0.5 * sstep(0.95, 0.8, ny)) * F.clear;
};

// instance tints: pinkish (glow pink) and bluish (glow cyan) violets — material.ts picks the glow by the tint's hue
const TREE_TINTS = [0xffe0f0, 0xffd0e8, 0xf8c8e0, 0xe0e8ff, 0xd0dcff, 0xe8e0ff];
const VEIL_TINTS = [0xe0e8ff, 0xd8e4ff, 0xffe4f4, 0xe8ecff];

// ─────────────────────────────── the Mother Tree (W04 giant) ───────────────────────────────

/** "The Mother Tree": a 140 m violet giant with glowing crown clusters and cyan strands; falls through D03. */
function motherTree(): GiantModel {
  const parts: GiantPart[] = [];
  const ys = [0, 36, 70, 100, 124];
  const rs = [9, 7.4, 5.8, 4.2, 2.6];
  for (let i = 0; i < 4; i++) {
    parts.push({ k: 'tube', a: [0, ys[i] - (i ? 2 : 8), 0], b: [0, ys[i + 1] + 2, 0], r0: rs[i], r1: rs[i + 1], seg: 10, color: i % 2 ? VIOLET.trunk : 0x2e2248, jitter: 0.1 });
  }
  for (let i = 0; i < 5; i++) {
    const a = i * 1.2566 + 0.3;
    parts.push({ k: 'tube', a: [Math.cos(a) * 24, -3, Math.sin(a) * 24], b: [Math.cos(a) * 5, 22, Math.sin(a) * 5], r0: 2.6, r1: 5, seg: 6, color: 0x2e2248, jitter: 0.12 });
  }
  const leaves = [VIOLET.leaf, VIOLET.orchid, VIOLET.deep];
  for (let i = 0; i < 6; i++) {
    const a = i * 2.39996 + 0.5;
    const y = 62 + i * 9;
    const L = 40 - i * 3;
    const ex = Math.cos(a) * L;
    const ez = Math.sin(a) * L;
    const ey = y + L * 0.55;
    parts.push({ k: 'tube', a: [0, y, 0], b: [ex, ey, ez], r0: 3.2 - i * 0.25, r1: 1.2, seg: 6, color: VIOLET.trunkSilver, jitter: 0.08 });
    const br = 17 + (i % 3) * 3;
    parts.push({ k: 'blob', c: [ex, ey + br * 0.2, ez], s: [br, br * 0.7, br], seg: 1, color: leaves[i % 3], jitter: 0.25, glow: 0.85 });
    parts.push({ k: 'tube', a: [ex, ey - br * 0.4, ez], b: [ex * 1.05, ey - br * 0.4 - 22, ez * 1.05], r0: 0.5, r1: 0.25, seg: 3, color: VIOLET.glowCyan, glow: 1, minor: true, col: false });
  }
  parts.push({ k: 'blob', c: [0, 130, 0], s: [26, 17, 26], seg: 1, color: VIOLET.orchid, jitter: 0.25, glow: 0.9 });
  parts.push({ k: 'blob', c: [10, 120, -8], s: [18, 12, 18], seg: 1, color: VIOLET.leaf, jitter: 0.25, glow: 0.8 });
  return { height: 140, radius: 14, parts, glowAt: [0, 118, 0], glowColor: VIOLET.glowPink, glowSize: 70, material: 'wood', surface: 'foliage', lieDrop: 5 };
}
registerGiantModel('motherTree', motherTree());

// ─────────────────────────────── the def ───────────────────────────────

export default defineBiome({
  id: 'B14',
  key: 'violet',
  name: 'Violet forest',
  icon: '🌌',
  ring: 2,
  homeBearingDeg: 30,
  weight: 1,
  relief: { min: 40, max: 520 },
  farColor: 0x9b7cc8,
  palette: PAL,
  height: violetHeight,
  shade: violetShade,
  groundStyle: 'standard',
  snowLine: null,
  shore: 'beach',
  lakes: 1.3,
  water: { shallow: 0x9a7ad8, mid: 0x6a4ab0, deep: 0x3a2478, foam: 0xf0e0ff, glow: 0.8, waves: 0.8 },
  models: {
    tree: { builder: 'violetTree', mat: 'glow', lods: 3, height: 16, breaks: 'topple', collider: 'trunk', ignite: 60, tree: true, ash: ASH },
    veil: { builder: 'veilTree', mat: 'glow', lods: 3, height: 15, breaks: 'topple', collider: 'trunk', ignite: 60, tree: true, ash: ASH },
    // tough 3: a pod's own 6 m pop doesn't fell its tree (rockets, rams and planes do)
    lantern: { builder: 'lanternTree', mat: 'glow', lods: 3, height: 20, breaks: 'topple', collider: 'trunk', ignite: 60, tough: 3, tree: true, ash: ASH },
    tuft: {
      mat: 'glow',
      height: 0.9,
      breaks: 'pop',
      lowRadius: 120,
      parts: [
        { prim: 'cone', size: [0.16, 0.9], at: [0.12, 0, 0.05], rot: [0.12, 0, -0.18], color: VIOLET.grass, seg: 3, glow: 0.3, glowCode: GLOW.pink },
        { prim: 'cone', size: [0.15, 0.75], at: [-0.1, 0, 0.08], rot: [-0.1, 0, 0.22], color: VIOLET.paleLilac, seg: 3, glow: 0.25, glowCode: GLOW.pink },
        { prim: 'cone', size: [0.14, 0.82], at: [0, 0, -0.12], rot: [-0.2, 0, 0.02], color: VIOLET.grass, seg: 3, glow: 0.3, glowCode: GLOW.pink },
        { prim: 'sphere', size: [0.14, 0.11, 0.14], at: [0.2, 0.86, 0.1], color: 0xffb8ec, seg: 4, glow: 1, glowCode: GLOW.pink },
      ],
    },
  },
  scatter: [
    // 0 · round violet trees: the canopy (pink- and cyan-glowing tints)
    { model: 'tree', density: 34, mask: treeMask, scale: [0.65, 1.4], tints: TREE_TINTS, radius: 1300, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 60, slope: [0.78, 1.01] },
    // 1 · weeping veil trees by the rivers, lake shores and valley floors (strands within the near band only)
    { model: 'veil', density: 14, mask: veilMask, scale: [0.8, 1.2], tints: VEIL_TINTS, radius: 430, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 60, slope: [0.8, 1.01] },
    // 2 · lilac grass tufts with a glowing flower (fine, near the camera)
    { model: 'tuft', density: 46, mask: tuftMask, scale: [0.7, 1.5], tints: [0xffffff, 0xf0e0ff, 0xffe8f8, 0xe8e0f8], radius: 250, breaks: 'pop', collider: 'none', slope: [0.7, 1.01] },
    // 3 · lavender boulders, thick around the pillars
    { model: 'rock', density: 4, mask: rockMask, scale: [0.6, 2.2], tints: [0xd8c8f0, 0xc8b8e8, 0xe0d0f8], radius: 600, breaks: 'shatter', slope: [0.6, 1.01] },
    // 4 · lantern trees: dense in the lantern groves, a few everywhere (coarse grid; pods ride the instances)
    { model: 'lantern', grid: 'coarse', density: 30, mask: lanternMask, scale: [0.7, 1.3], tints: [0xffffff, 0xf4ecff, 0xfff0fa], radius: 430, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 60, slope: [0.8, 1.01] },
  ],
  // W04: the Mother Tree, a 140 m glowing giant (late: placed after every older rule, their ids stay)
  giants: [{ model: 'motherTree', cell: 6000, chance: 0.6, scale: [0.85, 1.2], collider: 'segments', breaks: 'fell', hp: 90000, glow: VIOLET.glowPink, slope: 0.45, late: true }],
  // W05 (data until W05 lands): the Mother Tree is the giant above; the Lavender Arch and the Pillar Garden are built by
  // the live module (B14-b: src/features/biome-violet/structures/landmarks.ts, sites gen/violetSites.ts)
  landmarks: [
    { type: 'motherTree', weight: 2 },
    { type: 'lavenderArch', weight: 1 },
    { type: 'violetLake', weight: 1 },
    { type: 'pillarGarden', weight: 1 },
  ],
  // B14-b: built by the live module's local streamer (src/features/biome-violet/structures/*, sites gen/violetSites.ts)
  structures: [
    { id: 'violet.lodge', family: 'B14', note: 'glass lodge on a violet lake (structures/lodge.ts)' },
    { id: 'violet.walkway', family: 'B14', note: 'tree-top walkway in a lantern grove, verlet rope bridges (structures/walkway.ts + rope.ts)' },
    { id: 'violet.dome', family: 'B14', note: 'pollen research dome (structures/dome.ts)' },
  ],
  // R02 (T5): dark asphalt with lilac lines that glow faintly at night, fallen petals on the shoulders, lantern-pod lights
  road: { id: 'violet', surface: VIOLET.road, line: VIOLET.roadLine, lineGlow: 0.5, shoulder: 'petals', petals: VIOLET.petals, lights: 'lanternPod', lightColor: VIOLET.glowGold },
  // W07: pink-tinted sky, lilac haze, rosy sun and clouds; violet nights with more stars
  sky: { zenith: 0x8a7ad8, horizon: 0xf4c8e0, haze: 0xe8c8e8, sun: 0xffd8f0, cloudLit: 0xffe0f4, tintStrength: 0.8, nightDim: 0.2, starsMul: 1.2, edge: 0.6 },
  fog: { color: 0xe8c8e8, distanceMul: 0.9, ground: 0.35 },
  particles: { kind: 'pollen', density: 0.8, color: 0xffe08a },
  weather: { clear: 30, fewClouds: 25, cloudy: 15, overcast: 5, lightRain: 10, heavyRain: 2, storm: 3, fog: 10, snow: 0 },
  ambience: { bed: ['softWind', 'chimes'], birds: 0.5, insects: 0.4, night: 'crickets', wind: 0.4, music: 'violet-dream' },
  explosionStyle: 'default',
  live: 'biome-violet',
});
