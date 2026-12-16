import { BIOME, SURF } from '../../gen/codes';
import { sstep } from '../../gen/noise';
import { titanGround } from '../../titans/lattice';
import { landmarkClear, landmarkGround, landmarkShadeCode } from '../../titans/landmarks';
import { defineBiome } from '../define';
import type { GenSample, ModelPart, ShadeIn, ShadeOut } from '../types';

/**
 * B16 · Titan trees · ring 3 (fantasy), due north. A green-twilight forest floor (100–300 m, soft swells, creeks in
 * the long valleys) with root ridges radiating from every titan (src/terrain/titans/lattice.ts `titanGround`), ordinary
 * trees reading as moss between them, 20 m ferns, house-sized fallen leaves, root arches and glowing mushrooms. The
 * titans themselves (2–4 km trees, canopy cities, branch airstrips, spiral roads, felling, limb snaps, leaf storms)
 * are the live module src/features/biome-titans (TODO(W04): its giants may take the far bands over).
 */

const BARK = 0x6a4a32;
const BARK_DEEP = 0x4a3222;
const MOSS = 0x5f7a3e;
const ROOT = 0x5a3e2a;
const LEAF = 0x3f8a3a;
const LEAF_LIGHT = 0x6ab04a;
const FLOOR = 0x3a4a2a;
const FERN = 0x4f7a3a;

function titansHeight(g: GenSample): number {
  const n = g.n;
  // gentle forest floor: broad swells (100–300 m) and soft hills
  let h = 185 + 80 * n.fbm(g.ax / 9000 + 7.1, g.az / 9000 - 3.3, 3) + 24 * n.fbm(g.wx / 1500 - 2.2, g.wz / 1500 + 5.5, 2);
  // creeks run down the long valleys
  h -= 40 * (1 - g.valley);
  // root ridges and the mound at every titan's foot
  // (× a forest-depth fade: lattice candidates outside the forest, where no titan stands, leave no ridges)
  const k = sstep(0.35, 0.85, g.w);
  const hNat = h * (0.35 + 0.65 * g.relief) + titanGround(g.ax, g.az, g.seed) * g.relief * k;
  if (k <= 0) return hNat;
  // B16-b landmarks: the fallen titan bridge's gorge + benches, the stump arena's floor, the Root Gate's road
  const hl = landmarkGround(g.ax, g.az, g.seed, hNat);
  return hNat + (hl - hNat) * k;
}

/** B16-b: scatter clearance (bridge benches, stump arenas, Root Gate roads). */
const clear = (g: GenSample) => landmarkClear(g.ax, g.az, g.seed);

function titansShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  // dark moss floor, lighter clearings, leaf litter, root-brown ridges, bark on steep faces
  const patch = 0.5 + 0.5 * n.n(g.ax / 320 + 1.3, g.az / 320 - 4.1);
  const litter = sstep(0.25, 0.7, n.n(g.ax / 90 - 7.7, g.az / 90 + 2.9));
  let r = 58 + 22 * patch + 40 * litter * 0.5;
  let gg = 74 + 30 * patch + 8 * litter;
  let b = 42 + 10 * patch;
  const ridge = sstep(6, 30, titanGround(g.ax, g.az, g.seed) * sstep(0.35, 0.85, g.w));
  if (ridge > 0) {
    // root ridges: brown bark with moss on top
    const k = ridge * (0.55 + 0.45 * (1 - s.ny));
    r += (90 - r) * k;
    gg += (62 - gg) * k;
    b += (42 - b) * k;
  }
  if (s.ny < 0.82) {
    const k = Math.min(1, (0.82 - s.ny) * 4);
    r += (82 - r) * k;
    gg += (60 - gg) * k;
    b += (40 - b) * k;
  }
  // B16-b: a hollow stump's arena floor: packed dark loam, rings of pale leaf litter, moss toward the wall
  let arena = false;
  if (landmarkShadeCode(g.ax, g.az, g.seed) === 1 && s.ny > 0.9) {
    arena = true;
    const ring = 0.5 + 0.5 * Math.sin(Math.sqrt(g.ax * g.ax + g.az * g.az) * 0.21 + n.n(g.ax / 40, g.az / 40) * 2.2);
    r = 92 + 26 * ring * litter;
    gg = 70 + 16 * ring * litter + 10 * patch;
    b = 50 + 8 * ring;
  }
  const j = 0.92 + 0.16 * s.jit;
  out.r = r * j;
  out.g = gg * j;
  out.b = b * j;
  out.cover = BIOME.forest;
  out.surf = arena || ridge > 0.5 || s.ny < 0.8 ? SURF.dirt : SURF.grass;
}

