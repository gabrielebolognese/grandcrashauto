import { GIANT_RULES } from '../../giants/models';
import { arcticLand, iceCapAt, scourAt } from '../../gen/arctic';
import { BIOME, SURF } from '../../gen/codes';
import { mix, sstep } from '../../gen/noise';
import { rgb } from '../../gen/relief';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type ShadeIn, type ShadeOut } from '../types';

/**
 * B08 · Arctic tundra & glaciers · ring 1 (dramatic), home bearing 315° (north-north-west).
 * Land (gen/arctic.ts): rolling tundra 0–150 m with pingos, highlands with ridged mountains whose long valleys carry
 * glaciers (surface = floor + 40 m, crevasse stripes, glacier tongues reaching down toward the sea), smooth ice caps
 * rising to 1.5 km (6–12 km radius, lobed margins, nunataks poking through). Snow everywhere it can lie (< 35°)
 * except wind-scoured tundra patches (moss, lichen, dwarf willow, cotton grass, boulders, inuksuit, trapper huts).
 * Seas × 1.3 and FROZEN (`water.ice`): the ocean's ice style + the sea-ice physics, cracks, icebergs, the research
 * station and the aurora storms live in src/features/biome-arctic. E06 (T4) raises the glacier fronts on its shores.
 */

const ICE = GROUND_STYLES.indexOf('ice');
const C = {
  snow: rgb(0xf2f6fa),
  snowShade: rgb(0xc6d7ec),
  blueIce: rgb(0x9fd3ea),
  deepIce: rgb(0x5aa6cf),
  crevasse: rgb(0x3f7fae),
  moss: rgb(0x8a9a6a),
  lichen: rgb(0xb0a878),
  rock: rgb(0x6f6e74),
  rockLight: rgb(0x8d8b90),
  peat: rgb(0x6c5e4a),
};

/** Arctic land height: see gen/arctic.ts. */
export function arcticHeight(g: GenSample): number {
  return arcticLand(g);
}

/**
 * Snow on everything below 35° (blue-shaded in hollows, sparkling flats), wind-scoured tundra patches (moss,
 * lichen, peat), dark rock on steep faces, glaciers and ice caps in the 'ice' ground style with crevasse stripes.
 */
export function arcticShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const h = s.h;
  const ny = s.ny;
  const jit = s.jit;
  // ── tundra base: moss and lichen mottling, peat in the hollows ──
  const t1 = n.n(g.ax / 90 + 4.1, g.az / 90 - 2.6);
  const t2 = n.n(g.ax / 23 - 7.3, g.az / 23 + 1.9);
  const li = sstep(-0.2, 0.5, t1 * 0.7 + t2 * 0.3 + (jit - 0.5) * 0.4);
  let r = mix(C.moss[0], C.lichen[0], li);
  let gg = mix(C.moss[1], C.lichen[1], li);
  let b = mix(C.moss[2], C.lichen[2], li);
  const peat = sstep(0.3, 0.7, -t1) * 0.45;
  r = mix(r, C.peat[0], peat);
  gg = mix(gg, C.peat[1], peat);
  b = mix(b, C.peat[2], peat);
  let cover: number = BIOME.tundra;
  let surf: number = SURF.grass;
  let style = out.style;
  // ── snow: < 35° everywhere except the wind-scoured tundra ──
  const scour = scourAt(g, h);
  const lie = sstep(0.74, 0.86, ny);
  const snow = lie * (1 - scour * 0.92);
  // hollows hold blue shade, flats sparkle white
  const shadeK = sstep(0.1, 0.6, n.n(g.ax / 160 - 3.3, g.az / 160 + 5.5)) * 0.45 + (1 - sstep(0.86, 0.97, ny)) * 0.4;
  const sr = mix(C.snow[0], C.snowShade[0], shadeK);
  const sg = mix(C.snow[1], C.snowShade[1], shadeK);
  const sb = mix(C.snow[2], C.snowShade[2], shadeK);
  r = mix(r, sr, snow);
  gg = mix(gg, sg, snow);
  b = mix(b, sb, snow);
  if (snow > 0.5) {
    cover = BIOME.snow;
    surf = SURF.snow;
  }
  // ── rock: steep faces and the bare mountain flanks ──
  const rockW = 1 - sstep(0.6, 0.78, ny);
  const rk = sstep(-0.3, 0.4, n.n(g.ax / 60 + 1.1, g.az / 60 - 6.6) + (jit - 0.5) * 0.5);
  r = mix(r, mix(C.rock[0], C.rockLight[0], rk), rockW);
  gg = mix(gg, mix(C.rock[1], C.rockLight[1], rk), rockW);
  b = mix(b, mix(C.rock[2], C.rockLight[2], rk), rockW);
  if (rockW > 0.5) {
    cover = BIOME.rock;
    surf = SURF.rock;
  }
  // ── glaciers (highland valleys + tongues) and ice caps: 'ice' style, blue ice with crevasse stripes ──
  const hlN = n.fbm(g.ax / 16000 + 9.9, g.az / 16000 - 2.2, 2);
  let ice = 0;
  if (hlN > -0.05) ice = (1 - sstep(0.05, 0.55, g.valley)) * sstep(-0.05, 0.3, hlN) * sstep(80, 900, g.c) * sstep(20, 60, h);
  const capRaw = iceCapAt(g.ax, g.az, g.seed);
  if (capRaw > 0) {
    const capY = capRaw * sstep(400, 4500, g.c) * sstep(2500, 7000, g.flat);
    if (capY > 25) ice = Math.max(ice, sstep(-30, -4, h - capY) * sstep(25, 80, capY));
  }
  if (ice > 0.02) {
    // crevasse stripes: contour bands of a warped noise, opened where the ice steepens
    const cv = n.n(g.ax / 520 + 2.2, g.az / 520 - 9.4) * 9 + n.n(g.ax / 60, g.az / 60) * 0.35;
    const band = Math.abs(cv - Math.round(cv));
    const crev = (1 - sstep(0.04, 0.12, band)) * sstep(0.995, 0.9, ny) * 0.85;
    const blue = sstep(-0.1, 0.5, n.n(g.ax / 340 - 5.5, g.az / 340 + 2.7)) * 0.7 + (1 - sstep(0.9, 0.99, ny)) * 0.3;
    let ir = mix(C.snow[0], C.blueIce[0], blue);
    let ig = mix(C.snow[1], C.blueIce[1], blue);
    let ib = mix(C.snow[2], C.blueIce[2], blue);
    ir = mix(ir, C.deepIce[0], blue * blue * 0.4);
    ig = mix(ig, C.deepIce[1], blue * blue * 0.4);
    ib = mix(ib, C.deepIce[2], blue * blue * 0.4);
    ir = mix(ir, C.crevasse[0], crev);
    ig = mix(ig, C.crevasse[1], crev);
    ib = mix(ib, C.crevasse[2], crev);
    const w = ice * (1 - rockW * 0.6);
    r = mix(r, ir, w);
    gg = mix(gg, ig, w);
    b = mix(b, ib, w);
    if (w > 0.5) {
      cover = BIOME.ice;
      surf = SURF.snow;
      style = ICE;
    }
  }
  out.r = r;
  out.g = gg;
  out.b = b;
  out.cover = cover;
  out.surf = surf;
  out.style = style;
}

