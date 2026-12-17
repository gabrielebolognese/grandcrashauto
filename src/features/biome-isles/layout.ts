import { hash2, noiseFor, sstep } from '../../terrain/gen/noise';

/**
 * B15 · Floating isles: the PURE layout (imports only terrain/gen/noise.ts: the def's height runs the spires in the
 * terrain workers; never import terrain/gen/field.ts here). ABSOLUTE coordinates, salts 15xxx.
 *
 *  - Isle candidates: one per `ISLE.cell` (700 m) lattice cell (chance 0.8), centre jittered so neighbours never
 *    overlap, top radius 30–300 m (bigger in the middle of a smooth "archipelago" noise), top altitude 200–1,500 m
 *    from a low-frequency field (neighbours step ≤ ~300 m) + a little per-isle jitter. Whether a candidate EXISTS
 *    also needs the biome weight (the live module checks `sampleBiome` there: past the Edge only).
 *  - Underside depth 0.8–1.4 × R, 3–6 anchor chains (the Chain Cathedral: 12), 1–3 waterfalls (none under R 45).
 *  - Spires (W06 style): rock needles rising out of the abyss, one candidate per `SPIRE.cell`, never under an isle.
 */

export const ISLE = {
  cell: 700,
  chance: 0.8,
  rMin: 30,
  rMax: 300,
  topMin: 200,
  topMax: 1500,
  /** Abyss floor (m). */
  floor: -800,
  /** Cloud sea top (m) and the kill line under it. */
  sea: -150,
  kill: -200,
  /** The Edge: the isles def's weight where the land drops into the abyss (an 800 m cliff). */
  edgeW: 0.8,
  edgeBand: 0.008,
  /** An isle exists where the biome weight at its rim is above this (past the Edge). */
  isleW: 0.86,
} as const;

export const SPIRE = { cell: 900, chance: 0.42, rMin: 45, rMax: 130, hMin: 300, hMax: 980 } as const;

export interface IsleRec {
  /** Cell key (i, j packed). */
  key: number;
  i: number;
  j: number;
  /** ABSOLUTE centre. */
  ax: number;
  az: number;
  /** Top surface level (m) at the centre, mean top radius (m), underside depth (m). */
  top: number;
  R: number;
  depth: number;
  yaw: number;
  /** Outline lobes: R(θ) = R · (1 + l1 sin(3θ + p1) + l2 sin(5θ + p2) + l3 sin(9θ + p3)). */
  l1: number;
  p1: number;
  l2: number;
  p2: number;
  l3: number;
  p3: number;
  /** Anchor chains and waterfalls. */
  chains: number;
  falls: number;
  /** 0 meadow isle · 1 the Chain Cathedral (12 chains) · 2 an inverted-pyramid isle · 3 a stone-arch isle. */
  kind: number;
  /** Per-isle seed for the mesh / scatter. */
  seed: number;
}

export function isleKey(i: number, j: number): number {
  return (i + 32768) * 65536 + (j + 32768);
}

const MEMO = new Map<number, IsleRec | null>();
let memoSeed = NaN;

/** The isle candidate of lattice cell (i, j) (no biome check), memoized. */
export function isleCand(seed: number, i: number, j: number): IsleRec | null {
  if (seed !== memoSeed) {
    MEMO.clear();
    memoSeed = seed;
  }
  const key = isleKey(i, j);
  const m = MEMO.get(key);
  if (m !== undefined) return m;
  if (MEMO.size > 6000) MEMO.clear();
  const rec = makeIsle(seed, i, j, key);
  MEMO.set(key, rec);
  return rec;
}

function makeIsle(seed: number, i: number, j: number, key: number): IsleRec | null {
  const C = ISLE.cell;
  if (hash2(seed, i, j, 15001) > ISLE.chance) return null;
  const n = noiseFor(seed);
  const cx = (i + 0.5) * C;
  const cz = (j + 0.5) * C;
  // archipelago field: big isles in its crests, small rocks in its troughs
  const arch = 0.5 + 0.5 * n.n(cx / 2600 + 15.3, cz / 2600 - 4.1);
  const rr = hash2(seed, i, j, 15002);
  let R = ISLE.rMin + (ISLE.rMax - ISLE.rMin) * Math.pow(rr, 1.6) * (0.35 + 0.85 * arch);
  if (R > ISLE.rMax) R = ISLE.rMax;
  // jitter: the rim (≤ 1.2 R with lobes) stays inside the cell with a 25 m margin
  const room = Math.max(0, C / 2 - R * 1.2 - 25);
  const ax = cx + (hash2(seed, i, j, 15003) * 2 - 1) * room;
  const az = cz + (hash2(seed, i, j, 15004) * 2 - 1) * room;
  const alt = 0.5 + 0.5 * n.fbm(ax / 3200 - 7.7, az / 3200 + 2.9, 2);
  let top = ISLE.topMin + 80 + (ISLE.topMax - ISLE.topMin - 160) * alt + (hash2(seed, i, j, 15005) - 0.5) * 160;
  top = Math.max(ISLE.topMin, Math.min(ISLE.topMax, top));
  const kr = hash2(seed, i, j, 15010);
  const kind = R > 150 && kr < 0.06 ? 1 : R > 80 && kr > 0.94 ? 2 : R > 90 && kr > 0.88 ? 3 : 0;
  const depth = R * (kind === 2 ? 1.9 : 0.8 + 0.6 * hash2(seed, i, j, 15006));
  const chains = kind === 1 ? 12 : 3 + Math.floor(hash2(seed, i, j, 15007) * 4);
  const falls = R < 45 ? 0 : 1 + Math.floor(hash2(seed, i, j, 15008) * (R > 150 ? 3 : 2));
  const h = (s: number) => hash2(seed, i, j, 15020 + s);
  return {
    key, i, j, ax, az, top, R, depth,
    yaw: h(0) * Math.PI * 2,
    l1: 0.05 + 0.08 * h(1), p1: h(2) * 6.283,
    l2: 0.03 + 0.05 * h(3), p2: h(4) * 6.283,
    l3: 0.015 + 0.03 * h(5), p3: h(6) * 6.283,
    chains, falls, kind,
    seed: Math.floor(h(7) * 0x7fffffff),
  };
}

