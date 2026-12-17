import { BIOME, SURF } from '../../gen/codes';
import { gorgeCarve } from '../../gen/crystalGorge';
import { mix, sstep } from '../../gen/noise';
import { plateau, rgb, terraces, type RGB } from '../../gen/relief';
import { GIANT_RULES } from '../../giants/models';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type GiantRule, type ShadeIn, type ShadeOut } from '../types';

/**
 * B13 · Crystal fields · ring 2 (uncanny), south-west past the mushrooms. A pale quartz plateau (150–400 m) cut into
 * angular terraced mesas, shallow basins holding milky lakes, slopes strewn with shard gravel. Ground style 'crystal'
 * (tiny mirror facets flashing toward the sun, cyan / magenta specks glowing at night). Hexagonal crystals push out of
 * the rock: knee-high, then the size of houses (W04 `crystalTower`), then colossi 60–330 m leaning out of the plateau
 * in clusters of cyan, magenta and violet (W04 `colossus`), lone spires 150–260 m (`crystalNeedle`). At dusk they glow
 * from inside, at night the whole field burns softly cyan and pink. Live module src/features/biome-crystals: the shard
 * rain, the resonance chain, prism light shafts, the singing road arches and the lightning rods.
 */

export const CRYSTAL_PAL = {
  cyan: 0x5ff0ff,
  deepCyan: 0x1fa8d0,
  magenta: 0xff4fd8,
  deepMagenta: 0xa01f9a,
  violet: 0x8a5aff,
  quartz: 0xf0f6ff,
  bedrock: 0xc8c4d4,
  sand: 0xe6e2ec,
  shadow: 0x7a76a0,
};

const CRY = GROUND_STYLES.indexOf('crystal');

// ─────────────────────────────── land (pure) ───────────────────────────────

/** Pale plateau 150–400 m, angular terraced mesas (30 m steps), shallow basins, a fine shard-strewn roughness. */
export function crystalHeight(g: GenSample): number {
  const n = g.n;
  let h = 235 + 105 * n.fbm(g.wx / 7000 + 3.1, g.wz / 7000 - 8.4, 4);
  // angular mesas: table land lifted 60–130 m with steep terraced edges
  h += (60 + 70 * (0.5 + 0.5 * n.n(g.wx / 9000 - 1.3, g.wz / 9000 + 4.4))) * sstep(0, 1, plateau(g, 1, 0.07, 4200, 0.1));
  h = terraces(h, 30, 0.9);
  // shallow basins (the milky lakes sit in them)
  h -= 85 * sstep(0.22, 0.55, n.fbm(g.wx / 5200 - 2.2, g.wz / 5200 + 6.6, 3));
  // shard-strewn slopes: a fine angular roughness
  h += 2.5 * Math.abs(n.n(g.ax / 70 + 1.7, g.az / 70 - 4.2));
  // B13-b: a straight 150 m gorge per 6 km cell (gen/crystalGorge.ts), spanned by a crystal bridge (live module)
  h = gorgeCarve(g.seed, g.ax, g.az, h);
  const plate = sstep(0, 2200, g.c) * sstep(300, 3000, g.flat);
  return 1 + (h - 1) * plate;
}

const C = {
  sand: rgb(CRYSTAL_PAL.sand),
  sandHi: rgb(0xf2eef6),
  bedrock: rgb(CRYSTAL_PAL.bedrock),
  shadow: rgb(CRYSTAL_PAL.shadow),
  cyanT: rgb(0xc6eef4),
  pinkT: rgb(0xf0d2ea),
  violetT: rgb(0xd2c8f0),
  milk: rgb(0xd8eef2),
  band: rgb(0xb4aecc),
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

/** Quartz sand with cyan / pink / violet casts in big patches, milky basin floors, banded bedrock on the mesa walls. */
export function crystalShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const ax = g.ax;
  const az = g.az;
  const t = n.n(ax / 260 + 1.7, az / 260 - 6.1);
  cr = mix(C.sand[0], C.sandHi[0], 0.5 + 0.5 * t);
  cg = mix(C.sand[1], C.sandHi[1], 0.5 + 0.5 * t);
  cb = mix(C.sand[2], C.sandHi[2], 0.5 + 0.5 * t);
  blend(C.cyanT, sstep(0.3, 0.8, n.n(ax / 1400 + 3.3, az / 1400 - 7.1)) * 0.55);
  blend(C.pinkT, sstep(0.35, 0.85, n.n(ax / 1100 - 5.2, az / 1100 + 2.4)) * 0.5);
  blend(C.violetT, sstep(0.4, 0.9, n.n(ax / 700 + 8.8, az / 700 + 1.6)) * 0.35);
  // shard gravel: fine colour noise (shadowed grains)
  blend(C.shadow, sstep(0.55, 0.95, n.n(ax / 9 - 2.9, az / 9 + 4.1)) * 0.18 + (s.jit - 0.5) * 0.08);
  let cover: number = BIOME.crystal;
  let surf: number = SURF.gravel;
  // milky basin floors round the lakes and along the rivers
  const wet = Math.max(Number.isFinite(s.lake) ? 1 - sstep(1, 10, s.h - s.lake) : 0, 1 - sstep(20, 120, g.river));
  if (wet > 0.02) {
    blend(C.milk, wet * 0.7);
    if (wet > 0.6) surf = SURF.sand;
  }
  // mesa walls: banded pale bedrock with violet shadow bands every 30 m
  const steep = 1 - sstep(0.55, 0.82, s.ny);
  if (steep > 0.02) {
    blend(C.bedrock, steep);
    const ph = (s.h / 30) % 1;
    blend(C.band, steep * sstep(0.62, 0.7, ph) * (1 - sstep(0.86, 0.94, ph)) * 0.8);
    blend(C.shadow, steep * 0.25 * sstep(0.85, 0.5, s.ny));
    if (steep > 0.55) {
      cover = BIOME.rock;
      surf = SURF.rock;
    }
  }
  out.r = cr;
  out.g = cg;
  out.b = cb;
  out.cover = cover;
  out.surf = surf;
  out.style = CRY;
}

