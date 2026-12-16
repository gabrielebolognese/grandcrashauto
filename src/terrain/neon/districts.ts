import { CONFIG } from '../../config';
import { hash2 } from '../gen/noise';
import { NEON_DISTRICT_COLORS, NEON_DISTRICT_KEYS, NEON_DISTRICT_RGB, type NeonDistrictKey } from './kit';
import { len2 } from '../../core/math';

/**
 * B23 · Neon colour districts: a Voronoi field on 2.5 km cells (ABSOLUTE coordinates, salt 6100), PURE + worker-safe.
 * The terrain shade bakes it into the grid colour, W07's neon sky tints its horizon / fog by it, B26 / B27 colour their
 * groves and sectors with it, so the districts run on across every neon biome.
 *
 * Colouring: cell (i, j) takes district (i + 2j + k) mod 5 (k from the seed): a perfect 5-colouring of the lattice
 * (the four edge neighbours of every cell carry the four other colours), so all five districts meet within ~1.5 cells
 * of ANY point (the `district` command always finds each one within ~5 km). Sites jitter inside [0.25, 0.75] of their
 * cell: the 3×3 window around the query cell is exact for the nearest site and for every border closer than 300 m.
 */

export const DISTRICT_CELL = 2500;
/** Width of the colour blend across a district border (m). */
export const DISTRICT_BLEND = 300;
const SALT = 6100;
const JIT = 0.5;

export interface NeonDistrict {
  /** District 0..4 (pink, green, cyan, orange, uv) of the nearest site. */
  index: number;
  /** The district across the nearest colour border. */
  other: number;
  /** 0..0.5: blend toward `other` (0.5 on the border, 0 from DISTRICT_BLEND / 2 inside). */
  weight: number;
  /** Blended colour (sRGB 0xRRGGBB) and its sRGB 0..1 channels. */
  color: number;
  r: number;
  g: number;
  b: number;
  /** ABSOLUTE centre (site) of the district cell and its lattice cell. */
  sx: number;
  sz: number;
  i: number;
  j: number;
  /** Distance to the nearest colour border (m). */
  edge: number;
}

export function newNeonDistrict(): NeonDistrict {
  return { index: 0, other: 0, weight: 0, color: NEON_DISTRICT_COLORS[0], r: 1, g: 0, b: 0, sx: 0, sz: 0, i: 0, j: 0, edge: 1e9 };
}

let offSeed = NaN;
let off = 0;
/** District index of lattice cell (i, j). */
export function districtOfCell(i: number, j: number, seed = CONFIG.game.seed): number {
  if (seed !== offSeed) {
    offSeed = seed;
    off = Math.floor(hash2(seed, 0, 0, SALT + 9) * 5);
  }
  return (((i + 2 * j + off) % 5) + 5) % 5;
}

/** ABSOLUTE site of lattice cell (i, j) (writes out.x / out.z). */
export function districtSite(i: number, j: number, out: { x: number; z: number }, seed = CONFIG.game.seed): { x: number; z: number } {
  out.x = (i + 0.5 + JIT * (hash2(seed, i, j, SALT) - 0.5)) * DISTRICT_CELL;
  out.z = (j + 0.5 + JIT * (hash2(seed, i, j, SALT + 1) - 0.5)) * DISTRICT_CELL;
  return out;
}

const SX = new Float64Array(9);
const SZ = new Float64Array(9);
const SD = new Int8Array(9);
const SI = new Int32Array(9);
const SJ = new Int32Array(9);
const SCRATCH = newNeonDistrict();
const P = { x: 0, z: 0 };

