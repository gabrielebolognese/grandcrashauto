import type { GenSample } from '../biomes/types';
import { hash2, mix, sstep } from './noise';
import { megaMountains } from './relief';

/**
 * B08 · Arctic tundra & glaciers: PURE land helpers (noise + hash only, def-safe: no terrain sampling, no registry).
 * ABSOLUTE coordinates, deterministic from the seed.
 *  - tundra 0–150 m rolling ground with PINGOS (Worley cones 15–40 m, some with a collapsed crater);
 *  - ICE CAPS: one per 28 km cell (60 %), a smooth dome `1500·(1 − d/R)^0.6`, R 6–12 km, faded near seas / flat zones;
 *  - HIGHLANDS (16 km fbm mask) with ridged mountains up to ~1.1 km, GLACIERS filling the W01 long valleys there
 *    (surface = valley floor + 40 m) and flowing on down toward the sea (crevasse stripes in the shade).
 * The shade recomputes the same masks (same expressions) so ice style / snow / tundra agree with the height.
 */

export const ARCTIC = {
  cap: { cell: 28000, chance: 0.6, rMin: 6000, rMax: 12000, top: 1500, pow: 0.6, salt: 8801 },
  pingo: { cell: 700, chance: 0.42, hMin: 15, hMax: 40, rMin: 55, rMax: 120, salt: 8811 },
  mountains: { peak: 1100, scale: 6000 },
  glacierThick: 40,
};

/** Last `iceCapAt` call: height above the base (m), 0..1 inside (1 − d/R), the cap's centre / radius. */
export const CAP = { h: 0, q: 0, cx: 0, cz: 0, R: 0 };
/** Last `arcticLand` call: masks the shade / scatter read. */
export const ARC = { cap: 0, glacier: 0, highland: 0, pingo: 0, crater: 0, rock: 0, base: 0 };

/** Ice cap dome at ABSOLUTE (ax, az): fills CAP, returns the dome height (m, 0 outside). 3×3 cell window. */
export function iceCapAt(ax: number, az: number, seed: number): number {
  const C = ARCTIC.cap;
  const ci = Math.floor(ax / C.cell);
  const cj = Math.floor(az / C.cell);
  let best = 0;
  CAP.h = 0;
  CAP.q = 0;
  CAP.R = 0;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const i = ci + di;
      const j = cj + dj;
      if (hash2(seed, i, j, C.salt) >= C.chance) continue;
      const px = (i + 0.25 + 0.5 * hash2(seed, i, j, C.salt + 1)) * C.cell;
      const pz = (j + 0.25 + 0.5 * hash2(seed, i, j, C.salt + 2)) * C.cell;
      const R = C.rMin + (C.rMax - C.rMin) * hash2(seed, i, j, C.salt + 3);
      const dx = ax - px;
      const dz = az - pz;
      const d2 = dx * dx + dz * dz;
      if (d2 >= R * R * 1.3) continue;
      // a lobed margin (outlet lobes): the radius wobbles with the bearing
      const ang = Math.atan2(dz, dx);
      const wob = 1 + 0.09 * Math.sin(ang * 3 + i * 1.9) + 0.05 * Math.sin(ang * 7 - j * 2.3);
      const q = 1 - Math.sqrt(d2) / (R * wob);
      if (q <= 0) continue;
      const h = C.top * (0.8 + 0.2 * hash2(seed, i, j, C.salt + 4)) * Math.pow(q, C.pow);
      if (h > best) {
        best = h;
        CAP.h = h;
        CAP.q = q;
        CAP.cx = px;
        CAP.cz = pz;
        CAP.R = R;
      }
    }
  }
  return best;
}

/** The nearest ice-cap centre to ABSOLUTE (ax, az) within 2 cells (null = none), for places / commands. */
export function nearestIceCap(ax: number, az: number, seed: number): { x: number; z: number; R: number; top: number } | null {
  const C = ARCTIC.cap;
  const ci = Math.floor(ax / C.cell);
  const cj = Math.floor(az / C.cell);
  let best: { x: number; z: number; R: number; top: number } | null = null;
  let bd = Infinity;
  for (let dj = -2; dj <= 2; dj++) {
    for (let di = -2; di <= 2; di++) {
      const i = ci + di;
      const j = cj + dj;
      if (hash2(seed, i, j, C.salt) >= C.chance) continue;
      const px = (i + 0.25 + 0.5 * hash2(seed, i, j, C.salt + 1)) * C.cell;
      const pz = (j + 0.25 + 0.5 * hash2(seed, i, j, C.salt + 2)) * C.cell;
      const d = (px - ax) * (px - ax) + (pz - az) * (pz - az);
      if (d < bd) {
        bd = d;
        best = { x: px, z: pz, R: C.rMin + (C.rMax - C.rMin) * hash2(seed, i, j, C.salt + 3), top: C.top * (0.8 + 0.2 * hash2(seed, i, j, C.salt + 4)) };
      }
    }
  }
  return best;
}

