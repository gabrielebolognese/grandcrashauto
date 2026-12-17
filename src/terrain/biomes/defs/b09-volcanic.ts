import { BIOME, SURF } from '../../gen/codes';
import { mix, sstep } from '../../gen/noise';
import { rgb } from '../../gen/relief';
import { VS, volcanicLand, volcanicMasks } from '../../gen/volcano';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type ShadeIn, type ShadeOut } from '../types';

/**
 * B09 · Volcanic lands · ring 1 (dramatic), home bearing 250° (west-south-west, beyond the Halcyon Sea).
 * Land (gen/volcano.ts): black basalt plains ridged with old lava flows, cinder cones, glowing fissures, and 1–2
 * stratovolcanoes per 12 km cell (2–3.5 km high, 6–9 km wide, 8 gullies, a crater 300–600 m across whose flat floor
 * lies 250 m below the rim: E02's lava lake sits on it). Rivers × 1 become LAVA RIVERS (water.lava: O01's strips
 * render molten rock, waterInfo reports dry ground + `lava`, the live module burns what falls in). Seas × 0.8 with
 * black-sand shores, no lakes. Red ash sky (W07 'volcanic'), ash falling, embers winking on the ground at night.
 * Live module: src/features/biome-volcanic (volcano registry + E01 / E02 hooks, lava contact, fissure curtains).
 */

const ASH = GROUND_STYLES.indexOf('ash');
const LAVA = GROUND_STYLES.indexOf('lava');
const GLOSS = GROUND_STYLES.indexOf('gloss');
const C = {
  basalt: rgb(0x2b2a2e),
  ash: rgb(0x4a4648),
  tephra: rgb(0x66605e),
  cinder: rgb(0x6e2f26),
  cinderLight: rgb(0x8a4430),
  sulfur: rgb(0xd9c34a),
  obsidian: rgb(0x15131a),
  moss: rgb(0x5f7a3e),
  crust: rgb(0x3a1410),
  fresh: rgb(0x1e1c20),
  wall: rgb(0x4a2a22),
};

/** Volcanic land height: see gen/volcano.ts. */
export function volcanicHeight(g: GenSample): number {
  return volcanicLand(g);
}

function lerp3(r: number, gg: number, b: number, c: number[], t: number, o: number[]): void {
  o[0] = mix(r, c[0], t);
  o[1] = mix(gg, c[1], t);
  o[2] = mix(b, c[2], t);
}
const O = [0, 0, 0];

/**
 * Basalt ↔ ash mottling, pale tephra high on the cones with dark fresh flows down the gullies, red cinder cones with
 * sulfur-stained craters, glossy obsidian patches, rare moss on the old low flows, crater walls streaked with
 * sulfur, and the 'lava' ground style (black crust, glowing cracks) on crater floors and in the fissure slots.
 */