// ─────────────────────────────── giants ───────────────────────────────

/** Lone crystal spires 150–260 m (cell 1,400 m). `latest`: after every other rule (no other rule's salt / id moves). */
export const NEEDLE_RULE: GiantRule = { model: 'crystalNeedle', cell: 1400, chance: 0.55, scale: [0.65, 1.1], collider: 'segments', breaks: 'shatter', hp: 4500, glow: 0xb89aff, glowShare: 0.8, reach: 30000, latest: true };
/** House-size crystal clusters 20–60 m (cell 450 m, drawn ≤ 5 km): the dense middle size a resonance chain rolls across. */
export const TOWER_RULE: GiantRule = { model: 'crystalTower', cell: 450, chance: 0.62, scale: [0.45, 1.3], collider: 'segments', breaks: 'shatter', hp: 1500, glow: 0x9af4ff, glowShare: 0.35, reach: 5000, slope: 0.7, latest: true };

// ─────────────────────────────── scatter ───────────────────────────────

const fieldMask = (g: GenSample, _h: number, _ny: number) => 0.35 + 0.65 * sstep(-0.25, 0.35, g.n.n(g.ax / 180 - 3.1, g.az / 180 + 1.9));
const bigMask = (g: GenSample, _h: number, _ny: number) => sstep(-0.15, 0.45, g.n.n(g.ax / 420 + 5.3, g.az / 420 + 2.7));
const geodeMask = (g: GenSample, _h: number, _ny: number) => sstep(0.1, 0.5, g.n.n(g.ax / 300 + 9.9, g.az / 300 - 4.4));
/** Tints colour the near-white crystal model: cyan, deep cyan, magenta, violet, quartz. */
const TINTS = [0x5ff0ff, 0x7ad8ff, 0xff6ade, 0xa47aff, 0xf0f6ff, 0x5ff0ff, 0xff4fd8];

