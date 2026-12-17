import { BIOME, SURF } from '../../gen/codes';
import { mix, sstep } from '../../gen/noise';
import { rgb } from '../../gen/relief';
import { POND_COLORS, beachLift, cliffBoostBase, pondAt, saltLevelAt, stripDist } from '../../gen/saltflats';
import { defineBiome } from '../define';
import { GROUND_STYLES, type GenSample, type ShadeIn, type ShadeOut } from '../types';

/**
 * B11 · Mirror salt flats · ring 2 (uncanny), home bearing 100° (due east). A white salt plain flat to the centimetre
 * under a film of water so thin it mirrors the whole sky (ground style 'mirror': src/terrain/material.ts analytic sky
 * reflection + the planar reflection the live module renders), dead flat at the SITE LEVEL H0 (gen/saltflats.ts: one
 * constant per W02 site), rising into low pale hills over the W02 border blend. Pastel evaporation ponds near the edges,
 * white salt piles, bleached driftwood, survey stakes along the Speed Strip (the live module draws the strip, its
 * gates, the mirage city and the joust: src/features/biome-saltflats). Seas, lakes and rivers: none.
 */

const MIRROR = GROUND_STYLES.indexOf('mirror');
const SALT = GROUND_STYLES.indexOf('salt');
const C = {
  salt: rgb(0xf4f2ee),
  saltShade: rgb(0xd8e2ee),
  seam: rgb(0xc8c2b8),
  pile: rgb(0xfbfaf6),
  crust: rgb(0xe9e3d6),
  hill: rgb(0xe0d6c4),
  hillDark: rgb(0xc4baa8),
  rock: rgb(0xb2a898),
};
const PONDS = POND_COLORS.map(rgb);

/**
 * The plain at H0 (rawHeight's coast lift undone so the surface lands on H0 exactly) and, toward the border, low pale
 * hills (only where this def's weight drops below 0.9: the pure interior stays flat).
 */
export function saltHeight(g: GenSample): number {
  const H0 = saltLevelAt(g.ax, g.az, g.seed);
  let h = H0 - beachLift(g.c) - cliffBoostBase(g.n, g.ax, g.az, g.cliff, g.c);
  const e = 1 - sstep(0.5, 0.9, g.w);
  if (e > 0) {
    const n = g.n;
    const hills = 9 + 24 * (0.5 + 0.5 * n.fbm(g.ax / 2600 + 7.7, g.az / 2600 - 3.1, 3)) + 10 * Math.abs(n.n(g.ax / 800 - 2.2, g.az / 800 + 5.5));
    h += e * e * hills;
  }
  return h;
}

/** White salt with faint blue drifts (the water film's tint), pastel ponds near the edges, pale crust hills. */
export function saltShade(g: GenSample, s: ShadeIn, out: ShadeOut): void {
  const n = g.n;
  const w = g.w;
  const sh = sstep(0.1, 0.8, n.n(g.ax / 1400 + 2.9, g.az / 1400 - 6.1)) * 0.32 + sstep(0.3, 0.9, n.n(g.ax / 170 - 1.3, g.az / 170 + 4.4)) * 0.12 + (s.jit - 0.5) * 0.05;
  let r = mix(C.salt[0], C.saltShade[0], sh);
  let gg = mix(C.salt[1], C.saltShade[1], sh);
  let b = mix(C.salt[2], C.saltShade[2], sh);
  let style = MIRROR;
  let cover: number = BIOME.salt;
  // ── evaporation ponds just inside the hill foot (pastel brine pools, white dykes) ──
  const zone = sstep(0.88, 0.92, w) * (1 - sstep(0.975, 0.992, w));
  if (zone > 0) {
    const P = pondAt(g.ax, g.az, g.seed, zone);
    if (P.kind >= 0) {
      const pc = PONDS[P.kind];
      const k = 1 - P.dyke;
      r = mix(r, mix(C.pile[0], pc[0], k), zone);
      gg = mix(gg, mix(C.pile[1], pc[1], k), zone);
      b = mix(b, mix(C.pile[2], pc[2], k), zone);
    }
  }
  // ── the border: dry crust, then pale dusty hills ──
  const e = 1 - sstep(0.5, 0.9, w);
  if (e > 0) {
    const hn = sstep(-0.3, 0.5, n.n(g.ax / 300 + 3.3, g.az / 300 - 1.7) + (s.jit - 0.5) * 0.4);
    const hr = mix(C.crust[0], mix(C.hill[0], C.hillDark[0], hn), sstep(0.25, 0.8, e));
    const hg = mix(C.crust[1], mix(C.hill[1], C.hillDark[1], hn), sstep(0.25, 0.8, e));
    const hb = mix(C.crust[2], mix(C.hill[2], C.hillDark[2], hn), sstep(0.25, 0.8, e));
    const k = sstep(0, 0.3, e);
    r = mix(r, hr, k);
    gg = mix(gg, hg, k);
    b = mix(b, hb, k);
    if (e > 0.28) style = SALT;
    if (e > 0.7) style = 0;
    const steep = 1 - sstep(0.72, 0.9, s.ny);
    if (steep > 0) {
      r = mix(r, C.rock[0], steep * 0.7);
      gg = mix(gg, C.rock[1], steep * 0.7);
      b = mix(b, C.rock[2], steep * 0.7);
      if (steep > 0.5) cover = BIOME.rock;
    }
  }
  out.r = r;
  out.g = gg;
  out.b = b;
  out.cover = cover;
  out.surf = SURF.sand;
  out.style = style;
}

