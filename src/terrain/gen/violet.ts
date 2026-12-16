import { hash2, sstep, type Noise2 } from './noise';

/**
 * B14 · Violet forest: PURE fields shared by the def (height, shade, scatter masks; workers + main thread) and the live
 * module (src/features/biome-violet: places, `grove go`, pod chains). No imports but noise: the def imports this file
 * while the biome registry initialises. ABSOLUTE coordinates, deterministic from the seed.
 *  - Lavender stone pillars: one Worley cone per 1.4 km cell (90 % of the cells ≈ 1 per 2.2 km²), 30–90 m tall, steep.
 *  - Lantern groves: one per 2.6 km cell (80 %), 170–280 m across, where the lantern trees stand dense (the
 *    "Lantern Grove" place, `grove go`, the pod chains' showcase).
 * Salts 4910–4929 (W04/W05 range, unused there).
 */

/** The B14 palette (sRGB). */
export const VIOLET = {
  leaf: 0x8a4fd8,
  deep: 0x5a2a9a,
  orchid: 0xc77ae8,
  grass: 0xb8a0e0,
  paleLilac: 0xd8c8f0,
  trunk: 0x3a2a5a,
  trunkSilver: 0xa89cc0,
  glowPink: 0xff7ad8,
  glowCyan: 0x7ae8ff,
  glowGold: 0xffd47a,
  stone: 0xa896c4,
  stoneDark: 0x857399,
  petals: 0xf0a8dc,
  floor: 0x6a4f9a,
  moss: 0x7a5ab0,
  fire: 0xff5ad8,
  road: 0x2e2a3a,
  roadLine: 0xc8a8f0,
  sand: 0xe8dcf0,
} as const;

/**
 * Glow codes of the shared `glow` material (ModelPart.glowCode, material.ts): 0 = the vertex colour (legacy), 1 = leaf
 * glow (pink or cyan by the instance tint's hue: bluish tints glow cyan), 2 cyan, 3 gold, 4 gold POD, 5 pink POD (pods
 * vanish when the instance is "spent": a negative tint), 6 pink. Codes ≥ 1 breathe in slow waves across the forest.
 */
export const GLOW = { vertex: 0, leaf: 1, cyan: 2, gold: 3, podGold: 4, podPink: 5, pink: 6 } as const;

// ─────────────────────────────── lavender stone pillars ───────────────────────────────

export const PILLAR_CELL = 1400;
/** Stone weight (0..1) of the last `pillarAt` call (the shade reads it right after; workers are single-threaded). */
export const PILLAR = { stone: 0, top: 0 };

/** Extra height (m) of the lavender stone pillar at an ABSOLUTE point (0 away from it); sets PILLAR.stone / .top. */
export function pillarAt(ax: number, az: number, seed: number, n: Noise2): number {
  PILLAR.stone = 0;
  PILLAR.top = 0;
  const ci = Math.floor(ax / PILLAR_CELL);
  const cj = Math.floor(az / PILLAR_CELL);
  if (hash2(seed, ci, cj, 4910) > 0.9) return 0;
  // jitter keeps the pillar ≥ 168 m inside its cell (its reach is < 60 m): one cell lookup is exact
  const px = (ci + 0.12 + 0.76 * hash2(seed, ci, cj, 4911)) * PILLAR_CELL;
  const pz = (cj + 0.12 + 0.76 * hash2(seed, ci, cj, 4912)) * PILLAR_CELL;
  const dx = ax - px;
  const dz = az - pz;
  const d2 = dx * dx + dz * dz;
  if (d2 > 3600) return 0;
  const H = 30 + 60 * hash2(seed, ci, cj, 4913);
  const rt = 9 + 12 * hash2(seed, ci, cj, 4914);
  // organic outline: the distance wobbles ±18 % (fluted columns)
  const d = Math.sqrt(d2) * (1 + 0.18 * n.n(ax / 9 + 3.7, az / 9 - 1.3));
  const side = 1 - sstep(rt, rt + 7, d);
  const talus = 1 - sstep(rt, rt + 26, d);
  const cap = d < rt ? 1 - (d / rt) * (d / rt) : 0;
  PILLAR.stone = Math.max(side, talus * 0.55);
  PILLAR.top = cap;
  return H * side * (0.92 + 0.08 * cap) + 5 * talus * talus + 3 * cap;
}

