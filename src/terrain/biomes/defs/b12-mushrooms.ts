import { BIOME, SURF } from '../../gen/codes';
import { mix, sstep } from '../../gen/noise';
import { rgb, type RGB } from '../../gen/relief';
import { GIANT_RULES, registerGiantModel, type GiantPart } from '../../giants/models';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type GiantRule, type ModelPart, type ShadeIn, type ShadeOut } from '../types';

/**
 * B12 · Giant mushroom forest · ring 2 (uncanny), south past the Halcyon Sea. Soft rolling moss hills (100–400 m) with
 * damp hollows (lakes × 1.6, faintly glowing ponds) and fungus cliffs (40–90 m steps) stepped with shelf fungi. The
 * trees give way to mushrooms, then the mushrooms get BIG: W04 parasols 100–400 m on pale stems (bouncy caps,
 * restitution 0.92, `fell`), clusters of 60–180 m bell caps, and per 16 km the ELDER PARASOL (450 m, a 300 m cap you
 * can land on). Small glowing parasols, violet bell clusters, teal night-markers, puffballs 3–9 m (they pop into spore
 * clouds), fungus fans, fallen caps. Ground style 'mycelium': moss by day, glowing mycelium threads at night. Live
 * module src/features/biome-mushrooms: trampoline caps, puffball spore clouds + chains, the cap slam burst.
 */

const PAL = {
  moss: 0x5a6a4a,
  earth: 0x4a3f36,
  stem: 0xefe3cf,
  stemShade: 0xcdbfae,
  capRed: 0xd4483c,
  capOrange: 0xe88a3a,
  capViolet: 0x8a5ab8,
  capTeal: 0x3aa6a0,
  spots: 0xfff6ea,
  gillPink: 0xff9ae0,
  gillCyan: 0x7af0ff,
  mycelium: 0xb8f0ff,
  spore: 0xc8ff9a,
};

const MYC = GROUND_STYLES.indexOf('mycelium');

// ─────────────────────────────── land (pure) ───────────────────────────────

/** Mushroom land: soft rolling hills (fbm + a low ridged swell) + fungus cliffs along an fbm contour. */
export function mushroomHeight(g: GenSample): number {
  const n = g.n;
  let h = 190 + 120 * n.fbm(g.wx / 5200 + 1.1, g.wz / 5200 - 3.3, 4);
  h += 90 * Math.pow(n.ridged(g.wx / 2600 + 7.7, g.wz / 2600 + 2.9, 3), 1.6);
  h += 5 * n.fbm(g.ax / 160 + 3.3, g.az / 160 - 1.1, 2);
  const fade = sstep(200, 2500, g.c) * sstep(1500, 5000, g.flat);
  if (fade > 0) {
    // fungus cliffs: a 40–90 m step along a contour (shelf fungi climb them)
    const cf = n.fbm(g.ax / 1800 + 4.4, g.az / 1800 - 9.9, 3);
    const H = 40 + 50 * (0.5 + 0.5 * n.n(g.ax / 3000 - 2.2, g.az / 3000 + 5.1));
    h += H * sstep(0.18, 0.23, cf) * fade;
  }
  const plate = sstep(0, 2200, g.c) * sstep(300, 3000, g.flat);
  return 1 + (h - 1) * plate;
}

const C = {
  moss: rgb(PAL.moss),
  mossHi: rgb(0x6f7f52),
  mossDark: rgb(0x46553a),
  earth: rgb(PAL.earth),
  damp: rgb(0x3a332c),
  cliff: rgb(0x55493e),
  shelf: rgb(0xb06a32),
  lilac: rgb(0x7a6a80),
};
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

