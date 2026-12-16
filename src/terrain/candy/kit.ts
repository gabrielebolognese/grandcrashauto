import { hash2, sstep, type Noise2 } from '../gen/noise';

/**
 * B18 · Pastel Sugarlands kit (PURE: the def imports it in the terrain workers, the live module src/features/biome-candy
 * on the main thread). Palette, the plain level, the cake-mountain lattice (one stacked layer cake per 7 km cell:
 * 3–6 tiers, 400–1,100 m, the Great Layer Cake 1.2 km / 6 tiers with a cherry on top), the Gumball Globe lattice
 * (one 200 m glass globe per 15 km cell on a flat pad, never on a cake) and the soda-lake flavour of a lake.
 * Imports only the noise hash (never field.ts: the biome registry evaluates the def first).
 *
 * Salts 6900–6999 (B18).
 */

export const CANDY = {
  pinkDune: 0xffb8d8,
  palePink: 0xffd8ea,
  mint: 0x9ee8c8,
  lemon: 0xffe88a,
  lavender: 0xc8b0f0,
  babyBlue: 0x9fd8ff,
  peach: 0xffc8a0,
  chocolate: 0x7a4a32,
  sponge: 0xf0d090,
  cream: 0xfff4fa,
  cherry: 0xff5a6a,
  stripeRed: 0xff4a5a,
  stripeWhite: 0xfffafa,
  jam: 0xe8507a,
  cocoaSponge: 0x9a6040,
  strawberry: 0xffa0b8,
  cola: 0x5a2a1a,
  lime: 0x9ef08a,
  berry: 0xe870c8,
  choc: 0x6a3a22,
  wafer: 0xe0b070,
  road: 0xfff0f4,
} as const;

/** Soda flavours (index = `sodaFlavour`): name, surface colour, foam colour. */
export const SODA = [
  { name: 'Cola', color: 0x5a2a1a, foam: 0xf0d8c0 },
  { name: 'Lime', color: 0x9ef08a, foam: 0xf4fff0 },
  { name: 'Berry', color: 0xe870c8, foam: 0xffe8f8 },
] as const;

const SALT_CAKE = 6901;
const SALT_GLOBE = 6911;
const SALT_SODA = 6921;

/** Soda flavour of a lake (its key, from the terrain lake lattice): 0 cola, 1 lime, 2 berry. */
export function sodaFlavour(seed: number, lakeKey: number): number {
  return Math.floor(hash2(seed, lakeKey, 7, SALT_SODA) * 3) % 3;
}

/** Is this soda lake a geyser field (Fizz Lake: spouts all the time, erupts on its own)? 1 lake in 5. */
export function fizzField(seed: number, lakeKey: number): boolean {
  return hash2(seed, lakeKey, 11, SALT_SODA + 1) < 0.2;
}

/** The slow plain level of the sugarlands (no dunes / cakes): pads read it at their centre. */
export function plainLevel(n: Noise2, ax: number, az: number): number {
  return 26 + 46 * n.fbm(ax / 15000 + 4.4, az / 15000 - 2.7, 3);
}

// ─────────────────────────────── cake mountains ───────────────────────────────

export const CAKE_CELL = 7000;

export interface CakeSite {
  i: number;
  j: number;
  /** ABSOLUTE centre. */
  ax: number;
  az: number;
  /** Base radius (m). */
  R: number;
  /** Total height above the plain (m). */
  H: number;
  /** Tier count 3–6. */
  n: number;
  /** The Great Layer Cake (1.2 km, 6 tiers, a cherry on top). */
  great: boolean;
  /** Wobble phases. */
  p1: number;
  p2: number;
  /** Cherry offset on the top tier (model space, m) and radius. */
  chx: number;
  chz: number;
  chr: number;
}

const cakeMemo = new Map<number, CakeSite | null>();
let cakeSeed = NaN;

