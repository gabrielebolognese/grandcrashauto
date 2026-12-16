import { hash2 } from '../gen/noise';

/**
 * B16 · The titans' PURE hash lattice (no imports but noise: the biome def's height / shade import it while the biome
 * registry is still initialising, so it must never pull in the W02 field — gen.ts adds the biome test on the main
 * thread). One candidate per 3.5 km cell (chance 0.7, jitter 0.64): position, height, trunk radius, yaw, seed, root
 * ridges. `titanGround` = the root ridges + the mound at the foot of every candidate (the def scales them by its own
 * biome weight, so candidates outside the titan forest fade out with the border blend). ABSOLUTE metres.
 */

export const TITAN = {
  /** Lattice cell (m): one candidate per cell. */
  cell: 3500,
  chance: 0.7,
  salt: 4600,
  hMin: 2000,
  hMax: 4000,
  /** Trunk base radius = rK × H. */
  rK: 0.045,
  /** Share of titans carrying a canopy city. */
  cityChance: 0.5,
  /** Share of titans that are an Eldest (4.5 km, three cities). */
  eldestChance: 1 / 90,
  eldestH: 4500,
  /** Never this close to the world centre (forced worlds keep the start city clear). */
  minR: 20000,
  /** Root ridges reach (× H/3000). */
  ridgeReach: 1500,
} as const;

/** A lattice candidate (before the biome test). */
export interface TitanCand {
  /** 'titan-i_j'. */
  key: string;
  i: number;
  j: number;
  /** Trunk axis (ABSOLUTE). */
  ax: number;
  az: number;
  H: number;
  /** Trunk base radius (m). */
  R0: number;
  /** Seeded facing (rad). */
  yaw: number;
  seed: number;
  /** Rolled an Eldest (4.5 km; the biome test also wants the forest's heart). */
  eldestRoll: boolean;
  /** Rolled a canopy city. */
  cityRoll: boolean;
  /** Ragged-edge dither (0..1): kept where it is below the forest's density at the site. */
  edge: number;
  /** Root ridges: count, height (m) at the trunk, reach (m), width at the trunk (m). */
  ridges: number;
  ridgeA: number;
  ridgeD: number;
  ridgeW: number;
}

const memo = new Map<number, TitanCand | null>();
let memoSeed = NaN;
const cellKey = (i: number, j: number) => (i + 400000) * 1000000 + (j + 400000);

/** The candidate of lattice cell (i, j), or null (memoized; pure hashes only). */
export function titanCandidate(i: number, j: number, seed: number): TitanCand | null {
  if (seed !== memoSeed || memo.size > 60000) {
    memo.clear();
    memoSeed = seed;
  }
  const mk = cellKey(i, j);
  const got = memo.get(mk);
  if (got !== undefined) return got;
  let out: TitanCand | null = null;
  const T = TITAN;
  const S = T.salt;
  if (hash2(seed, i, j, S) < T.chance) {
    const ax = (i + 0.18 + 0.64 * hash2(seed, i, j, S + 1)) * T.cell;
    const az = (j + 0.18 + 0.64 * hash2(seed, i, j, S + 2)) * T.cell;
    if (ax * ax + az * az > T.minR * T.minR) {
      const eldestRoll = hash2(seed, i, j, S + 5) < T.eldestChance;
      const H = eldestRoll ? T.eldestH : T.hMin + (T.hMax - T.hMin) * Math.pow(hash2(seed, i, j, S + 6), 0.85);
      const k = H / 3000;
      out = {
        key: `titan-${i}_${j}`, i, j, ax, az, H, R0: T.rK * H,
        yaw: hash2(seed, i, j, S + 7) * Math.PI * 2,
        seed: Math.floor(hash2(seed, i, j, S + 4) * 2147483647),
        eldestRoll,
        cityRoll: eldestRoll || hash2(seed, i, j, S + 8) < T.cityChance,
        edge: hash2(seed, i, j, S + 3),
        ridges: 6 + Math.floor(hash2(seed, i, j, S + 9) * 4),
        ridgeA: (38 + 50 * hash2(seed, i, j, S + 10)) * k,
        ridgeD: T.ridgeReach * k * (0.75 + 0.4 * hash2(seed, i, j, S + 11)),
        ridgeW: 26 * k,
      };
    }
  }
  memo.set(mk, out);
  return out;
}

