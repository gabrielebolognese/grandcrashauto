import { BIOME, SURF } from '../../gen/codes';
import { sstep } from '../../gen/noise';
import { neonDistrictAt, newNeonDistrict } from '../../neon/districts';
import { NEON, NEON_DISTRICT_COLORS } from '../../neon/kit';
import { defineBiome } from '../define';
import type { GenSample, ModelPart, ScatterRule, ShadeIn, ShadeOut } from '../types';

/**
 * B23 · Neon realm · ring 4 (absurd), due south. Eternal night (W07 `neon` sky; until W07 lands the biome-neon feature
 * drives it), dark glass plains ruled by a glowing grid in five colour districts (src/terrain/neon: kit + district
 * field, shared with B26 / B27), ridged "grid mountains" in bands drawn by 40 m contour lines, black mirror lakes,
 * hologram palms, data pylons and glow shards tinted by their district. The big kit (pyramids, arches, rings, whales,
 * landmarks, trails, the bass drop, grid burns) is the live module src/features/biome-neon.
 */

const D = newNeonDistrict();
const DM = newNeonDistrict();

// one district lookup per scatter candidate (the per-district rules share it)
let mx = NaN;
let mz = NaN;
let mi = 0;
function districtIdx(g: GenSample): number {
  if (g.ax !== mx || g.az !== mz) {
    mx = g.ax;
    mz = g.az;
    mi = neonDistrictAt(g.ax, g.az, DM, g.seed).index;
  }
  return mi;
}

function neonHeight(g: GenSample): number {
  const n = g.n;
  // glass plains: a ±1 m swell
  let h = 3 + 0.9 * n.n(g.ax / 1100 + 3.7, g.az / 1100 - 1.3);
  // grid mountains in bands (~30 %): ridged, 3 octaves only (clean geometric crests), 200–1,200 m per region
  const band = sstep(0.2, 0.46, n.n(g.wx / 16000 + 71.3, g.wz / 16000 - 12.9));
  if (band > 0) {
    const r = n.ridged(g.wx / 4800 + 3.3, g.wz / 4800 - 8.1, 3);
    const top = 200 + 1000 * sstep(-0.4, 0.7, n.n(g.ax / 26000 - 5.1, g.az / 26000 + 9.4));
    h += band * top * Math.pow(r, 2.4) * g.relief;
  }
  return h;
}

function neonShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  // the vertex colour carries the district colour: the grid shader draws dark glass and lights the lines with it
  const d = neonDistrictAt(g.ax, g.az, D, g.seed);
  out.r = d.r * 255;
  out.g = d.g * 255;
  out.b = d.b * 255;
  out.cover = s.ny < 0.85 ? BIOME.grid : BIOME.neon;
  out.surf = SURF.glass;
}

/** Euler XYZ of "yaw a about +Y, then droop θ about the part's own lateral axis" (= Ry(a)·Rx(θ)). */
function yawDroop(a: number, t: number): [number, number, number] {
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  const ct = Math.cos(t);
  const st = Math.sin(t);
  return [Math.atan2(st, ca * ct), Math.asin(Math.max(-1, Math.min(1, sa * ct))), Math.atan2(-sa * st, ca)];
}

const W = 0xffffff;
const DARK = 0x16122a;

// hologram palm: a leaning glowing trunk + a starburst of fronds (white: the district tint colours it)
const PALM_TOP: [number, number, number] = [1.25, 12.6, 0];
const palmFronds: ModelPart[] = [];
for (let k = 0; k < 7; k++) {
  const a = (k / 7) * Math.PI * 2 + 0.3;
  const droop = 0.32 + 0.12 * (k % 2);
  palmFronds.push({
    prim: 'box',
    size: [0.55, 0.1, 5.4],
    at: [PALM_TOP[0] + Math.sin(a) * 2.5, PALM_TOP[1] - 0.95, PALM_TOP[2] + Math.cos(a) * 2.5],
    rot: yawDroop(a, droop),
    color: W,
    glow: 1,
    minor: k % 2 === 1,
  });
}

export const holoPalm = {
  mat: 'glow' as const,
  lods: 3 as const,
  height: 14,
  breaks: 'pop' as const,
  parts: [
    { prim: 'cyl' as const, size: [0.26, 0.38, 4.8], at: [0, 0, 0] as [number, number, number], color: W, seg: 6, glow: 0.55 },
    { prim: 'cyl' as const, size: [0.21, 0.26, 4.4], at: [0.3, 4.7, 0] as [number, number, number], rot: [0, 0, -0.09] as [number, number, number], color: W, seg: 6, glow: 0.6 },
    { prim: 'cyl' as const, size: [0.17, 0.21, 3.8], at: [0.72, 9.0, 0] as [number, number, number], rot: [0, 0, -0.15] as [number, number, number], color: W, seg: 6, glow: 0.7 },
    ...palmFronds,
    { prim: 'ico' as const, size: [0.75], at: [PALM_TOP[0], PALM_TOP[1] - 0.4, PALM_TOP[2]] as [number, number, number], color: W, glow: 1, minor: true },
  ],
};

