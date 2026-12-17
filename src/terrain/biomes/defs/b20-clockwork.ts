import { BIOME, SURF } from '../../gen/codes';
import { CW, MK, ZONE, mechProbe, newMechProbe } from '../../gen/mechanisms';
import { sstep } from '../../gen/noise';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type ModelPart, type ShadeIn, type ShadeOut } from '../types';

/**
 * B20 · Clockwork plains · ring 3 (fantasy), home bearing 300° (north-west). The ground is a machine: flat
 * brass-dusted plains (± 2 m) cut by machined grooves, with the mechanisms of the pure layout
 * src/terrain/gen/mechanisms.ts shaped into it: turntable gear pits, deep slots for the upright cogwheels (depth = the
 * wheel radius), anvil plates under the piston presses, riveted steel roads with brass edges and timing marks before
 * every pendulum and drawbridge, canyons under the drawbridges, raised plinths under the clock towers, the Mainspring
 * and the Orrery. Oil-black lakes (seas × 0.3), copper-green rivers (× 0.5). The live module
 * src/features/biome-clockwork draws and drives every mechanism (feature `clockwork`).
 */

type RGB = [number, number, number];
const hex = (h: number): RGB => [(h >> 16) & 255, (h >> 8) & 255, h & 255];

/** B20 palette (sRGB). */
export const CLOCK = {
  brass: 0xc8a04a,
  polished: 0xe8c86a,
  copper: 0xc8743a,
  verdigris: 0x5aa890,
  steel: 0x8a9098,
  iron: 0x3a3e44,
  oil: 0x1a1a1e,
  dust: 0xb8a88a,
  ochre: 0xa89a5a,
  furnace: 0xff8a3a,
  face: 0xf4ead2,
  road: 0x6e747c,
  hazard: 0xe8b82a,
} as const;

const DUST = hex(CLOCK.dust);
const DUST_D = hex(0x9a8c70);
const OCHRE = hex(CLOCK.ochre);
const BRASS = hex(CLOCK.brass);
const COPPER = hex(CLOCK.copper);
const VERD = hex(CLOCK.verdigris);
const STEEL = hex(CLOCK.steel);
const IRON = hex(CLOCK.iron);
const OIL = hex(CLOCK.oil);
const ROAD = hex(CLOCK.road);
const ROAD_D = hex(0x585e66);
const HAZ = hex(CLOCK.hazard);
const BLACK = hex(0x1e1e22);
const PAD = hex(0x9c9484);

const ST_STD = GROUND_STYLES.indexOf('standard');
const ST_GLOSS = GROUND_STYLES.indexOf('gloss');

// ─────────────────────────────── land ───────────────────────────────

const PROBE = newMechProbe();
/** Machined groove families: angles (rad) and spacings (m). */
const G1 = 0.38;
const G2 = G1 + Math.PI / 2;
const S1 = 340;
const S2 = 920;

/** Signed distance to the nearest groove line of a family (m, ≥ 0). */
function grooveDist(ax: number, az: number, a: number, spacing: number): number {
  const u = ax * Math.cos(a) + az * Math.sin(a);
  const m = ((u % spacing) + spacing) % spacing;
  return Math.abs(m - spacing / 2);
}

/** The plain: ± 2 m swells, machined grooves (3 m wide, 0.7 m deep). */
function plainHeight(g: GenSample): number {
  const n = g.n;
  let h = CW.plain + n.n(g.ax / 900 + 3.3, g.az / 900 - 1.4) * 1.4 + n.n(g.ax / 210 - 7.1, g.az / 210 + 2.6) * 0.5;
  const d1 = grooveDist(g.ax, g.az, G1, S1);
  if (d1 < 3) h -= 0.7 * (1 - (d1 / 3) * (d1 / 3));
  const d2 = grooveDist(g.ax, g.az, G2, S2);
  if (d2 < 4) h -= 1.0 * (1 - (d2 / 4) * (d2 / 4));
  return h;
}