/** The cake mountain of lattice cell (i, j), or null (deterministic, memoised per thread). */
export function cakeSite(seed: number, i: number, j: number): CakeSite | null {
  if (seed !== cakeSeed || cakeMemo.size > 4096) {
    cakeMemo.clear();
    cakeSeed = seed;
  }
  const key = i * 92821 + j;
  const hit = cakeMemo.get(key);
  if (hit !== undefined) return hit;
  let s: CakeSite | null = null;
  if (hash2(seed, i, j, SALT_CAKE) < 0.46) {
    const great = hash2(seed, i, j, SALT_CAKE + 1) < 0.16;
    const H = great ? 1200 : 400 + 700 * hash2(seed, i, j, SALT_CAKE + 2);
    const n = great ? 6 : Math.min(6, 3 + Math.floor(hash2(seed, i, j, SALT_CAKE + 3) * 4));
    const R = great ? 1750 : 650 + 0.75 * H * (0.8 + 0.4 * hash2(seed, i, j, SALT_CAKE + 4));
    const ax = (i + 0.3 + 0.4 * hash2(seed, i, j, SALT_CAKE + 5)) * CAKE_CELL;
    const az = (j + 0.3 + 0.4 * hash2(seed, i, j, SALT_CAKE + 6)) * CAKE_CELL;
    const rTop = R * (1 - (0.58 * (n - 1)) / n);
    const ca = hash2(seed, i, j, SALT_CAKE + 7) * Math.PI * 2;
    s = {
      i,
      j,
      ax,
      az,
      R,
      H,
      n,
      great,
      p1: hash2(seed, i, j, SALT_CAKE + 8) * 6.28,
      p2: hash2(seed, i, j, SALT_CAKE + 9) * 6.28,
      chx: Math.cos(ca) * rTop * 0.22,
      chz: Math.sin(ca) * rTop * 0.22,
      chr: great ? rTop * 0.17 : 0,
    };
  }
  cakeMemo.set(key, s);
  return s;
}

/** Radius of tier k (0 = bottom) and the height of its top (m above the plain). */
export function tierR(s: CakeSite, k: number): number {
  return s.R * (1 - (0.58 * k) / s.n);
}
export function tierTop(s: CakeSite, k: number): number {
  return (s.H * (k + 1)) / s.n;
}

/** Hand-made wobble of the tier walls at angle a (×radius). */
export function cakeWobble(s: CakeSite, a: number): number {
  return 1 + 0.028 * Math.sin(a * 5 + s.p1) + 0.016 * Math.sin(a * 11 + s.p2);
}

/** Last `cakeAt` call (REUSED): the site, its tier under the point (−1 = apron / none), wall / ledge, cherry. */
export const CAKE_HIT = {
  site: null as CakeSite | null,
  /** 0..1 footprint (1 = on the cake, fades over the apron). */
  on: 0,
  /** Tier whose ledge / top the point is on or whose wall rises above it (−1 = none). */
  k: -1,
  /** 0..1 up the wall above ledge k (0 = on the ledge). */
  wall: 0,
  /** Height above the plain (m). */
  h: 0,
  /** Distance from the centre / the wobbled base radius (u < 1 = on the bottom tier). */
  u: 9,
  /** Angle around the centre (rad). */
  ang: 0,
  /** 0..1 on the cherry. */
  cherry: 0,
};

/**
 * Cake mountain height above the plain at an ABSOLUTE point (0 off every cake): stacked tiers with near-vertical walls
 * (an edge band of 18–45 m), a frosting slump at the foot, the cherry on the Great Layer Cake. Fills CAKE_HIT.
 * (The live cake collapse reshapes it with W06 modifiers: this stays the natural cake.)
 */
