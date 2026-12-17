import { BIOME, SURF } from '../../gen/codes';
import { mix, sstep } from '../../gen/noise';
import { rgb } from '../../gen/relief';
import { SWAMP_LAST, swampLand } from '../../gen/swamp';
import { defineBiome } from '../define';
import type { GenSample, ModelPart, ShadeIn, ShadeOut } from '../types';

/**
 * B10 · Swamp & bayou · ring 1 (dramatic), home bearing 50° (north-east, past the farmland). The ground sinks into a
 * drowned cypress forest (gen/swamp.ts): a hummocky plain around sea level, wide meandering bayous, sloughs and round
 * lagoons; `wetland: true` makes every point of it below y = 0 sea-level water (O01 draws it: dark green, murky,
 * glassy). Bald cypresses 12–28 m with grey moss curtains stand in the water on their knees, reeds line the banks,
 * lily pads float in the still water, dead snags; fishing shacks on stilts with their jetties. Mud off the roads
 * (`surface.sink`: the live module sinks the player's car to the doors), mist on the water morning and night,
 * fireflies, frogs. The live module (src/features/biome-swamp) adds the bayou village, the sunken riverboat, the
 * swamp gas flash, the wisps and the planes' skid on the water.
 */

export const SWAMP_PAL = {
  water: 0x4a5a3a,
  shallow: 0x5f6f44,
  mid: 0x3f4f34,
  deep: 0x2c3a28,
  duckweed: 0x7d9a3a,
  lilyPad: 0x5f8a3a,
  mud: 0x5a4a32,
  wetMud: 0x43382a,
  cypress: 0x4f6a3a,
  moss: 0x9aa88a,
  knee: 0x6a5a44,
  wood: 0x8a7a62,
  tin: 0x9aa0a6,
  rust: 0x9a5a3a,
};

/** The swamp's land: gen/swamp.ts `swampLand` (hummocks, bayous, sloughs, ponds). */
export function swampHeight(g: GenSample): number {
  return swampLand(g.n, g.ax, g.az, g.seed);
}

// ─────────────────────────────── ground ───────────────────────────────

const C = {
  moss: rgb(0x5f6c3e),
  mossDark: rgb(0x4c5833),
  grass: rgb(0x75804a),
  mud: rgb(SWAMP_PAL.mud),
  wetMud: rgb(SWAMP_PAL.wetMud),
  bed: rgb(0x343c26),
  duckweed: rgb(SWAMP_PAL.duckweed),
  litter: rgb(0x6e5a3c),
  rock: rgb(0x6e6a5c),
};
let cr = 0;
let cg = 0;
let cb = 0;
function blend(c: [number, number, number], t: number): void {
  if (t <= 0) return;
  const k = t > 1 ? 1 : t;
  cr += (c[0] - cr) * k;
  cg += (c[1] - cg) * k;
  cb += (c[2] - cb) * k;
}

/**
 * Swamp floor: olive moss on the hummocks (firmer grass on the highest ones), brown leaf litter and mud patches,
 * dark wet mud along every waterline, an olive-black bed under the water carpeted with bright duckweed in the still
 * shallows. Cover 'mud' (V01 / the live module sink cars in it) except the grassy tops (> 1.3 m: firm ground).
 */
function swampShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const h = s.h;
  const tone = n.n(g.ax / 140 + 4.1, g.az / 140 - 2.7);
  cr = mix(C.moss[0], C.mossDark[0], 0.5 + 0.5 * tone);
  cg = mix(C.moss[1], C.mossDark[1], 0.5 + 0.5 * tone);
  cb = mix(C.moss[2], C.mossDark[2], 0.5 + 0.5 * tone);
  const firm = sstep(1.1, 1.7, h);
  blend(C.grass, firm * 0.8);
  // leaf litter + mud patches on the hummocks
  blend(C.litter, sstep(0.15, 0.55, n.n(g.ax / 26 - 3.3, g.az / 26 + 7.1)) * 0.45 * (1 - firm));
  blend(C.mud, sstep(0.0, 0.5, n.n(g.ax / 48 + 9.2, g.az / 48 - 1.4) + (s.jit - 0.5) * 0.3) * 0.6 * (1 - firm));
  // the waterline: dark wet mud
  blend(C.wetMud, 1 - sstep(0.1, 0.65, h));
  // under the water: the bed, duckweed carpets in the still shallows
  if (h < 0) {
    const d = -h;
    blend(C.bed, sstep(0.05, 0.7, d));
    const patch = sstep(-0.05, 0.35, n.n(g.ax / 34 + 1.7, g.az / 34 - 6.6) + 0.45 * n.n(g.ax / 9 - 4.2, g.az / 9 + 3.9));
    blend(C.duckweed, patch * (1 - sstep(0.45, 1.1, d)) * 0.85);
  }
  // steep bits (bayou cut banks, levee sides)
  const steep = 1 - sstep(0.55, 0.85, s.ny);
  if (steep > 0.05) blend(C.wetMud, steep * 0.7);
  if (s.ny < 0.5) blend(C.rock, (0.5 - s.ny) * 1.2);
  out.r = cr;
  out.g = cg;
  out.b = cb;
  if (firm > 0.5) {
    out.cover = BIOME.meadow;
    out.surf = SURF.grass;
  } else {
    out.cover = BIOME.mud;
    out.surf = SURF.dirt;
  }
}

// ─────────────────────────────── masks (pure) ───────────────────────────────

/** 0..1 open bayou / pond middle (no trees there: boats and planes need the lanes). */
function openWater(g: GenSample): number {
  swampLand(g.n, g.ax, g.az, g.seed);
  const inChan = 1 - sstep(SWAMP_LAST.chanW * 0.35, SWAMP_LAST.chanW * 0.85, SWAMP_LAST.chan);
  const inPond = 1 - sstep(0.55, 0.85, SWAMP_LAST.pond);
  return Math.max(inChan, inPond);
}

// per-candidate memo (the rule cascade asks several masks about one point)
let mX = NaN;
let mZ = NaN;
let mOpen = 0;
function open(g: GenSample): number {
  if (g.ax === mX && g.az === mZ) return mOpen;
  mX = g.ax;
  mZ = g.az;
  mOpen = openWater(g);
  return mOpen;
}

/** Cypresses: in the flooded forest and on the low banks (densest in 0–0.6 m of water), never mid-bayou. */
const cypressMask = (g: GenSample, h: number) => {
  const wet = sstep(2.2, 0.4, h) * sstep(-1.15, -0.55, h);
  const grove = 0.45 + 0.55 * sstep(-0.35, 0.3, g.n.n(g.ax / 520 + 6.6, g.az / 520 - 4.4));
  return wet * grove * (1 - open(g));
};
/** Knees: around the cypresses' feet in the shallows. */
const kneeMask = (g: GenSample, h: number) => sstep(0.6, 0.05, h) * sstep(-0.9, -0.4, h) * (1 - open(g)) * (0.4 + 0.6 * sstep(-0.2, 0.3, g.n.n(g.ax / 520 + 6.6, g.az / 520 - 4.4)));
/** Reeds: the waterline band of the banks. */
const reedMask = (g: GenSample, h: number) => (1 - Math.abs(h - 0.05) / 0.55) * (0.5 + 0.5 * sstep(-0.3, 0.3, g.n.n(g.ax / 60 - 2.9, g.az / 60 + 8.1)));
/** Lily pads: still water, patchy, in ponds / sloughs / flooded forest (fewer in the open bayou). */
const lilyMask = (g: GenSample, h: number) => {
  const d = -h;
  const still = sstep(0.06, 0.2, d) * (1 - sstep(1.0, 1.45, d));
  return still * sstep(-0.1, 0.35, g.n.n(g.ax / 70 + 2.2, g.az / 70 - 9.3)) * (1 - 0.6 * open(g));
};
/** Dead snags: scattered through the water and the hummocks. */
const snagMask = (g: GenSample, h: number) => sstep(2.4, 1.2, h) * (1 - open(g) * 0.7) * (0.4 + 0.6 * sstep(0, 0.5, g.n.n(g.ax / 900 - 3.1, g.az / 900 + 6.2)));
/** Fishing shacks: a dry hummock with water within ~18 m. */
const shackAccept = (g: GenSample, h: number) => {
  if (h > 2.4) return false;
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2 + 0.4;
    if (swampLand(g.n, g.ax + Math.cos(a) * 18, g.az + Math.sin(a) * 18, g.seed) < -0.15) return true;
  }
  return false;
};