export function volcanicShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  volcanicMasks(g);
  const n = g.n;
  const ax = g.ax;
  const az = g.az;
  const h = s.h;
  const ny = s.ny;
  const jit = s.jit;
  let cover: number = BIOME.ash;
  let surf: number = SURF.gravel;
  let style = ASH;
  // ── basalt ↔ ash ──
  const t1 = n.n(ax / 140 + 4.1, az / 140 - 2.6);
  const t2 = n.n(ax / 33 - 7.3, az / 33 + 1.9);
  const k = sstep(-0.35, 0.55, t1 * 0.7 + t2 * 0.3 + (jit - 0.5) * 0.35);
  let r = mix(C.basalt[0], C.ash[0], k);
  let gg = mix(C.basalt[1], C.ash[1], k);
  let b = mix(C.basalt[2], C.ash[2], k);
  // ── high on the big cones: pale tephra, dark fresh flows down the gullies ──
  const teph = VS.cone * sstep(500, 1600, h) * (0.6 + 0.4 * sstep(-0.3, 0.4, t1));
  if (teph > 0) {
    lerp3(r, gg, b, C.tephra, teph, O);
    r = O[0];
    gg = O[1];
    b = O[2];
  }
  if (VS.gully > 0.05) {
    lerp3(r, gg, b, C.fresh, VS.gully * 0.85, O);
    r = O[0];
    gg = O[1];
    b = O[2];
  }
  // ── moss on the old low flows (rare green) ──
  const mossN = n.n(ax / 300 + 8.8, az / 300 - 5.2) + 0.3 * n.n(ax / 47, az / 47);
  const moss = sstep(0.42, 0.7, mossN) * (1 - sstep(260, 520, h)) * sstep(0.9, 0.97, ny) * (1 - sstep(0.02, 0.2, VS.cone)) * (1 - VS.cinder);
  if (moss > 0) {
    lerp3(r, gg, b, C.moss, moss * 0.85, O);
    r = O[0];
    gg = O[1];
    b = O[2];
    if (moss > 0.5) {
      cover = BIOME.meadow;
      surf = SURF.grass;
    }
  }
  // ── obsidian: glossy black glass patches ──
  const obsN = n.n(ax / 210 - 3.3, az / 210 + 7.7);
  const obs = sstep(0.58, 0.7, obsN) * (1 - moss) * (1 - VS.summit);
  if (obs > 0) {
    lerp3(r, gg, b, C.obsidian, obs, O);
    r = O[0];
    gg = O[1];
    b = O[2];
    if (obs > 0.5) {
      style = GLOSS;
      surf = SURF.glass;
      cover = BIOME.glass;
    }
  }
  // ── cinder cones: red-brown scoria, sulfur-stained craters ──
  if (VS.cinder > 0) {
    const c = sstep(0.05, 0.45, VS.cinder);
    const cl = sstep(-0.2, 0.6, t2);
    r = mix(r, mix(C.cinder[0], C.cinderLight[0], cl), c);
    gg = mix(gg, mix(C.cinder[1], C.cinderLight[1], cl), c);
    b = mix(b, mix(C.cinder[2], C.cinderLight[2], cl), c);
    if (VS.cinderCrater > 0.2) {
      lerp3(r, gg, b, C.sulfur, sstep(0.2, 0.9, VS.cinderCrater) * 0.55 * sstep(-0.2, 0.5, t2), O);
      r = O[0];
      gg = O[1];
      b = O[2];
    }
    if (c > 0.5) {
      cover = BIOME.rockyHills;
      surf = SURF.gravel;
    }
  }
  // ── the big craters: walls streaked with sulfur, the floor is molten (E02's lava lake covers it) ──
  if (VS.crater >= 0) {
    const streak = sstep(0.2, 0.7, n.n(ax / 22 + 1.1, az / 90 - 3.3));
    r = mix(C.wall[0], C.sulfur[0], streak * 0.45);
    gg = mix(C.wall[1], C.sulfur[1], streak * 0.45);
    b = mix(C.wall[2], C.sulfur[2], streak * 0.45);
    cover = BIOME.rock;
    surf = SURF.rock;
    if (VS.crater > 0.55) {
      r = C.crust[0];
      gg = C.crust[1];
      b = C.crust[2];
      style = LAVA;
      cover = BIOME.lava;
    }
  } else if (VS.summit > 0.3) {
    // sulfur on the outer rim
    const sul = sstep(0.75, 0.98, VS.summit) * sstep(0.1, 0.6, n.n(ax / 40 - 9.1, az / 40 + 2.2));
    if (sul > 0) {
      lerp3(r, gg, b, C.sulfur, sul * 0.6, O);
      r = O[0];
      gg = O[1];
      b = O[2];
    }
  }
  // ── steep faces: dark bare rock ──
  const steep = 1 - sstep(0.62, 0.8, ny);
  if (steep > 0 && VS.crater < 0) {
    lerp3(r, gg, b, C.fresh, steep * 0.7, O);
    r = O[0];
    gg = O[1];
    b = O[2];
    if (steep > 0.5) {
      cover = BIOME.rock;
      surf = SURF.rock;
    }
  }
  // ── fissures: a glowing slot between sulfur-dusted spatter ramparts ──
  if (VS.fissW > 0.02) {
    const f = sstep(0.05, 0.5, VS.fissW);
    r = mix(r, C.crust[0], f);
    gg = mix(gg, C.crust[1], f);
    b = mix(b, C.crust[2], f);
    if (f > 0.35) {
      style = LAVA;
      cover = BIOME.lava;
      surf = SURF.rock;
    }
  } else if (VS.fissD < 14) {
    const rim = (1 - sstep(6, 14, VS.fissD)) * 0.5;
    lerp3(r, gg, b, VS.fissD < 9 ? C.sulfur : C.cinder, rim, O);
    r = O[0];
    gg = O[1];
    b = O[2];
  }
  out.r = r;
  out.g = gg;
  out.b = b;
  out.cover = cover;
  out.surf = surf;
  out.style = style;
}

