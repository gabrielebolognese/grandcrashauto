import { hash2 } from '../gen/noise';

/**
 * B25 · Storm realm kit (PURE, dependency-free but the noise hash: the def file imports it in the terrain workers,
 * the live module src/features/biome-storm on the main thread). Palette + the deterministic lattices of the realm's
 * big things in ABSOLUTE metres: the Glass Bowl (a 400 m pre-fused crater, part of the def's height), the lightning
 * trees (1 per 10 km cell), the tesla lines (4–10 towers 1 km apart) and the floating anvils (1,600 m cells). The
 * lattices know nothing about biomes: the live module accepts a site where the realm is (W02 weight), the def only
 * shapes the ground where it is evaluated (the storm biome itself).
 *
 * Salts 6500–6599 (B25).
 */

export const STORM = {
  plain: 0x0e0e14,
  wet: 0x1a1c24,
  basalt: 0x24242c,
  fulgurite: 0x6ab0ff,
  charred: 0x2a1e1a,
  glassDeep: 0x3a7aff,
  glassEdge: 0x9fd0ff,
  anvil: 0x3a3e4a,
  cloud: 0x1a2030,
  bolt: 0xe8f0ff,
  violet: 0xb08aff,
  tesla: 0x6af0ff,
  road: 0x121318,
  iron: 0x4a4440,
  rust: 0x5a3a2a,
} as const;

/** Lattice sizes (m) and odds. */
export const STORM_LAT = {
  bowlCell: 14000,
  bowlChance: 0.6,
  bowlR: 200,
  bowlDepth: 30,
  treeCell: 10000,
  treeChance: 0.9,
  teslaCell: 8000,
  teslaChance: 0.75,
  teslaSpacing: 1000,
  anvilCell: 1600,
  anvilChance: 0.55,
} as const;

const SALT_BOWL = 6501;
const SALT_TREE = 6511;
const SALT_TESLA = 6521;
const SALT_ANVIL = 6531;

// ─────────────────────────────── the Glass Bowl ───────────────────────────────

export interface BowlSite {
  i: number;
  j: number;
  ax: number;
  az: number;
  r: number;
  depth: number;
}

/** The Glass Bowl of lattice cell (i, j), or null (written to `out`). */
export function bowlCell(i: number, j: number, seed: number, out: BowlSite): BowlSite | null {
  if (hash2(seed, i, j, SALT_BOWL) >= STORM_LAT.bowlChance) return null;
  const C = STORM_LAT.bowlCell;
  out.i = i;
  out.j = j;
  out.ax = (i + 0.2 + 0.6 * hash2(seed, i, j, SALT_BOWL + 1)) * C;
  out.az = (j + 0.2 + 0.6 * hash2(seed, i, j, SALT_BOWL + 2)) * C;
  out.r = STORM_LAT.bowlR * (0.9 + 0.25 * hash2(seed, i, j, SALT_BOWL + 3));
  out.depth = STORM_LAT.bowlDepth * (0.85 + 0.3 * hash2(seed, i, j, SALT_BOWL + 4));
  return out;
}

const BS: BowlSite = { i: 0, j: 0, ax: 0, az: 0, r: 0, depth: 0 };
/** The bowl whose cell holds (ax, az) (bowls sit ≥ 0.2 cell from the cell edges: one cell is enough). */
export function bowlAt(ax: number, az: number, seed: number): BowlSite | null {
  const C = STORM_LAT.bowlCell;
  return bowlCell(Math.floor(ax / C), Math.floor(az / C), seed, BS);
}

/**
 * Normalised distance u = d / r to the Glass Bowl of the point's cell (9 = none near). The def's height and shade read
 * it (≤ 1 = in the bowl, glass up to ~1.12).
 */
export function bowlU(ax: number, az: number, seed: number): number {
  const b = bowlAt(ax, az, seed);
  if (!b) return 9;
  const dx = ax - b.ax;
  const dz = az - b.az;
  const d2 = dx * dx + dz * dz;
  if (d2 > 4 * b.r * b.r) return 9;
  return Math.sqrt(d2) / b.r;
}

/** Height change of the Glass Bowl at a point (bowl + thrown-out rim; 0 outside its reach). */
export function bowlDelta(ax: number, az: number, seed: number): number {
  const u = bowlU(ax, az, seed);
  if (u >= 2) return 0;
  const b = BS;
  let d = 0;
  if (u < 1) d -= b.depth * (1 - u * u);
  const e = (u - 1) / 0.28;
  d += b.depth * 0.22 * Math.exp(-e * e);
  return d;
}

// ─────────────────────────────── lightning trees ───────────────────────────────

export interface TreeSite {
  i: number;
  j: number;
  ax: number;
  az: number;
  /** Height (m). */
  H: number;
  yaw: number;
  seed: number;
}

