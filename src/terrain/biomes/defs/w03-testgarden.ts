import { BIOME, SURF } from '../../gen/codes';
import { temperateHeight } from '../../gen/temperate';
import { defineBiome } from '../define';

/**
 * W03 · Test garden: the framework's proof that ONE file is a biome (no registry edit). Weight 0, so no Voronoi site
 * ever picks it: it only exists when forced (`biome force testgarden wave`). Three scatter rules on both grids
 * (glass crystal clusters that SHATTER, candy lollipops that POP, tumbling voxel blocks), one cluster (a ring of
 * standing stones), its own height (soft terraces over the temperate land), shade (pastel candy meadow) and the
 * crystal ground style (twinkling glints).
 */
const PINK = 0xff9ad5;
const MINT = 0x9ee0c8;
const BUTTER = 0xffe39a;
const LILAC = 0xb8a6e8;
const CREAM = 0xfff4e0;

export default defineBiome({
  id: 'W03T',
  key: 'testgarden',
  name: 'Test garden',
  icon: '🧪',
  ring: 4,
  homeBearingDeg: 0,
  weight: 0,
  relief: { min: 0, max: 200 },
  farColor: 0xf0b8e0,
  palette: { sand: 0xfff0f8, rock: 0xb8a6e8, grass: 0xc8f0d8, candy: PINK },
  height: (g) => {
    // the temperate land, flattened, with soft round terraces (a sculpted garden)
    const h = temperateHeight(g) * 0.45;
    const step = 6;
    const q = Math.floor(h / step) * step;
    const f = (h - q) / step;
    return q + step * f * f * (3 - 2 * f) + 2 * Math.sin(g.ax / 95) * Math.cos(g.az / 120);
  },
  shade: (g, s, out) => {
    // pastel candy meadow: mint ↔ butter ↔ lilac patches, pink on steep faces
    const n = g.n.n(g.ax / 260, g.az / 260);
    const m = g.n.n(g.ax / 70 + 5.1, g.az / 70 - 2.3);
    const a = 0.5 + 0.5 * n;
    let r = 200 + 55 * a;
    let gg = 240 - 20 * a;
    let b = 210 - 60 * a + 40 * m;
    if (s.ny < 0.8) {
      const k = Math.min(1, (0.8 - s.ny) * 5);
      r += (255 - r) * k;
      gg += (154 - gg) * k;
      b += (213 - b) * k;
    }
    out.r = r;
    out.g = gg;
    out.b = b;
    out.cover = s.ny < 0.8 ? BIOME.candy : BIOME.meadow;
    out.surf = SURF.grass;
  },
  groundStyle: 'crystal',
  snowLine: null,
  seas: 1.6, // W03-b: forced, the far noise seas grow (candy lakes everywhere past ~9 km)
  models: {
    shard: { builder: 'shardCluster', parts: [{ prim: 'ico', size: [1], color: 0xaef0ff }], mat: 'glass', lods: 3, height: 7 },
    lolly: {
      mat: 'glow',
      lods: 3,
      height: 6.5,
      parts: [
        { prim: 'cyl', size: [0.12, 0.14, 4.2], color: CREAM, seg: 6 },
        { prim: 'sphere', size: [1.5, 1.5, 0.55], at: [0, 5, 0], color: PINK, seg: 12, glow: 0.6 },
        { prim: 'torus', size: [1.0, 0.16], at: [0, 5, 0.3], color: CREAM, seg: 14, minor: true, glow: 0.3 },
      ],
    },
    cube: {
      mat: 'rock',
      height: 5,
      parts: [
        { prim: 'box', size: [1.2, 2.4, 1.2], at: [0, 1.2, 0], color: 0xa07850 },
        { prim: 'box', size: [3.4, 3.0, 3.4], at: [0, 3.6, 0], color: MINT },
        { prim: 'box', size: [1.8, 1.4, 1.8], at: [0.6, 5.6, -0.4], color: 0x7fd0a8, minor: true },
      ],
    },
    stone: {
      mat: 'solid',
      height: 7,
      breaks: 'shatter', // cluster-only structure: the recipe's own break mode (collider defaults to its box)
      parts: [
        { prim: 'box', size: [1.6, 7, 1.1], at: [0, 3.3, 0], color: LILAC, jitter: 0.15 },
        { prim: 'ico', size: [0.7], at: [0, 7.1, 0], color: BUTTER, glow: 0.8 },
      ],
    },
  },
  scatter: [
    { model: 'shard', density: 16, scale: [0.6, 1.5], tints: [0xffffff, 0xd8c8ff, 0xc8f4ff], breaks: 'shatter', radius: 750, tilt: 0.12, sink: 0.3, shadow: true, collider: 'hull' },
    { model: 'lolly', density: 28, scale: [0.7, 1.35], yScale: [0.9, 1.3], tints: [0xffffff, 0xc8fff0, 0xfff0b0, 0xe8d8ff], breaks: 'pop', radius: 600, collider: 'trunk', ignite: 40, mask: (g) => 0.4 + 0.6 * (0.5 + 0.5 * g.n.n(g.ax / 180, g.az / 180)) },
    { model: 'cube', grid: 'coarse', density: 26, scale: [0.9, 2.2], breaks: 'pop', radius: 650, tilt: 0.1, slope: [0.8, 1.01], collider: 'box', bounce: 0.85 },
  ],
  clusters: [
    {
      id: 'stoneRing',
      chance: 0.3,
      footprint: 14,
      flatTol: 3.5,
      parts: [0, 1, 2, 3, 4, 5].map((k) => ({ model: 'stone', at: [Math.cos((k / 6) * Math.PI * 2) * 11, Math.sin((k / 6) * Math.PI * 2) * 11] as [number, number], yaw: (k / 6) * Math.PI * 2 })),
    },
  ],
  fog: { color: 0xf8d8ec, distanceMul: 0.9 },
  particles: { kind: 'sprinkles', density: 0.8 }, // no colour: rainbow sprinkles
  weather: { clear: 50, fewClouds: 30, cloudy: 10, fog: 10 },
  ambience: { bed: ['chimes'], birds: 0.3, insects: 0.2, night: 'crickets', wind: 0.3, music: 'candy' },
  explosionStyle: 'candy',
});