function clockHeight(g: GenSample): number {
  return mechProbe(g.ax, g.az, g.seed, plainHeight(g), PROBE).h;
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

function clockShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const P = mechProbe(g.ax, g.az, g.seed, plainHeight(g), PROBE);
  let style = ST_STD;
  let surf: number = SURF.dirt;
  let cover: number = BIOME.savanna;
  switch (P.zone) {
    case ZONE.road: {
      // riveted steel plates: seams every 8 m along, a centre seam, brass edge strips, timing marks
      set(ROAD);
      const pu = ((P.u % 8) + 8) % 8;
      if (s.cell <= 4 && (pu < 0.35 || Math.abs(P.v) < 0.25)) set(ROAD_D);
      const tone = n.n(Math.floor(P.u / 8) * 1.7, P.v > 0 ? 3.1 : -2.2);
      mul(0.94 + tone * 0.06);
      if (P.edge < 1.3) set(BRASS);
      else if (P.edge < 1.8) set(ROAD_D);
      if (P.mark && P.edge > 1.8) set(HAZ);
      // a dashed brass centre line
      if (!P.mark && Math.abs(P.v) < 0.35 && ((P.u / 6) & 1) === 0) set(hex(CLOCK.polished));
      style = ST_GLOSS;
      surf = SURF.metal;
      cover = BIOME.metal;
      break;
    }
    case ZONE.pit: {
      set(IRON);
      mul(0.6);
      surf = SURF.metal;
      cover = BIOME.metal;
      break;
    }
    case ZONE.slot:
    case ZONE.canyon: {
      // riveted iron walls in bands, copper strakes, an oil-black floor
      const depth = CW.plain - P.h;
      set(IRON);
      if (s.ny < 0.6) {
        const band = ((depth / 9) | 0) % 3;
        if (band === 1) blend(COPPER, 0.55);
        const fr = ((depth % 9) + 9) % 9;
        if (fr < 0.6) set(BLACK);
        mul(0.85 + n.n(g.ax / 14, g.az / 14 + depth / 20) * 0.08);
      } else if (depth > 8) {
        set(OIL);
      }
      if (P.edge < 1.6 && depth < 2) set(BRASS);
      style = ST_GLOSS;
      surf = SURF.metal;
      cover = BIOME.metal;
      break;
    }
    case ZONE.anvil: {
      // the press's steel anvil plate, a hazard ring around it
      set(STEEL);
      mul(0.82);
      const r = P.size + 5 - P.edge;
      if (r > P.size) {
        const a = Math.atan2(P.v, P.u);
        set(((((a / (Math.PI * 2)) * 24 + 12) | 0) & 1) === 0 ? HAZ : BLACK);
      }
      style = ST_GLOSS;
      surf = SURF.metal;
      cover = BIOME.metal;
      break;
    }
    case ZONE.plinth: {
      // stepped steel plinth with brass trim and verdigris streaks
      set(STEEL);
      mul(0.92 + n.n(g.ax / 30, g.az / 30) * 0.06);
      if (P.edge < 2.4) set(BRASS);
      if (P.kind === MK.mainspring || P.kind === MK.orrery) {
        const ring = ((P.size - P.edge) / 9) | 0;
        if (ring % 2 === 1) blend(BRASS, 0.35);
      }
      blend(VERD, sstep(0.45, 0.9, n.n(g.ax / 55 + 2.2, g.az / 55)) * 0.5);
      style = ST_GLOSS;
      surf = SURF.metal;
      cover = BIOME.metal;
      break;
    }
    default: {
      // brass-dusted plains: dust, ochre grass patches, dark grooves, brass glints, oil stains
      set(DUST);
      const patch = n.n(g.ax / 320 + 1.1, g.az / 320 - 4.4) + 0.5 * n.n(g.ax / 70, g.az / 70);
      blend(OCHRE, sstep(-0.1, 0.6, patch));
      mul(0.94 + s.jit * 0.08);
      const d1 = grooveDist(g.ax, g.az, G1, S1);
      const d2 = grooveDist(g.ax, g.az, G2, S2);
      if (d1 < 3.4 || d2 < 4.4) blend(DUST_D, 0.8);
      if (d1 < 1.2 || d2 < 1.6) blend(IRON, 0.5);
      if (s.jit > 0.965 && s.cell <= 8) blend(BRASS, 0.7);
      const oil = n.n(g.ax / 140 - 6.3, g.az / 140 + 2.9);
      if (oil > 0.55) blend(OIL, (oil - 0.55) * 1.6);
      if (P.zone === ZONE.pad) blend(PAD, sstep(0, 14, P.edge) * 0.75);
      if (patch > 0.3) {
        cover = BIOME.savanna;
        surf = SURF.grass;
      }
      if (s.ny < 0.8) {
        set(IRON);
        blend(COPPER, 0.25);
        surf = SURF.metal;
      }
    }
  }
  if (!Number.isNaN(s.lake) && s.h < s.lake + 1.5) {
    // oil-lake shores: tar black
    set(OIL);
    blend(DUST_D, 0.15);
    surf = SURF.dirt;
    cover = BIOME.mud;
  }
  if (g.river < 30) {
    // copper-green river banks
    blend(VERD, (1 - g.river / 30) * 0.7);
  }
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = cover;
  out.surf = surf;
  out.style = style;
}