const SYL_A = ['Ael', 'Bra', 'Cor', 'Dun', 'Eru', 'Fal', 'Gwy', 'Hol', 'Ith', 'Kel', 'Lor', 'Myr', 'Nor', 'Ol', 'Ryn', 'Syl', 'Tor', 'Ul', 'Var', 'Wyn'];
const SYL_B = ['dra', 'wen', 'oth', 'ia', 'anor', 'ith', 'ara', 'eld', 'orn', 'ys', 'avel', 'una', 'ion', 'eth', 'ad', 'iel'];

/** A made-up name of a titan from its seed ("Aeldra", "Myroth"). */
export function titanName(seed: number): string {
  return SYL_A[Math.floor(hash2(seed, 3, 7, 4631) * SYL_A.length)] + SYL_B[Math.floor(hash2(seed, 5, 11, 4632) * SYL_B.length)];
}

/** Trunk radius (m) at height y above the base: flared foot, slow taper. */
export function trunkRadius(R0: number, H: number, y: number): number {
  const u = Math.max(0, y) / H;
  return R0 * (0.6 * (1 - 0.62 * u) + 0.4 * Math.exp(-u / 0.04));
}

/** The trunk stops (rounded into the crown) at this share of H. */
export const TRUNK_TOP = 0.94;

/** Azimuth (rad) of root k of n around a titan (ridges in the ground and the 3D buttress roots share it). */
export function rootAzimuth(c: { yaw: number; seed: number }, k: number, n: number): number {
  return c.yaw + (k / n) * Math.PI * 2 + 0.35 * Math.sin(c.seed * 0.001 + k * 2.3);
}

// titanGround's 3×3 neighbourhood cache (consecutive samples of a tile share it)
const NB: TitanCand[] = [];
let nbN = 0;
let nbI = NaN;
let nbJ = NaN;
let nbSeed = NaN;

/**
 * Extra ground height (m) from the titans around an ABSOLUTE point: root ridges radiating from each trunk and a
 * mound at its foot (max-combined, no spikes where two titans meet). Pure; ~0.2 µs away from titans.
 */
export function titanGround(ax: number, az: number, seed: number): number {
  const C = TITAN.cell;
  const ci = Math.floor(ax / C), cj = Math.floor(az / C);
  if (ci !== nbI || cj !== nbJ || seed !== nbSeed) {
    nbN = 0;
    for (let i = ci - 1; i <= ci + 1; i++)
      for (let j = cj - 1; j <= cj + 1; j++) {
        const s = titanCandidate(i, j, seed);
        if (s) NB[nbN++] = s;
      }
    nbI = ci;
    nbJ = cj;
    nbSeed = seed;
  }
  let best = 0;
  for (let ni = 0; ni < nbN; ni++) {
    const s = NB[ni];
    const dx = ax - s.ax, dz = az - s.az;
    const d2 = dx * dx + dz * dz;
    const D = s.ridgeD;
    if (d2 > D * D) continue;
    const d = Math.sqrt(d2);
    // mound at the foot (the trunk sits on it), then ridges thinning with distance
    const q = 1 - d / D;
    let h = s.ridgeA * 0.55 * Math.exp(-(d * d) / (s.R0 * s.R0 * 5.5));
    const fall = Math.pow(q, 1.35);
    const ang = Math.atan2(dx, dz);
    const n = s.ridges;
    const wid = s.ridgeW + 0.05 * d;
    for (let k = 0; k < n; k++) {
      let da = ang - rootAzimuth(s, k, n);
      da -= Math.round(da / (Math.PI * 2)) * Math.PI * 2;
      if (Math.abs(da) > 1.2) continue;
      const p = d * Math.sin(da);
      const r = s.ridgeA * fall * Math.exp(-(p * p) / (wid * wid)) * (0.75 + 0.25 * Math.cos(k * 1.7 + s.seed * 0.0001));
      if (r > h) h = r;
    }
    if (h > best) best = h;
  }
  return best;
}