// ─────────────────────────────── lantern groves ───────────────────────────────

export const GROVE_CELL = 2600;
export interface GroveSite {
  /** Cell id "i_j" (place ids, commands). */
  key: string;
  /** Centre (ABSOLUTE) and radius (m). */
  x: number;
  z: number;
  r: number;
}

/** The grove of a cell (null when the cell has none). Allocates: commands / places only (masks use groveAt). */
export function groveSite(ci: number, cj: number, seed: number): GroveSite | null {
  if (hash2(seed, ci, cj, 4920) > 0.8) return null;
  return {
    key: `${ci}_${cj}`,
    x: (ci + 0.18 + 0.64 * hash2(seed, ci, cj, 4921)) * GROVE_CELL,
    z: (cj + 0.18 + 0.64 * hash2(seed, ci, cj, 4922)) * GROVE_CELL,
    r: 170 + 110 * hash2(seed, ci, cj, 4923),
  };
}

/** 0..1 lantern-grove weight at an ABSOLUTE point (1 in the heart, 0 beyond its edge). Allocation-free. */
export function groveAt(ax: number, az: number, seed: number): number {
  const ci = Math.floor(ax / GROVE_CELL);
  const cj = Math.floor(az / GROVE_CELL);
  if (hash2(seed, ci, cj, 4920) > 0.8) return 0;
  const x = (ci + 0.18 + 0.64 * hash2(seed, ci, cj, 4921)) * GROVE_CELL;
  const z = (cj + 0.18 + 0.64 * hash2(seed, ci, cj, 4922)) * GROVE_CELL;
  const r = 170 + 110 * hash2(seed, ci, cj, 4923);
  const dx = ax - x;
  const dz = az - z;
  const d2 = dx * dx + dz * dz;
  if (d2 >= r * r) return 0;
  return 1 - sstep(0.55 * r, r, Math.sqrt(d2));
}

/** Groves whose centre lies within `radius` m of an ABSOLUTE point, nearest first (commands, places). */
export function grovesNear(ax: number, az: number, radius: number, seed: number): (GroveSite & { d: number })[] {
  const out: (GroveSite & { d: number })[] = [];
  const c0 = Math.floor((ax - radius) / GROVE_CELL);
  const c1 = Math.floor((ax + radius) / GROVE_CELL);
  const r0 = Math.floor((az - radius) / GROVE_CELL);
  const r1 = Math.floor((az + radius) / GROVE_CELL);
  for (let j = r0; j <= r1; j++) {
    for (let i = c0; i <= c1; i++) {
      const s = groveSite(i, j, seed);
      if (!s) continue;
      const d = Math.sqrt((s.x - ax) * (s.x - ax) + (s.z - az) * (s.z - az));
      if (d <= radius) out.push({ ...s, d });
    }
  }
  return out.sort((a, b) => a.d - b.d);
}

// ─────────────────────────────── canopy fields (scatter masks + shade) ───────────────────────────────

/** 0..1 canopy: dense violet woods with meadow clearings (fbm at 650 m), thinning on the high ground. */
export function violetCanopy(n: Noise2, ax: number, az: number, h: number): number {
  const f = n.fbm(ax / 650 + 17.3, az / 650 - 41.9, 3);
  return sstep(-0.34, -0.04, f) * sstep(520, 430, h);
}

/** 0..1 weeping veil-tree share: along the rivers, on the lake shores, on valley floors, in a few drifts. */
export function violetVeil(n: Noise2, ax: number, az: number, river: number, valley: number, lakeR: number): number {
  const riv = sstep(260, 70, river);
  const shore = lakeR < 9 ? sstep(2.2, 1.15, lakeR) * sstep(0.95, 1.05, lakeR) : 0;
  const floor = 1 - sstep(0.08, 0.4, valley);
  const drift = sstep(0.3, 0.6, n.n(ax / 480 - 6.1, az / 480 + 2.9));
  return Math.min(1, Math.max(riv, shore, floor * 0.55, drift * 0.6));
}

/** 0..1 fallen-petal drifts on the forest floor and the road shoulders (shade only). */
export function violetPetals(n: Noise2, ax: number, az: number): number {
  return sstep(0.25, 0.6, n.n(ax / 38 + 9.3, az / 38 - 4.4)) * sstep(-0.2, 0.4, n.n(ax / 210 - 1.7, az / 210 + 6.6));
}