// ─────────────────────────────── scatter ───────────────────────────────

/** Off the machinery (roads, pits, slots, plinths): only the open plain and the pads. */
const open = (g: GenSample) => {
  const z = mechProbe(g.ax, g.az, g.seed, CW.plain, PROBE).zone;
  return z === ZONE.plain ? 1 : z === ZONE.pad ? 0.25 : 0;
};
const grassy = (g: GenSample) => open(g) * (0.3 + 0.7 * sstep(-0.2, 0.5, g.n.n(g.ax / 320 + 1.1, g.az / 320 - 4.4)));

const tuft: ModelPart[] = [
  { prim: 'cone', size: [0.5, 1.4], at: [0, 0, 0], rot: [0.15, 0, 0.1], color: 0xa89a5a, seg: 4 },
  { prim: 'cone', size: [0.4, 1.1], at: [0.35, 0, 0.2], rot: [-0.2, 0, -0.25], color: 0xb8a86a, seg: 4 },
  { prim: 'cone', size: [0.35, 0.9], at: [-0.3, 0, -0.15], rot: [0.1, 0, 0.3], color: 0x988a4a, seg: 3, minor: true },
];
const bolt: ModelPart[] = [
  { prim: 'cyl', size: [1.4, 1.4, 0.9], at: [0, 0.45, 0], color: 0x8a9098, seg: 6 },
  { prim: 'cyl', size: [0.7, 0.7, 2.2], at: [0, 1.8, 0], color: 0x6e747c, seg: 6, minor: true },
];
const rivets: ModelPart[] = [
  { prim: 'box', size: [7, 0.4, 3], at: [0, 0.2, 0], color: 0x5a5e64 },
  { prim: 'sphere', size: [0.45], at: [-2.6, 0.45, 0], color: 0xc8a04a, seg: 4, minor: true },
  { prim: 'sphere', size: [0.45], at: [0, 0.45, 0], color: 0xc8a04a, seg: 4, minor: true },
  { prim: 'sphere', size: [0.45], at: [2.6, 0.45, 0], color: 0xc8a04a, seg: 4, minor: true },
];
const scrap: ModelPart[] = [
  { prim: 'box', size: [4, 1.2, 2.4], at: [0, 0.4, 0], rot: [0.2, 0.4, 0.3], color: 0x6a4a30 },
  { prim: 'cyl', size: [0.6, 0.6, 5], at: [1.2, 0.6, 1], rot: [1.4, 0.3, 0], color: 0x8a5a3a, seg: 6, minor: true },
];
const lamp: ModelPart[] = [
  { prim: 'cyl', size: [0.25, 0.35, 7], at: [0, 3.5, 0], color: 0x3a3e44, seg: 6 },
  { prim: 'sphere', size: [0.75], at: [0, 7.4, 0], color: 0xffc070, seg: 6, glow: 1 },
  { prim: 'cone', size: [0.9, 0.7], at: [0, 8.1, 0], color: 0xc8a04a, seg: 6, minor: true },
];

// ─────────────────────────────── the def ───────────────────────────────