// ─────────────────────────────── models ───────────────────────────────

function kneeParts(): ModelPart[] {
  const P: ModelPart[] = [];
  const K: [number, number, number, number][] = [
    [0, 0, 0.22, 0.9],
    [0.7, 0.3, 0.16, 0.6],
    [-0.5, 0.6, 0.18, 0.75],
    [0.2, -0.7, 0.14, 0.5],
    [-0.8, -0.4, 0.12, 0.42],
    [1.2, -0.5, 0.1, 0.35],
  ];
  K.forEach(([x, z, r, hh], i) => P.push({ prim: 'cone', size: [r, hh], at: [x, -0.05, z], color: i % 2 ? SWAMP_PAL.knee : 0x5a4a38, seg: 5, jitter: 0.25, minor: i > 3 }));
  return P;
}

function reedParts(): ModelPart[] {
  const P: ModelPart[] = [];
  const N = 11;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 + 0.4 * Math.sin(i * 2.3);
    const r = 0.25 + 0.35 * ((i * 7) % 5) / 5;
    const hh = 1.3 + 0.6 * (((i * 3) % 7) / 7);
    const lean = 0.08 + 0.1 * (((i * 5) % 3) / 3);
    P.push({ prim: 'box', size: [0.05, hh, 0.02], at: [Math.cos(a) * r, hh / 2, Math.sin(a) * r], rot: [Math.sin(a) * lean, a, -Math.cos(a) * lean], color: i % 3 ? 0x6f8a3e : 0x88964a });
  }
  // cattail heads
  for (const [x, z, hh] of [[0.1, 0.05, 1.75], [-0.25, 0.3, 1.55], [0.35, -0.2, 1.62], [-0.1, -0.35, 1.45]] as const) {
    P.push({ prim: 'cyl', size: [0.045, 0.045, 0.28], at: [x, hh, z], color: 0x6a4a2e, seg: 4, minor: true });
  }
  return P;
}

function lilyParts(): ModelPart[] {
  const P: ModelPart[] = [];
  // a duckweed mat under the pads (irregular flat disc), then the pads, two flowers
  P.push({ prim: 'cyl', size: [2.6, 2.6, 0.02], at: [0.3, 0.0, -0.2], color: SWAMP_PAL.duckweed, seg: 9, jitter: 0.3 });
  const L: [number, number, number][] = [
    [0, 0, 0.55],
    [0.9, 0.5, 0.45],
    [-0.8, 0.7, 0.5],
    [0.5, -0.9, 0.4],
    [-1.1, -0.6, 0.42],
    [1.5, -0.3, 0.35],
    [-0.3, 1.5, 0.38],
  ];
  L.forEach(([x, z, r], i) => P.push({ prim: 'cyl', size: [r, r, 0.03], at: [x, 0.03, z], color: i % 2 ? SWAMP_PAL.lilyPad : 0x4f7a32, seg: 7, minor: i > 4 }));
  P.push({ prim: 'ico', size: [0.14, 0.1, 0.14], at: [0.9, 0.1, 0.5], color: 0xf4e8f0, minor: true });
  P.push({ prim: 'ico', size: [0.13, 0.09, 0.13], at: [-0.8, 0.1, 0.7], color: 0xf0a8c8, minor: true });
  return P;
}

