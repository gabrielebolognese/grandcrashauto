import { BIOME, SURF } from '../../gen/codes';
import { sstep } from '../../gen/noise';
import { GIANT_RULES } from '../../giants/models';
import { neonDistrictAt, newNeonDistrict } from '../../neon/districts';
import { NEON, NEON_DISTRICT_COLORS } from '../../neon/kit';
import { defineBiome } from '../define';
import type { GenSample, ScatterRule, ShadeIn, ShadeOut } from '../types';

/**
 * B26 · Neon titan forest · ring 3 (fantasy), due south on the road to the Neon Realm (B23's bearing): the sky goes
 * dark for good (W07 `neon` preset, eternal night) and the forest begins. A dark forest floor laced with glowing
 * mycelium (ground style 'veins', lit in the grove colour = B23's district field, so the five colours run on into the
 * realm), rivers of liquid light (W01 rivers with an emissive water palette), glowing fungi and light-reeds tinted by
 * their grove, pollen motes. The titans themselves (1–2 km trees, parasol canopies, vines, pods, the Heart Tree,
 * felling, petal storms, pollen storms) are the live module src/features/neonforest (sites: src/terrain/neontitan).
 */

const D = newNeonDistrict();
const DM = newNeonDistrict();

// one district lookup per scatter candidate (the per-district rules share it)
let mx = NaN;
let mz = NaN;
let mi = 0;
function districtIdx(g: GenSample): number {
  if (g.ax !== mx || g.az !== mz) {
    mx = g.ax;
    mz = g.az;
    mi = neonDistrictAt(g.ax, g.az, DM, g.seed).index;
  }
  return mi;
}

function ntHeight(g: GenSample): number {
  const n = g.n;
  // a dark forest floor: long low swells, soft hills, creeks down the long valleys
  let h = 125 + 70 * n.fbm(g.ax / 8000 + 2.3, g.az / 8000 - 6.1, 3) + 20 * n.fbm(g.wx / 1400 + 4.4, g.wz / 1400 - 1.7, 2);
  h -= 38 * (1 - g.valley);
  return h * (0.35 + 0.65 * g.relief);
}

function ntShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  // the vertex colour carries the grove colour (dimmed): the 'veins' ground style lights its mycelium lines with it
  const d = neonDistrictAt(g.ax, g.az, D, g.seed);
  const n = g.n;
  const k = 0.3 + 0.1 * sstep(-0.3, 0.6, n.n(g.ax / 260 + 7.7, g.az / 260 - 3.1));
  let r = d.r * k;
  let gg = d.g * k;
  let b = d.b * k;
  if (s.ny < 0.8) {
    // steep faces: black glass
    const t = Math.min(1, (0.8 - s.ny) * 4);
    r += (0.05 - r) * t;
    gg += (0.045 - gg) * t;
    b += (0.08 - b) * t;
  }
  out.r = r * 255;
  out.g = gg * 255;
  out.b = b * 255;
  out.cover = BIOME.fungus;
  out.surf = s.ny < 0.8 ? SURF.glass : SURF.dirt;
}

const W = 0xffffff;
const STEM = 0x2a2440;

// glowing fungi (5–12 m): a dark stem under a glowing cap, a little one beside it
const neonShroom = {
  mat: 'glow' as const,
  lods: 3 as const,
  height: 9,
  breaks: 'pop' as const,
  parts: [
    { prim: 'cyl' as const, size: [0.5, 0.8, 6], color: STEM, seg: 6, glow: 0.12 },
    { prim: 'sphere' as const, size: [3.2, 1.3, 3.2], at: [0, 6.4, 0] as [number, number, number], color: W, seg: 10, glow: 0.95 },
    { prim: 'cyl' as const, size: [0.3, 0.45, 3.5], at: [2.2, 0, 1.0] as [number, number, number], color: STEM, seg: 5, minor: true },
    { prim: 'sphere' as const, size: [1.7, 0.7, 1.7], at: [2.2, 3.7, 1.0] as [number, number, number], color: W, seg: 8, glow: 1, minor: true },
  ],
};