/** Moss (mycelium style) with damp earth patches, darker damp hollows by the ponds, dark earth cliffs. */
export function mushroomShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const ax = g.ax;
  const az = g.az;
  const t = n.n(ax / 300 + 1.7, az / 300 - 6.1);
  cr = mix(C.moss[0], C.mossHi[0], 0.5 + 0.5 * t);
  cg = mix(C.moss[1], C.mossHi[1], 0.5 + 0.5 * t);
  cb = mix(C.moss[2], C.mossHi[2], 0.5 + 0.5 * t);
  blend(C.mossDark, sstep(0.2, 0.6, n.n(ax / 70 - 2.9, az / 70 + 4.1)) * 0.5);
  blend(C.earth, sstep(0.35, 0.7, n.n(ax / 180 + 8.1, az / 180 + 0.3)) * 0.55);
  // a lilac cast in the far hollows (spore haze settling)
  blend(C.lilac, sstep(0.45, 0.8, n.n(ax / 900 - 4.4, az / 900 + 3.3)) * 0.18);
  let cover: number = BIOME.fungus;
  let surf: number = SURF.grass;
  let style = MYC;
  // damp hollows round the ponds and along the rivers
  const wet = Math.max(Number.isFinite(s.lake) ? 1 - sstep(1, 8, s.h - s.lake) : 0, 1 - sstep(20, 120, g.river));
  if (wet > 0.02) {
    blend(C.damp, wet * 0.75);
    if (wet > 0.6) surf = SURF.dirt;
  }
  // cliffs: dark damp earth, orange shelf-fungus streaks
  const steep = 1 - sstep(0.5, 0.8, s.ny);
  if (steep > 0.02) {
    blend(C.cliff, steep);
    blend(C.shelf, steep * sstep(0.55, 0.85, n.n(ax / 9 + 1.3, (az + s.h * 3) / 9 - 2.2)) * 0.6);
    if (steep > 0.55) {
      cover = BIOME.rock;
      surf = SURF.rock;
      style = 0;
    }
  }
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = cover;
  out.surf = surf;
  out.style = style;
}

// ─────────────────────────────── giants: bell clusters + the Elder Parasol ───────────────────────────────

/** A cluster of 4 bell-capped giants (120 m at scale 1): cream stems, violet bells, cyan gill rims glowing at night. */
function bellCluster() {
  const parts: GiantPart[] = [];
  const B: [number, number, number, number][] = [
    [0, 0, 120, 1],
    [34, 18, 92, 0.8],
    [-30, 26, 74, 0.7],
    [8, -36, 58, 0.6],
  ];
  for (const [x, z, h, r] of B) {
    const lean = x * 0.004;
    const tx = x + lean * h;
    parts.push({ k: 'tube', a: [x, 0, z], b: [tx, h - 12 * r, z], r0: 7 * r, r1: 5 * r, seg: 8, color: PAL.stem, jitter: 0.05 });
    // bell: tall dome (lathe profile r, y from the top down to the flared rim)
    parts.push({ k: 'lathe', c: [tx, h - 22 * r, z], prof: [0, 30 * r, 14 * r, 28 * r, 24 * r, 20 * r, 30 * r, 6 * r, 34 * r, -4 * r, 31 * r, -6 * r], seg: 12, color: r > 0.75 ? PAL.capViolet : 0xa77ad0, jitter: 0.03 });
    parts.push({ k: 'torus', c: [tx, h - 26 * r, z], s: [31 * r, 2.2 * r, 0], seg: 12, color: PAL.gillCyan, glow: 1, minor: true, col: false });
  }
  return {
    height: 150,
    radius: 46,
    parts,
    glowAt: [0, 110, 0] as [number, number, number],
    glowColor: PAL.gillCyan,
    glowSize: 110,
    material: 'soft' as const,
    surface: 'foliage' as const,
    lieDrop: 6,
  };
}
registerGiantModel('bellcluster', bellCluster());

/** Bell clusters (B12): cell 900 m, 60–180 m, bouncy, they collapse. `latest`: appended after every other rule (gen.ts). */
export const BELL_RULE: GiantRule = { model: 'bellcluster', cell: 900, chance: 0.55, scale: [0.5, 1.2], collider: 'segments', breaks: 'collapse', hp: 22000, bounce: 0.92, glow: PAL.gillCyan, glowShare: 0.7, reach: 14000, latest: true };
/** The Elder Parasol (B12): one per 16 km cell, the 266 m parasol at × 1.7 = 450 m, a 360 m cap. */
export const ELDER_RULE: GiantRule = { model: 'parasol', cell: 16000, chance: 0.9, scale: [1.68, 1.72], collider: 'segments', breaks: 'fell', hp: 80000, bounce: 0.92, glow: 0xffa6e0, reach: 40000, slope: 0.35, latest: true, elder: true };

/**
 * Shelf stair (B12 task): a 70 m mossy stump at a fungus cliff with six bracket shelves (20–44 m wide at scale 1)
 * spiralling up it: platforms stepping up the cliff face (land a plane on one, turbo-jump shelf to shelf). Shatters.
 */
