import { BIOME, SURF } from '../../gen/codes';
import { sstep } from '../../gen/noise';
import { neonDistrictAt, newNeonDistrict } from '../../neon/districts';
import { NEON, NEON_DISTRICT_COLORS } from '../../neon/kit';
import { METRO_Y, metroNear, newMetroNear } from '../../neoncity/lattice';
import { defineBiome } from '../define';
import type { GenSample, ScatterRule, ShadeIn, ShadeOut } from '../types';
import { dataPylon, glowShard, holoPalm } from './b23-neon';

/**
 * B27 · Neon metropolis · ring 4 (absurd), beside the Neon Realm (SSW). Eternal neon night over a city of light: the
 * metropolis itself (needle towers to 1.2 km, ziggurats, twisted slabs, ringed spires, three-level expressways full of
 * light trails, holograms, the power plant) is the live module src/features/neoncity, centred on the biome's W02 site.
 * This def shapes the ground: a dead-flat glass floor at METRO_Y under every candidate city (src/terrain/neoncity:
 * the city lattice, pure), ruled by the B23 district grid (five colour districts run on from the realm), and low glass
 * mesas with glowing contour lines out in the dark plains around it, where hologram palms, data pylons and glow shards
 * stand. No seas, lakes or rivers: the city floor stays dry.
 */

const D = newNeonDistrict();
const DM = newNeonDistrict();
const MN = newMetroNear();

// one district lookup per scatter candidate (the per-district rules share it)
let mx = NaN;
let mz = NaN;
let mi = 0;
let md = 0;
function districtIdx(g: GenSample): number {
  if (g.ax !== mx || g.az !== mz) {
    mx = g.ax;
    mz = g.az;
    mi = neonDistrictAt(g.ax, g.az, DM, g.seed).index;
    const m = metroNear(g.ax, g.az, g.seed, MN);
    md = m.d - m.R;
  }
  return mi;
}
/** Metres outside the nearest city's edge (< 0 inside); valid after districtIdx(g). */
function outside(): number {
  return md;
}

function ncHeight(g: GenSample): number {
  const m = metroNear(g.ax, g.az, g.seed, MN);
  // the city floor: dead flat out to R + 1.5 km, then the plains rise over 3 km
  const out = sstep(m.R + 1500, m.R + 4500, m.d);
  if (out <= 0) return METRO_Y;
  const n = g.n;
  // dark glass plains: a soft swell
  let h = METRO_Y + 2 * n.n(g.ax / 1300 + 1.9, g.az / 1300 - 4.4);
  // low glass mesas in bands (flat tops, steep faces): the grid style draws their contours
  const band = sstep(0.15, 0.45, n.n(g.wx / 14000 - 31.7, g.wz / 14000 + 8.2));
  if (band > 0) {
    const r = n.ridged(g.wx / 3600 + 9.1, g.wz / 3600 - 2.6, 3);
    const top = 60 + 220 * sstep(-0.3, 0.7, n.n(g.ax / 21000 + 4.4, g.az / 21000 - 0.3));
    // terraces: quantise the ridge into 4 shelves (smoothed edges)
    const t = Math.pow(r, 1.8) * 4;
    const shelf = Math.floor(t) + sstep(0.82, 1, t - Math.floor(t));
    h += band * top * 0.25 * shelf * (0.4 + 0.6 * g.relief);
  }
  return METRO_Y + (h - METRO_Y) * out;
}

function ncShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  // the vertex colour carries the district colour: the grid shader draws dark glass and lights the lines with it
  const d = neonDistrictAt(g.ax, g.az, D, g.seed);
  out.r = d.r * 255;
  out.g = d.g * 255;
  out.b = d.b * 255;
  out.cover = s.ny < 0.85 ? BIOME.grid : BIOME.neon;
  out.surf = s.h < METRO_Y + 0.5 ? SURF.asphalt : SURF.glass;
}

// out in the plains only (the city streets stay clear for the towers, the expressway piers and the traffic)
const scatter: ScatterRule[] = [];
for (let k = 0; k < 5; k++) {
  const tint = [NEON_DISTRICT_COLORS[k]];
  scatter.push({ model: 'holoPalm', density: 1.6, scale: [0.8, 1.5], yScale: [0.9, 1.25], tints: tint, breaks: 'pop', radius: 900, collider: 'trunk', mask: (g, h) => (districtIdx(g) === k && outside() > 300 && h < 80 ? sstep(0.15, 0.55, g.n.n(g.ax / 420 + 5.1, g.az / 420 - 3.3)) : 0) });
}
for (let k = 0; k < 5; k++) {
  scatter.push({ model: 'dataPylon', grid: 'coarse', density: 0.1, scale: [0.7, 1.6], tints: [NEON_DISTRICT_COLORS[k]], breaks: 'topple', radius: 1600, collider: 'box', shadow: true, mask: (g) => (districtIdx(g) === k && outside() > 300 ? 1 : 0) });
}
for (let k = 0; k < 5; k++) {
  scatter.push({ model: 'glowShard', density: 1.1, scale: [0.6, 1.7], tints: [NEON_DISTRICT_COLORS[k]], breaks: 'shatter', radius: 650, tilt: 0.15, sink: 0.4, collider: 'hull', mask: (g) => (districtIdx(g) === k && outside() > 300 ? 1 : 0) });
}

export default defineBiome({
  id: 'B27',
  key: 'neoncity',
  name: 'Neon metropolis',
  icon: '🌆',
  ring: 4,
  homeBearingDeg: 192, // B23 places it: beside the realm (180°), SSW
  weight: 1,
  relief: { min: 0, max: 280 },
  farColor: 0x3c1a5c,
  palette: { sand: NEON.gridDark, rock: 0x1a1432, wetSand: 0x0c0a18, glass: NEON.glass },
  height: ncHeight,
  shade: ncShade,
  groundStyle: 'grid',
  snowLine: null,
  shore: 'none',
  seas: 0,
  lakes: 0,
  rivers: 0,
  water: { shallow: 0x3a1a7a, mid: 0x1a0846, deep: 0x0a0326, foam: 0xff6ad5, glow: 0.8 },
  models: { holoPalm, dataPylon, glowShard },
  scatter,
  // W07 owns the sky: the neon night (retro sun, ringed planet, district tint), forever
  sky: { preset: 'neon', forceNight: true, fx: ['retroSun', 'ringedPlanet'] },
  fog: { distanceMul: 1.2 },
  particles: { kind: 'sparks', density: 0.35, color: 0x34e8ff },
  // neon rain is the look: wet glass, light trails smeared in the puddles
  weather: { clear: 45, fewClouds: 15, cloudy: 10, lightRain: 20, storm: 5, fog: 5 },
  ambience: { bed: ['synthPad', 'electricHum'], birds: 0, insects: 0, night: 'hum', wind: 0.2, hum: 0.8, music: 'neon-drive' },
  explosionStyle: 'neon',
  // R02 (T5): black glass roads with district-coloured light-trail edges (alias of 'neon')
  road: { id: 'neon', surface: 0x0a0a12, edges: 'district', pulseSpeed: 60 },
  surface: { grip: 1 },
  live: 'neoncity',
});