// data pylon: a dark monolith banded with light (falls over when hit)
export const dataPylon = {
  mat: 'glow' as const,
  height: 36,
  breaks: 'topple' as const,
  collider: 'box' as const,
  parts: [
    { prim: 'box' as const, size: [3.2, 2, 3.2], at: [0, 1, 0] as [number, number, number], color: DARK },
    { prim: 'box' as const, size: [1.6, 32, 1.6], at: [0, 18, 0] as [number, number, number], color: DARK },
    { prim: 'box' as const, size: [1.75, 0.55, 1.75], at: [0, 8, 0] as [number, number, number], color: W, glow: 1 },
    { prim: 'box' as const, size: [1.75, 0.55, 1.75], at: [0, 15, 0] as [number, number, number], color: W, glow: 1 },
    { prim: 'box' as const, size: [1.75, 0.55, 1.75], at: [0, 22, 0] as [number, number, number], color: W, glow: 1 },
    { prim: 'box' as const, size: [1.75, 0.55, 1.75], at: [0, 29, 0] as [number, number, number], color: W, glow: 1 },
    { prim: 'box' as const, size: [0.3, 3.2, 1.7], at: [0, 34.4, 0] as [number, number, number], color: W, glow: 1, minor: true },
    { prim: 'ico' as const, size: [1.1], at: [0, 35.6, 0] as [number, number, number], color: W, glow: 1 },
  ],
};

// glow shard: a cluster of light-cones on the glass (shatters)
export const glowShard = {
  mat: 'glow' as const,
  height: 7,
  breaks: 'shatter' as const,
  collider: 'hull' as const,
  parts: [
    { prim: 'cone' as const, size: [1.5, 7], at: [0, 0, 0] as [number, number, number], color: W, seg: 4, glow: 0.85 },
    { prim: 'cone' as const, size: [0.9, 4.2], at: [1.6, 0, 0.7] as [number, number, number], rot: [0.12, 0, -0.25] as [number, number, number], color: W, seg: 4, glow: 0.85 },
    { prim: 'cone' as const, size: [0.7, 3.1], at: [-1.2, 0, -0.9] as [number, number, number], rot: [-0.2, 0, 0.3] as [number, number, number], color: W, seg: 4, glow: 0.85, minor: true },
  ],
};

// one rule per district and model (the tint follows the colour district; the masks share one district lookup)
const scatter: ScatterRule[] = [];
for (let k = 0; k < 5; k++) {
  const tint = [NEON_DISTRICT_COLORS[k]];
  // palms grow in groves (a noise mask), on the low glass only
  scatter.push({ model: 'holoPalm', density: 2.4, scale: [0.8, 1.5], yScale: [0.9, 1.25], tints: tint, breaks: 'pop', radius: 900, collider: 'trunk', mask: (g, h) => (districtIdx(g) === k && h < 60 ? sstep(0.15, 0.55, g.n.n(g.ax / 420 + 2.1, g.az / 420 - 7.7)) : 0) });
}
for (let k = 0; k < 5; k++) {
  scatter.push({ model: 'dataPylon', grid: 'coarse', density: 0.14, scale: [0.7, 1.6], tints: [NEON_DISTRICT_COLORS[k]], breaks: 'topple', radius: 1600, collider: 'box', shadow: true, mask: (g) => (districtIdx(g) === k ? 1 : 0) });
}
for (let k = 0; k < 5; k++) {
  scatter.push({ model: 'glowShard', density: 1.4, scale: [0.6, 1.7], tints: [NEON_DISTRICT_COLORS[k]], breaks: 'shatter', radius: 650, tilt: 0.15, sink: 0.4, collider: 'hull', mask: (g) => (districtIdx(g) === k ? 1 : 0) });
}

export default defineBiome({
  id: 'B23',
  key: 'neon',
  name: 'Neon realm',
  icon: '🌃',
  ring: 4,
  homeBearingDeg: 180,
  weight: 1,
  relief: { min: 0, max: 1300 },
  farColor: 0x2c1658,
  palette: { sand: NEON.gridDark, rock: 0x1a1432, wetSand: 0x0c0a18, glass: NEON.glass },
  height: neonHeight,
  shade: neonShade,
  groundStyle: 'grid',
  snowLine: null,
  shore: 'none',
  lakes: 1,
  rivers: 0.5,
  water: { shallow: 0x3a1a7a, mid: 0x1a0846, deep: 0x0a0326, foam: 0xff6ad5, glow: 0.8 },
  models: { holoPalm, dataPylon, glowShard },
  scatter,
  // W07 owns the sky (perpetual night, the retro sun, the district tint); the haze colour comes from the sky
  sky: { preset: 'neon', forceNight: true, fx: ['retroSun', 'ringedPlanet'] },
  fog: { distanceMul: 1.15 },
  particles: { kind: 'sparks', density: 0.5, color: 0xff6ad5 },
  weather: { clear: 50, fewClouds: 15, cloudy: 10, lightRain: 12, storm: 8, fog: 5 },
  ambience: { bed: ['synthPad', 'electricHum'], birds: 0, insects: 0, night: 'hum', wind: 0.25, hum: 0.6, music: 'neon-drive' },
  explosionStyle: 'neon',
  // R02 (T5): black glass with district-coloured light-trail edges and pulses at 60 m/s
  road: { id: 'neon', surface: 0x0a0a12, edges: 'district', pulseSpeed: 60 },
  live: 'biome-neon',
});