function shelfStair() {
  const parts: GiantPart[] = [
    { k: 'blob', c: [0, 2, 0], s: [14, 8, 13], seg: 1, color: 0x4a3f36, jitter: 0.3 },
    { k: 'tube', a: [0, -6, 0], b: [3, 40, 2], r0: 9, r1: 7, seg: 8, color: 0x5a4a3a, jitter: 0.12 },
    { k: 'tube', a: [3, 38, 2], b: [1, 66, 0], r0: 7, r1: 4.5, seg: 7, color: 0x5a4a3a, jitter: 0.12 },
    { k: 'blob', c: [1, 67, 0], s: [7, 3, 7], seg: 1, color: PAL.moss, jitter: 0.35, col: false },
  ];
  const BAND = [PAL.capOrange, 0xf0a860, 0xd07030];
  for (let i = 0; i < 6; i++) {
    const y = 8 + i * 11;
    const a = i * 1.9 + 0.3;
    const R = 22 - i * 2;
    const ox = Math.cos(a) * R * 0.55;
    const oz = Math.sin(a) * R * 0.55;
    // a flat bracket (r, y pairs, top → rim → under): the collider is its drum, a flat landing deck
    parts.push({ k: 'lathe', c: [ox, y, oz], prof: [0, 2.6, R * 0.6, 2.2, R * 0.92, 0.9, R, -0.4, R * 0.9, -1.4, 0, -1.8], seg: 12, color: BAND[i % 3], jitter: 0.05 });
    // the underside glows faint orange at night, growth bands on top
    parts.push({ k: 'lathe', c: [ox, y - 0.1, oz], prof: [R * 0.9, -1.4, R * 0.5, -1.7, 0, -1.9], seg: 12, color: 0xffb070, glow: 0.45, minor: true, col: false });
    parts.push({ k: 'torus', c: [ox, y + 1.4, oz], s: [R * 0.75, 0.5, 0], seg: 14, color: 0xf8d0a0, minor: true, col: false });
  }
  return { height: 70, radius: 14, parts, glowAt: [0, 40, 0] as [number, number, number], glowColor: 0xffa860, glowSize: 70, material: 'soft' as const, surface: 'foliage' as const, lieDrop: 6 };
}
registerGiantModel('shelfstair', shelfStair());

/** On the fungus-cliff band (the same contour mushroomHeight steps along), where the cliffs are in full. */
function onCliff(g: GenSample): boolean {
  if (sstep(200, 2500, g.c) * sstep(1500, 5000, g.flat) < 0.6) return false;
  const cf = g.n.fbm(g.ax / 1800 + 4.4, g.az / 1800 - 9.9, 3);
  return cf > 0.165 && cf < 0.245;
}
/** Shelf stairs (B12): cell 700 m, only on the cliff band (slope test off: they stand ON the cliff), shatter. */
export const SHELF_RULE: GiantRule = { model: 'shelfstair', cell: 700, chance: 0.7, scale: [0.7, 1.35], collider: 'segments', breaks: 'shatter', hp: 9000, glow: 0xffa860, glowShare: 0.5, reach: 9000, slope: 4, latest: true, accept: (g) => onCliff(g) };

// ─────────────────────────────── scatter masks + models ───────────────────────────────

const puffMask = (g: GenSample, _h: number, _ny: number) => sstep(0.15, 0.4, g.n.n(g.ax / 420 + 2.2, g.az / 420 - 7.7));
const smallMask = (g: GenSample, _h: number, _ny: number) => 0.4 + 0.6 * sstep(-0.2, 0.4, g.n.n(g.ax / 150 - 3.1, g.az / 150 + 1.9));
const bellMask = (g: GenSample, _h: number, _ny: number) => sstep(-0.1, 0.4, g.n.n(g.ax / 260 + 5.3, g.az / 260 + 2.7));
const fanMask = (g: GenSample, _h: number, _ny: number) => 0.3 + 0.7 * sstep(-0.2, 0.3, g.n.n(g.ax / 90 + 9.9, g.az / 90 - 4.4));
const wetMask = (g: GenSample, _h: number, _ny: number) => Math.max(1 - sstep(20, 150, g.river), (g.lakeR ?? 9) < 1.6 ? 1 - sstep(1.1, 1.6, g.lakeR ?? 9) : 0);

function tealParts(): ModelPart[] {
  return [
    { prim: 'cyl', size: [0.06, 0.09, 0.7], color: PAL.stem, seg: 5 },
    { prim: 'sphere', size: [0.32, 0.2, 0.32], at: [0, 0.72, 0], color: PAL.capTeal, seg: 8, glow: 0.9 },
    { prim: 'cyl', size: [0.08, 0.1, 0.45], at: [0.28, 0, 0.12], rot: [0, 0, -0.2], color: PAL.stem, seg: 4, minor: true },
    { prim: 'sphere', size: [0.2, 0.13, 0.2], at: [0.37, 0.46, 0.12], color: PAL.capTeal, seg: 6, glow: 0.9, minor: true },
  ];
}