/** Rim radius of an isle at local angle θ (isle frame, before yaw). */
export function rimR(I: IsleRec, th: number): number {
  const k = I.kind === 2 ? 0.35 : 1; // the inverted pyramid is nearly square-cut
  return I.R * (1 + k * (I.l1 * Math.sin(3 * th + I.p1) + I.l2 * Math.sin(5 * th + I.p2) + I.l3 * Math.sin(9 * th + I.p3)));
}

/** Calls fn for every isle CANDIDATE whose centre lies in the ABSOLUTE rect. */
export function forIslesInRect(seed: number, minX: number, minZ: number, maxX: number, maxZ: number, fn: (I: IsleRec) => void): void {
  const C = ISLE.cell;
  const i0 = Math.floor(minX / C);
  const i1 = Math.floor(maxX / C);
  const j0 = Math.floor(minZ / C);
  const j1 = Math.floor(maxZ / C);
  for (let i = i0; i <= i1; i++)
    for (let j = j0; j <= j1; j++) {
      const I = isleCand(seed, i, j);
      if (I && I.ax >= minX && I.ax <= maxX && I.az >= minZ && I.az <= maxZ) fn(I);
    }
}

// ─────────────────────────────── spires ───────────────────────────────

interface Spire {
  ax: number;
  az: number;
  r: number;
  h: number;
}
const SP_MEMO = new Map<number, Spire | null>();
let spSeed = NaN;

function spireCand(seed: number, i: number, j: number): Spire | null {
  if (seed !== spSeed) {
    SP_MEMO.clear();
    spSeed = seed;
  }
  const key = isleKey(i, j);
  const m = SP_MEMO.get(key);
  if (m !== undefined) return m;
  if (SP_MEMO.size > 8000) SP_MEMO.clear();
  let s: Spire | null = null;
  if (hash2(seed, i, j, 15101) < SPIRE.chance) {
    const C = SPIRE.cell;
    const ax = (i + 0.2 + 0.6 * hash2(seed, i, j, 15102)) * C;
    const az = (j + 0.2 + 0.6 * hash2(seed, i, j, 15103)) * C;
    const r = SPIRE.rMin + (SPIRE.rMax - SPIRE.rMin) * hash2(seed, i, j, 15104);
    const h = SPIRE.hMin + (SPIRE.hMax - SPIRE.hMin) * Math.pow(hash2(seed, i, j, 15105), 1.3);
    // never under an isle (its underside reaches down to top − 1.9 R)
    let clear = true;
    const IC = ISLE.cell;
    const ci = Math.floor(ax / IC);
    const cj = Math.floor(az / IC);
    for (let a = ci - 1; a <= ci + 1 && clear; a++)
      for (let b = cj - 1; b <= cj + 1; b++) {
        const I = isleCand(seed, a, b);
        if (!I) continue;
        const d = Math.sqrt((I.ax - ax) * (I.ax - ax) + (I.az - az) * (I.az - az));
        if (d < I.R * 1.3 + r + 80 && ISLE.floor + h > I.top - I.depth - 120) {
          clear = false;
          break;
        }
      }
    if (clear) s = { ax, az, r, h };
  }
  SP_MEMO.set(key, s);
  return s;
}

/** Spire height above the abyss floor at an ABSOLUTE point (0 = none). Pure, cheap (≤ 4 candidates). */
export function spireAt(seed: number, ax: number, az: number): number {
  const C = SPIRE.cell;
  const i0 = Math.floor(ax / C - 0.5);
  const j0 = Math.floor(az / C - 0.5);
  const n = noiseFor(seed);
  let best = 0;
  for (let i = i0; i <= i0 + 1; i++)
    for (let j = j0; j <= j0 + 1; j++) {
      const s = spireCand(seed, i, j);
      if (!s) continue;
      const dx = ax - s.ax;
      const dz = az - s.az;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > s.r * 1.6) continue;
      // fluted needle: ridges around it, a wide skirt at the foot
      const ang = Math.atan2(dz, dx);
      const rr = s.r * (1 + 0.16 * Math.sin(ang * 7 + s.h) + 0.1 * n.n(ax / 30, az / 30));
      const q = d / rr;
      if (q >= 1.6) continue;
      const core = q < 1 ? Math.pow(1 - q, 0.55) : 0;
      const skirt = (1 - sstep(0.6, 1.6, q)) * 0.18;
      const v = s.h * Math.max(core, skirt);
      if (v > best) best = v;
    }
  return best;
}