// ─────────────────────────────── scatter masks (pure) ───────────────────────────────

const lowLand = (g: GenSample, h: number): number => sstep(3, 12, h) * (1 - sstep(260, 420, h)) * sstep(30, 120, g.c);
function driftMask(g: GenSample, h: number): number {
  const m = lowLand(g, h) * (1 - scourAt(g, h));
  return m > 0 ? m * sstep(-0.2, 0.3, g.n.n(g.ax / 210 + 8.1, g.az / 210 - 4.4)) : 0;
}
const tundraMask = (g: GenSample, h: number): number => lowLand(g, h) * scourAt(g, h);
function cottonMask(g: GenSample, h: number): number {
  const m = tundraMask(g, h);
  return m > 0 ? m * sstep(0, 0.4, g.n.n(g.ax / 70 - 2.9, g.az / 70 + 6.1)) * (1 - sstep(40, 120, h)) : 0;
}
function boulderMask(g: GenSample, h: number): number {
  // erratics on the tundra, moraine litter along the glacier valleys
  const moraine = g.valley < 0.75 ? (1 - sstep(0.45, 0.75, g.valley)) * sstep(0.05, 0.25, g.valley) : 0;
  return Math.max(tundraMask(g, h) * 0.6, moraine * sstep(10, 40, h) * (1 - sstep(900, 1300, h)));
}
const inukMask = (g: GenSample, h: number): number => tundraMask(g, h) * sstep(20, 60, h);
const hutAccept = (g: GenSample, h: number): boolean => h > 4 && h < 160 && g.c > 120 && g.c < 2600;

const WOOD = 0x7a6150;
const WOOD_DARK = 0x5a4636;

