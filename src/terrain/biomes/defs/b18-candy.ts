import { BIOME, SURF } from '../../gen/codes';
import { sstep } from '../../gen/noise';
import { CAKE_HIT, CANDY, GLOBE, cakeAt, globeGround, globeNear, plainLevel } from '../../candy/kit';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type ModelPart, type ShadeIn, type ShadeOut } from '../types';

/**
 * B18 · Pastel Sugarlands · ring 3 (fantasy), home bearing 120° (east-south-east). Pink sugar dunes swelling 10–60 m,
 * mint / lemon / lavender sugar meadows, stacked layer-cake mountains (3–6 tiers of sponge and cream, frosting dripping
 * over every tier edge, powdered-sugar caps above 900 m; the Great Layer Cake 1.2 km with a cherry on top), soda lakes
 * (×2.5, the live module fizzes them cola / lime / berry), a chocolate river, the Gumball Globe on its checkered pad.
 * Scatter: lollipop trees (pop: the disc rolls away), gumdrop bushes (squash), candy-cane posts (shatter), marshmallow
 * boulders and jelly cubes (bouncy, squash, wobble), cupcake cottages (collapse), cotton-candy trees; clusters: the
 * sugar village (cupcakes, a gingerbread-style hall, a candy factory, a gumball machine, wafer fences) and the
 * cotton-candy farm. Pure kit: src/terrain/candy/kit.ts; live module: src/features/biome-candy (feature `candy`).
 */

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];
const DUNE = hex(CANDY.pinkDune);
const PALE = hex(CANDY.palePink);
const MINT = hex(CANDY.mint);
const LEMON = hex(CANDY.lemon);
const LAV = hex(CANDY.lavender);
const BLUE = hex(CANDY.babyBlue);
const PEACH = hex(CANDY.peach);
const CHOC = hex(CANDY.chocolate);
const CREAM = hex(CANDY.cream);
const CHERRY = hex(CANDY.cherry);
const JAM = hex(CANDY.jam);
const WHITE = hex(CANDY.stripeWhite);
const RED = hex(CANDY.stripeRed);
/** Sponge per tier (cycled), icing per tier top (cycled). */
const SPONGES: RGB[] = [hex(CANDY.sponge), hex(CANDY.cocoaSponge), hex(CANDY.strawberry), hex(0xf8e0a0), hex(0xd8a878)];
const ICINGS: RGB[] = [CREAM, hex(0xffc8e0), hex(0xc8f4e0), hex(0xe0d0ff), hex(0xfff0b0), hex(0xc8e8ff)];
const SPRINKLES: RGB[] = [RED, hex(0x6ac8ff), LEMON, hex(0x5ad8a0), hex(0xb070f0), hex(0xff8a3a)];
const ST_GLOSS = GROUND_STYLES.indexOf('gloss');
const ST_CRYSTAL = GROUND_STYLES.indexOf('crystal');

// ─────────────────────────────── land ───────────────────────────────

