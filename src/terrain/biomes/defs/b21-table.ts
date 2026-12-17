import { BIOME, SURF } from '../../gen/codes';
import { sstep } from '../../gen/noise';
import { ROOM, floorProbe, newFloorProbe } from '../../gen/roomsets';
import { defineBiome } from '../define';
import type { GenSample, ModelPart, ShadeIn, ShadeOut } from '../types';

/**
 * B21 · Giant's table · ring 4 (absurd), home bearing 30° (north-north-east beyond 700 km). A room without walls scaled
 * 1,300×: endless polished oak floorboards 200 m wide (seams, staggered board ends, a walnut frame where two 6 km
 * parquet panels meet), rugs the size of districts (raised 1–3 m, fringed), and on them the room sets of the pure
 * lattice src/terrain/gen/roomsets.ts: 1 km dining tables, chairs, book stacks, a coffee cup with a lake, toy cars,
 * dominoes, houses of cards, 2 km floor lamps, grandfather clocks (drawn and broken by the live module
 * src/features/biome-table). Late-afternoon room light, dust motes, the slow tick of a giant clock.
 */

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];

/** B21 palette (sRGB). */
export const TABLE = {
  oak: 0xb07a4a,
  seam: 0x6a4428,
  walnut: 0x6a3e22,
  rugRed: 0xa83a3a,
  rugGold: 0xd8a84a,
  rugBlue: 0x3a4a8a,
  porcelain: 0xf4f2ee,
  coffee: 0x3a2214,
  pages: 0xf2e8d0,
  toyRed: 0xe83a3a,
  toyBlue: 0x3a7ae8,
  domino: 0xf8f6f0,
  shade: 0xf4e0b8,
  glow: 0xffd88a,
  tape: 0xe8dcb8,
  marker: 0x2a2a3a,
} as const;

const OAK = hex(TABLE.oak);
const OAK_L = hex(0xc89060);
const OAK_R = hex(0xa0603a);
const SEAM = hex(TABLE.seam);
const WALNUT = hex(TABLE.walnut);
const RED = hex(TABLE.rugRed);
const GOLD = hex(TABLE.rugGold);
const BLUE = hex(TABLE.rugBlue);
const CREAM = hex(0xece0c4);
const DEEP = hex(0x5a1a22);
const NAVY = hex(0x1e2650);

// ─────────────────────────────── land ───────────────────────────────

const PROBE = newFloorProbe();