/** The lightning tree of cell (i, j) or null (written to `out`). */
export function treeCell(i: number, j: number, seed: number, out: TreeSite): TreeSite | null {
  if (hash2(seed, i, j, SALT_TREE) >= STORM_LAT.treeChance) return null;
  const C = STORM_LAT.treeCell;
  out.i = i;
  out.j = j;
  out.ax = (i + 0.25 + 0.5 * hash2(seed, i, j, SALT_TREE + 1)) * C;
  out.az = (j + 0.25 + 0.5 * hash2(seed, i, j, SALT_TREE + 2)) * C;
  out.H = 1100 + 200 * hash2(seed, i, j, SALT_TREE + 3);
  out.yaw = hash2(seed, i, j, SALT_TREE + 4) * Math.PI * 2;
  out.seed = Math.floor(hash2(seed, i, j, SALT_TREE + 5) * 1e6);
  return out;
}

const TS: TreeSite = { i: 0, j: 0, ax: 0, az: 0, H: 0, yaw: 0, seed: 0 };
/**
 * Distance (m) from a point to the lightning tree of its cell (trees sit ≥ 2.5 km inside their cell: one cell), or
 * 1e9. The def draws the scorched ground and the glass Lichtenberg streaks around it. `TREE_HIT` gets the site.
 */
export function treeDist(ax: number, az: number, seed: number): number {
  const C = STORM_LAT.treeCell;
  const t = treeCell(Math.floor(ax / C), Math.floor(az / C), seed, TS);
  if (!t) return 1e9;
  const dx = ax - t.ax;
  const dz = az - t.az;
  return Math.sqrt(dx * dx + dz * dz);
}
export const TREE_HIT = TS;

// ─────────────────────────────── tesla lines ───────────────────────────────

export interface TeslaLine {
  i: number;
  j: number;
  /** First tower (ABSOLUTE) and the line direction (unit XZ). */
  ax: number;
  az: number;
  dx: number;
  dz: number;
  count: number;
  /** Per tower: offset along the line (m), height (m). */
  along: number[];
  heights: number[];
  seed: number;
}

/** The tesla line of cell (i, j) or null (fresh object: the live module caches it). */
export function teslaCell(i: number, j: number, seed: number): TeslaLine | null {
  if (hash2(seed, i, j, SALT_TESLA) >= STORM_LAT.teslaChance) return null;
  const C = STORM_LAT.teslaCell;
  const count = 4 + Math.floor(hash2(seed, i, j, SALT_TESLA + 1) * 7);
  const yaw = hash2(seed, i, j, SALT_TESLA + 2) * Math.PI * 2;
  const dx = Math.sin(yaw);
  const dz = Math.cos(yaw);
  const len = (count - 1) * STORM_LAT.teslaSpacing;
  // the line's midpoint wanders inside the cell; the line may cross into the next cell (it is drawn whole)
  const mx = (i + 0.3 + 0.4 * hash2(seed, i, j, SALT_TESLA + 3)) * C;
  const mz = (j + 0.3 + 0.4 * hash2(seed, i, j, SALT_TESLA + 4)) * C;
  const along: number[] = [];
  const heights: number[] = [];
  for (let k = 0; k < count; k++) {
    along.push(k * STORM_LAT.teslaSpacing + (hash2(seed, i * 31 + k, j, SALT_TESLA + 5) - 0.5) * 120);
    heights.push(300 + 300 * hash2(seed, i * 31 + k, j, SALT_TESLA + 6));
  }
  return { i, j, ax: mx - dx * len * 0.5, az: mz - dz * len * 0.5, dx, dz, count, along, heights, seed: Math.floor(hash2(seed, i, j, SALT_TESLA + 7) * 1e6) };
}

// ─────────────────────────────── floating anvils ───────────────────────────────

export interface AnvilSite {
  i: number;
  j: number;
  ax: number;
  az: number;
  /** Altitude above the ground (m) and size (m across). */
  agl: number;
  size: number;
  yaw: number;
  /** Shape variety 0..1 (squash, tilt). */
  v0: number;
  v1: number;
}

/** The anvil of cell (i, j) or null (written to `out`). */
export function anvilCell(i: number, j: number, seed: number, out: AnvilSite): AnvilSite | null {
  if (hash2(seed, i, j, SALT_ANVIL) >= STORM_LAT.anvilChance) return null;
  const C = STORM_LAT.anvilCell;
  out.i = i;
  out.j = j;
  out.ax = (i + 0.15 + 0.7 * hash2(seed, i, j, SALT_ANVIL + 1)) * C;
  out.az = (j + 0.15 + 0.7 * hash2(seed, i, j, SALT_ANVIL + 2)) * C;
  const s = hash2(seed, i, j, SALT_ANVIL + 3);
  out.size = 80 + 220 * s * s;
  out.agl = 300 + 1200 * hash2(seed, i, j, SALT_ANVIL + 4);
  out.yaw = hash2(seed, i, j, SALT_ANVIL + 5) * Math.PI * 2;
  out.v0 = hash2(seed, i, j, SALT_ANVIL + 6);
  out.v1 = hash2(seed, i, j, SALT_ANVIL + 7);
  return out;
}

// ─────────────────────────────── fields ───────────────────────────────

/** Minimal noise interface (the def passes g.n). */
export interface StormNoise {
  n(x: number, y: number): number;
}

/** 0..1 fulgurite field mask (sculptures crowd here, the ground is streaked with glass). */
export function fulguriteField(n: StormNoise, ax: number, az: number): number {
  const v = n.n(ax / 1400 + 17.3, az / 1400 - 5.9);
  const t = (v - 0.25) / 0.3;
  return t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t);
}