/** Pink dunes (smooth fbm swells 10–60 m), cake mountains on top, the globe pads. */
function candyHeight(g: GenSample): number {
  const n = g.n;
  const base = plainLevel(n, g.ax, g.az);
  const amp = 10 + 50 * sstep(-0.4, 0.6, n.n(g.ax / 9000 + 1.7, g.az / 9000 - 4.2));
  const sw = 0.5 + 0.5 * n.fbm(g.wx / 1300 + 2.2, g.wz / 1300 - 5.1, 3);
  const dunes = amp * sw * sw * (3 - 2 * sw) + 3 * n.fbm(g.ax / 170 - 3.3, g.az / 170 + 1.2, 2);
  const cake = cakeAt(g.seed, g.ax, g.az);
  const on = CAKE_HIT.on;
  let h = base + dunes * (1 - on);
  h = 3 + (h - 3) * (0.35 + 0.65 * g.relief);
  h += cake * Math.min(1, g.relief * 1.5);
  return globeGround(g.seed, n, g.ax, g.az, h);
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
// T3 hook (ASK-T1-mxr8yytm): non-negative modulo for palette picks by (possibly negative) cell index
const pmod = (a: number, n: number): number => ((a % n) + n) % n;
function set(c: RGB): void {
  cr = c[0];
  cg = c[1];
  cb = c[2];
}

/** Sugar dunes and meadows, the cakes (sponge walls with cream / jam fillings, dripping icing, sprinkled tops), the
 *  chocolate river banks, fizzy lake shores, the globe pad's candy checkerboard. */
function candyShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  set(DUNE);
  let style = ST_GLOSS;
  let cover: number = BIOME.candy;
  let surf: number = SURF.sand;
  // dune troughs paler, crests warmer; sugar meadows in broad pastel patches
  blend(PALE, sstep(-0.2, 0.6, n.n(g.ax / 420 + 3.1, g.az / 420 - 0.7)) * 0.55);
  const pm = n.n(g.ax / 2600 - 6.1, g.az / 2600 + 2.9);
  const pick = n.n(g.ax / 5200 + 8.8, g.az / 5200 - 1.4);
  const meadow = sstep(0.12, 0.42, pm);
  if (meadow > 0) {
    const c = pick < -0.3 ? MINT : pick < 0 ? LEMON : pick < 0.3 ? LAV : BLUE;
    blend(c, meadow * 0.85);
    if (meadow > 0.5) surf = SURF.grass;
  }
  blend(PEACH, sstep(0.35, 0.7, n.n(g.ax / 1500 + 12.2, g.az / 1500 - 7.7)) * 0.4);
  // sugar grain sparkle (tone)
  const tone = n.n(g.ax / 60 - 2.2, g.az / 60 + 6.6);
  cr *= 1 + tone * 0.04;
  cg *= 1 + tone * 0.04;
  cb *= 1 + tone * 0.03;
  if (s.cell <= 8) {
    // sprinkles scattered on the dunes (tiny dots, near tiles only)
    const sp = n.n(g.ax / 2.3 + 1.1, g.az / 2.3 - 4.4);
    if (sp > 0.82) blend(SPRINKLES[Math.floor((sp - 0.82) * 300) % SPRINKLES.length], 0.85);
  }
  // cake mountains
  cakeAt(g.seed, g.ax, g.az);
  const site = CAKE_HIT.site;
  if (site && CAKE_HIT.on > 0.01) {
    const k = CAKE_HIT.k;
    if (CAKE_HIT.cherry > 0) {
      set(CHERRY);
      blend(WHITE, sstep(0.75, 0.95, CAKE_HIT.cherry) * 0.5);
      surf = SURF.rock;
    } else if (k < 0) {
      // the frosting slump around the foot: cream drifts over the dunes
      blend(CREAM, CAKE_HIT.on * 0.9);
      surf = SURF.snow;
    } else {
      const steep = s.ny < 0.8;
      if (steep && CAKE_HIT.wall > 0.01) {
        // a tier wall: sponge with fillings, icing dripping from the top edge
        const t = k + 1;
        const f = CAKE_HIT.wall;
        set(SPONGES[pmod(t + site.i * 3 + site.j, SPONGES.length)]); // T3 hook (ASK-T1-mxr8yytm): cells < 0 gave undefined (ring job crash)
        const band = (f * 3) % 1;
        if (band > 0.47 && band < 0.58) set(CREAM);
        else if (band >= 0.58 && band < 0.64) set(JAM);
        const ang = CAKE_HIT.ang;
        const drip = 0.08 + 0.3 * Math.max(0, n.n(ang * (site.R / 26) + t * 3.1, t * 1.7 - 5.5)) + 0.08 * Math.max(0, n.n(ang * (site.R / 7), t * 2.3));
        if (f > 1 - drip) set(ICINGS[pmod(t + site.j, ICINGS.length)]);
        cover = BIOME.candy;
        surf = SURF.dirt;
      } else {
        // a ledge / the top: icing with sprinkles
        set(ICINGS[pmod(k + site.j, ICINGS.length)]);
        if (s.cell <= 16) {
          const sp = n.n(g.ax / 3.1 - 7.3, g.az / 3.1 + 3.9);
          if (sp > 0.74) blend(SPRINKLES[Math.floor((sp - 0.74) * 200) % SPRINKLES.length], 0.9);
        }
        style = ST_CRYSTAL;
        surf = SURF.snow;
      }
    }
  }
  // the chocolate river: brown banks
  if (g.river < 90) {
    const t = 1 - sstep(20, 90, g.river);
    blend(CHOC, t * 0.9);
    if (t > 0.5) {
      cover = BIOME.mud;
      surf = SURF.dirt;
    }
  }
  // soda lake shores: a fizzy white foam line
  if (Number.isFinite(s.lake)) {
    const above = s.h - s.lake;
    blend(WHITE, (1 - sstep(0.4, 3.2, Math.abs(above - 0.6))) * 0.75);
  }
  // the Gumball Globe pad: a candy checkerboard (12 m squares) with a red ring
  const gs = globeNear(g.seed, g.ax, g.az, GLOBE.padR * 1.1);
  if (gs) {
    const dx = g.ax - gs.ax;
    const dz = g.az - gs.az;
    const d = Math.sqrt(dx * dx + dz * dz);
    const w = 1 - sstep(GLOBE.padR * 0.82, GLOBE.padR * 1.02, d);
    if (w > 0) {
      const c = Math.cos(gs.yaw);
      const sn = Math.sin(gs.yaw);
      const u = Math.floor((dx * c - dz * sn) / 12);
      const v = Math.floor((dx * sn + dz * c) / 12);
      set((u + v) & 1 ? WHITE : hex(0xffa8cc));
      if (Math.abs(d - GLOBE.padR * 0.72) < 5) set(RED);
      surf = SURF.concrete;
      cover = BIOME.candy;
      style = ST_GLOSS;
      cr = cr * w + DUNE[0] * (1 - w);
      cg = cg * w + DUNE[1] * (1 - w);
      cb = cb * w + DUNE[2] * (1 - w);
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

const offCake = (g: GenSample) => {
  cakeAt(g.seed, g.ax, g.az);
  return CAKE_HIT.site ? 1 - CAKE_HIT.on : 1;
};
const offPad = (g: GenSample) => (globeNear(g.seed, g.ax, g.az, GLOBE.padR * 1.2) ? 0 : 1);
const grove = (g: GenSample) => sstep(-0.15, 0.45, g.n.n(g.ax / 700 + 2.4, g.az / 700 - 8.1)) * offCake(g) * offPad(g);
const meadowMask = (g: GenSample) => (0.25 + 0.75 * sstep(0.0, 0.5, g.n.n(g.ax / 2600 - 6.1, g.az / 2600 + 2.9))) * offCake(g) * offPad(g);
const dunesMask = (g: GenSample) => (0.3 + 0.7 * sstep(-0.3, 0.3, -g.n.n(g.ax / 2600 - 6.1, g.az / 2600 + 2.9))) * offCake(g) * offPad(g);
const villageMask = (g: GenSample) => sstep(0.35, 0.6, g.n.n(g.ax / 1800 + 5.5, g.az / 1800 + 9.9)) * offCake(g) * offPad(g);
const cottonMask = (g: GenSample) => sstep(0.2, 0.55, g.n.n(g.ax / 1400 - 11.1, g.az / 1400 + 4.2)) * offCake(g) * offPad(g);
const ledgeMask = (g: GenSample) => {
  cakeAt(g.seed, g.ax, g.az);
  return CAKE_HIT.site && CAKE_HIT.k >= 0 && CAKE_HIT.cherry === 0 ? 1 : 0;
};

// ─────────────────────────────── models ───────────────────────────────

const pal = (...cols: number[]): ModelPart[] => cols.map((color) => ({ prim: 'box', size: [1], color }));
const marshmallow: ModelPart[] = [
  { prim: 'cyl', size: [1.05, 1.1, 1.5], color: 0xfffafc, seg: 12, jitter: 0.04 },
  { prim: 'sphere', size: [1.05, 0.18, 1.05], at: [0, 1.5, 0], color: 0xfff4fa, seg: 12, minor: true },
];
const jelly: ModelPart[] = [
  { prim: 'box', size: [1, 0.92, 1], at: [0, 0.46, 0], color: 0xffffff },
  { prim: 'sphere', size: [0.48, 0.1, 0.48], at: [0, 0.93, 0], color: 0xffffff, seg: 10, minor: true },
];
const cotton: ModelPart[] = [
  { prim: 'cyl', size: [0.09, 0.11, 3.6], color: 0xfff4fa, seg: 5 },
  { prim: 'blob', size: [1.5, 1.25, 1.5], at: [0, 4.2, 0], color: 0xffb8e0, jitter: 0.35 },
  { prim: 'blob', size: [1.0, 0.9, 1.0], at: [0.7, 5.1, 0.3], color: 0xffc8e8, jitter: 0.35 },
  { prim: 'blob', size: [0.9, 0.8, 0.9], at: [-0.6, 4.9, -0.4], color: 0xc8e0ff, jitter: 0.35, minor: true },
];
const wafer: ModelPart[] = [
  { prim: 'box', size: [4.2, 0.35, 0.3], at: [0, 1.15, 0], color: 0xe0b070 },
  { prim: 'box', size: [4.2, 0.35, 0.3], at: [0, 0.55, 0], color: 0xd8a060 },
  { prim: 'box', size: [0.35, 1.5, 0.35], at: [-2, 0.75, 0], color: 0xfff4fa },
  { prim: 'box', size: [0.35, 1.5, 0.35], at: [2, 0.75, 0], color: 0xfff4fa },
];
const hall: ModelPart[] = [
  { prim: 'box', size: [12, 6, 8], at: [0, 3, 0], color: 0xb87040 },
  { prim: 'box', size: [12.6, 0.5, 5.6], at: [0, 7.4, 2.05], rot: [0.72, 0, 0], color: 0xfffafa },
  { prim: 'box', size: [12.6, 0.5, 5.6], at: [0, 7.4, -2.05], rot: [-0.72, 0, 0], color: 0xfffafa },
  { prim: 'box', size: [12.2, 0.35, 0.35], at: [0, 6.05, 4.1], color: 0xfffafa },
  { prim: 'box', size: [2.2, 3.4, 0.4], at: [0, 1.7, 4.05], color: 0x6a3a22 },
  { prim: 'box', size: [1.4, 1.4, 0.3], at: [-3.8, 3.6, 4.05], color: 0xffe88a },
  { prim: 'box', size: [1.4, 1.4, 0.3], at: [3.8, 3.6, 4.05], color: 0xffe88a },
  { prim: 'ico', size: [0.6], at: [-5.2, 6.4, 4.2], color: 0xff4a5a, minor: true },
  { prim: 'ico', size: [0.6], at: [5.2, 6.4, 4.2], color: 0x9ee8c8, minor: true },
  { prim: 'ico', size: [0.6], at: [0, 9.6, 0], color: 0xffe88a, minor: true },
];
const factory: ModelPart[] = [
  { prim: 'box', size: [16, 8, 10], at: [0, 4, 0], color: 0xffd8ea },
  { prim: 'box', size: [16.4, 0.8, 10.4], at: [0, 8.4, 0], color: 0xff8ab8 },
  { prim: 'cyl', size: [1.1, 1.4, 9], at: [-5, 8.8, -2], color: 0xfffafa, seg: 8 },
  { prim: 'cyl', size: [0.9, 1.2, 7], at: [-1.5, 8.8, -2.5], color: 0xff4a5a, seg: 8 },
  { prim: 'cyl', size: [0.5, 0.5, 14], at: [6.5, 0, 5.4], color: 0x9fd8ff, seg: 6 },
  { prim: 'cyl', size: [0.5, 0.5, 16], at: [6.5, 13.6, 5.4], rot: [0, 0, 1.5708], color: 0x9fd8ff, seg: 6, minor: true },
  { prim: 'sphere', size: [2.6, 2.6, 2.6], at: [4.5, 11.5, -1], color: 0xc8b0f0, seg: 10 },
  { prim: 'box', size: [3, 4, 0.4], at: [0, 2, 5.05], color: 0x7a4a32 },
];

// ─────────────────────────────── the def ───────────────────────────────

export default defineBiome({
  id: 'B18',
  key: 'candy',
  name: 'Pastel Sugarlands',
  icon: '🍭',
  ring: 3,
  homeBearingDeg: 120,
  weight: 1,
  relief: { min: 0, max: 1200 },
  farColor: 0xf2b8d4,
  palette: {
    sand: CANDY.palePink,
    wetSand: CANDY.pinkDune,
    rock: CANDY.sponge,
    pinkDune: CANDY.pinkDune,
    palePink: CANDY.palePink,
    mint: CANDY.mint,
    lemon: CANDY.lemon,
    lavender: CANDY.lavender,
    babyBlue: CANDY.babyBlue,
    peach: CANDY.peach,
    chocolate: CANDY.chocolate,
    sponge: CANDY.sponge,
    cream: CANDY.cream,
    cherry: CANDY.cherry,
    stripeRed: CANDY.stripeRed,
    stripeWhite: CANDY.stripeWhite,
  },
  height: candyHeight,
  shade: candyShade,
  groundStyle: 'gloss',
  snowLine: 900, // powdered sugar caps
  shore: 'beach',
  seas: 0.4,
  lakes: 2.5,
  rivers: 1,
  // chocolate rivers (the camera biome's water colours); the live module fizzes every lake into cola / lime / berry soda
  water: { shallow: 0x8a5232, mid: 0x6a3a22, deep: 0x4a2414, foam: 0xf0d8c0, waves: 0.5 },
  models: {
    lollipop: { builder: 'lollipop', mat: 'glow', lods: 3, height: 9.4, breaks: 'pop', collider: 'trunk', parts: pal(0xff6fae, 0xfffafa, 0xfff4fa, 0x9ee8c8) },
    gumdrop: { builder: 'gumdrop', mat: 'glass', height: 1.6, breaks: 'squash', collider: 'box', bounce: 0.6, parts: pal(0xfff0f6) },
    cane: { builder: 'candyCane', mat: 'glass', height: 3.4, breaks: 'shatter', collider: 'trunk', parts: pal(CANDY.stripeRed, CANDY.stripeWhite) },
    marshmallow: { mat: 'rock', height: 1.6, breaks: 'squash', collider: 'hull', bounce: 0.85, parts: marshmallow },
    jelly: { mat: 'glass', height: 1, breaks: 'squash', collider: 'box', bounce: 0.85, parts: jelly },
    cupcake: { builder: 'cupcakeHouse', mat: 'solid', height: 9.6, breaks: 'collapse', collider: 'box', tough: 2.5, parts: pal(0x9ee8c8, 0xffb8d8) },
    cotton: { mat: 'foliage', height: 5.9, breaks: 'topple', collider: 'trunk', parts: cotton },
    gumball: { builder: 'gumballGlobe', mat: 'solid', height: 4, breaks: 'shatter', collider: 'box', parts: pal(0xff3a4a) },
    wafer: { mat: 'solid', height: 1.5, breaks: 'shatter', collider: 'box', parts: wafer },
    hall: { mat: 'solid', height: 10.2, breaks: 'collapse', collider: 'box', tough: 4, parts: hall },
    factory: { mat: 'solid', height: 16, breaks: 'collapse', collider: 'box', tough: 5, parts: factory },
    arch: { builder: 'licoriceArch', mat: 'glass', lods: 3, height: 32, breaks: 'shatter', collider: 'none', tough: 6, parts: pal(0xe02838, 0x8a1020, 0xfff4fa) },
  },
  scatter: [
    // 0 · lollipop trees 6–18 m in groves (pop: the disc detaches and rolls)
    { model: 'lollipop', density: 2.4, mask: grove, scale: [0.65, 1.9], tints: [0xffffff, 0xe0fff0, 0xfff4c0, 0xf0e0ff, 0xd8f0ff, 0xffe0d0], radius: 950, breaks: 'pop', collider: 'trunk', shadow: true, tilt: 0.08, slope: [0.8, 1.01] },
    // 1 · gumdrop bushes (squash flat)
    { model: 'gumdrop', density: 4.5, mask: meadowMask, scale: [0.7, 2.2], tints: [0xff5a6a, 0x7ad87a, 0xffd84a, 0xe870c8, 0xff9a3a, 0x6ab8ff, 0xb070f0], radius: 520, breaks: 'squash', collider: 'box', bounce: 0.6, slope: [0.75, 1.01] },
    // 2 · candy-cane posts (shatter into striped chips)
    { model: 'cane', density: 0.7, mask: dunesMask, scale: [0.8, 1.7], radius: 600, breaks: 'shatter', collider: 'trunk', tilt: 0.12, slope: [0.8, 1.01] },
    // 3 · marshmallow boulders (bouncy, squash)
    { model: 'marshmallow', density: 1.0, mask: dunesMask, scale: [0.7, 3.6], yScale: [0.8, 1.2], tints: [0xffffff, 0xffe0ec, 0xe0f0ff, 0xe0fff0, 0xfff4d8], radius: 700, breaks: 'squash', collider: 'hull', bounce: 0.85, tilt: 0.3, sink: 0.1, slope: [0.6, 1.01] },
    // 4 · wobbling jelly cubes 2–8 m
    { model: 'jelly', grid: 'coarse', density: 1.6, mask: meadowMask, scale: [2, 8], tints: [0xff4a6a, 0x7af07a, 0xffa83a, 0xe860d8, 0x5ab8ff, 0xffe04a], radius: 900, breaks: 'squash', collider: 'box', bounce: 0.85, tilt: 0.06, slope: [0.85, 1.01] },
    // 5 · cupcake cottages (collapse into frosting dollops)
    { model: 'cupcake', grid: 'coarse', density: 0.5, mask: villageMask, scale: [0.85, 1.35], tints: [0xffffff, 0xfff0c0, 0xe0e8ff, 0xffe0f0, 0xe0fff0], radius: 1100, breaks: 'collapse', collider: 'box', shadow: true, slope: [0.88, 1.01] },
    // 6 · cotton-candy trees
    { model: 'cotton', density: 1.6, mask: cottonMask, scale: [0.8, 1.6], tints: [0xffffff, 0xe8d8ff, 0xd8f0ff, 0xfff0f8], radius: 800, breaks: 'topple', collider: 'trunk', shadow: true, slope: [0.78, 1.01] },
    // 7 · gumdrops on the cake ledges (decorations)
    { model: 'gumdrop', grid: 'coarse', density: 3, mask: ledgeMask, scale: [2.5, 6], tints: [0xff5a6a, 0x7ad87a, 0xffd84a, 0x6ab8ff], radius: 1400, breaks: 'squash', collider: 'box', bounce: 0.6, slope: [0.85, 1.01] },
    // 8 · licorice arches 25–50 m (fly / drive through them; they shatter into candy chips)
    { model: 'arch', grid: 'coarse', density: 0.025, mask: dunesMask, scale: [0.8, 1.55], tints: [0xffffff, 0xffd0d8, 0xd8c0ff], radius: 2600, breaks: 'shatter', collider: 'none', shadow: true, slope: [0.9, 1.01], clear: 14 },
  ],
  clusters: [
    // the sugar village: cupcake cottages round a gumball machine, a gingerbread-style hall, a candy factory, canes, wafer fences
    {
      id: 'sugarVillage',
      chance: 0.035,
      footprint: 40,
      flatTol: 5,
      accept: (g) => offCake(g) > 0.99 && offPad(g) > 0,
      parts: [
        { model: 'gumball', at: [0, 0], scale: 1.4 },
        { model: 'hall', at: [0, -24], yaw: 0 },
        { model: 'factory', at: [26, 14], yaw: -2.2 },
        { model: 'cupcake', at: [-16, 6], yaw: 1.3 },
        { model: 'cupcake', at: [-10, 18], yaw: 2.6, scale: 0.85 },
        { model: 'cupcake', at: [14, -12], yaw: -0.9, scale: 1.1 },
        { model: 'cupcake', at: [-22, -10], yaw: 0.6, scale: 0.9 },
        { model: 'cane', at: [-4, 30], yaw: 0 },
        { model: 'cane', at: [4, 30], yaw: 3.14 },
        { model: 'wafer', at: [-30, 0], yaw: 1.57 },
        { model: 'wafer', at: [-30, 4.4], yaw: 1.57 },
        { model: 'wafer', at: [-30, -4.4], yaw: 1.57 },
        { model: 'lollipop', at: [8, 6], scale: 1.6 },
      ],
    },
    // the cotton-candy farm: rows of fluffy trees and a cupcake farmhouse
    {
      id: 'cottonFarm',
      chance: 0.025,
      footprint: 34,
      flatTol: 4,
      accept: (g) => offCake(g) > 0.99 && offPad(g) > 0,
      parts: [
        ...[-18, -9, 0, 9, 18].flatMap((x) => [-14, -5, 4].map((z) => ({ model: 'cotton', at: [x, z] as [number, number], scale: 1.1 }))),
        { model: 'cupcake', at: [0, 18], yaw: 3.14, scale: 1.2 },
        { model: 'wafer', at: [-10, 26], yaw: 0 },
        { model: 'wafer', at: [10, 26], yaw: 0 },
      ],
    },
  ],
  giants: [],
  structures: [{ id: 'candy.sugarVillage' }, { id: 'candy.cottonFarm' }, { id: 'candy.gumballGlobe' }],
  // W05 picks the 150 m lollipop (its 'lollipop' type); the Gumball Globe / Great Layer Cake / Fizz Lake are the live
  // module's (places candy.globe / candy.cake / candy.soda)
  landmarks: [{ type: 'lollipop', weight: 3 }],
  // R02 (T5): candy-stripe roads, mint shoulders, candy-cane rails, lollipop lamps
  road: { id: 'candy' },
  townStyle: 'candy',
  // W07: candy-floss pink and blue
  sky: {
    zenith: 0x8ab8ff,
    skyMid: 0xb8c8ff,
    horizon: 0xffd0e8,
    haze: 0xffe0f0,
    sun: 0xfff0f6,
    glow: 0xffc8e8,
    cloudLit: 0xfff0f8,
    cloudShade: 0xd8b8e8,
    starsMul: 1.2,
    fogFarMul: 1.1,
    tintStrength: 0.8,
    nightDim: 0.6,
  },
  fog: { color: 0xffe0f0, distanceMul: 1.1 },
  particles: { kind: 'sprinkles', density: 0.25 },
  weather: { clear: 45, fewClouds: 25, cloudy: 10, overcast: 2, lightRain: 8, storm: 2, fog: 3, snow: 5 },
  ambience: { bed: ['softWind', 'fizz'], birds: 0.4, insects: 0.2, night: 'chimes', wind: 0.4, music: 'sugar-waltz' },
  explosionStyle: 'candy',
  surface: { grip: 0.85 },
  live: 'biome-candy',
});