/** The neon district at an ABSOLUTE point (REUSED `out` by default: copy what you keep). ~0.3 µs. */
export function neonDistrictAt(ax: number, az: number, out: NeonDistrict = SCRATCH, seed = CONFIG.game.seed): NeonDistrict {
  const ci = Math.floor(ax / DISTRICT_CELL);
  const cj = Math.floor(az / DISTRICT_CELL);
  let best = 0;
  let bestD = Infinity;
  let n = 0;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const i = ci + di;
      const j = cj + dj;
      districtSite(i, j, P, seed);
      SX[n] = P.x;
      SZ[n] = P.z;
      SD[n] = districtOfCell(i, j, seed);
      SI[n] = i;
      SJ[n] = j;
      const d = (P.x - ax) * (P.x - ax) + (P.z - az) * (P.z - az);
      if (d < bestD) {
        bestD = d;
        best = n;
      }
      n++;
    }
  }
  const a = SD[best];
  const axs = SX[best];
  const azs = SZ[best];
  // distance to the nearest border with ANOTHER colour (bisector distance)
  let edge = 1e9;
  let other = a;
  for (let k = 0; k < 9; k++) {
    if (k === best || SD[k] === a) continue;
    const bx = SX[k] - axs;
    const bz = SZ[k] - azs;
    const len = Math.sqrt(bx * bx + bz * bz);
    if (len < 1) continue;
    const dB = (SX[k] - ax) * (SX[k] - ax) + (SZ[k] - az) * (SZ[k] - az);
    const e = (dB - bestD) / (2 * len);
    if (e < edge) {
      edge = e;
      other = SD[k];
    }
  }
  const h = DISTRICT_BLEND * 0.5;
  let w = 0;
  if (edge < h) {
    const t = edge <= 0 ? 0 : edge / h;
    w = 0.5 * (1 - t * t * (3 - 2 * t));
  }
  const ra = NEON_DISTRICT_RGB[a * 3];
  const ga = NEON_DISTRICT_RGB[a * 3 + 1];
  const ba = NEON_DISTRICT_RGB[a * 3 + 2];
  out.index = a;
  out.other = other;
  out.weight = w;
  out.edge = edge;
  out.sx = axs;
  out.sz = azs;
  out.i = SI[best];
  out.j = SJ[best];
  if (w > 0) {
    out.r = ra + (NEON_DISTRICT_RGB[other * 3] - ra) * w;
    out.g = ga + (NEON_DISTRICT_RGB[other * 3 + 1] - ga) * w;
    out.b = ba + (NEON_DISTRICT_RGB[other * 3 + 2] - ba) * w;
    out.color = (Math.round(out.r * 255) << 16) | (Math.round(out.g * 255) << 8) | Math.round(out.b * 255);
  } else {
    out.r = ra;
    out.g = ga;
    out.b = ba;
    out.color = NEON_DISTRICT_COLORS[a];
  }
  return out;
}

/**
 * The nearest district cell of colour `index` to an ABSOLUTE point (searches outward ring by ring, ≤ 6 rings).
 * Writes the site to out; returns the distance (m) or −1.
 */
export function nearestDistrictOf(index: number, ax: number, az: number, out: { x: number; z: number; i: number; j: number }, seed = CONFIG.game.seed, accept?: (x: number, z: number) => boolean): number {
  const ci = Math.floor(ax / DISTRICT_CELL);
  const cj = Math.floor(az / DISTRICT_CELL);
  let bestD = Infinity;
  for (let r = 0; r <= 6; r++) {
    for (let dj = -r; dj <= r; dj++) {
      for (let di = -r; di <= r; di++) {
        if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
        const i = ci + di;
        const j = cj + dj;
        if (districtOfCell(i, j, seed) !== index) continue;
        districtSite(i, j, P, seed);
        const d = len2(P.x - ax, P.z - az);
        if (d >= bestD) continue;
        if (accept && !accept(P.x, P.z)) continue;
        bestD = d;
        out.x = P.x;
        out.z = P.z;
        out.i = i;
        out.j = j;
      }
    }
    // a ring further out can't beat a hit closer than r cells
    if (bestD < r * DISTRICT_CELL) break;
  }
  return bestD < Infinity ? bestD : -1;
}

/** District key ('pink' … 'uv') at an ABSOLUTE point. */
export function neonDistrictKeyAt(ax: number, az: number, seed = CONFIG.game.seed): NeonDistrictKey {
  return NEON_DISTRICT_KEYS[neonDistrictAt(ax, az, SCRATCH2, seed).index];
}
const SCRATCH2 = newNeonDistrict();
