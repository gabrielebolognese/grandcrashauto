import { farmMaskW, fieldAt, LAST_FIELD, orchardField, temperateHeightWith, temperateShadeWith } from '../../gen/temperate';
import { sstep } from '../../gen/noise';
import { SAILS_SPAN, WINDMILL_HEIGHT, WINDMILL_HUB } from '../../models/farmDims';
import { defineBiome } from '../define';
import { GROUND_STYLES, type FarmlandSpec, type GenSample, type ShadeIn, type ShadeOut } from '../types';

/**
 * B02 · Farmland & villages · ring 0 (realistic), north-east of Lake City. Today's temperate land made calm and open:
 * the mountain mask × 0.3 and the hills × 0.8 under a soft 110 m cap (rolling country, never above ~180 m), and the
 * farm mask weighted 1.35 so nearly all flat ground is the patchwork (wheat, canola, deep-green rows, ploughed strips,
 * pastures, fallow) stitched by hedgerows and fences. Today's scatter stays (hedgerow trees, farmsteads, fences, wind
 * turbines on the ridges, power lines) under the farmland's own: orchards in rows, scarecrows in the crops, hay bales
 * in the stubble, old smock mills with turning sails on the rises, and silo rows beside the barns.
 * Live module `src/features/biome-farmland`: silo grain-dust collapses (the next silo in the row follows), windmill
 * collapses that fling their sails, rolling burning hay bales, balloon mornings. `fieldFuel` (gen/temperate.ts,
 * gen/fieldFuel.ts) is D05's fire data. W05 landmarks, S03 big farms, S05 villages and R02's country roads read the
 * data fields below.
 */

/** The farmland's fields (shared by the shade and the scatter generator so fences, hedges and farms agree). */
const FARM: FarmlandSpec = {
  farm: 1.35,
  fieldTop: [190, 260],
  fieldMtn: 0.15,
  orchards: 0.03, // ≈ 500 fruit trees / km²: ~20k triangles drawn (spec budget 25k with scarecrows + mills)
  farmsteads: 0.22,
  silos: { model: 'silo', count: [1, 3], scale: [0.75, 1.33] },
  orchardTints: [0x7fb05a, 0x7fb05a, 0xc94f3d],
  orchardScale: [0.42, 0.52],
};
/** Height wrapper options (spec: `{ mountains: 0.3, hills: 0.8, farm: 1.35 }`). */
export const FARMLAND_LAND = { mountains: 0.3, hills: 0.8, farm: FARM.farm, cap: 110, capSoft: 70 } as const;

const PAL = {
  wheat: 0xd6bd5c,
  greenCrop: 0x86bf55,
  canola: 0xe2c94a,
  ploughed: 0x8f7f4f,
  pasture: 0x8ec463,
  fallow: 0xaaa569,
  hedge: 0x548a46,
  barnRed: 0xb5483c,
  barnTrim: 0xf1e6d2,
  siloSteel: 0xc9ccd1,
  hay: 0xe8c66a,
  villageStone: 0xd8cbb4,
  roofSlate: 0x5e6273,
  stubbleBurnt: 0x2e2a26,
};

// ── field masks (worker-side: one fieldAt per candidate) ──
/** Crop index → share of scarecrows (wheat, green crop, canola, deep rows, corn get them; pasture / ploughed don't). */
const SCARE = [1, 0.7, 0.8, 0.7, 0, 0, 0.15, 1, 0];
/** Crop index → hay bales left in the stubble (wheat, fallow; a few in the olive meadow). */
const BALES = [1, 0, 0, 0, 0, 0.15, 0.9, 0, 0.3];

function inField(g: GenSample): number {
  return sstep(0.6, 0.8, farmMaskW(g.ax, g.az, g.seed, FARM.farm));
}
function scarecrowMask(g: GenSample): number {
  const m = inField(g);
  if (m <= 0) return 0;
  const f = fieldAt(g.ax, g.az, g.seed);
  if (f.edge < 6 || orchardField(g.seed, f.block, f.fi, f.fj, FARM.orchards)) return 0;
  return m * SCARE[f.crop];
}
function baleMask(g: GenSample): number {
  const m = inField(g);
  if (m <= 0) return 0;
  const f = fieldAt(g.ax, g.az, g.seed);
  if (f.edge < 4 || orchardField(g.seed, f.block, f.fi, f.fj, FARM.orchards)) return 0;
  // bales lie in loose drifts across a field (half the stubble fields have been baled)
  return m * BALES[f.crop] * (((f.fi * 7 + f.fj * 3) & 1) === 0 ? 1 : 0.15);
}
/** Tall crops ripple in the wind (ground style 'wheat'): wheat, canola, deep rows, fallow, corn, the olive meadow. */
const WAVY = [true, false, true, true, false, false, true, true, true];
const WHEAT = GROUND_STYLES.indexOf('wheat');
function farmShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  temperateShadeWith(g, s, out, FARM);
  const F = LAST_FIELD;
  if (F.farm > 0.5 && !F.hedge && !F.orchard && WAVY[F.crop] && s.ny > 0.95) out.style = WHEAT;
}

