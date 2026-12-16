import { BIOME, SURF } from '../../gen/codes';
import { mix, sstep } from '../../gen/noise';
import { canyon, terraces } from '../../gen/relief';
import { BONE, BONES_PROXY, BRIDGE_HIT, bonesFarModel, bridgeGround, bridgeNear, duneWind, panMask, SKEL_CELL, speciesOfCell, TAR, tarAt } from '../../bones/kit';
import { registerGiantModel } from '../../giants/models';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type GiantRule, type ModelPart, type ShadeIn, type ShadeOut } from '../types';

/**
 * B17 · Bone wastes · ring 3 (fantasy), home bearing 60° (north-east). A grey-orange desert of ash dunes lined up across
 * a seeded wind, cracked pans (flat, 2 m terraces) with black tar pits, black basalt mesas (80 m terraces), dry gullies,
 * a dead grey sea or two, under a dim orange sky. Lying across it the bones of beasts that never existed (W04 rules,
 * one species per 5 km cell: Leviathan / Titanbeast / Skywing, layouts in src/terrain/bones/kit.ts): W04 draws them far
 * (`proxyHide`), the live module src/features/biome-bones draws them near, breaks them and runs the collapse chains,
 * rib bells, tar pits, ash plumes and the Spine Bridge (a vertebra chain over the 1 km gorge this def cuts).
 */

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];
const DUNE = hex(BONE.dune);
const ASH = hex(BONE.ash);
const DARK = hex(BONE.darkAsh);
const RUST = hex(BONE.rust);
const BASALT = hex(BONE.basalt);
const TARC = hex(BONE.tar);
const PAN: RGB = [176, 156, 136];
const PAN_CRACK: RGB = [92, 80, 74];
const ST_ASH = GROUND_STYLES.indexOf('ash');
const ST_GLOSS = GROUND_STYLES.indexOf('gloss');

// ─────────────────────────────── land ───────────────────────────────

let windSeed = NaN;
let wc = 1;
let ws = 0;
function wind(seed: number): void {
  if (seed === windSeed) return;
  windSeed = seed;
  const a = duneWind(seed);
  wc = Math.cos(a);
  ws = Math.sin(a);
}

/** The slow plain level (no dunes / mesas): the Spine Bridge's design level reads it at the site centre. */
function plainLevel(g: GenSample, ax: number, az: number): number {
  return 40 + 70 * g.n.fbm(ax / 15000 + 2.2, az / 15000 - 6.1, 3);
}