function snagParts(): ModelPart[] {
  return [
    { prim: 'cone', size: [1.0, 1.6], at: [0, 0, 0], color: 0x6e6a60, seg: 6, jitter: 0.2 },
    { prim: 'cyl', size: [0.14, 0.34, 9.5], at: [0, 0.4, 0], color: 0x8a8478, seg: 5 },
    { prim: 'cyl', size: [0.05, 0.1, 3.2], at: [0, 6.2, 0], rot: [0, 0, -0.9], color: 0x7a7468, seg: 3 },
    { prim: 'cyl', size: [0.04, 0.09, 2.6], at: [0, 7.6, 0], rot: [0.8, 0, 0.3], color: 0x7a7468, seg: 3 },
    { prim: 'cyl', size: [0.04, 0.08, 2.2], at: [0, 4.6, 0], rot: [-0.7, 0, 0.4], color: 0x7a7468, seg: 3, minor: true },
    // a last tuft of grey moss
    { prim: 'box', size: [0.7, 1.8, 0.04], at: [1.4, 5.6, 0.1], rot: [0, 0.4, 0], color: SWAMP_PAL.moss, minor: true },
  ];
}

export default defineBiome({
  id: 'B10',
  key: 'swamp',
  name: 'Swamp',
  icon: '🐊',
  ring: 1,
  homeBearingDeg: 50,
  weight: 1,
  relief: { min: -3, max: 25 },
  farColor: 0x5f6e4a,
  palette: { ...SWAMP_PAL, sand: 0x8a7a5a, rock: 0x6e6a5c },
  height: swampHeight,
  shade: swampShade,
  snowLine: null,
  shore: 'none',
  // the bayous / ponds replace W01 rivers and lakes (their levels would float above a 1 m plain); seas stay
  rivers: 0,
  lakes: 0,
  seas: 1,
  wetland: true,
  // dark green, murky (opaque at 0.35 m), glassy (waves × 0.12)
  water: { shallow: SWAMP_PAL.shallow, mid: SWAMP_PAL.mid, deep: SWAMP_PAL.deep, foam: 0xb8c0a0, waves: 0.12, clear: 0.35 },
  models: {
    // bald cypress 12–28 m (builders/cypress.ts): flared foot, flat layered crown, grey moss curtains (minor parts)
    cypress: { builder: 'cypress', mat: 'foliage', lods: 3, height: 20, breaks: 'topple', collider: 'trunk', ignite: 55, leafTint: true, tough: 1.4 },
    knee: { mat: 'rock', height: 0.9, breaks: 'shatter', parts: kneeParts(), lowRadius: 0 },
    reeds: { mat: 'foliage', height: 1.9, breaks: 'squash', parts: reedParts(), lowRadius: 0 },
    lilypad: { mat: 'foliage', height: 0.3, breaks: 'pop', parts: lilyParts() },
    snag: { mat: 'foliage', height: 10, breaks: 'topple', collider: 'trunk', ignite: 40, parts: snagParts(), ash: 0x2a2622 },
    // fishing shacks on stilts + their jetties (builders/stilthouse.ts, boardwalk.ts): solid (structures batch)
    stilthouse: { builder: 'stilthouse', mat: 'solid', height: 7, breaks: 'collapse', collider: 'box', tough: 1.3 },
    boardwalk: { builder: 'boardwalk', mat: 'solid', height: 1.5, breaks: 'shatter', collider: 'none', tough: 0.8 },
  },
  scatter: [
    // 0 · bald cypresses in the water and on the low banks (3 LODs: moss only near)
    { model: 'cypress', density: 30, mask: cypressMask, scale: [0.6, 1.4], yScale: [0.92, 1.1], tints: [0xffffff, 0xe8f0d8, 0xf4f0d0, 0xd8e4c8, 0xfff0d8], radius: 950, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 55, slope: [0.78, 1.01], alt: [-1.15, 2.2], clear: 8, sink: 0.1 },
    // 1 · cypress knees poking out of the shallows
    { model: 'knee', density: 38, mask: kneeMask, scale: [0.6, 1.6], yScale: [0.8, 1.3], tints: [0xffffff, 0xe8e0d0, 0xd8d0c0], radius: 170, breaks: 'shatter', collider: 'none', slope: [0.7, 1.01], alt: [-0.9, 0.6] },
    // 2 · reeds and cattails along every waterline
    { model: 'reeds', density: 60, mask: reedMask, scale: [0.8, 1.5], tints: [0xffffff, 0xf0f0d8, 0xe0e8c8], radius: 230, breaks: 'squash', collider: 'none', slope: [0.7, 1.01], alt: [-0.5, 0.6] },
    // 3 · lily pads + duckweed mats floating on the still water (float: y = the water level)
    { model: 'lilypad', density: 26, mask: lilyMask, scale: [0.7, 1.6], tints: [0xffffff, 0xe8f4d8, 0xf0ffe0], radius: 280, breaks: 'pop', collider: 'none', slope: [0.6, 1.01], alt: [-1.5, -0.06], float: true },
    // 4 · dead snags
    { model: 'snag', density: 1.6, mask: snagMask, scale: [0.7, 1.4], yScale: [0.8, 1.2], tints: [0xffffff, 0xe0dcd4, 0xc8c4bc], radius: 800, breaks: 'topple', collider: 'trunk', slope: [0.7, 1.01], alt: [-1.0, 2.4], tilt: 0.12 },
  ],
  clusters: [
    // a fishing shack on stilts with its jetty out over the water
    { id: 'fishingShack', chance: 0.035, footprint: 9, flatTol: 1.6, accept: shackAccept, parts: [{ model: 'stilthouse', at: [0, 0] }, { model: 'boardwalk', at: [1.4, 4.6], yaw: 0.08 }] },
  ],
  // W05: the 130 m cypress "Grandfather" and a rusted water tower (the sunken riverboat, the bayou village and the
  // pumping station are this biome's own sites: src/features/biome-swamp)
  landmarks: [
    { type: 'grandCypress', weight: 3 },
    { type: 'rustyWaterTower', weight: 1 },
  ],
  structures: [
    { id: 'swamp.village', family: 'B10', note: 'bayou village (src/features/biome-swamp/village.ts): 6–14 stilt houses that collapse into the water, plank boardwalks that break into planks, jetties with airboats, a bait shop with a fuel tank' },
    { id: 'swamp.riverboat', family: 'B10', note: 'the sunken paddle riverboat (60 m, half submerged, shatter) in a lagoon: the wisps lead to it' },
    { id: 'swamp.liftbridge', family: 'B10', note: 'B10-b lift bridge over a wide bayou (src/features/biome-swamp/liftbridge.ts): 30 m lift span, towers topple, span → ramp; W05 proxy liftBridge far' },
    { id: 'swamp.pump', family: 'B10', note: 'B10-b pumping station (src/features/biome-swamp/pump.ts): hall, 3 discharge pipes (gush / burst geysers), chimney, transformer yard, diesel tank' },
    { id: 'swamp.shack', family: 'B10', note: 'fishing shacks on stilts with a jetty (cluster fishingShack)' },
  ],
  fauna: [{ species: 'heron', herdsPerKm2: 0.6, size: [1, 4] }],
  // R02 (T5): raised levee roads, cracked asphalt with patches, wooden plank bridges, rusty guardrails, flooded dips
  road: { id: 'swamp', name: 'Levee road', icon: '🐊', surface: 0x55574f, centre: 'yellow', edge: 'none', barrier: 'rusty', bridge: 'plank', dirt: SWAMP_PAL.mud, patches: true, puddles: true, cracks: true, levee: 1.5, lamps: 'none', poles: 'wood' },
  // W07: muggy olive haze, a pale horizon, a softened sun, a hazy moon
  sky: { horizon: 0xd8dcc4, haze: 0xc8d0b8, sun: 0xffe6b0, tintStrength: 0.55, fogFarMul: 0.55, cloudsMul: 1.15, starsMul: 0.6, sunIntensityMul: 0.88, nightDim: 0.12, colors: { hemiGround: 0x4a5236 }, edge: 0.6 },
  fog: { color: 0xc8d0b8, distanceMul: 0.55, ground: 0.9, nightMist: 0.9 },
  particles: { kind: 'fireflies', density: 1.0, color: 0xd8ff7a, nightOnly: true },
  weather: { clear: 10, fewClouds: 7, cloudy: 15, overcast: 15, lightRain: 12, heavyRain: 8, storm: 8, fog: 25, snow: 0 },
  ambience: { bed: ['swamp', 'frogs'], birds: 0.5, insects: 1.0, night: 'frogs', wind: 0.1, music: 'bayou-blues' },
  explosionStyle: 'default',
  surface: { grip: 0.55, sink: 0.6 },
  live: 'biome-swamp',
});