// ─────────────────────────────── scatter masks (pure) ───────────────────────────────

/** The flat interior, off the Speed Strip (stakes keep 40 m, everything else 70 m). */
function flatOff(g: GenSample, keep: number): number {
  if (g.w < 0.86) return 0;
  return stripDist(g.ax, g.az, g.seed) > keep ? 1 : 0;
}
/** Salt piles: along the pond fields (harvested salt) and here and there on the flat. */
function pileMask(g: GenSample): number {
  const pond = sstep(0.88, 0.92, g.w) * (1 - sstep(0.975, 0.992, g.w));
  const m = Math.max(pond, 0.06 * sstep(0.3, 0.7, g.n.n(g.ax / 3000 + 1.1, g.az / 3000 - 4.2)));
  return m > 0 ? m * flatOff(g, 70) : 0;
}
const woodMask = (g: GenSample): number => flatOff(g, 70) * 0.4;
/** Survey stakes: a line 40–140 m off the strip, and rare lonely ones. */
function stakeMask(g: GenSample): number {
  if (g.w < 0.86) return 0;
  const d = stripDist(g.ax, g.az, g.seed);
  if (d < 40) return 0;
  return d < 140 ? 1 : 0.05;
}

export default defineBiome({
  id: 'B11',
  key: 'saltflats',
  name: 'Mirror salt flats',
  icon: '🪞',
  ring: 2,
  homeBearingDeg: 100,
  weight: 1,
  relief: { min: 0, max: 30 },
  farColor: 0xeef0f2,
  palette: {
    salt: 0xf4f2ee,
    saltShade: 0xd8e2ee,
    hexSeam: 0xc8c2b8,
    wetCrater: 0x6f7a86,
    pinkPond: 0xf0b8c0,
    bluePond: 0x9fd0e0,
    saltPile: 0xfbfaf6,
    stripAsphalt: 0x2e3036,
    stripLines: 0xf8f8f2,
    towerRed: 0xd84a3a,
    sand: 0xf4f2ee,
    rock: 0xb2a898,
  },
  height: saltHeight,
  shade: saltShade,
  groundStyle: 'mirror',
  snowLine: null,
  shore: 'salt',
  seas: 0,
  lakes: 0,
  rivers: 0,
  models: {
    // a harvested salt pile: a blinding white cone (pops into powder)
    pile: {
      mat: 'rock',
      height: 3.2,
      breaks: 'pop',
      parts: [
        { prim: 'cone', size: [3.6, 3.2], at: [0, 0, 0], color: 0xfbfaf6, seg: 9, jitter: 0.12 },
        { prim: 'cone', size: [2.2, 1.9], at: [3.1, 0, 1.2], color: 0xf2f0ea, seg: 8, jitter: 0.12, minor: true },
      ],
    },
    // a bleached driftwood log half sunk in the salt
    driftwood: {
      mat: 'rock',
      height: 0.6,
      breaks: 'shatter',
      parts: [
        { prim: 'cyl', size: [0.22, 0.3, 5.2], at: [0, 0.25, 0], rot: [0, 0, Math.PI / 2 - 0.05], color: 0xd9d2c4, seg: 6, jitter: 0.08 },
        { prim: 'cyl', size: [0.08, 0.12, 1.6], at: [1.2, 0.3, 0.3], rot: [0.9, 0.4, 1.2], color: 0xcfc7b8, seg: 5, minor: true },
      ],
    },
    // a survey stake: a thin white post with a red rag (topples)
    stake: {
      mat: 'solid',
      height: 1.9,
      breaks: 'topple',
      parts: [
        { prim: 'box', size: [0.06, 1.8, 0.06], at: [0, 0.9, 0], color: 0xf4f2ee },
        { prim: 'box', size: [0.34, 0.2, 0.02], at: [0.18, 1.68, 0], color: 0xd84a3a },
      ],
    },
  },
  scatter: [
    // 0 · salt piles along the pond fields (and a few lonely ones on the flat): cars punch through them in a white burst
    { model: 'pile', density: 0.35, grid: 'coarse', mask: pileMask, scale: [0.7, 2.2], yScale: [0.7, 1.15], radius: 2200, breaks: 'pop', collider: 'hull', slope: [0.9, 1.01], sink: 0.2 },
    // 1 · bleached driftwood (rare)
    { model: 'driftwood', density: 0.04, grid: 'coarse', mask: woodMask, scale: [0.7, 1.4], radius: 600, breaks: 'shatter', slope: [0.9, 1.01], sink: 0.15, tilt: 0.05 },
    // 2 · survey stakes along the Speed Strip
    { model: 'stake', density: 0.12, grid: 'coarse', mask: stakeMask, scale: [0.9, 1.2], radius: 500, breaks: 'topple', collider: 'trunk', slope: [0.9, 1.01], tilt: 0.06 },
  ],
  clusters: [],
  // W05: lonely signal towers (red blinkers; the radio mast lattice falls) and a salt cathedral of crystal spires
  landmarks: [
    { type: 'radioMast', weight: 3 },
    { type: 'crystalSpire', weight: 1 },
  ],
  structures: [
    { id: 'saltflats.strip', family: 'B11', note: 'the Speed Strip: 20 km dead straight + 4 km runoff each end, 5 lanes each way, start gantry, timing gates every km with flip-board speed boards (src/features/biome-saltflats/strip.ts)' },
  ],
  // R02 (T5): the ten-lane Speed Strip look (the live module draws the strip itself)
  road: { id: 'saltflats', name: 'Speed Strip', icon: '🏁', surface: 0x2e3036, centre: 'double', edge: 'white', lines: 0xf8f8f2, lanes: 5, barrier: 'none', bridge: 'girder', lamps: 'none', dirt: 0xf4f2ee },
  // W07: deep blue zenith over a pale crystal horizon, pastel pink sunsets, lilac cloud bases, more stars
  sky: { zenith: 0x1f5fd0, horizon: 0xe8f2fb, haze: 0xe8f2fb, sun: 0xfff8ec, glow: 0xf6a8b8, cloudShade: 0xb8a6e8, starsMul: 1.6, fogFarMul: 2.0, tintStrength: 0.5, edge: 0.6 },
  fog: { color: 0xe8f2fb, distanceMul: 2.0, ground: 0 },
  weather: { clear: 60, fewClouds: 25, cloudy: 8, overcast: 3, lightRain: 4, heavyRain: 0, storm: 0, fog: 0, snow: 0, blizzard: 0, thickFog: 0, hail: 0, sandstorm: 0 },
  ambience: { bed: ['stillWind'], birds: 0, insects: 0, night: 'silence', wind: 0.2, hum: 0, music: 'mirror-calm' },
  explosionStyle: 'default',
  // fast, a little slippery when wet (V01 / the weather grip: 0.75 in rain)
  surface: { grip: 0.9 },
  live: 'biome-saltflats',
});
