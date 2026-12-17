import { BIOME, SURF } from '../../gen/codes';
import { mirrorHillAt, plateOver, springNear, upsideGround } from '../../gen/ceiling';
import { sstep } from '../../gen/noise';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type ModelPart, type ShadeIn, type ShadeOut } from '../types';

/**
 * B24 · Upside-down lands · ring 4 (absurd), home bearing 270° (west). The sky has a floor of its own: ceiling plates
 * float at 3–3.5 km (the pure layout src/terrain/gen/ceiling.ts), hanging mountains, forests and inverted cities point
 * down at a gentle meadow land of soft hills and many lakes. This def shapes the GROUND only: meadow hills 50–300 m,
 * the Mirror Hills (a hill right under a hanging peak, tip to tip 262 m), spring pools where up-falls rise, and the
 * plates' shade baked into the ground colour (× 0.6 under a plate, a lilac cast, soft 200 m edges). The live module
 * src/features/biome-upsidedown draws and breaks everything above (feature `upsidedown`).
 */

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];

/** B24 palette (sRGB). */
export const UPSIDE = {
  meadow: 0xb8c87a,
  meadowBright: 0xd0dc8a,
  lakeShallow: 0x5ab8d8,
  lakeMid: 0x3a8ab0,
  lakeDeep: 0x1e5a80,
  underside: 0x8a86a8,
  fringe: 0xd8d4e8,
  rock: 0x8a7a6a,
  rockDark: 0x5a4e44,
  forest: 0x4f8a4a,
  coral: 0xff7a6b,
  peach: 0xffb38a,
  mint: 0x9ee0c8,
  cream: 0xfff4e0,
  upfall: 0xf0fbff,
  road: 0x9a9aa4,
  lilac: 0xb8a6e8,
} as const;

const MEADOW = hex(UPSIDE.meadow);
const BRIGHT = hex(UPSIDE.meadowBright);
const DEEP = hex(0x8fa860);
const ROCK = hex(UPSIDE.rock);
const ROCK_D = hex(UPSIDE.rockDark);
const SHADE = hex(UPSIDE.underside);
const WET = hex(0x7a9a58);
const PEBBLE = hex(0xd8d0c0);
const LILAC = hex(UPSIDE.lilac);
const FLOWER = hex(0xf0c8d8);

const ST_STD = GROUND_STYLES.indexOf('standard');

// ─────────────────────────────── land ───────────────────────────────

function upsideHeight(g: GenSample): number {
  return upsideGround(g.n, g.seed, g.ax, g.az);
}

// ─────────────────────────────── ground ───────────────────────────────

let cr = 0;
let cg = 0;
let cb = 0;
function set(c: RGB): void {
  cr = c[0];
  cg = c[1];
  cb = c[2];
}
function blend(c: RGB, t: number): void {
  if (t <= 0) return;
  const k = t > 1 ? 1 : t;
  cr += (c[0] - cr) * k;
  cg += (c[1] - cg) * k;
  cb += (c[2] - cb) * k;
}
function mul(k: number): void {
  cr *= k;
  cg *= k;
  cb *= k;
}

const OVER = { e: 0 };

/** Ground darkening under the plates (× this at full shade). */
export const UNDER_SHADE = 0.6;

function upsideShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  let surf: number = SURF.grass;
  let cover: number = BIOME.meadow;
  // soft meadow: broad bright / deep patches, mown stripes of flowers, fine jitter
  set(MEADOW);
  const patch = n.n(g.ax / 420 + 3.1, g.az / 420 - 7.7) + 0.5 * n.n(g.ax / 110 - 1.3, g.az / 110 + 2.2);
  blend(BRIGHT, sstep(0.0, 0.8, patch));
  blend(DEEP, sstep(-0.2, -0.8, patch) * 0.7);
  mul(0.95 + s.jit * 0.07);
  if (s.cell <= 8) {
    const fl = n.n(g.ax / 38 + 9.1, g.az / 38 - 3.3);
    if (fl > 0.55 && s.jit > 0.55) blend(FLOWER, (fl - 0.55) * 1.6);
    if (fl < -0.62 && s.jit > 0.7) blend(LILAC, 0.45);
  }
  // steep ground (mirror hills, cuts): rock
  if (s.ny < 0.8) {
    set(ROCK);
    blend(ROCK_D, sstep(0.8, 0.55, s.ny) * 0.6);
    mul(0.92 + s.jit * 0.1);
    surf = SURF.rock;
    cover = BIOME.rockyHills;
  } else if (mirrorHillAt(g.seed, g.ax, g.az) > s.h - 60 && s.h > 420) {
    // the top of a mirror hill: bare rock and lichen, it points back at the spike above
    blend(ROCK, 0.7);
    surf = SURF.rock;
    cover = BIOME.rockyHills;
  }
  // spring pools: wet dark banks, pale pebbles at the water
  const sp = springNear(g.seed, g.ax, g.az);
  if (sp) {
    const d = Math.sqrt((g.ax - sp.ax) * (g.ax - sp.ax) + (g.az - sp.az) * (g.az - sp.az));
    blend(WET, 1 - sstep(sp.r, sp.r + 40, d));
    if (d < sp.r + 6 && d > sp.r - 8) blend(PEBBLE, 0.65);
    if (d < sp.r) {
      surf = SURF.gravel;
      cover = BIOME.lake;
    }
  }
  if (!Number.isNaN(s.lake) && s.h < s.lake + 1.4) {
    blend(PEBBLE, 0.4);
    surf = SURF.sand;
  }
  // the plates' shade: darker, a cool lilac cast, soft at the rim (only where this def is strong: no plate is drawn
  // over a neighbour biome's ground)
  plateOver(g.seed, g.ax, g.az, OVER);
  if (OVER.e > 0) {
    const k = sstep(0, 0.07, OVER.e) * sstep(0.3, 0.7, g.w);
    if (k > 0) {
      blend(SHADE, 0.16 * k);
      mul(1 - (1 - UNDER_SHADE) * k);
    }
  }
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = cover;
  out.surf = surf;
  out.style = ST_STD;
}

// ─────────────────────────────── scatter ───────────────────────────────

const open = (g: GenSample) => (springNear(g.seed, g.ax, g.az) ? 0 : 1);
const shaded = (g: GenSample) => {
  plateOver(g.seed, g.ax, g.az, OVER);
  return OVER.e > 0.05 ? 1 : 0;
};
const grove = (g: GenSample) => open(g) * sstep(0.1, 0.6, g.n.n(g.ax / 700 + 5.2, g.az / 700 - 2.9));

const flowers: ModelPart[] = [
  { prim: 'cone', size: [0.35, 0.9], at: [0, 0, 0], color: 0x6a9a48, seg: 4 },
  { prim: 'sphere', size: [0.32], at: [0, 0.95, 0], color: 0xf8c8d8, seg: 5 },
  { prim: 'sphere', size: [0.28], at: [0.45, 0.7, 0.2], color: 0xfff4a8, seg: 5, minor: true },
  { prim: 'sphere', size: [0.3], at: [-0.35, 0.8, -0.3], color: 0xc8b0f0, seg: 5, minor: true },
];
/** Glow mushrooms in the plates' shade (a soft blue glow at night). */
const shadecap: ModelPart[] = [
  { prim: 'cyl', size: [0.18, 0.24, 1.1], at: [0, 0.55, 0], color: 0xf0ece0, seg: 5 },
  { prim: 'sphere', size: [0.75, 0.38, 0.75], at: [0, 1.15, 0], color: 0xa8c8f8, seg: 6, glow: 0.8 },
];
/** Pebble cairns: someone stacked them upside down (the big stone on top of the small ones… or not). */
const cairn: ModelPart[] = [
  { prim: 'ico', size: [0.45], at: [0, 0.35, 0], color: 0xb8b0a0, jitter: 0.2 },
  { prim: 'ico', size: [0.7], at: [0, 1.15, 0], color: 0xa89a88, jitter: 0.2 },
  { prim: 'ico', size: [1.0, 0.8, 1.0], at: [0, 2.3, 0], color: 0x9a8c7a, jitter: 0.25 },
];

// ─────────────────────────────── the def ───────────────────────────────