// ── models ──
/** Euler XYZ of "yaw a about +Y, then tilt θ about the part's own lateral axis" (= Ry(a)·Rx(θ)). */
function yawTilt(a: number, t: number): [number, number, number] {
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  const ct = Math.cos(t);
  const st = Math.sin(t);
  return [Math.atan2(st, ca * ct), Math.asin(Math.max(-1, Math.min(1, sa * ct))), Math.atan2(-sa * st, ca)];
}

// giant fern: a stub and an arching fan of fronds (10–20 m with the rule's scale): each frond rises out of the crown
// (inner box) and droops at its end (outer box)
const fernFronds: ModelPart[] = [];
for (let k = 0; k < 9; k++) {
  const a = (k / 9) * Math.PI * 2 + 0.2 * (k % 2);
  const e = 0.75 - 0.18 * (k % 3); // elevation of the inner half (rad above horizontal)
  const L = 4.2 - 0.5 * (k % 2);
  const ce = Math.cos(e), se = Math.sin(e);
  const sa = Math.sin(a), ca = Math.cos(a);
  const ix = sa * ce * L, iy = 2.3 + se * L, iz = ca * ce * L; // end of the inner half
  fernFronds.push({ prim: 'box', size: [1.25, 0.12, L], at: [ix * 0.5, 2.3 + se * L * 0.5, iz * 0.5], rot: yawTilt(a, -e), color: k % 2 ? FERN : 0x5f8c42 });
  const e2 = -0.35; // the outer half droops
  const c2 = Math.cos(e2), s2 = Math.sin(e2);
  fernFronds.push({
    prim: 'box', size: [1.05, 0.1, L * 0.9], at: [ix + sa * c2 * L * 0.45, iy + s2 * L * 0.45, iz + ca * c2 * L * 0.45], rot: yawTilt(a, -e2),
    color: k % 2 ? 0x5f8c42 : FERN, minor: k % 3 === 2,
  });
}
const fern = { mat: 'foliage' as const, lods: 3 as const, height: 9, breaks: 'topple' as const, parts: [{ prim: 'cyl' as const, size: [0.45, 0.7, 2.4], color: BARK_DEEP, seg: 6 }, ...fernFronds] };

// fallen leaf: house-sized, flat, curled at the edges
const fallenLeaf = {
  mat: 'rock' as const,
  height: 1.5,
  breaks: 'squash' as const,
  parts: [
    { prim: 'blob' as const, size: [5.5, 0.55, 9.5], at: [0, 0.3, 0] as [number, number, number], color: 0xb0662e, jitter: 0.12 },
    { prim: 'box' as const, size: [0.5, 0.35, 17], at: [0, 0.6, 0] as [number, number, number], color: 0x8a4a22, minor: true },
  ],
};

// root arch: a buried bark ring (an arch you can drive under)
const rootArch = {
  mat: 'rock' as const,
  height: 12,
  breaks: 'shatter' as const,
  parts: [
    { prim: 'torus' as const, size: [12, 2.6], at: [0, 0, 0] as [number, number, number], rot: [0, 0, 0] as [number, number, number], color: ROOT, seg: 14, jitter: 0.1 },
    { prim: 'torus' as const, size: [12.2, 1.2], at: [0, 0, 0.9] as [number, number, number], color: MOSS, seg: 10, minor: true },
  ],
};

// glowing mushrooms in the twilight
const shroom = {
  mat: 'glow' as const,
  lods: 3 as const,
  height: 4.5,
  breaks: 'pop' as const,
  parts: [
    { prim: 'cyl' as const, size: [0.35, 0.5, 3.4], color: 0xe8e0c8, seg: 7, glow: 0.15 },
    { prim: 'sphere' as const, size: [2.2, 1.0, 2.2], at: [0, 3.6, 0] as [number, number, number], color: 0xc8f0a0, seg: 10, glow: 0.7 },
    { prim: 'cyl' as const, size: [0.22, 0.32, 2.0], at: [1.6, 0, 0.6] as [number, number, number], color: 0xe8e0c8, seg: 6, minor: true },
    { prim: 'sphere' as const, size: [1.2, 0.55, 1.2], at: [1.6, 2.1, 0.6] as [number, number, number], color: 0xa8e8ff, seg: 8, glow: 0.8, minor: true },
  ],
};