// ─────────────────────────────── scatter masks (pure) ───────────────────────────────

const land = (g: GenSample, h: number): number => sstep(4, 14, h) * sstep(40, 160, g.c);
/** Old low flows (where moss and dead trees survive), off the cones. */
function oldFlows(g: GenSample, h: number): number {
  const m = land(g, h) * (1 - sstep(300, 600, h));
  if (m <= 0) return 0;
  volcanicMasks(g);
  return m * (1 - sstep(0.02, 0.2, VS.cone)) * (VS.fissD < 20 ? 0 : 1);
}
function snagMask(g: GenSample, h: number): number {
  const m = oldFlows(g, h);
  return m > 0 ? m * sstep(0.1, 0.55, g.n.n(g.ax / 380 - 1.7, g.az / 380 + 9.3)) : 0;
}
function mossMask(g: GenSample, h: number): number {
  const m = oldFlows(g, h);
  return m > 0 ? m * sstep(0.42, 0.7, g.n.n(g.ax / 300 + 8.8, g.az / 300 - 5.2) + 0.3 * g.n.n(g.ax / 47, g.az / 47)) : 0;
}
/** Near the fissures and the crater rims: vents, sulfur. */
function ventMask(g: GenSample, h: number): number {
  const m = land(g, h);
  if (m <= 0) return 0;
  volcanicMasks(g);
  const fiss = VS.fissD < 60 && VS.fissD > 8 ? 1 - sstep(20, 60, VS.fissD) : 0;
  const rim = VS.crater < 0 ? sstep(0.7, 0.95, VS.summit) : 0;
  const cind = VS.cinderCrater > 0 ? 0.6 : 0;
  return m * Math.max(fiss, rim, cind);
}
function obsidianMask(g: GenSample, h: number): number {
  const m = land(g, h);
  if (m <= 0) return 0;
  return m * sstep(0.5, 0.66, g.n.n(g.ax / 210 - 3.3, g.az / 210 + 7.7));
}
function cinderMask(g: GenSample, h: number): number {
  const m = land(g, h);
  if (m <= 0) return 0;
  volcanicMasks(g);
  if (VS.crater >= 0 || VS.fissW > 0.02) return 0;
  return m * (0.25 + 0.75 * Math.max(sstep(0.05, 0.4, VS.cinder), VS.gully, sstep(0.2, 0.6, VS.cone) * 0.5));
}
function rockMask(g: GenSample, h: number): number {
  const m = land(g, h);
  if (m <= 0) return 0;
  volcanicMasks(g);
  return VS.crater >= 0 || VS.fissW > 0.02 ? 0 : m;
}
const hutAccept = (g: GenSample, h: number): boolean => h > 20 && h < 420 && g.c > 400;