export default defineBiome({
  id: 'B08',
  key: 'arctic',
  name: 'Arctic tundra',
  icon: '🧊',
  ring: 1,
  homeBearingDeg: 315,
  weight: 1,
  relief: { min: 0, max: 1600 },
  farColor: 0xdde8f2,
  palette: {
    snow: 0xf2f6fa,
    snowShade: 0xc6d7ec,
    blueIce: 0x9fd3ea,
    deepIce: 0x5aa6cf,
    crevasse: 0x3f7fae,
    moss: 0x8a9a6a,
    lichen: 0xb0a878,
    rock: 0x6f6e74,
    stationRed: 0xd8452f,
    stationYellow: 0xf2c13c,
    lead: 0x2d5f7a,
    leadDeep: 0x0e2a40,
    sand: 0xdfeef6,
  },
  height: arcticHeight,
  shade: arcticShade,
  // the shader's snow only on the high flats (the shade paints the low snow with its scoured tundra patches)
  snowLine: 900,
  shore: 'ice',
  seas: 1.3,
  lakes: 0.8,
  rivers: 0.4,
  // frozen seas: open leads are this black-blue water (the ice itself is the ocean's ice style, B08 live module)
  water: { shallow: 0x2d5f7a, mid: 0x1a3f5a, deep: 0x0e2a40, foam: 0xeef6ff, ice: true, waves: 0.5 },
  models: {
    // a wind-sculpted snow drift (pops into powder when hit)
    drift: {
      mat: 'rock',
      height: 1.2,
      breaks: 'pop',
      parts: [
        { prim: 'blob', size: [3.4, 0.9, 1.5], at: [0, 0.2, 0], color: 0xf4f8fc, jitter: 0.3 },
        { prim: 'blob', size: [1.8, 0.6, 1.0], at: [1.9, 0.15, 0.6], color: 0xe2ecf6, jitter: 0.3, minor: true },
      ],
    },
    // arctic cotton grass: thin stalks with white tufts (sways)
    cotton: {
      mat: 'foliage',
      height: 0.6,
      breaks: 'pop',
      parts: [
        { prim: 'cyl', size: [0.01, 0.015, 0.45], at: [0, 0, 0], color: 0x8a9a5a, seg: 3 },
        { prim: 'sphere', size: [0.07], at: [0, 0.5, 0], color: 0xffffff, seg: 5 },
        { prim: 'cyl', size: [0.01, 0.015, 0.38], at: [0.12, 0, 0.05], rot: [0.15, 0, -0.2], color: 0x8a9a5a, seg: 3, minor: true },
        { prim: 'sphere', size: [0.06], at: [0.2, 0.4, 0.1], color: 0xfafafa, seg: 5, minor: true },
      ],
    },
    // an inuksuk: a stacked-stone figure (legs, body, arms, head); it shatters into stones
    inuksuk: {
      mat: 'rock',
      height: 2.3,
      breaks: 'shatter',
      collider: 'box',
      tough: 2,
      parts: [
        { prim: 'box', size: [0.36, 0.7, 0.4], at: [-0.32, 0.35, 0], color: 0x7c7a80, jitter: 0.1 },
        { prim: 'box', size: [0.36, 0.7, 0.4], at: [0.32, 0.35, 0], color: 0x84828a, jitter: 0.1 },
        { prim: 'box', size: [1.15, 0.22, 0.5], at: [0, 0.82, 0], color: 0x6f6e74, jitter: 0.08 },
        { prim: 'box', size: [0.62, 0.58, 0.44], at: [0, 1.22, 0], color: 0x8d8b90, jitter: 0.1 },
        { prim: 'box', size: [1.7, 0.18, 0.36], at: [0, 1.6, 0], color: 0x76747a, jitter: 0.08 },
        { prim: 'box', size: [0.4, 0.42, 0.36], at: [0, 1.92, 0], color: 0x8d8b90, jitter: 0.12 },
      ],
    },
    // a trapper's hut: weathered planks, a snow-laden gable roof, a stove pipe, a woodpile and an old sled
    hut: {
      mat: 'solid',
      height: 4.6,
      breaks: 'squash',
      collider: 'box',
      ignite: 26,
      tough: 2.2,
      parts: [
        { prim: 'box', size: [5.2, 2.6, 4.2], at: [0, 1.3, 0], color: WOOD },
        { prim: 'box', size: [5.6, 0.22, 2.75], at: [0, 3.25, -1.08], rot: [0.62, 0, 0], color: 0xeef3f8 },
        { prim: 'box', size: [5.6, 0.22, 2.75], at: [0, 3.25, 1.08], rot: [-0.62, 0, 0], color: 0xe6eef6 },
        { prim: 'box', size: [0.9, 1.8, 0.1], at: [0.9, 0.9, 2.12], color: WOOD_DARK },
        { prim: 'box', size: [0.7, 0.55, 0.08], at: [-1.3, 1.5, 2.12], color: 0x2a3440 },
        { prim: 'cyl', size: [0.11, 0.11, 1.5], at: [-1.6, 3.2, -0.6], color: 0x33302e, seg: 6 },
        { prim: 'box', size: [1.6, 0.9, 0.9], at: [3.3, 0.45, -1], color: 0x8a6a4a, minor: true },
        { prim: 'box', size: [0.7, 0.25, 2.4], at: [-3.4, 0.3, 1.2], color: 0x9a7a52, minor: true },
      ],
    },
  },
  scatter: [
    // 0 · snow drifts on the open snowfields
    { model: 'drift', density: 5, mask: driftMask, scale: [0.7, 2.2], yScale: [0.7, 1.3], radius: 600, breaks: 'pop', collider: 'none', slope: [0.86, 1.01], sink: 0.15 },
    // 1 · erratics on the tundra, moraine boulders along the glacier valleys
    { model: 'boulder', density: 1.4, grid: 'coarse', mask: boulderMask, scale: [0.6, 2.6], yScale: [0.7, 1.05], tints: [0xc8c6cc, 0xb4b2b8, 0xd6d4da, 0xa8a4a8], radius: 1300, breaks: 'shatter', collider: 'hull', slope: [0.6, 1.01], sink: 0.35, tilt: 0.3 },
    // 2 · frost-shattered rocks
    { model: 'rock', density: 4, mask: tundraMask, scale: [0.5, 1.4], tints: [0xc8c6cc, 0xb8b6bc, 0xa8a6ac], radius: 380, breaks: 'shatter', slope: [0.7, 1.01], sink: 0.1, tilt: 0.4 },
    // 3 · dwarf willow / bearberry: low red-brown shrubs on the scoured tundra
    { model: 'bush', density: 9, mask: tundraMask, scale: [0.35, 0.8], yScale: [0.45, 0.7], tints: [0xc07a5a, 0xa88a5a, 0xc8a070, 0x9a6a4a], radius: 420, breaks: 'pop', slope: [0.75, 1.01] },
    // 4 · arctic cotton grass in the wet hollows
    { model: 'cotton', density: 22, mask: cottonMask, scale: [0.8, 1.4], radius: 170, breaks: 'pop', slope: [0.85, 1.01] },
    // 5 · inuksuit on the low ridges
    { model: 'inuksuk', density: 0.05, grid: 'coarse', mask: inukMask, scale: [0.9, 1.3], radius: 1000, breaks: 'shatter', collider: 'box', slope: [0.88, 1.01] },
  ],
  clusters: [
    // trapper huts near the coast
    { id: 'hut', chance: 0.012, footprint: 9, flatTol: 2.6, accept: hutAccept, parts: [{ model: 'hut', at: [0, 0] }] },
  ],
  // B08 tabular bergs 300–600 m (W04 giants, shatter)
  giants: [GIANT_RULES.berg],
  landmarks: [
    { type: 'radioMast', weight: 2 },
    { type: 'obsTower', weight: 1 },
  ],
  structures: [
    { id: 'arctic.station', family: 'B08', note: 'research station by the sea ice: 5 domes, 2 long huts, 12 m radar dome, 40 m mast, 3 fuel tanks, generator shed, 1.6 km ice runway (src/features/biome-arctic/station.ts)' },
    { id: 'arctic.iceRoad', family: 'B08', note: 'ice roads across the frozen sea: orange flags every 50 m and snowbanks (live module)' },
    { id: 'arctic.trapperHut', family: 'B08', note: 'trapper huts on the tundra near the coast (cluster)' },
  ],
  fauna: [{ species: 'deer', herdsPerKm2: 0.5, size: [5, 14] }],
  // R02 (T5): packed-snow roads with snow poles, no paint; ice roads on the frozen sea (orange flags, snowbanks)
  road: { id: 'arctic', name: 'Ice road', icon: '🧊', surface: 0xe4e8ee, centre: 'none', edge: 'none', barrier: 'snowPoles', bridge: 'girder', lamps: 'none', iceRoad: { flags: 0xff6a1a, every: 50, snowbanks: true } },
  // W07: a low sun all day (≤ 18°: long golden-pink light), pink horizon, crisp air, more stars, aurora every night
  sky: { fx: ['aurora'], clampSunElevation: [-90, 18], zenith: 0x7fa8e0, horizon: 0xf4c6d0, haze: 0xdce8f4, fogFarMul: 1.2, starsMul: 1.4, tintStrength: 0.7, edge: 0.6 },
  fog: { color: 0xdce8f4, distanceMul: 1.2, ground: 0.2 },
  particles: { kind: 'snow', density: 0.3 },
  // B08 odds (blizzards are G10 kinds: T2 asked for tundra blizzards in auto weather, kept)
  weather: { clear: 25, fewClouds: 15, cloudy: 12, overcast: 10, fog: 8, snow: 25, blizzard: 5, lightRain: 0, heavyRain: 0, storm: 0, thickFog: 0, hail: 0, sandstorm: 0 },
  ambience: { bed: ['coldWind'], birds: 0.1, insects: 0, night: 'wind', wind: 1, hum: 0, music: 'polar-glass' },
  explosionStyle: 'default',
  surface: { grip: 0.45 },
  live: 'biome-arctic',
});