export default defineBiome({
  id: 'B16',
  key: 'titans',
  name: 'Titan trees',
  icon: '🌳',
  ring: 3,
  homeBearingDeg: 0,
  weight: 1,
  relief: { min: 50, max: 400 },
  farColor: 0x4a6a3e,
  palette: {
    bark: BARK, barkDeep: BARK_DEEP, barkMoss: MOSS, root: ROOT, leaf: LEAF, leafLight: LEAF_LIGHT, leafShade: 0x2a5a2e,
    floor: FLOOR, fern: FERN, cityWhite: 0xf0e8d8, roof: 0xc8643a, window: 0xffd08a, sand: 0x9a8a62, rock: 0x6a5a48,
  },
  height: titansHeight,
  shade: titansShade,
  groundStyle: 'standard',
  snowLine: null,
  shore: 'beach',
  seas: 0.45,
  lakes: 0.8,
  rivers: 1.35,
  water: { shallow: 0x5f8a5a, mid: 0x3c6a4a, deep: 0x1f4434, foam: 0xd8e8c8, waves: 0.6 },
  models: { fern, fallenLeaf, rootArch, shroom },
  scatter: [
    // ordinary trees: moss between the roots
    { model: 'pine', density: 46, scale: [0.85, 1.5], tints: [0xffffff, 0xd8f0c8, 0xc0d8b0], radius: 900, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 45, mask: clear },
    { model: 'round', density: 30, scale: [0.9, 1.6], tints: [0xffffff, 0xd0f0b8, 0xb8e0a0], radius: 850, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 45, mask: (g) => (0.4 + 0.6 * (0.5 + 0.5 * g.n.n(g.ax / 400 + 3.3, g.az / 400 - 1.1))) * clear(g) },
    { model: 'fern', density: 10, scale: [1.1, 2.2], tints: [0xffffff, 0xd8f0c0, 0xb0d890], radius: 700, breaks: 'topple', collider: 'trunk', tilt: 0.12, sink: 0.4, mask: clear },
    { model: 'fallenLeaf', grid: 'coarse', density: 2.2, scale: [0.8, 1.7], tints: [0xffffff, 0xffd8a0, 0xd8e890, 0xe89a60], radius: 650, breaks: 'squash', tilt: 0.08, sink: 0.2, slope: [0.85, 1.01], mask: clear },
    { model: 'rootArch', grid: 'coarse', density: 0.7, scale: [1, 2.4], radius: 1100, breaks: 'shatter', collider: 'none', sink: 1.5, tilt: 0.06, shadow: true, mask: (g) => sstep(0.1, 0.6, g.n.n(g.ax / 700 - 5.5, g.az / 700 + 8.2)) * clear(g) },
    { model: 'shroom', density: 4, scale: [0.8, 2.6], tints: [0xffffff, 0xd8ffd0, 0xd0e8ff, 0xffe0f0], radius: 600, breaks: 'pop', collider: 'trunk', bounce: 0.6, mask: (g) => landmarkClear(g.ax, g.az, g.seed, true) },
    { model: 'bush', density: 14, scale: [0.9, 1.6], tints: [0xd8f0c0, 0xc0e0a8], radius: 500, breaks: 'squash', mask: clear },
    // B16-b: the glowing ring on a hollow stump's arena floor (0 everywhere else: one cheap test per candidate)
    { model: 'shroom', density: 22, scale: [1.6, 4.2], tints: [0xffffff, 0xd0e8ff, 0xffe0f0, 0xd8ffd0], radius: 900, breaks: 'pop', collider: 'trunk', bounce: 0.6, mask: (g) => (landmarkShadeCode(g.ax, g.az, g.seed) === 1 ? landmarkClear(g.ax, g.az, g.seed, true) : 0) },
  ],
  // the titans, canopy cities, airstrips, spiral roads: src/features/biome-titans. W04's default titan giants are
  // off here (they would stand between ours); W04's `giant` commands reach ours through ctx.features.titans (asked T3).
  giants: [],
  landmarks: [
    { type: 'titans.eldest', weight: 1 },
    { type: 'titans.fallenBridge', weight: 1 },
    { type: 'titans.stumpArena', weight: 1 },
    { type: 'titans.rootGate', weight: 1 },
  ],
  road: { id: 'titans', asphalt: 0x3e3e40, shoulder: 0x6a4a32, spiral: 'spiral' },
  sky: { preset: 'titans', zenith: 0x3a7ad8, horizon: 0xd0e8e0, underCanopy: 0x9ab89a, godRays: true, night: { cityGlow: true, stars: true } },
  fog: { color: 0x9ab89a, distanceMul: 0.85, ground: 0.4 },
  particles: { kind: 'leaves', density: 0.6, color: 0x8ab04a },
  weather: { clear: 25, fewClouds: 25, cloudy: 15, overcast: 10, lightRain: 12, heavyRain: 4, storm: 4, fog: 5 },
  ambience: { bed: ['forestDeep', 'canopyWind'], birds: 0.7, insects: 0.5, night: 'owls', wind: 0.6, music: 'titan-hymn' },
  explosionStyle: 'default',
  surface: { grip: 0.95 },
  live: 'biome-titans',
});