function fanParts(): ModelPart[] {
  const parts: ModelPart[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + 0.3 * Math.sin(i * 2.1);
    parts.push({ prim: 'box', size: [0.08, 1.4 + 0.3 * Math.cos(i * 1.7), 0.9], at: [Math.cos(a) * 0.3, 0.6, Math.sin(a) * 0.3], rot: [Math.sin(a) * 0.45, -a, -Math.cos(a) * 0.45], color: i % 2 ? 0x8a7aa8 : 0x6a8a68, minor: i >= 4 });
  }
  return parts;
}

function fallenCapParts(): ModelPart[] {
  return [
    { prim: 'lathe', size: [3.2, -0.2, 3.3, 0, 3.0, 0.6, 2.2, 1.3, 1.1, 1.8, 0, 2.0], at: [0, 0.5, 0], rot: [1.25, 0, 0.2], color: PAL.capOrange, seg: 12 },
    { prim: 'cyl', size: [0.45, 0.55, 4.5], at: [0.5, 0.5, -1.2], rot: [Math.PI / 2 - 0.08, 0, 1.2], color: PAL.stemShade, seg: 7 },
  ];
}

export default defineBiome({
  id: 'B12',
  key: 'mushrooms',
  name: 'Mushroom forest',
  icon: '🍄',
  ring: 2,
  homeBearingDeg: 170,
  weight: 1,
  relief: { min: 50, max: 450 },
  farColor: 0x9a7f8f,
  palette: { ...PAL, sand: 0x8a7a64, rock: 0x55493e },
  height: mushroomHeight,
  shade: mushroomShade,
  groundStyle: 'mycelium',
  snowLine: null,
  shore: 'beach',
  rivers: 1,
  lakes: 1.6,
  seas: 0.8,
  water: { shallow: 0x6a7f8a, mid: 0x4a5f6e, deep: 0x2f3f4e, foam: 0xd8f0e0, glow: 0.25, waves: 0.4 },
  models: {
    // small glowing parasols 1–6 m (builders/parasol.ts): squash under a car
    parasol: { builder: 'parasol', mat: 'glow', height: 4, breaks: 'squash', collider: 'trunk', tough: 0.8 },
    // violet bell clusters (builders/bellcap.ts)
    bellcap: { builder: 'bellcap', mat: 'glow', height: 3, breaks: 'squash', tough: 0.6 },
    // teal night markers (glow caps)
    teal: { mat: 'glow', height: 0.9, breaks: 'pop', parts: tealParts(), lowRadius: 0 },
    // puffballs 3–9 m (builders/puffball.ts): pop into a spore cloud (the live module intercepts the break)
    puffball: { builder: 'puffball', mat: 'rock', height: 5, breaks: 'pop', collider: 'hull', tough: 0.5 },
    // shelf fungi on the cliffs (builders/shelf.ts)
    shelf: { builder: 'shelf', mat: 'glow', height: 3, breaks: 'shatter', collider: 'trunk', tough: 1 },
    fan: { mat: 'foliage', height: 1.6, breaks: 'pop', parts: fanParts() },
    fallenCap: { mat: 'solid', height: 3, breaks: 'squash', collider: 'box', tough: 1.5, parts: fallenCapParts() },
  },
  scatter: [
    // 0 · small parasols 1–6 m (glowing gills at night)
    { model: 'parasol', density: 3.2, mask: smallMask, scale: [0.3, 1.5], yScale: [0.8, 1.3], tints: [0xffffff, 0xffe0c0, 0xffd0e8, 0xf0e8ff], radius: 700, breaks: 'squash', collider: 'trunk', shadow: true, slope: [0.75, 1.01], clear: 5 },
    // 1 · violet bell clusters
    { model: 'bellcap', density: 4, mask: bellMask, scale: [0.6, 1.6], tints: [0xffffff, 0xf0e0ff, 0xe0f0ff], radius: 500, breaks: 'squash', slope: [0.75, 1.01] },
    // 2 · teal markers carpeting the floor (glow at night: the roads wind between them)
    { model: 'teal', density: 22, mask: smallMask, scale: [0.6, 1.8], tints: [0xffffff, 0xd0fff0, 0xe0f0ff], radius: 220, breaks: 'pop', collider: 'none', slope: [0.7, 1.01] },
    // 3 · puffball fields in the clearings (coarse)
    { model: 'puffball', density: 1.2, grid: 'coarse', mask: puffMask, scale: [0.6, 1.8], yScale: [0.85, 1.1], tints: [0xffffff, 0xf8f0e0, 0xf0ece4], radius: 1000, breaks: 'pop', collider: 'hull', shadow: true, slope: [0.82, 1.01], sink: 0.3, clear: 7 },
    // 4 · shelf fungi stepping up the cliffs
    { model: 'shelf', density: 5, mask: () => 1, scale: [0.8, 2.4], tints: [0xffffff, 0xffe8d0, 0xffd8c0], radius: 700, breaks: 'shatter', collider: 'trunk', slope: [0.3, 0.78] },
    // 5 · fungus fans by the water and in the hollows
    { model: 'fan', density: 10, mask: fanMask, scale: [0.6, 1.6], tints: [0xffffff, 0xf0e0ff, 0xe0ffe8], radius: 260, breaks: 'pop', collider: 'none', slope: [0.72, 1.01] },
    // 6 · fallen caps lying in the moss
    { model: 'fallenCap', density: 0.25, grid: 'coarse', scale: [0.8, 2.2], tints: [0xffffff, 0xffd0c0, 0xe0c0ff, 0xc0f0e8], radius: 800, breaks: 'squash', collider: 'box', slope: [0.85, 1.01], sink: 0.3 },
    // 7 · mossy boulders in the damp hollows
    { model: 'boulder', density: 1.4, grid: 'coarse', mask: wetMask, scale: [0.6, 2.2], yScale: [0.6, 1.0], tints: [0x90a080, 0x809070, 0xa0b090], radius: 700, breaks: 'shatter', collider: 'hull', slope: [0.6, 1.01], sink: 0.4, tilt: 0.3 },
  ],
  // W04: parasols 100–400 m (cell 600, bouncy caps), bell clusters 60–180 m, the 450 m Elder Parasol per 16 km
  giants: [GIANT_RULES.parasol, BELL_RULE, ELDER_RULE, SHELF_RULE],
  // W05: the forest's own landmarks (sites/b12Models.ts): fairy rings of bell caps, mushroom arches, Spore Hollows
  landmarks: [
    { type: 'fairyRing', weight: 4 },
    { type: 'mushroomArch', weight: 4 },
    { type: 'sporeHollow', weight: 3 },
    { type: 'lanternSpire', weight: 1 },
  ],
  structures: [
    { id: 'mushrooms.elder', family: 'B12', note: 'the Elder Parasol: a 450 m parasol per 16 km cell (ELDER_RULE), its 360 m cap is landable' },
    { id: 'mushrooms.capgarden', family: 'B12', note: 'cap-hopping runs across a line of parasol caps (src/features/biome-mushrooms capgarden)' },
    { id: 'mushrooms.sporehollow', family: 'B12', note: 'glowing ponds in the damp hollows (Spore Hollow place)' },
  ],
  // R02 (T5): soft dirt winding between the stems, edged with glowing mini-mushrooms, moss on the asphalt
  road: { id: 'mushrooms', name: 'Spore lane', icon: '🍄', surface: 0x6a5a4a, centre: 'none', edge: 'none', barrier: 'none', bridge: 'plank', dirt: 0x6a5a4a, lamps: 'none', moss: true, glowEdge: PAL.gillCyan },
  // W07: soft lavender haze, a periwinkle zenith, diffused warm sun; a deep blue night with a glowing world
  sky: { zenith: 0x7f8fc8, horizon: 0xc9c4d8, haze: 0xc9c4d8, sun: 0xffe8d8, glow: 0xffb8d8, tintStrength: 0.5, fogFarMul: 0.8, cloudsMul: 1.1, starsMul: 1.1, nightDim: 0.04, edge: 0.6, colors: { hemiGround: 0x5a5a6a } },
  fog: { color: 0xc9c4d8, distanceMul: 0.8, ground: 0.6 },
  particles: { kind: 'spores', density: 0.7, color: PAL.spore },
  weather: { clear: 20, fewClouds: 20, cloudy: 18, overcast: 12, lightRain: 15, heavyRain: 4, storm: 3, fog: 8, snow: 0 },
  ambience: { bed: ['damp', 'sporeHum'], birds: 0.2, insects: 0.6, night: 'hum', wind: 0.2, music: 'spore-lullaby' },
  explosionStyle: 'default',
  surface: { grip: 0.9 },
  live: 'biome-mushrooms',
});