/** Old mills stand on the rises of the rolling hills (the hill noise of temperateHeight, 3 octaves). */
function riseMask(g: GenSample, h: number): number {
  const hill = g.n.fbm(g.wx / 1500, g.wz / 1500, 3);
  return sstep(0.18, 0.4, hill) * sstep(8, 30, h);
}

export default defineBiome({
  id: 'B02',
  key: 'farmland',
  name: 'Farmland',
  icon: '🌾',
  ring: 0,
  homeBearingDeg: 60,
  weight: 1,
  relief: { min: 0, max: 180 },
  farColor: 0xb9bf7a,
  palette: PAL,
  height: (g) => temperateHeightWith(g, FARMLAND_LAND.mountains, FARMLAND_LAND.hills, FARMLAND_LAND.cap, FARMLAND_LAND.capSoft),
  shade: farmShade,
  snowLine: 600,
  farmland: FARM,
  models: {
    silo: { builder: 'silo', mat: 'solid', height: 24, breaks: 'collapse', collider: 'box', tough: 1.4 },
    windmill: { builder: 'windmill', mat: 'solid', height: WINDMILL_HEIGHT, breaks: 'collapse', collider: 'box', tough: 1.8 },
    sails: { builder: 'windmillSails', mat: 'rotor', height: SAILS_SPAN, breaks: 'none' },
    scarecrow: { builder: 'scarecrow', mat: 'solid', height: 2.4, breaks: 'pop', collider: 'trunk', ignite: 22 },
  },
  scatter: [
    // scarecrows guard the crops (0.15 / ha), shirts in a few faded colours
    { model: 'scarecrow', density: 0.15, mask: scarecrowMask, slope: [0.965, 1.01], scale: [0.9, 1.15], tints: [0xffffff, 0x9fb4ff, 0xc8e0a0, 0xffd0b0], breaks: 'pop', collider: 'trunk', ignite: 22, radius: 600, clear: 10 },
    // round bales left in the stubble (the legacy hay model: drive through them, blast them into rolling fire wheels)
    { model: 'hay', density: 2.2, mask: baleMask, slope: [0.96, 1.01], scale: [0.95, 1.1], breaks: 'pop', radius: 900, clear: 8 },
    // old smock mills on the rises, sails turning (coarse grid: ~0.5 per km² where the land rises)
    {
      model: 'windmill',
      grid: 'coarse',
      density: 0.06,
      mask: riseMask,
      slope: [0.93, 1.01],
      scale: [0.95, 1.12],
      tints: [0xffffff, 0xfff4e4, 0xf4ecff],
      breaks: 'collapse',
      collider: 'box',
      shadow: true,
      radius: 1050,
      clear: 26,
      attach: [{ model: 'sails', at: WINDMILL_HUB }],
    },
  ],
  // W05 (data): the ring-0 landmark set weighted for farmland
  landmarks: [
    { type: 'grainElevator', weight: 3 },
    { type: 'waterTower', weight: 2 },
    { type: 'stoneWindmill', weight: 2 },
    { type: 'radioMast', weight: 1 },
    { type: 'hangingOak', weight: 1 },
  ],
  // S03 big farms + S05 villages on the W05 slot lattice (data until their StructureTypes land)
  structures: [
    { id: 'farm.big', family: 'S03', note: 'big farms: barns, silo batteries, a grain dryer, machinery yard' },
    { id: 'village', family: 'S05', every: 5000, along: 'R01 country roads', church: true, waterTower: true },
  ],
  townStyle: 'village',
  fauna: [
    { species: 'cow', herdsPerKm2: 1.4, size: [4, 14] },
    { species: 'sheep', herdsPerKm2: 1.0, size: [8, 30] },
  ],
  // R02 (T5): two-lane country asphalt, faded white edge lines, gravel shoulders, dirt farm tracks, wooden posts
  road: { id: 'country', surface: 0x5b5d63, edges: 'fadedWhite', shoulder: 'gravel', track: 0xb8936a, posts: 'wood', lights: 'villages' },
  // W07: day as today with a warmer horizon, golden light (late-summer sun), clear nights with more stars
  sky: { horizon: 0xf5e4c6, sun: 0xffc98a, tintStrength: 0.32, starsMul: 1.2, edge: 0.6 },
  fog: { color: 0xe8e4cc, distanceMul: 1.1, ground: 0.3 },
  particles: { kind: 'pollen', density: 0.3, color: 0xfff2c0 },
  weather: { clear: 30, fewClouds: 26, cloudy: 18, overcast: 8, lightRain: 8, heavyRain: 3, storm: 3, fog: 6, snow: 0 },
  ambience: { bed: ['meadow', 'farm'], birds: 0.8, insects: 0.6, night: 'crickets', wind: 0.4, music: 'pastoral' },
  explosionStyle: 'default',
  live: 'biome-farmland',
});
