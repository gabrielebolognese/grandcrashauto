/**
 * B22 · Voxel lands: the 4 m block grid (PURE, worker-safe, no imports: height.ts, the def, the tile mesher and the
 * live module (src/features/biome-voxel) all share it).
 *
 * Columns are 4 m squares whose walls sit at ABSOLUTE x = 4k − 1 and z = 4k − 1 (column k spans [4k − 1, 4k + 3),
 * centre 4k + 1). The 2 m height lattice (L0 tiles, collider chunks) puts two samples in every column (4k, 4k + 2):
 * both take the column's height, so the heightfield's 63° ramp lies across [4k + 2, 4k + 4] and the rendered wall
 * (x = 4k + 3) stands in the MIDDLE of that ramp (≤ 1 m between what you see and what you hit).
 * Block tops sit at 4n + 0.5 (STEP 4, BASE 0.5): sea level 0 and every voxel lake level (4 m multiples, gen/height.ts
 * hook) lie 0.5 m under the next block top.
 */

export const VOX_COL = 4;
export const VOX_STEP = 4;
export const VOX_BASE = 0.5;

/** The quantised block-top height of a smooth height h. */
export function voxQuant(h: number): number {
  return VOX_STEP * Math.round((h - VOX_BASE) / VOX_STEP) + VOX_BASE;
}

/** Column index of an ABSOLUTE coordinate (walls at 4k − 1). */
export function voxCol(a: number): number {
  return Math.floor((a + 1) / VOX_COL);
}

/** Centre of the column containing an ABSOLUTE coordinate. */
export function voxCentre(a: number): number {
  return VOX_COL * Math.floor((a + 1) / VOX_COL) + 1;
}

/** Weight of biome `ix` in a mix (a/b/c slots, t/u = the b/c weights). */
export function voxWeight(ix: number, a: number, b: number, c: number, t: number, u: number): number {
  let w = 0;
  if (a === ix) w += 1 - t - u;
  if (b === ix && t > 0) w += t;
  if (c === ix && u > 0) w += u;
  return w;
}

/** How much of the quantised height a border point takes (spec: sstep(0.4, 0.8, w_B22)). */
export function voxBlend(w: number): number {
  if (w <= 0.4) return 0;
  if (w >= 0.8) return 1;
  const t = (w - 0.4) / 0.4;
  return t * t * (3 - 2 * t);
}

/**
 * Terraces: every `step` m of height becomes a flat ledge (the lower 1 − 0.3·k of the step) and a steep riser.
 * k = 1 → 70 % ledge, 30 % riser (the spec's `terraces(h, 12, 1.0)`).
 */
export function terraces(h: number, step: number, k: number): number {
  const t = h / step;
  const i = Math.floor(t);
  const f = t - i;
  const a = 1 - 0.3 * k;
  let r = f <= a ? 0 : (f - a) / (1 - a);
  r = r * r * (3 - 2 * r);
  return step * (i + f + (r - f) * k);
}

/** A deterministic 0..1 per column (colour jitter, scatter snapping). */
export function voxHash(seed: number, ci: number, cj: number, salt: number): number {
  let h = Math.imul(ci | 0, 0x27d4eb2d) ^ Math.imul(cj | 0, 0x165667b1) ^ Math.imul((seed + salt) | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// ─────────────────────────────── Stair Mountains (def height) ───────────────────────────────

/**
 * Stair Mountains: perfect square step pyramids, one per 14 km cell (45 %), centred on a column centre, 30 tiers of
 * 20 m on 24 m treads (R 720 m), top 700 m ABSOLUTE. The def's height takes max(land, tier).
 */
export const STAIR = { cell: 14000, chance: 0.45, tiers: 30, tierH: 20, tread: 24, base: 100 } as const;
export interface StairSite {
  i: number;
  j: number;
  /** ABSOLUTE centre (a column centre). */
  x: number;
  z: number;
}
const stairMemo = new Map<number, StairSite | null>();
let stairSeed = NaN;
export function stairSite(seed: number, i: number, j: number): StairSite | null {
  if (seed !== stairSeed || stairMemo.size > 4096) {
    stairMemo.clear();
    stairSeed = seed;
  }
  const key = i * 92821 + j;
  const hit = stairMemo.get(key);
  if (hit !== undefined) return hit;
  let res: StairSite | null = null;
  if (voxHash(seed, i, j, 7401) < STAIR.chance) {
    const x = voxCentre((i + 0.25 + 0.5 * voxHash(seed, i, j, 7402)) * STAIR.cell);
    const z = voxCentre((j + 0.25 + 0.5 * voxHash(seed, i, j, 7403)) * STAIR.cell);
    res = { i, j, x, z };
  }
  stairMemo.set(key, res);
  return res;
}
/** Tier height of a Stair Mountain at an ABSOLUTE point (−1e9 when none covers it). */
export function stairHeight(seed: number, ax: number, az: number): number {
  const s = stairSite(seed, Math.floor(ax / STAIR.cell), Math.floor(az / STAIR.cell));
  if (!s) return -1e9;
  const d = Math.max(Math.abs(ax - s.x), Math.abs(az - s.z));
  const R = STAIR.tiers * STAIR.tread;
  if (d >= R) return -1e9;
  const t = Math.floor(d / STAIR.tread);
  return STAIR.base + STAIR.tierH * (STAIR.tiers - t);
}
/** Stair Mountains whose footprint touches an ABSOLUTE rect. */
export function stairsInRect(seed: number, minX: number, minZ: number, maxX: number, maxZ: number, out: StairSite[]): StairSite[] {
  const R = STAIR.tiers * STAIR.tread;
  const i0 = Math.floor((minX - R) / STAIR.cell);
  const i1 = Math.floor((maxX + R) / STAIR.cell);
  const j0 = Math.floor((minZ - R) / STAIR.cell);
  const j1 = Math.floor((maxZ + R) / STAIR.cell);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const s = stairSite(seed, i, j);
      if (s && s.x + R > minX && s.x - R < maxX && s.z + R > minZ && s.z - R < maxZ) out.push(s);
    }
  }
  return out;
}