export default defineBiome({
  id: 'B09',
  key: 'volcanic',
  name: 'Volcanic lands',
  icon: '🌋',
  ring: 1,
  homeBearingDeg: 250,
  weight: 1,
  relief: { min: 0, max: 3600 },
  farColor: 0x3a3236,
  palette: {
    basalt: 0x2b2a2e,
    ash: 0x4a4648,
    cinder: 0x6e2f26,
    sulfur: 0xd9c34a,
    obsidian: 0x15131a,
    moss: 0x5f7a3e,
    lavaCore: 0xffd36a,
    lava: 0xff7a1a,
    crust: 0x3a1410,
    steam: 0xe8e8ec,
    rock: 0x2b2a2e,
    sand: 0x2e2a2c,
  },
  height: volcanicHeight,
  shade: volcanicShade,
  groundStyle: 'ash',
  snowLine: null,
  shore: 'lava',
  seas: 0.8,
  lakes: 0,
  rivers: 1,
  // the seas are dark volcanic water; `lava: true` turns the RIVERS into molten rock (O01 strips + waterInfo)
  water: { shallow: 0x3c5a5c, mid: 0x1e3a40, deep: 0x0c1c22, foam: 0xd8d4cc, lava: true, waves: 0.9 },
  models: {
    // a charred dead tree: black trunk, stubby broken branches
    snag: {
      mat: 'foliage',
      height: 7,
      breaks: 'burn',
      collider: 'trunk',
      ash: 0x161414,
      parts: [
        { prim: 'cyl', size: [0.12, 0.26, 6.6], at: [0, 0, 0], color: 0x1c1a1a, seg: 5, jitter: 0.08 },
        { prim: 'cyl', size: [0.05, 0.1, 2.2], at: [0.1, 3.4, 0], rot: [0, 0, -0.9], color: 0x221e1c, seg: 4 },
        { prim: 'cyl', size: [0.04, 0.08, 1.7], at: [-0.08, 4.6, 0.05], rot: [0.3, 0, 0.8], color: 0x1e1b1a, seg: 4 },
        { prim: 'cyl', size: [0.03, 0.06, 1.2], at: [0, 5.4, -0.05], rot: [-0.7, 0, 0.2], color: 0x26211e, seg: 3, minor: true },
      ],
    },
    // a fumarole: a sulfur-crusted mound with a dark vent mouth (the live module puffs steam out of the near ones)
    fumarole: {
      mat: 'rock',
      height: 1.4,
      breaks: 'shatter',
      collider: 'none',
      parts: [
        { prim: 'blob', size: [1.9, 0.75, 1.7], at: [0, 0.2, 0], color: 0xb8a042, jitter: 0.3 },
        { prim: 'blob', size: [1.1, 0.5, 1.0], at: [0.2, 0.62, 0.1], color: 0xd9c34a, jitter: 0.25 },
        { prim: 'cyl', size: [0.38, 0.5, 0.5], at: [0.2, 0.7, 0.1], color: 0x2a1a14, seg: 6 },
        { prim: 'blob', size: [0.9, 0.3, 0.8], at: [-1.3, 0.1, 0.6], color: 0xe6d466, jitter: 0.3, minor: true },
      ],
    },
    // an obsidian outcrop: glassy black shards (they shatter)
    obsidian: {
      mat: 'glass',
      height: 2.6,
      breaks: 'shatter',
      collider: 'hull',
      parts: [
        { prim: 'ico', size: [1.1, 2.4, 0.9], at: [0, 1.1, 0], rot: [0.1, 0.4, -0.12], color: 0x1a1720, jitter: 0.35 },
        { prim: 'ico', size: [0.7, 1.5, 0.6], at: [1.1, 0.6, 0.4], rot: [0.2, 1.1, 0.35], color: 0x221d2a, jitter: 0.35 },
        { prim: 'ico', size: [0.5, 1.0, 0.5], at: [-0.9, 0.4, -0.5], rot: [-0.3, 2.2, -0.3], color: 0x15131a, jitter: 0.3, minor: true },
      ],
    },
    // a sulfur crust: flat bright yellow patches
    sulfur: {
      mat: 'rock',
      height: 0.2,
      breaks: 'pop',
      parts: [
        { prim: 'blob', size: [2.2, 0.16, 1.6], at: [0, 0.02, 0], color: 0xd9c34a, jitter: 0.4 },
        { prim: 'blob', size: [1.2, 0.14, 0.9], at: [1.6, 0.02, 0.8], color: 0xe8d45a, jitter: 0.4, minor: true },
      ],
    },
    // a lava-viewing / observatory hut: corrugated shed, a dome, an antenna (clusters on the plains)
    hut: {
      mat: 'solid',
      height: 5,
      breaks: 'squash',
      collider: 'box',
      ignite: 24,
      tough: 2.2,
      parts: [
        { prim: 'box', size: [5, 2.8, 4], at: [0, 1.4, 0], color: 0xb8b4ac },
        { prim: 'box', size: [5.4, 0.2, 4.4], at: [0, 2.9, 0], color: 0x5a5a60 },
        { prim: 'sphere', size: [1.3], at: [-1.2, 3.1, 0], color: 0xe8e8ec, seg: 8 },
        { prim: 'cyl', size: [0.05, 0.05, 3.2], at: [1.8, 2.9, -1.4], color: 0x8a8a90, seg: 4 },
        { prim: 'box', size: [0.9, 1.9, 0.08], at: [1.2, 0.95, 2.02], color: 0xff7a1a },
        { prim: 'box', size: [1.2, 0.6, 0.08], at: [-1, 1.7, 2.02], color: 0x2a3440, glow: 0.6 },
      ],
    },
  },
  scatter: [
    // 0 · charred snags on the old flows
    { model: 'snag', density: 0.7, mask: snagMask, scale: [0.6, 1.3], yScale: [0.8, 1.2], radius: 900, breaks: 'burn', collider: 'trunk', slope: [0.8, 1.01], tilt: 0.12 },
    // 1 · fumaroles near the fissures, rims and cinder craters
    { model: 'fumarole', density: 0.35, grid: 'coarse', mask: ventMask, scale: [0.8, 1.8], radius: 900, breaks: 'shatter', collider: 'none', slope: [0.7, 1.01], sink: 0.2 },
    // 2 · obsidian outcrops
    { model: 'obsidian', density: 0.45, grid: 'coarse', mask: obsidianMask, scale: [0.7, 2.2], radius: 1100, breaks: 'shatter', collider: 'hull', slope: [0.6, 1.01], sink: 0.3, tilt: 0.25 },
    // 3 · sulfur crusts around the vents
    { model: 'sulfur', density: 1.6, mask: ventMask, scale: [0.6, 1.6], radius: 360, breaks: 'pop', collider: 'none', slope: [0.75, 1.01], sink: 0.02 },
    // 4 · cinder boulders (red scoria) on the cones and down the gullies
    { model: 'boulder', density: 1.1, grid: 'coarse', mask: cinderMask, scale: [0.5, 2.4], yScale: [0.7, 1.05], tints: [0x8a4a3a, 0x6e3a30, 0x5a3430, 0x7a5048], radius: 1300, breaks: 'shatter', collider: 'hull', slope: [0.55, 1.01], sink: 0.35, tilt: 0.35 },
    // 5 · black lava rocks everywhere
    { model: 'rock', density: 4, mask: rockMask, scale: [0.4, 1.3], tints: [0x4a4648, 0x3a383c, 0x56504e], radius: 380, breaks: 'shatter', slope: [0.65, 1.01], sink: 0.12, tilt: 0.45 },
    // 6 · moss cushions on the old flows
    { model: 'bush', density: 6, mask: mossMask, scale: [0.4, 0.9], yScale: [0.25, 0.45], tints: [0x7a9a4e, 0x6a8a44, 0x8aa85a], radius: 360, breaks: 'pop', slope: [0.85, 1.01] },
  ],
  clusters: [
    // observatory / lava-viewing huts on the plains
    { id: 'hut', chance: 0.008, footprint: 9, flatTol: 2.6, accept: hutAccept, parts: [{ model: 'hut', at: [0, 0] }] },
  ],
  landmarks: [
    { type: 'obsidianSpire', weight: 3 },
    { type: 'coolingTowers', weight: 1 },
    { type: 'obsTower', weight: 1 },
  ],
  structures: [
    { id: 'volcanic.volcano', family: 'B09', note: 'stratovolcanoes 2–3.5 km (gen/volcano.ts), registry + E01 / E02 hooks (src/features/biome-volcanic)' },
    { id: 'volcanic.fissure', family: 'B09', note: 'glowing fissures; a big bomb tears one open into a lava curtain (live module)' },
    { id: 'volcanic.geothermal', family: 'B09', note: 'geothermal plant: cooling towers (W05 coolingTowers landmark), steam pipes (live module)' },
  ],
  // R02 (T5): black asphalt on basalt with orange edge lines, red cinder dirt tracks
  road: { id: 'volcanic', name: 'Basalt road', icon: '🌋', surface: 0x1f1e22, edges: 0xff7a1a, shoulder: 0x7a3a2a, barrier: 'none', bridge: 'girder', lamps: 'none', dirt: 0x7a3a2a, steam: true },
  // W07: the red ash sky (zenith #5a2a2a, horizon #c25a3a, fog ×0.75, the sun ×2.4 at 60 %, lava-lit cloud bases,
  // falling ash): the same preset E01's eruptions push anywhere, so an eruption's sky matches the land
  sky: { preset: 'volcanic' },
  fog: { color: 0x7a3e32, distanceMul: 0.75, ground: 0.25 },
  particles: { kind: 'ash', density: 0.6 },
  weather: { clear: 15, fewClouds: 15, cloudy: 20, overcast: 20, lightRain: 5, heavyRain: 3, storm: 12, fog: 10, snow: 0 },
  ambience: { bed: ['rumble', 'lavaBubble'], birds: 0, insects: 0, night: 'rumble', wind: 0.4, hum: 0, music: 'magma-drone' },
  explosionStyle: 'ash',
  live: 'biome-volcanic',
});