export function cakeAt(seed: number, ax: number, az: number): number {
  const ci = Math.floor(ax / CAKE_CELL);
  const cj = Math.floor(az / CAKE_CELL);
  let best = 0;
  CAKE_HIT.site = null;
  CAKE_HIT.on = 0;
  CAKE_HIT.k = -1;
  CAKE_HIT.wall = 0;
  CAKE_HIT.h = 0;
  CAKE_HIT.u = 9;
  CAKE_HIT.cherry = 0;
  for (let dj = -1; dj <= 1; dj++) {
    for (let di = -1; di <= 1; di++) {
      const s = cakeSite(seed, ci + di, cj + dj);
      if (!s) continue;
      const dx = ax - s.ax;
      const dz = az - s.az;
      const lim = s.R * 1.4;
      const d2 = dx * dx + dz * dz;
      if (d2 >= lim * lim) continue;
      const d0 = Math.sqrt(d2);
      const ang = Math.atan2(dz, dx);
      const d = d0 / cakeWobble(s, ang);
      const ledge = (s.R * 0.58) / s.n;
      const edge = Math.max(18, Math.min(45, ledge * 0.3));
      let h = 0;
      let k = -1;
      let wall = 0;
      for (let t = 0; t < s.n; t++) {
        const r = tierR(s, t);
        if (d >= r) break;
        const top = tierTop(s, t);
        const f = 1 - sstep(r - edge, r, d);
        const v = top * f;
        if (v > h) {
          const below = t > 0 ? tierTop(s, t - 1) : 0;
          h = v;
          if (f >= 0.999) {
            k = t;
            wall = 0;
          } else {
            k = t - 1;
            wall = (v - below) / Math.max(1, top - below);
          }
        }
      }
      // the frosting slump at the foot (a soft skirt to 1.35 R)
      const u = d / s.R;
      const apron = 0.045 * s.H * (1 - sstep(0.96, 1.35, u));
      if (apron > h) {
        h = apron;
        k = -1;
        wall = 0;
      }
      // the cherry (Great Layer Cake)
      let ch = 0;
      if (s.chr > 0 && k === s.n - 1) {
        const cx = dx - s.chx;
        const cz = dz - s.chz;
        const q = 1 - (cx * cx + cz * cz) / (s.chr * s.chr);
        if (q > 0) {
          ch = q;
          h += s.chr * 1.15 * Math.sqrt(q);
        }
      }
      if (h > best) {
        best = h;
        CAKE_HIT.site = s;
        CAKE_HIT.on = 1 - sstep(1.0, 1.35, u);
        CAKE_HIT.k = k;
        CAKE_HIT.wall = wall;
        CAKE_HIT.h = h;
        CAKE_HIT.u = u;
        CAKE_HIT.ang = ang;
        CAKE_HIT.cherry = ch;
      } else if (CAKE_HIT.site === null && u < CAKE_HIT.u) {
        CAKE_HIT.u = u;
      }
    }
  }
  return best;
}

/** Cake sites whose footprint touches the ABSOLUTE rectangle (pushed into out). */
export function cakesInRect(seed: number, minX: number, minZ: number, maxX: number, maxZ: number, out: CakeSite[]): CakeSite[] {
  const m = 2600;
  const i0 = Math.floor((minX - m) / CAKE_CELL);
  const i1 = Math.floor((maxX + m) / CAKE_CELL);
  const j0 = Math.floor((minZ - m) / CAKE_CELL);
  const j1 = Math.floor((maxZ + m) / CAKE_CELL);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const s = cakeSite(seed, i, j);
      if (!s) continue;
      const e = s.R * 1.4;
      if (s.ax + e < minX || s.ax - e > maxX || s.az + e < minZ || s.az - e > maxZ) continue;
      out.push(s);
    }
  }
  return out;
}

// ─────────────────────────────── the Gumball Globe ───────────────────────────────

export const GLOBE_CELL = 15000;
/** Globe dimensions (m): glass radius, stand base radius / height, the neck, the pad radius. */
export const GLOBE = { R: 100, baseR: 64, baseH: 26, neckR: 30, neckH: 34, padR: 300 } as const;