// ─────────────────────────────── Pixel Towers (live module, scatter keeps clear) ───────────────────────────────

/**
 * Pixel Towers: cube castles 80–220 m (4 m cubes), one per 3.6 km cell (55 %), never on a Stair Mountain. The tallest
 * kind (≥ 200 m, 1 in 7) is "the Pixel Tower". The live module (src/features/biome-voxel/towers.ts) builds them;
 * scatter masks keep their footprint clear. `w` = footprint half-width in cubes, `h` = height in cubes.
 */
export const PTOWER = { cell: 3600, chance: 0.55, clear: 60 } as const;
export interface TowerSite {
  i: number;
  j: number;
  key: string;
  /** ABSOLUTE centre (a column wall corner, so cubes sit on the column grid). */
  x: number;
  z: number;
  /** Height in 4 m cubes (20–55). */
  h: number;
  /** Footprint half-width in cubes (3–6). */
  w: number;
  /** Layout seed. */
  s: number;
  big: boolean;
}
const towerMemo = new Map<number, TowerSite | null>();
let towerSeed = NaN;
export function towerSite(seed: number, i: number, j: number): TowerSite | null {
  if (seed !== towerSeed || towerMemo.size > 4096) {
    towerMemo.clear();
    towerSeed = seed;
  }
  const key = i * 92821 + j;
  const hit = towerMemo.get(key);
  if (hit !== undefined) return hit;
  let res: TowerSite | null = null;
  if (voxHash(seed, i, j, 7501) < PTOWER.chance) {
    const x = VOX_COL * Math.round(((i + 0.2 + 0.6 * voxHash(seed, i, j, 7502)) * PTOWER.cell) / VOX_COL) - 1;
    const z = VOX_COL * Math.round(((j + 0.2 + 0.6 * voxHash(seed, i, j, 7503)) * PTOWER.cell) / VOX_COL) - 1;
    if (stairHeight(seed, x, z) < -1e8 && stairHeight(seed, x + 80, z + 80) < -1e8 && stairHeight(seed, x - 80, z - 80) < -1e8) {
      const big = voxHash(seed, i, j, 7504) < 1 / 7;
      const h = big ? 52 + Math.floor(voxHash(seed, i, j, 7505) * 4) : 20 + Math.floor(voxHash(seed, i, j, 7505) * 26);
      const w = big ? 6 : 3 + Math.floor(voxHash(seed, i, j, 7506) * 3);
      res = { i, j, key: `${i}_${j}`, x, z, h, w, s: Math.floor(voxHash(seed, i, j, 7507) * 1e9), big };
    }
  }
  towerMemo.set(key, res);
  return res;
}
export function towersInRect(seed: number, minX: number, minZ: number, maxX: number, maxZ: number, out: TowerSite[]): TowerSite[] {
  const i0 = Math.floor(minX / PTOWER.cell) - 1;
  const i1 = Math.floor(maxX / PTOWER.cell) + 1;
  const j0 = Math.floor(minZ / PTOWER.cell) - 1;
  const j1 = Math.floor(maxZ / PTOWER.cell) + 1;
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const t = towerSite(seed, i, j);
      if (t && t.x > minX && t.x < maxX && t.z > minZ && t.z < maxZ) out.push(t);
    }
  }
  return out;
}
/** A Pixel Tower footprint (+ `PTOWER.clear` m) covers the ABSOLUTE point (scatter masks). */
export function nearTower(seed: number, ax: number, az: number): boolean {
  const t = towerSite(seed, Math.floor(ax / PTOWER.cell), Math.floor(az / PTOWER.cell));
  if (!t) return false;
  const r = t.w * VOX_COL + PTOWER.clear;
  return Math.abs(ax - t.x) < r && Math.abs(az - t.z) < r;
}