/** Pingos: Worley cones (fills ARC.pingo / crater), returns the added height (m). */
function pingos(ax: number, az: number, seed: number): number {
  const P = ARCTIC.pingo;
  const ci = Math.floor(ax / P.cell);
  const cj = Math.floor(az / P.cell);
  let best = 0;
  ARC.pingo = 0;
  ARC.crater = 0;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const i = ci + di;
      const j = cj + dj;
      if (hash2(seed, i, j, P.salt) >= P.chance) continue;
      const px = (i + 0.2 + 0.6 * hash2(seed, i, j, P.salt + 1)) * P.cell;
      const pz = (j + 0.2 + 0.6 * hash2(seed, i, j, P.salt + 2)) * P.cell;
      const R = P.rMin + (P.rMax - P.rMin) * hash2(seed, i, j, P.salt + 3);
      const dx = ax - px;
      const dz = az - pz;
      const d2 = dx * dx + dz * dz;
      if (d2 >= R * R) continue;
      const u = Math.sqrt(d2) / R;
      const H = P.hMin + (P.hMax - P.hMin) * hash2(seed, i, j, P.salt + 4);
      let h = H * Math.pow(1 - u * u, 1.35);
      // a third of them have a collapsed crater (a frozen pond in the top)
      if (hash2(seed, i, j, P.salt + 5) < 0.35 && u < 0.24) {
        const k = 1 - u / 0.24;
        h -= H * 0.28 * k * k;
        ARC.crater = k;
      }
      if (h > best) {
        best = h;
        ARC.pingo = 1 - u;
      }
    }
  }
  return best;
}

/**
 * Arctic land height (before the sea / lake / river shaping): tundra + pingos, highland mountains with glaciers in
 * the valleys, ice caps (max). Fills ARC.
 */
export function arcticLand(g: GenSample): number {
  const n = g.n;
  // tundra: low rolling ground with frost-heave detail (0–150 m)
  const roll = 34 + 48 * n.fbm(g.wx / 2600 + 5.1, g.wz / 2600 - 3.7, 3) + 7 * n.fbm(g.ax / 240 - 1.3, g.az / 240 + 2.9, 2);
  const inland = sstep(0, 1400, g.c);
  const keep = sstep(600, 4000, g.flat);
  let base = 2 + Math.max(0, roll) * inland;
  ARC.base = base;
  // pingos on the low tundra
  const pg = pingos(g.ax, g.az, g.seed) * sstep(60, 400, g.c) * keep;
  base += pg;
  // highlands: ridged mountains, glaciers in the long valleys
  const hlN = n.fbm(g.ax / 16000 + 9.9, g.az / 16000 - 2.2, 2);
  const hl = sstep(-0.05, 0.4, hlN) * sstep(900, 5000, g.c) * keep;
  ARC.highland = hl;
  let h = base;
  ARC.glacier = 0;
  ARC.rock = 0;
  if (hl > 0.001) {
    const m = megaMountains(g, ARCTIC.mountains.peak, ARCTIC.mountains.scale) * hl;
    const v = g.valley;
    const vf = 0.1 + 0.9 * v * v * (3 - 2 * v);
    const rock = base + m * vf;
    // the glacier: valley floor + 40 m, filling the trough (its tongue keeps going toward the sea below)
    const floor = base + m * 0.1;
    const glW = (1 - sstep(0.05, 0.6, v)) * sstep(-0.05, 0.3, hlN);
    const ice = floor + ARCTIC.glacierThick * glW;
    h = rock;
    if (ice > rock) {
      h = mix(rock, ice, sstep(0, 0.35, glW));
      ARC.glacier = sstep(0.15, 0.5, glW) * sstep(4, 18, ice - rock);
    }
    ARC.rock = m > 60 ? sstep(60, 260, m * vf) : 0;
  } else {
    // glacier tongues reaching down toward the sea from the highlands' rim (valleys only)
    const glW = (1 - sstep(0.05, 0.45, g.valley)) * sstep(-0.05, 0.3, hlN) * sstep(80, 900, g.c) * keep;
    if (glW > 0.01) {
      h = base + 18 * glW * sstep(0, 0.4, glW);
      ARC.glacier = sstep(0.25, 0.6, glW);
    }
  }
  // ice caps (a smooth dome; rock nunataks poke through where the land is higher)
  const capRaw = iceCapAt(g.ax, g.az, g.seed);
  ARC.cap = 0;
  if (capRaw > 0) {
    const fade = sstep(400, 4500, g.c) * sstep(2500, 7000, g.flat);
    const sastrugi = 5 * n.n(g.ax / 140 + 3.3, g.az / 90 - 8.1);
    const cap = base * 0.4 + (capRaw + sastrugi * CAP.q) * fade;
    if (cap > h) {
      ARC.cap = sstep(0, 25, cap - h) * fade;
      h = cap;
    }
  }
  return h;
}

/** 0..1 how wind-scoured (snow-free tundra) a low point is. */
export function scourAt(g: GenSample, h: number): number {
  const s = g.n.fbm(g.ax / 700 + 7.7, g.az / 700 - 1.9, 2);
  return sstep(0.12, 0.42, s) * (1 - sstep(140, 320, h));
}