/** Ash dunes 10–40 m (crests across the wind), cracked pans, basalt mesas, dry gullies, tar pits, the bridge gorge. */
function bonesHeight(g: GenSample): number {
  const n = g.n;
  wind(g.seed);
  const base = plainLevel(g, g.ax, g.az);
  // ash dunes: sharp transverse crests, amplitude by region
  const u = g.wx * wc + g.wz * ws;
  const v = -g.wx * ws + g.wz * wc;
  const amp = 10 + 30 * sstep(-0.35, 0.55, n.n(g.ax / 7000 + 5.3, g.az / 7000 - 3.1));
  const r = n.ridged(u / 420 + 3.3, v / 1700 - 7.7, 2);
  const dunes = amp * Math.pow(r, 1.7) + 4 * n.fbm(g.ax / 160 - 1.1, g.az / 160 + 2.4, 2);
  // cracked pans: flat, stepped in 2 m terraces
  const pm = panMask(n, g.ax, g.az);
  let h = base + dunes * (1 - pm);
  if (pm > 0) h = mix(h, terraces(base - 2, 2, 0.9), pm);
  // black basalt mesas (80 m terraces), never in the pans
  const ms = sstep(0.4, 0.47, n.fbm(g.wx / 4200 + 9.1, g.wz / 4200 - 4.4, 3)) * (1 - pm);
  if (ms > 0) {
    const mh = 120 + 300 * (0.5 + 0.5 * n.n(g.ax / 6000 + 1.1, g.az / 6000 - 7.3));
    h = Math.max(h, base + terraces(mh * ms, 80, 0.9));
  }
  // dry gullies (no water: own zero-lines, the W01 rivers are off here)
  const cut = canyon(g, 32, 70, 0.55, h, { scale: 6500, rivers: false, side: 0.6, minFloor: 2 }, base) * (1 - pm);
  h -= cut;
  h = 3 + (h - 3) * (0.3 + 0.7 * g.relief);
  // tar pits: shallow bowls in the pans (the live module lays the tar surface 0.3 m under the rim)
  const tu = tarAt(g.seed, n, g.ax, g.az);
  if (tu < 1) h -= TAR.depth * (1 - tu * tu);
  // the Spine Bridge: a level pad + the gorge across the deck line
  const bs = bridgeNear(g.seed, g.ax, g.az);
  if (bs) h = bridgeGround(g.seed, n, g.ax, g.az, h, plainLevel(g, bs.ax, bs.az) + 6);
  return h;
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

/** Grey dune ash with dark wind ripples, rusty ground, pale cracked pans, black basalt, glossy black tar, gorge walls. */
function bonesShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  cr = DUNE[0];
  cg = DUNE[1];
  cb = DUNE[2];
  let style = ST_ASH;
  let cover: number = BIOME.ash;
  let surf: number = SURF.sand;
  wind(g.seed);
  // troughs darker, wind ripples (dark ash streaks across the wind)
  blend(ASH, sstep(0.1, 0.7, n.n(g.ax / 340 + 4.4, g.az / 340 - 1.2)) * 0.6);
  const u = g.ax * wc + g.az * ws;
  const rip = Math.abs(n.n(u / 9 + 2.1, (-g.ax * ws + g.az * wc) / 70 - 3.3));
  blend(DARK, (1 - sstep(0.02, 0.12, rip)) * 0.35);
  // rust ground in broad patches (the orange half of the grey-orange desert)
  blend(RUST, sstep(0.15, 0.65, n.n(g.ax / 2300 - 8.8, g.az / 2300 + 3.7)) * 0.55);
  const tone = n.n(g.ax / 80 - 2.2, g.az / 80 + 6.6);
  cr *= 1 + tone * 0.07;
  cg *= 1 + tone * 0.07;
  cb *= 1 + tone * 0.06;
  // cracked pans: pale, a polygon crack network
  const pm = panMask(n, g.ax, g.az);
  if (pm > 0.02) {
    blend(PAN, pm * 0.85);
    const c1 = Math.abs(n.n(g.ax / 14 + 1.3, g.az / 14 - 9.2));
    const c2 = Math.abs(n.n(g.ax / 5.5 - 4.4, g.az / 5.5 + 2.2));
    const crack = (1 - sstep(0.015, 0.07, Math.min(c1, c2 * 1.6))) * pm;
    blend(PAN_CRACK, crack * 0.8);
    if (pm > 0.5) {
      cover = BIOME.salt;
      surf = SURF.dirt;
    }
  }
  // basalt: steep faces and the mesa tops
  const steep = sstep(0.9, 0.66, s.ny);
  blend(BASALT, Math.max(steep, sstep(70, 140, s.h - plainLevel(g, g.ax, g.az)) * 0.8));
  if (steep > 0.5) {
    cover = BIOME.rock;
    surf = SURF.rock;
  }
  // the bridge gorge: dark basalt walls, ash on the floor
  if (bridgeNear(g.seed, g.ax, g.az, 3800)) {
    bridgeGround(g.seed, n, g.ax, g.az, s.h, s.h);
    if (BRIDGE_HIT.gorge > 0.02) {
      const wall = sstep(0.95, 0.7, s.ny);
      blend(BASALT, wall * 0.9);
      cr *= 1 - 0.35 * BRIDGE_HIT.gorge;
      cg *= 1 - 0.35 * BRIDGE_HIT.gorge;
      cb *= 1 - 0.3 * BRIDGE_HIT.gorge;
    }
  }
  // tar pits: glossy black, a sticky brown rim
  const tu = tarAt(g.seed, n, g.ax, g.az);
  if (tu < 1.25) {
    blend([60, 44, 34], (1 - sstep(1.0, 1.25, tu)) * 0.7);
    if (tu < 1.02) {
      blend(TARC, 1 - sstep(0.85, 1.02, tu));
      if (tu < 0.95) {
        style = ST_GLOSS;
        cover = BIOME.mud;
        surf = SURF.dirt;
      }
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

const notTar = (g: GenSample) => sstep(1.2, 1.6, tarAt(g.seed, g.n, g.ax, g.az));
const notGorge = (g: GenSample) => (bridgeNear(g.seed, g.ax, g.az, 2600) ? 0.15 : 1);
const boneMask = (g: GenSample) => (0.35 + 0.65 * sstep(-0.2, 0.5, g.n.n(g.ax / 900 + 6.6, g.az / 900 - 2.9))) * notTar(g) * notGorge(g);
const panBones = (g: GenSample) => panMask(g.n, g.ax, g.az) * notTar(g);
const thornMask = (g: GenSample) => {
  const pm = panMask(g.n, g.ax, g.az);
  return sstep(-0.1, 0.55, g.n.n(g.ax / 1300 - 3.3, g.az / 1300 + 1.9)) * (1 - pm) * notTar(g);
};
const rockMask = (g: GenSample, h: number, ny: number) => (0.15 + 1.6 * sstep(0.93, 0.7, ny) + sstep(90, 160, h - plainLevel(g, g.ax, g.az))) * notTar(g);
const fossilBed = (g: GenSample) => sstep(0.2, 0.7, g.n.n(g.ax / 2600 + 12.1, g.az / 2600 - 8.4)) * notTar(g) * notGorge(g);

// ─────────────────────────────── models ───────────────────────────────

const bonePal: ModelPart[] = [
  { prim: 'box', size: [1], color: BONE.bone },
  { prim: 'box', size: [1], color: BONE.shade },
  { prim: 'box', size: [1], color: BONE.socket },
];
const skelPal: ModelPart[] = [
  { prim: 'box', size: [1], color: BONE.bone },
  { prim: 'box', size: [1], color: BONE.shade },
  { prim: 'box', size: [1], color: BONE.old },
];
const thorn: ModelPart[] = [
  { prim: 'cyl', size: [0.12, 0.3, 3.4], at: [0, 0, 0], color: 0x4a3e38, seg: 5, jitter: 0.15 },
  { prim: 'cone', size: [0.09, 2.4], at: [0.05, 2.2, 0], rot: [0.2, 0, -0.9], color: 0x3e3430, seg: 4 },
  { prim: 'cone', size: [0.08, 2.0], at: [-0.05, 2.7, 0.05], rot: [-0.4, 0.6, 0.8], color: 0x3e3430, seg: 4 },
  { prim: 'cone', size: [0.07, 1.8], at: [0, 3.2, -0.05], rot: [0.7, -0.3, 0.2], color: 0x4a3e38, seg: 4 },
  { prim: 'cone', size: [0.06, 1.4], at: [0.02, 1.4, 0.02], rot: [-0.9, 1.2, -0.4], color: 0x3e3430, seg: 4, minor: true },
  { prim: 'cone', size: [0.05, 1.2], at: [0, 3.3, 0], rot: [0, 0, 0.15], color: 0x3a302c, seg: 4, minor: true },
];
const horn: ModelPart[] = [
  { prim: 'cyl', size: [0.4, 0.5, 1.6], at: [0, -0.3, 0], rot: [0, 0, -0.25], color: BONE.old, seg: 7, jitter: 0.08 },
  { prim: 'cyl', size: [0.26, 0.4, 1.3], at: [0.36, 1.25, 0], rot: [0, 0, -0.7], color: BONE.shade, seg: 7 },
  { prim: 'cone', size: [0.26, 1.2], at: [1.2, 2.2, 0], rot: [0, 0, -1.2], color: BONE.bone, seg: 6 },
];
const tent: ModelPart[] = [
  { prim: 'cone', size: [2.6, 2.6], at: [0, 0, 0], color: 0xc87a4a, seg: 4 },
  { prim: 'cyl', size: [0.05, 0.05, 3.0], at: [0, 0, 0], color: 0x4a3e38, seg: 4, minor: true },
];
const crane: ModelPart[] = [
  { prim: 'box', size: [2.4, 1.2, 2.4], at: [0, 0.6, 0], color: 0x5a5452 },
  { prim: 'cyl', size: [0.25, 0.35, 11], at: [0, 1.2, 0], color: 0xd8a040, seg: 6 },
  { prim: 'box', size: [9, 0.5, 0.5], at: [3.2, 11.8, 0], rot: [0, 0, -0.18], color: 0xd8a040 },
  { prim: 'cyl', size: [0.04, 0.04, 6.5], at: [7.2, 4.4, 0], color: 0x2a2624, seg: 3, minor: true },
  { prim: 'box', size: [1.4, 0.8, 1.4], at: [7.2, 4.0, 0], color: BONE.bone, minor: true },
];
const crate: ModelPart[] = [
  { prim: 'box', size: [1.6, 1.1, 1.1], at: [0, 0.55, 0], color: 0x8a6a48 },
  { prim: 'box', size: [1.0, 0.8, 0.9], at: [0.2, 1.5, 0.05], color: 0x7a5a3c, minor: true },
];
const generator: ModelPart[] = [
  { prim: 'box', size: [2.2, 1.3, 1.2], at: [0, 0.65, 0], color: 0x6a7a5a },
  { prim: 'cyl', size: [0.1, 0.1, 0.9], at: [0.8, 1.3, 0.3], color: 0x2a2624, seg: 5 },
  { prim: 'ico', size: [0.18], at: [-0.8, 1.45, 0], color: 0xffd08a, glow: 1, minor: true },
];

// ─────────────────────────────── giants (W04: far / mid; the live module draws them near) ───────────────────────────────

registerGiantModel('bones.leviathan', bonesFarModel(0, 1));
registerGiantModel('bones.leviathan.far', bonesFarModel(0, 2));
registerGiantModel('bones.titanbeast', bonesFarModel(1, 1));
registerGiantModel('bones.titanbeast.far', bonesFarModel(1, 2));
registerGiantModel('bones.skywing', bonesFarModel(2, 1));
registerGiantModel('bones.skywing.far', bonesFarModel(2, 2));

function skelRule(species: number, key: string, scale: [number, number], late: boolean): GiantRule {
  return {
    model: `bones.${key}`,
    far: `bones.${key}.far`,
    cell: SKEL_CELL,
    chance: 0.85,
    scale,
    collider: 'none',
    breaks: 'none',
    hp: 200000,
    glow: BONE.glow,
    glowShare: 0.8,
    slope: 1.6,
    proxyHide: BONES_PROXY[species],
    ruinable: true,
    late,
    accept: (g) => speciesOfCell(g.seed, Math.floor(g.ax / SKEL_CELL), Math.floor(g.az / SKEL_CELL)) === species && !bridgeNear(g.seed, g.ax, g.az, 4200),
  };
}

// ─────────────────────────────── the def ───────────────────────────────

export default defineBiome({
  id: 'B17',
  key: 'bones',
  name: 'Bone wastes',
  icon: '💀',
  ring: 3,
  homeBearingDeg: 60,
  weight: 1,
  relief: { min: 0, max: 600 },
  farColor: 0xa08a76,
  palette: { sand: BONE.dune, wetSand: BONE.ash, rock: BONE.basalt, bone: BONE.bone, boneShade: BONE.shade, oldBone: BONE.old, ash: BONE.ash, darkAsh: BONE.darkAsh, rust: BONE.rust, tar: BONE.tar },
  height: bonesHeight,
  shade: bonesShade,
  groundStyle: 'ash',
  snowLine: null,
  shore: 'none',
  seas: 0.3,
  lakes: 0,
  rivers: 0,
  // the dead grey sea: flat, leaden, no foam to speak of
  water: { shallow: 0x6a6662, mid: 0x4a4644, deep: 0x2a2826, foam: 0x9a948c, waves: 0.4 },
  models: {
    vertebra: { builder: 'vertebra', mat: 'rock', lods: 3, height: 3, breaks: 'shatter', collider: 'hull', parts: bonePal },
    ribcage: { builder: 'ribcage', mat: 'rock', lods: 3, height: 6, breaks: 'shatter', collider: 'box', parts: bonePal },
    skull: { builder: 'skull', mat: 'rock', lods: 3, height: 4, breaks: 'shatter', collider: 'hull', parts: [bonePal[0], { prim: 'box', size: [1], color: BONE.old }, bonePal[2]] },
    skeleton: { builder: 'skeleton', mat: 'rock', lods: 3, height: 2.6, breaks: 'shatter', collider: 'box', parts: skelPal },
    thorn: { mat: 'foliage', lods: 3, height: 4.4, breaks: 'burn', collider: 'trunk', ignite: 18, ash: 0x161210, parts: thorn },
    horn: { mat: 'rock', height: 3, breaks: 'shatter', collider: 'hull', parts: horn },
    tent: { mat: 'solid', height: 2.6, breaks: 'squash', collider: 'box', parts: tent },
    crane: { mat: 'solid', height: 12, breaks: 'topple', collider: 'trunk', parts: crane },
    crate: { mat: 'solid', height: 1.9, breaks: 'squash', collider: 'box', parts: crate },
    generator: { mat: 'glow', height: 1.6, breaks: 'squash', collider: 'box', ignite: 10, parts: generator },
  },
  scatter: [
    // 0 · loose vertebrae 1–8 m, everywhere
    { model: 'vertebra', density: 0.9, mask: boneMask, scale: [0.35, 2.6], tints: [0xffffff, 0xf0e8dc, 0xe0d4c4, 0xd0c4b0], radius: 700, breaks: 'shatter', collider: 'hull', tilt: 0.3, sink: 0.25, slope: [0.7, 1.01] },
    // 1 · small rib cages breaking out of the ash
    { model: 'ribcage', density: 0.22, mask: fossilBed, scale: [0.6, 1.7], tints: [0xffffff, 0xe8dcc8, 0xd8ccb8], radius: 900, breaks: 'shatter', collider: 'box', tilt: 0.12, sink: 0.4, slope: [0.8, 1.01] },
    // 2 · horned skulls half sunk
    { model: 'skull', density: 0.16, mask: fossilBed, scale: [0.5, 2.6], tints: [0xffffff, 0xece0cc, 0xd4c8b4], radius: 800, breaks: 'shatter', collider: 'hull', tilt: 0.2, sink: 0.35, slope: [0.75, 1.01] },
    // 3 · whole small beasts on the cracked pans
    { model: 'skeleton', density: 0.18, mask: panBones, scale: [0.7, 2.2], tints: [0xffffff, 0xf0e4d0], radius: 600, breaks: 'shatter', collider: 'box', slope: [0.85, 1.01] },
    // 4 · dead thorn trees (they burn)
    { model: 'thorn', density: 1.1, mask: thornMask, scale: [0.6, 1.5], tints: [0xffffff, 0xd8ccc8, 0xb8aca8], radius: 800, breaks: 'burn', collider: 'trunk', shadow: true, ignite: 18, tilt: 0.12, slope: [0.78, 1.01] },
    // 5 · basalt boulders on the mesas and steep ground
    { model: 'boulder', density: 1.0, mask: rockMask, scale: [0.6, 2.8], tints: [0x4a4448, 0x3a3436, 0x524a4c], radius: 700, breaks: 'shatter', slope: [0.55, 1.01] },
    // 6 · half-buried horns (coarse grid: big ones)
    { model: 'horn', grid: 'coarse', density: 0.3, mask: boneMask, scale: [0.6, 3.2], tints: [0xffffff, 0xe8dcc8], radius: 1100, breaks: 'shatter', collider: 'hull', sink: 0.5, tilt: 0.25, slope: [0.8, 1.01] },
  ],
  clusters: [
    // the fossil dig camp: tents, a crane over a dig, crates, a humming generator (lit at night)
    {
      id: 'digCamp',
      chance: 0.02,
      footprint: 26,
      flatTol: 4,
      accept: (g) => panMask(g.n, g.ax, g.az) < 0.4 && tarAt(g.seed, g.n, g.ax, g.az) > 2,
      parts: [
        { model: 'crane', at: [0, 0] },
        { model: 'tent', at: [-9, 6], yaw: 0.4 },
        { model: 'tent', at: [-12, -3], yaw: 1.2, scale: 0.85 },
        { model: 'tent', at: [-4, 12], yaw: 2.1, scale: 1.1 },
        { model: 'crate', at: [5, -6], yaw: 0.3 },
        { model: 'crate', at: [7, -4], yaw: 1.1 },
        { model: 'generator', at: [-6, -9], yaw: 0.8 },
        { model: 'vertebra', at: [10, 3], yaw: 0.5, scale: 1.8 },
        { model: 'skull', at: [12, -2], yaw: 2.4, scale: 1.2 },
      ],
    },
  ],
  // W04: one skeleton per 5 km cell (the species decided per cell); the Titanbeast / Skywing rules go last (`late`) so
  // no other biome's giant salts / ids shift
  giants: [skelRule(0, 'leviathan', [0.7, 1.32], false), skelRule(1, 'titanbeast', [0.72, 1.42], true), skelRule(2, 'skywing', [0.7, 1.3], true)],
  structures: [{ id: 'bones.skullArena' }, { id: 'bones.digCamp' }, { id: 'bones.tollGate' }],
  // W05 (data until it lands): the live module finds and lists them (places bones.cathedral / spineBridge / skullArena)
  landmarks: [
    { type: 'bones.ribCathedral', weight: 2 },
    { type: 'bones.spineBridge', weight: 2 },
    { type: 'bones.weepingSkull', weight: 1 },
    { type: 'bones.hornArch', weight: 1 },
  ],
  // R02 (T5): bleached concrete, bone-white posts, ash drifting across the lanes; the Spine Bridge is the live module's
  road: { id: 'bones', name: 'Bone road', surface: BONE.road, edges: 'fadedWhite', posts: 'bone', postColor: BONE.bone, drift: 'ash', bridges: 'bone' },
  // W07: a dim orange sky, a large pale sun at half strength, few stars, thick warm haze
  sky: {
    zenith: 0x6a4a3a,
    skyMid: 0xa8603e,
    horizon: 0xe8904a,
    haze: 0xc87a4a,
    sun: 0xffcf9a,
    glow: 0xffb070,
    cloudLit: 0xe8a070,
    cloudShade: 0x6a4a3a,
    sunSizeMul: 2.2,
    sunIntensityMul: 0.55,
    starsMul: 0.25,
    fogFarMul: 0.7,
    tintStrength: 0.85,
    nightDim: 0.22,
    fx: ['ash'],
    edge: 0.6,
  },
  particles: { kind: 'ash', density: 0.5, color: 0x9a928a },
  weather: { clear: 35, fewClouds: 10, cloudy: 10, overcast: 20, lightRain: 2, storm: 5, fog: 10, sandstorm: 8 },
  ambience: { bed: ['moaningWind', 'ashHiss'], birds: 0.1, insects: 0, night: 'wind', wind: 0.8, music: 'ossuary-drone' },
  explosionStyle: 'ash',
  live: 'biome-bones',
});