export interface GlobeSite {
  i: number;
  j: number;
  ax: number;
  az: number;
  yaw: number;
  key: string;
}

const globeMemo = new Map<number, GlobeSite | null>();
let globeSeed = NaN;

/** The Gumball Globe candidate of lattice cell (i, j) (never on / beside a cake mountain), or null. */
export function globeSite(seed: number, i: number, j: number): GlobeSite | null {
  if (seed !== globeSeed || globeMemo.size > 2048) {
    globeMemo.clear();
    globeSeed = seed;
  }
  const key = i * 92821 + j;
  const hit = globeMemo.get(key);
  if (hit !== undefined) return hit;
  let s: GlobeSite | null = null;
  if (hash2(seed, i, j, SALT_GLOBE) < 0.7) {
    const ax = (i + 0.3 + 0.4 * hash2(seed, i, j, SALT_GLOBE + 1)) * GLOBE_CELL;
    const az = (j + 0.3 + 0.4 * hash2(seed, i, j, SALT_GLOBE + 2)) * GLOBE_CELL;
    let clear = true;
    const ci = Math.floor(ax / CAKE_CELL);
    const cj = Math.floor(az / CAKE_CELL);
    for (let dj = -1; dj <= 1 && clear; dj++) {
      for (let di = -1; di <= 1 && clear; di++) {
        const c = cakeSite(seed, ci + di, cj + dj);
        if (!c) continue;
        const dx = ax - c.ax;
        const dz = az - c.az;
        const lim = c.R * 1.4 + GLOBE.padR * 1.6;
        if (dx * dx + dz * dz < lim * lim) clear = false;
      }
    }
    if (clear) s = { i, j, ax, az, yaw: hash2(seed, i, j, SALT_GLOBE + 3) * Math.PI * 2, key: `globe-${i}_${j}` };
  }
  globeMemo.set(key, s);
  return s;
}

/** The globe whose pad may touch an ABSOLUTE point (within `reach` m), or null. */
export function globeNear(seed: number, ax: number, az: number, reach: number = GLOBE.padR * 1.6): GlobeSite | null {
  const i = Math.floor(ax / GLOBE_CELL);
  const j = Math.floor(az / GLOBE_CELL);
  const s = globeSite(seed, i, j);
  if (!s) return null;
  const dx = ax - s.ax;
  const dz = az - s.az;
  return dx * dx + dz * dz < reach * reach ? s : null;
}

/** Pad level of a globe (m): the plain at its centre + 4. */
export function globePadLevel(n: Noise2, s: GlobeSite): number {
  return plainLevel(n, s.ax, s.az) + 4;
}

/** The globe pad blended into the ground h at an ABSOLUTE point (h unchanged off the pad). */
export function globeGround(seed: number, n: Noise2, ax: number, az: number, h: number): number {
  const s = globeNear(seed, ax, az);
  if (!s) return h;
  const d = Math.sqrt((ax - s.ax) * (ax - s.ax) + (az - s.az) * (az - s.az));
  const w = 1 - sstep(GLOBE.padR * 0.75, GLOBE.padR * 1.55, d);
  if (w <= 0) return h;
  const lvl = globePadLevel(n, s);
  return h + (lvl - h) * w;
}

/** Globes whose cell touches the ABSOLUTE rectangle. */
export function globesInRect(seed: number, minX: number, minZ: number, maxX: number, maxZ: number, out: GlobeSite[]): GlobeSite[] {
  const i0 = Math.floor(minX / GLOBE_CELL);
  const i1 = Math.floor(maxX / GLOBE_CELL);
  const j0 = Math.floor(minZ / GLOBE_CELL);
  const j1 = Math.floor(maxZ / GLOBE_CELL);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const s = globeSite(seed, i, j);
      if (s && s.ax >= minX && s.ax <= maxX && s.az >= minZ && s.az <= maxZ) out.push(s);
    }
  }
  return out;
}