export default defineBiome({
  id: 'B20',
  key: 'clockwork',
  name: 'Clockwork plains',
  icon: '⚙️',
  ring: 3,
  homeBearingDeg: 300,
  weight: 1,
  relief: { min: 0, max: 200 },
  farColor: 0xb89a62,
  palette: {
    sand: CLOCK.dust,
    rock: CLOCK.iron,
    brass: CLOCK.brass,
    polished: CLOCK.polished,
    copper: CLOCK.copper,
    verdigris: CLOCK.verdigris,
    steel: CLOCK.steel,
    iron: CLOCK.iron,
    oil: CLOCK.oil,
    dust: CLOCK.dust,
    ochre: CLOCK.ochre,
    furnace: CLOCK.furnace,
    face: CLOCK.face,
  },
  height: clockHeight,
  shade: clockShade,
  groundStyle: 'standard',
  snowLine: null,
  shore: 'none',
  seas: 0.3,
  lakes: 1,
  rivers: 0.5,
  water: { shallow: 0x2a2622, mid: 0x1a1816, deep: 0x0e0c0a, foam: 0x5a5040, waves: 0.4 },
  models: {
    tuft: { mat: 'foliage', height: 1.4, breaks: 'squash', collider: 'none', parts: tuft },
    bolt: { mat: 'solid', height: 2.9, breaks: 'pop', collider: 'none', parts: bolt },
    rivets: { mat: 'solid', height: 0.9, breaks: 'none', collider: 'none', parts: rivets },
    cog: { builder: 'gear', mat: 'solid', height: 1.2, breaks: 'pop', collider: 'box', tough: 2, parts: [{ prim: 'cyl', size: [3, 3, 1.2], color: CLOCK.brass }] },
    scrap: { mat: 'solid', height: 1.8, breaks: 'pop', collider: 'none', parts: scrap },
    lamp: { mat: 'glow', height: 8.5, breaks: 'topple', collider: 'trunk', tough: 2, parts: lamp },
  },
  scatter: [
    // 0 · ochre grass tufts
    { model: 'tuft', density: 2.2, mask: grassy, scale: [0.8, 1.6], tints: [0xffffff, 0xe0d0a0, 0xc8c090], radius: 260, breaks: 'squash', collider: 'none', tilt: 0.2, slope: [0.8, 1.01], clear: 2 },
    // 1 · bolts standing out of the plain
    { model: 'bolt', density: 0.06, mask: open, scale: [0.8, 1.8], tints: [0xffffff, 0xc8a070, 0x9098a0], radius: 500, breaks: 'pop', collider: 'none', slope: [0.85, 1.01], clear: 3 },
    // 2 · riveted plates lying in the dust
    { model: 'rivets', density: 0.1, mask: open, scale: [0.8, 1.6], radius: 380, breaks: 'none', collider: 'none', slope: [0.9, 1.01], clear: 3 },
    // 3 · small cogs (pop: they roll away)
    { model: 'cog', density: 0.05, mask: open, scale: [0.8, 2.4], tints: [0xffffff, 0xe8b070, 0x9ad0c0, 0xb0b8c0], radius: 700, breaks: 'pop', collider: 'box', tilt: 0.6, sink: 0.3, slope: [0.85, 1.01], clear: 4 },
    // 4 · scrap
    { model: 'scrap', density: 0.04, mask: open, scale: [0.8, 1.5], tints: [0xffffff, 0xa08070], radius: 420, breaks: 'pop', collider: 'none', tilt: 0.3, slope: [0.85, 1.01], clear: 3 },
    // 5 · lamp posts (glow at night)
    { model: 'lamp', density: 0.012, mask: open, scale: [0.9, 1.2], radius: 1400, breaks: 'topple', collider: 'trunk', slope: [0.9, 1.01], clear: 6 },
  ],
  clusters: [],
  giants: [],
  structures: [{ id: 'clockwork.mechanisms' }],
  landmarks: [
    { type: 'clockTower', weight: 3 },
    { type: 'coolingTowers', weight: 1 },
  ],
  // R02 (T5): riveted steel plates, brass edge strips, a dashed brass centre line, girder bridges
  road: { id: 'clockwork', name: 'Riveted steel road', icon: '⚙️', surface: CLOCK.road, tyres: 'metal', edges: CLOCK.brass, centre: CLOCK.polished, shoulder: 'gravel', barrier: 'guardrail', bridge: 'girder', lamps: 'street', structure: CLOCK.iron, verge: CLOCK.dust, skirt: CLOCK.steel, corrugation: 0.04, lightColor: 0xffc070 },
  // W07: golden steam haze; night = furnace glows and lamp-lit towers (the live module)
  sky: {
    zenith: 0x6a8ab8,
    skyMid: 0xa8b0b8,
    horizon: 0xf0d8a8,
    haze: 0xd8c8a0,
    sun: 0xffe6b8,
    glow: 0xffd090,
    cloudLit: 0xfff0d8,
    cloudShade: 0xb8a088,
    sunIntensityMul: 1.05,
    starsMul: 0.7,
    fogFarMul: 0.8,
    tintStrength: 0.8,
  },
  fog: { color: 0xd8c8a0, distanceMul: 0.8, ground: 0.15 },
  particles: { kind: 'sparks', density: 0.2, color: 0xffb060 },
  weather: { clear: 30, fewClouds: 25, cloudy: 15, overcast: 10, lightRain: 8, storm: 5, fog: 7, snow: 0 },
  ambience: { bed: ['ticking', 'machineHum'], birds: 0.1, insects: 0.05, night: 'ticking', wind: 0.25, hum: 0.5, music: 'clockwork-march' },
  explosionStyle: 'default',
  surface: { grip: 1 },
  live: 'biome-clockwork',
});