export default defineBiome({
  id: 'B13',
  key: 'crystals',
  name: 'Crystal fields',
  icon: '💎',
  ring: 2,
  homeBearingDeg: 240,
  weight: 1,
  relief: { min: 80, max: 700 },
  farColor: 0xa6b4e0,
  palette: { ...CRYSTAL_PAL, rock: CRYSTAL_PAL.bedrock },
  height: crystalHeight,
  shade: crystalShade,
  groundStyle: 'crystal',
  snowLine: 1800,
  shore: 'beach',
  lakes: 0.8,
  rivers: 0.7,
  seas: 0.6,
  water: { shallow: 0xa8e8f0, mid: 0x6ac0d8, deep: 0x3a8aa8, foam: 0xf0fbff, glow: 0.5, waves: 0.5 },
  models: {
    // hexagonal crystal clusters, near-white so the rule tints colour them (builders/crystalCluster.ts): 0.5–12 m
    crystal: { builder: 'crystalCluster', parts: [{ prim: 'ico', size: [1], color: 0x9a9eb8 }, { prim: 'ico', size: [1], color: 0xeceef8 }, { prim: 'ico', size: [1], color: 0xffffff }], mat: 'glass', lods: 3, height: 8, breaks: 'shatter', collider: 'hull', tough: 1.2 },
    // geodes: rock half-shells split open, violet crystals glowing inside (builders/geode.ts); pop open when hit
    geode: { builder: 'geode', mat: 'glow', height: 2.4, breaks: 'pop', collider: 'hull', tough: 1.4, lowRadius: 300 },
  },
  scatter: [
    // 0 · knee-high to man-high crystals carpeting the plateau (fine grid)
    { model: 'crystal', density: 4.5, mask: fieldMask, scale: [0.07, 0.5], yScale: [0.85, 1.3], tints: TINTS, radius: 420, breaks: 'shatter', collider: 'none', slope: [0.6, 1.01], sink: 0.2, tilt: 0.25, clear: 5 },
    // 1 · big crystals 4–12 m (coarse): hull colliders, shadows
    { model: 'crystal', density: 1.1, grid: 'coarse', mask: bigMask, scale: [0.5, 1.5], yScale: [0.9, 1.2], tints: TINTS, radius: 1000, breaks: 'shatter', collider: 'hull', shadow: true, slope: [0.55, 1.01], sink: 0.5, tilt: 0.3, clear: 8 },
    // 2 · geodes 2–6 m
    { model: 'geode', density: 0.55, grid: 'coarse', mask: geodeMask, scale: [0.9, 2.5], yScale: [0.85, 1.1], tints: [0xffffff, 0xf0e8ff, 0xe8f4ff], radius: 600, breaks: 'pop', collider: 'hull', shadow: true, slope: [0.75, 1.01], sink: 0.25 },
    // 3 · quartz boulders
    { model: 'boulder', density: 0.7, grid: 'coarse', scale: [0.6, 2.4], yScale: [0.6, 1.0], tints: [0xf4f2fa, 0xe8e6f2, 0xdcd8ec], radius: 700, breaks: 'shatter', collider: 'hull', slope: [0.5, 1.01], sink: 0.4, tilt: 0.3 },
  ],
  // W04: colossus clusters 60–330 m (cell 900, the existing rule slot), lone spires, house-size clusters
  giants: [GIANT_RULES.colossus, NEEDLE_RULE, TOWER_RULE],
  // W05: The Prism (a 400 m clear crystal, landable top facet), the Singing Ring, the crystal cathedral, spires
  landmarks: [{ type: 'prism', weight: 2 }, { type: 'singingRing', weight: 2 }, { type: 'crystalCathedral', weight: 2 }, { type: 'crystalSpire', weight: 2 }],
  structures: [
    { id: 'crystals.arch', family: 'roadside', note: 'crystal road arches every 1.2–1.8 km along the roads, 40–80 m, each rings a note (src/features/biome-crystals/arches.ts)' },
    { id: 'crystals.prism', family: 'B13', note: 'Prism Valley: colossus clusters throwing rainbow shafts at dawn / dusk (prism go)' },
    { id: 'crystals.bridge', family: 'B13', note: 'B13-b: a singing crystal bridge over a 150 m gorge (gen/crystalGorge.ts + biome-crystals/bridge.ts)' },
    { id: 'crystals.mine', family: 'B13', note: 'B13-b: a crystal mine with ore carts on a rail loop (biome-crystals/mine.ts)' },
    { id: 'crystals.observatory', family: 'B13', note: 'B13-b: a research observatory whose crystal lens fires a beam (biome-crystals/observatory.ts)' },
  ],
  // R02 (T5): the crystal road preset (faceted glass deck, glowing seams, crystal bridge arches)
  road: { id: 'crystals', name: 'Prism road', icon: '💎' },
  // W07: clear cold zenith, a pale horizon, haze faintly cyan; dusk adds a magenta glow; deep night, crystals emissive
  sky: { zenith: 0x3f6fd8, horizon: 0xe4eefc, haze: 0xd6e8f4, sun: 0xfff4ec, glow: 0xff7ae0, tintStrength: 0.5, fogFarMul: 1.4, cloudsMul: 0.8, starsMul: 1.3, nightDim: 0.05, edge: 0.6, colors: { hemiGround: 0x9a96c0 } },
  fog: { color: 0xd6e8f4, distanceMul: 1.4, ground: 0.2 },
  particles: { kind: 'sparks', density: 0.3, color: 0xbff6ff },
  weather: { clear: 40, fewClouds: 25, cloudy: 10, overcast: 5, lightRain: 5, heavyRain: 0, storm: 5, fog: 5, snow: 5 },
  ambience: { bed: ['stillWind', 'crystalHum'], birds: 0, insects: 0.1, night: 'hum', wind: 0.3, hum: 1, music: 'prism-chimes' },
  explosionStyle: 'crystal',
  surface: { grip: 0.95 },
  live: 'biome-crystals',
});