// light-reed: a thin glowing stalk with a bulb (sways like grass, pops when hit)
const lightReed = {
  mat: 'glow' as const,
  lods: 3 as const,
  height: 14,
  breaks: 'pop' as const,
  parts: [
    { prim: 'cyl' as const, size: [0.12, 0.22, 12], color: W, seg: 5, glow: 0.5 },
    { prim: 'ico' as const, size: [0.7], at: [0, 12.4, 0] as [number, number, number], color: W, glow: 1 },
    { prim: 'cyl' as const, size: [0.1, 0.18, 8], at: [0.9, 0, 0.4] as [number, number, number], rot: [0.06, 0, -0.1] as [number, number, number], color: W, seg: 4, glow: 0.5, minor: true },
    { prim: 'ico' as const, size: [0.5], at: [1.7, 8.2, 0.9] as [number, number, number], color: W, glow: 1, minor: true },
  ],
};

// one rule per grove colour and model (the tint follows the grove; the masks share one district lookup)
const scatter: ScatterRule[] = [];
for (let k = 0; k < 5; k++) {
  const tint = [NEON_DISTRICT_COLORS[k]];
  scatter.push({
    model: 'neonShroom', density: 3, scale: [0.6, 1.4], tints: tint, breaks: 'pop', radius: 800, collider: 'trunk', bounce: 0.5,
    mask: (g) => (districtIdx(g) === k ? sstep(0.05, 0.5, g.n.n(g.ax / 380 + 1.7, g.az / 380 - 4.2)) : 0),
  });
  scatter.push({
    model: 'lightReed', density: 5, scale: [0.7, 1.5], tints: tint, breaks: 'pop', radius: 550, tilt: 0.12,
    mask: (g) => (districtIdx(g) === k ? sstep(-0.2, 0.4, g.n.n(g.ax / 210 - 6.6, g.az / 210 + 2.4)) : 0),
  });
}

export default defineBiome({
  id: 'B26',
  key: 'neontitan',
  name: 'Neon titan forest',
  icon: '🌠',
  ring: 3,
  homeBearingDeg: 180, // B23's bearing: the gateway you cross before the ring-4 Neon Realm
  weight: 1,
  relief: { min: 0, max: 400 },
  farColor: 0x1f3350,
  palette: { sand: 0x14101e, rock: 0x120e20, wetSand: 0x0c0a18, glass: NEON.glass, glow: NEON.pink, bark: 0x0a0812 },
  height: ntHeight,
  shade: ntShade,
  groundStyle: 'veins',
  snowLine: null,
  shore: 'none',
  lakes: 0.8,
  rivers: 1.4,
  // light rivers: liquid light between the roots (O01 strips draw the emissive palette)
  water: { shallow: 0xff5ad8, mid: 0x7a2bff, deep: 0x16063a, foam: 0xfff4ff, glow: 3, waves: 0.5 },
  models: { neonShroom, lightReed },
  scatter,
  // The titans are src/features/neonforest (own lattice, LODs, D03 felling). W04's neonTitan rule stays in the table
  // as a never-placed placeholder (chance 0, reach 1): removing it would shift the salts / ids of the `late` rules
  // after it (B14's mother trees would move).
  giants: [{ ...GIANT_RULES.neonTitan, chance: 0, reach: 1 }],
  // W07 owns the sky: eternal neon night from the border
  sky: { preset: 'neon', forceNight: true },
  fog: { distanceMul: 1.05 },
  particles: { kind: 'pollen', density: 0.8, color: 0xff8ae0 },
  weather: { clear: 55, fewClouds: 15, cloudy: 10, lightRain: 10, fog: 10 },
  ambience: { bed: ['synthPad', 'forestDeep'], birds: 0, insects: 0.3, night: 'hum', wind: 0.4, hum: 0.5, music: 'neon-drive' },
  explosionStyle: 'neon',
  road: { id: 'neon', surface: 0x0a0a12, edges: 'district', pulseSpeed: 60 },
  surface: { grip: 0.95 },
  live: 'neonforest',
});