export default defineBiome({
  id: 'B24',
  key: 'upsidedown',
  name: 'Upside-down lands',
  icon: '🙃',
  ring: 4,
  homeBearingDeg: 270,
  weight: 1,
  relief: { min: 0, max: 400 },
  farColor: 0xa8b088,
  palette: {
    sand: 0xd8d0c0,
    rock: UPSIDE.rock,
    meadow: UPSIDE.meadow,
    meadowBright: UPSIDE.meadowBright,
    underside: UPSIDE.underside,
    fringe: UPSIDE.fringe,
    rockDark: UPSIDE.rockDark,
    forest: UPSIDE.forest,
    coral: UPSIDE.coral,
    peach: UPSIDE.peach,
    mint: UPSIDE.mint,
    cream: UPSIDE.cream,
    upfall: UPSIDE.upfall,
  },
  height: upsideHeight,
  shade: upsideShade,
  groundStyle: 'standard',
  snowLine: null,
  shore: 'beach',
  seas: 0.5,
  lakes: 2,
  rivers: 0.8,
  water: { shallow: UPSIDE.lakeShallow, mid: UPSIDE.lakeMid, deep: UPSIDE.lakeDeep, foam: 0xf0fbff, waves: 0.6 },
  models: {
    flowers: { mat: 'foliage', height: 1.2, breaks: 'squash', collider: 'none', parts: flowers, lowRadius: 0 },
    shadecap: { mat: 'glow', height: 1.5, breaks: 'pop', collider: 'none', parts: shadecap },
    cairn: { mat: 'rock', height: 2.8, breaks: 'shatter', collider: 'box', parts: cairn },
  },
  scatter: [
    // 0 · round meadow trees in groves
    { model: 'round', density: 3.2, mask: grove, scale: [0.9, 1.6], tints: [0xffffff, 0xe8f0d0, 0xd8e8c0, 0xf0e8c8], radius: 1300, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 55, slope: [0.8, 1.01] },
    // 1 · lone pines on the hills
    { model: 'pine', density: 0.35, mask: open, scale: [1.0, 1.8], tints: [0xffffff, 0xd8e8d8], radius: 1300, breaks: 'topple', collider: 'trunk', shadow: true, ignite: 55, alt: [180, 2000] },
    // 2 · flower tufts
    { model: 'flowers', density: 9, mask: open, scale: [0.8, 1.5], tints: [0xffffff, 0xffe0e8, 0xe8e0ff, 0xfff0c0], radius: 240, breaks: 'squash', collider: 'none', tilt: 0.2, slope: [0.82, 1.01], clear: 2 },
    // 3 · glow caps in the shade of the plates
    { model: 'shadecap', density: 0.9, mask: (g) => shaded(g) * open(g), scale: [0.8, 2.2], tints: [0xffffff, 0xd8c8ff, 0xc8f0e8], radius: 420, breaks: 'pop', collider: 'none', slope: [0.8, 1.01], clear: 3 },
    // 4 · rocks
    { model: 'rock', density: 0.25, mask: open, scale: [0.6, 1.8], radius: 600, breaks: 'shatter', collider: 'none', tilt: 0.4, slope: [0.6, 1.01] },
    // 5 · upside-down cairns
    { model: 'cairn', density: 0.03, mask: open, scale: [0.9, 1.6], radius: 700, breaks: 'shatter', collider: 'box', slope: [0.85, 1.01], clear: 4 },
  ],
  clusters: [],
  // the ceiling (plates, hanging peaks, inverted cities) is the live module's: no W04 rule giants here
  giants: [],
  structures: [{ id: 'upsidedown.ceiling' }],
  landmarks: [
    { type: 'upsidedown.invertedCathedral', weight: 2 },
    { type: 'upsidedown.longestSpike', weight: 2 },
    { type: 'upsidedown.mirrorHill', weight: 2 },
  ],
  // R02 (T5): pale asphalt with lilac lines; roads keep off the spring pools (the def's pools are dips: corridor carve)
  road: { id: 'upsidedown', name: 'Pale meadow road', icon: '🙃', surface: UPSIDE.road, edges: UPSIDE.lilac, centre: UPSIDE.lilac, shoulder: 'grass', barrier: 'none', bridge: 'arch', lamps: 'street', verge: UPSIDE.meadow, lightColor: 0xf0e0ff, avoid: 'upsidedown.springs' },
  // W07: lavender-blue sky, pale lilac horizon; rain falls UP here (env owner: `rainUp`)
  sky: {
    zenith: 0x5a8ad8,
    horizon: 0xe8e0f0,
    haze: 0xd8d8e8,
    cloudLit: 0xf8f4ff,
    cloudShade: 0xb8b0d0,
    tintStrength: 0.75,
    rainUp: true,
  },
  fog: { color: 0xd8d8e8, distanceMul: 1.0, ground: 0.1 },
  particles: { kind: 'leaves', density: 0.2, color: 0xd0dc8a },
  weather: { clear: 35, fewClouds: 25, cloudy: 15, overcast: 0, lightRain: 12, heavyRain: 0, storm: 5, fog: 8, snow: 0 },
  // F11 / F14 data (echoes off the ceiling = a reverb-send hint for F11; the up-fall roar is the live module's)
  ambience: { bed: ['echoWind', 'farFalls'], birds: 0.4, insects: 0.3, night: 'wind', wind: 0.35, hum: 0.1, music: 'inverted-waltz' },
  explosionStyle: 'default',
  surface: { grip: 1 },
  live: 'biome-upsidedown',
});