/** Dead flat at the floor level: rugs raised, plank seams grooved. */
function tableHeight(g: GenSample): number {
  const p = floorProbe(g.ax, g.az, g.seed, PROBE);
  return ROOM.floor + p.raise - p.groove;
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

/** Tiny integer hash → 0..1 (plank tones). */
function h01(a: number, b: number): number {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul(b | 0, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

/** Rug colourways: field, border, accent. */
const RUG_FIELD = [RED, BLUE, GOLD];
const RUG_BORDER = [GOLD, GOLD, DEEP];
const RUG_ACCENT = [BLUE, RED, NAVY];

function rugShade(g: GenSample, s: ShadeIn): void {
  const p = PROBE;
  const col = p.col % 3;
  const u = Math.abs(p.ru);
  const v = Math.abs(p.rv);
  const e = p.edge;
  // fabric pile: a soft weave speckle
  const weave = g.n.n(g.ax / 6 + 3.1, g.az / 6 - 1.7) * 0.06;
  if (p.pat === 1) {
    // play rug: wide stripes across, a cream border
    const band = Math.floor(v / 120) % 3;
    set(band === 0 ? RUG_FIELD[col] : band === 1 ? CREAM : RUG_ACCENT[col]);
    if (e < 60) set(CREAM);
  } else {
    set(RUG_FIELD[col]);
    // border bands (outer gold, a thin dark line, an inner accent band)
    if (e < 150) set(RUG_BORDER[col]);
    if (e > 150 && e < 165) set(DEEP);
    if (p.pat === 0 && e > 220 && e < 300) set(RUG_ACCENT[col]);
    if (p.pat === 0) {
      // the field: a diamond lattice of small motifs + the medallion
      const du = (u % 160) - 80;
      const dv = (v % 160) - 80;
      const dm = Math.abs(du) + Math.abs(dv);
      if (e > 300 && dm < 26 && s.cell <= 24) blend(RUG_BORDER[col], 0.65);
      const mr = (u / (p.rhw * 0.45)) ** 2 + (v / (p.rhl * 0.4)) ** 2;
      if (mr < 1) {
        set(mr < 0.55 ? RUG_ACCENT[col] : RUG_BORDER[col]);
        if (mr < 0.18) set(RUG_FIELD[col]);
        const ring = Math.abs(Math.sqrt(mr) - 0.86);
        if (ring < 0.025) set(CREAM);
      }
    }
  }
  // worn spots where chairs slide, fading toward the edges
  const wear = sstep(0.35, 0.8, g.n.n(g.ax / 420 + 7.7, g.az / 420 - 2.2));
  blend(CREAM, wear * 0.18);
  mul(1 + weave);
}

/** Polished oak boards: per-plank tone, grain along the board, seams, staggered board ends, the walnut frame. */
function tableShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const p = floorProbe(g.ax, g.az, g.seed, PROBE);
  const set0 = p.set;
  let style = 4; // gloss (varnish sheen)
  let surf: number = SURF.wood;
  let cover: number = BIOME.rock;
  if (p.rug >= 0) {
    rugShade(g, s);
    style = 0;
    surf = SURF.grass;
    cover = BIOME.meadow;
  } else if (p.fringe > 0) {
    // fringe threads: cream strands every 7 m
    set(CREAM);
    const along = set0 && set0.alongX ? g.az : g.ax;
    if (s.cell <= 8 && Math.abs((Math.abs(p.ru) % 7) - 3.5) > 2.2) set(OAK);
    void along;
    style = 0;
    surf = SURF.grass;
  } else {
    // the board: tone per plank (lighter / redder), grain streaks along it
    const t = h01(p.plank * 31 + (set0 ? set0.i * 7 : 0), set0 ? set0.j : 0);
    set(OAK);
    if (t < 0.33) blend(OAK_L, 0.35 + t);
    else if (t > 0.66) blend(OAK_R, 0.3 + (t - 0.66));
    const n = g.n;
    const ax = set0 && set0.alongX;
    const gu = ax ? g.ax : g.az; // along the board
    const gv = ax ? g.az : g.ax; // across
    const grain = n.n(gu / 260 + t * 17, gv / 7 + p.plank * 3.1);
    mul(0.9 + grain * 0.12);
    const fine = n.n(gu / 60 + 1.3, gv / 1.6);
    if (s.cell <= 8) mul(0.96 + fine * 0.06);
    // knots now and then
    const kn = n.n(gu / 90 - 4.4, gv / 30 + 2.2);
    if (kn > 0.62) blend(SEAM, (kn - 0.62) * 1.6);
    // seams / board ends
    if (p.seam < ROOM.seamW * 1.2) blend(SEAM, 1 - p.seam / (ROOM.seamW * 1.2));
    if (p.joint < ROOM.seamW) blend(SEAM, 0.8 * (1 - p.joint / ROOM.seamW));
    // the walnut frame between two parquet panels
    if (p.border < ROOM.frame) {
      set(WALNUT);
      mul(0.92 + grain * 0.1);
      if (Math.abs(p.border - ROOM.frame) < ROOM.seamW * 1.2) set(SEAM);
    }
    // varnish worn into a path where the chairs scrape (near the tables)
    if (set0) {
      const dx = g.ax - set0.ax;
      const dz = g.az - set0.az;
      const d2 = dx * dx + dz * dz;
      if (d2 < 2600 * 2600) mul(1 - 0.06 * (1 - d2 / (2600 * 2600)));
    }
  }
  if (s.ny < 0.9) mul(0.85);
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = cover;
  out.surf = surf;
  out.style = style;
}

// ─────────────────────────────── scatter ───────────────────────────────

/** Near the table sets (crumbs fall under the table). */
const crumbMask = (g: GenSample) => {
  const p = floorProbe(g.ax, g.az, g.seed, PROBE);
  const s = p.set;
  if (!s) return 0;
  const dx = g.ax - s.ax;
  const dz = g.az - s.az;
  const d2 = dx * dx + dz * dz;
  return d2 < 1900 * 1900 ? 1 : d2 < 2600 * 2600 ? 0.3 : 0.05;
};
const offRug = (g: GenSample) => (floorProbe(g.ax, g.az, g.seed, PROBE).rug >= 0 ? 0 : 1);
const onRug = (g: GenSample) => (floorProbe(g.ax, g.az, g.seed, PROBE).rug >= 0 ? 1 : 0);
const sparse = (g: GenSample) => 0.4 + 0.6 * sstep(-0.2, 0.5, g.n.n(g.ax / 2500 + 1.1, g.az / 2500 - 6.3));

const crumb: ModelPart[] = [
  { prim: 'ico', size: [1, 0.7, 0.9], at: [0, 0.35, 0], color: 0xc8904a, jitter: 0.3, seg: 1 },
  { prim: 'ico', size: [0.45], at: [0.7, 0.2, 0.3], color: 0xe0b070, jitter: 0.25, seg: 0, minor: true },
];
const coin: ModelPart[] = [
  { prim: 'cyl', size: [13, 13, 2.2], color: 0xc8a050, seg: 20 },
  { prim: 'cyl', size: [11, 11, 2.5], color: 0xd8b060, seg: 16, minor: true },
];
const button: ModelPart[] = [
  { prim: 'cyl', size: [10, 10, 2.4], color: 0x3a6ab0, seg: 14 },
  { prim: 'cyl', size: [1.3, 1.3, 2.8], at: [2.5, 0, 0], color: 0x1a2a50, seg: 5, minor: true },
  { prim: 'cyl', size: [1.3, 1.3, 2.8], at: [-2.5, 0, 0], color: 0x1a2a50, seg: 5, minor: true },
];
const marble: ModelPart[] = [{ prim: 'sphere', size: [10], at: [0, 10, 0], color: 0x6ac8e8, seg: 10 }];
const clip: ModelPart[] = [
  { prim: 'cyl', size: [0.9, 0.9, 34], at: [-5, 0.9, 0], rot: [1.5708, 0, 0], color: 0xb8bcc4, seg: 5 },
  { prim: 'cyl', size: [0.9, 0.9, 30], at: [5, 0.9, -2], rot: [1.5708, 0, 0], color: 0xb8bcc4, seg: 5 },
  { prim: 'cyl', size: [0.9, 0.9, 24], at: [-1.5, 0.9, 2], rot: [1.5708, 0, 0], color: 0xb8bcc4, seg: 5 },
  { prim: 'torus', size: [5, 0.9], at: [0, 0.9, 17], rot: [1.5708, 0, 0], color: 0xb8bcc4, seg: 10, minor: true },
  { prim: 'torus', size: [3.3, 0.9], at: [1.7, 0.9, -15], rot: [1.5708, 0, 0], color: 0xb8bcc4, seg: 10, minor: true },
];
const thread: ModelPart[] = [
  { prim: 'cyl', size: [0.7, 0.7, 60], at: [0, 0.7, 0], rot: [1.5708, 0, 0.2], color: 0xd04040, seg: 4 },
  { prim: 'cyl', size: [0.7, 0.7, 50], at: [18, 0.7, 40], rot: [1.5708, 0, -0.5], color: 0xd04040, seg: 4 },
  { prim: 'cyl', size: [0.7, 0.7, 40], at: [-12, 0.7, -42], rot: [1.5708, 0, 0.8], color: 0xd04040, seg: 4, minor: true },
];
const dustBunny: ModelPart[] = [
  { prim: 'blob', size: [9, 4, 8], at: [0, 2, 0], color: 0xb8b0a8, jitter: 0.4, seg: 1 },
  { prim: 'blob', size: [5, 3, 5], at: [6, 1.5, 3], color: 0xa8a098, jitter: 0.4, seg: 0, minor: true },
];

// ─────────────────────────────── the def ───────────────────────────────

export default defineBiome({
  id: 'B21',
  key: 'table',
  name: "Giant's table",
  icon: '🍽️',
  ring: 4,
  homeBearingDeg: 30,
  weight: 1,
  relief: { min: 0, max: 5 },
  farColor: 0xb08a62,
  palette: {
    sand: TABLE.oak,
    rock: TABLE.walnut,
    oak: TABLE.oak,
    seam: TABLE.seam,
    walnut: TABLE.walnut,
    rugRed: TABLE.rugRed,
    rugGold: TABLE.rugGold,
    rugBlue: TABLE.rugBlue,
    porcelain: TABLE.porcelain,
    coffee: TABLE.coffee,
    pages: TABLE.pages,
    toyRed: TABLE.toyRed,
    toyBlue: TABLE.toyBlue,
    domino: TABLE.domino,
    shade: TABLE.shade,
    glow: TABLE.glow,
  },
  height: tableHeight,
  shade: tableShade,
  groundStyle: 'gloss',
  snowLine: null,
  shore: 'none',
  seas: 0,
  lakes: 0,
  rivers: 0,
  water: { shallow: 0x5a3a24, mid: 0x3a2214, deep: 0x1a0e08, foam: 0xc8a888, waves: 0.3 },
  models: {
    crumb: { mat: 'rock', height: 1, breaks: 'squash', collider: 'none', parts: crumb },
    coin: { mat: 'solid', height: 2.5, breaks: 'pop', collider: 'box', tough: 3, parts: coin },
    button: { mat: 'solid', height: 2.8, breaks: 'pop', collider: 'box', tough: 2, parts: button },
    marble: { mat: 'glass', height: 20, breaks: 'pop', collider: 'hull', bounce: 0.6, tough: 4, parts: marble },
    clip: { mat: 'solid', height: 2, breaks: 'pop', collider: 'none', parts: clip },
    thread: { mat: 'solid', height: 1.4, breaks: 'none', collider: 'none', parts: thread },
    dust: { mat: 'foliage', height: 5, breaks: 'squash', collider: 'none', parts: dustBunny },
  },
  scatter: [
    // 0 · crumbs (2–6 m) around and under the tables
    { model: 'crumb', density: 6, mask: crumbMask, scale: [2, 6], yScale: [0.7, 1.2], tints: [0xffffff, 0xf0d8b8, 0xd8b890], radius: 500, breaks: 'squash', collider: 'none', tilt: 0.4, slope: [0.6, 1.01], clear: 2 },
    // 1 · coins (26 m) here and there on the boards
    { model: 'coin', density: 0.05, mask: (g) => offRug(g) * sparse(g), scale: [0.9, 1.15], tints: [0xffffff, 0xd0d8e0, 0xe8a070], radius: 1600, breaks: 'pop', collider: 'box', slope: [0.9, 1.01], clear: 4 },
    // 2 · buttons
    { model: 'button', density: 0.05, mask: sparse, scale: [0.8, 1.3], tints: [0xffffff, 0xe85050, 0xf0e0c0, 0x50a050, 0x202020], radius: 1300, breaks: 'pop', collider: 'box', slope: [0.9, 1.01], clear: 4 },
    // 3 · marbles (bouncy glass)
    { model: 'marble', density: 0.035, mask: sparse, scale: [0.9, 1.2], tints: [0xffffff, 0xffa060, 0x80ff90, 0xff70c0], radius: 1600, breaks: 'pop', collider: 'hull', bounce: 0.6, slope: [0.9, 1.01], clear: 4 },
    // 4 · paper clips
    { model: 'clip', density: 0.04, mask: (g) => offRug(g) * sparse(g), scale: [0.9, 1.2], radius: 900, breaks: 'pop', collider: 'none', slope: [0.9, 1.01], clear: 3 },
    // 5 · loose threads on the rugs
    { model: 'thread', density: 0.08, mask: onRug, scale: [0.7, 1.4], tints: [0xffffff, 0xd8b060, 0x6070d0, 0xf0e8d8], radius: 700, breaks: 'none', collider: 'none', slope: [0.9, 1.01], clear: 2 },
    // 6 · dust bunnies under the furniture
    { model: 'dust', density: 0.4, mask: (g) => crumbMask(g) * offRug(g), scale: [1.5, 4], radius: 600, breaks: 'squash', collider: 'none', slope: [0.9, 1.01], clear: 3 },
  ],
  clusters: [],
  giants: [],
  structures: [{ id: 'table.roomsets' }],
  landmarks: [
    { type: 'grandfatherClock', weight: 2 },
    { type: 'teapot', weight: 1 },
    { type: 'bookTower', weight: 1 },
  ],
  // R02 (T5): masking-tape roads with marker-pen lane lines, ruler bridges over the seams
  road: { id: 'tape', name: 'Tape road', icon: '📏', surface: TABLE.tape, line: TABLE.marker, centre: TABLE.marker, tyres: 'plastic', shoulder: 'none', barrier: 'none', bridge: 'plank', lamps: 'none', verge: TABLE.oak, skirt: TABLE.oak, structure: 0xd8c8a0, jitter: 0.02 },
  // W07: warm late-afternoon room light, the sun kept low (long shadows)
  sky: {
    zenith: 0x8ab0d8,
    skyMid: 0xbcc8d8,
    horizon: 0xf0e0c8,
    haze: 0xe8d8c0,
    sun: 0xffe8c8,
    glow: 0xffd8a8,
    cloudLit: 0xfff0e0,
    cloudShade: 0xb8a8a0,
    sunIntensityMul: 1.05,
    starsMul: 0.6,
    fogFarMul: 0.8,
    tintStrength: 0.75,
    clampSunElevation: [-90, 28],
  },
  fog: { color: 0xe8d8c0, distanceMul: 0.8 },
  particles: { kind: 'dust', density: 0.5, color: 0xfff0d0 },
  weather: { clear: 50, fewClouds: 25, cloudy: 10, lightRain: 5, fog: 5, storm: 2, overcast: 3, snow: 0 },
  ambience: { bed: ['roomTone'], birds: 0, insects: 0.1, night: 'clockTick', wind: 0.1, hum: 0.1, music: 'tiny-world' },
  explosionStyle: 'default',
  surface: { grip: 1 },
  live: 'biome-table',
});
