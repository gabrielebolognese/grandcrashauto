import { hash2 } from './noise';

/**
 * B13-b · crystal gorges (PURE leaf: noise only, worker-safe, ABSOLUTE metres). One straight gorge per 6 km lattice
 * cell (chance 0.55), ~1.8 km long, 150 m deep, walls 85 m from the axis, the ends tapering shut. Every gorge stays
 * strictly inside its own cell (centre jitter within the inner 60 %), so a height sample looks up ONE cell. The crystal
 * height function (defs/b13-crystals.ts) carves it, so it exists only where the crystal fields hold the ground; the
 * live module (src/features/biome-crystals/bridge.ts) spans each one with a crystal bridge at its middle (u = 0).
 * Frame: along = (sin yaw, cos yaw), across = (cos yaw, −sin yaw); the walls wiggle by `wig` × sin(u / 140 + ph).
 */

export const GORGE = {
  cell: 6000,
  chance: 0.55,
  halfLen: 900,
  /** Ends close over this length (m). */
  taper: 320,
  depth: 150,
  /** Floor half width / rim half width (m from the axis). */
  floor: 22,
  rim: 85,
  /** Wall wiggle amplitude (m). */
  wig: 16,
  /** The floor stays this far above sea level (m). */
  minFloor: 22,
} as const;

export interface Gorge {
  i: number;
  j: number;
  cx: number;
  cz: number;
  yaw: number;
  ph: number;
  /** Axis offset at u = 0 (the bridge's crossing point is cx + across · off). */
  off: number;
}

const memo = new Map<number, Gorge | null>();
const key = (i: number, j: number) => (i + 32768) * 65536 + (j + 32768);
let memoSeed = NaN;

/** The gorge of lattice cell (i, j) or null (deterministic per seed). */
export function gorgeOfCell(seed: number, i: number, j: number): Gorge | null {
  if (seed !== memoSeed) {
    memo.clear();
    memoSeed = seed;
  }
  const k = key(i, j);
  const m = memo.get(k);
  if (m !== undefined) return m;
  let g: Gorge | null = null;
  if (hash2(seed, i, j, 6101) < GORGE.chance) {
    const C = GORGE.cell;
    const cx = (i + 0.2 + 0.6 * hash2(seed, i, j, 6102)) * C;
    const cz = (j + 0.2 + 0.6 * hash2(seed, i, j, 6103)) * C;
    const yaw = hash2(seed, i, j, 6104) * Math.PI;
    const ph = hash2(seed, i, j, 6105) * Math.PI * 2;
    g = { i, j, cx, cz, yaw, ph, off: GORGE.wig * Math.sin(ph) };
  }
  if (memo.size > 4096) memo.clear();
  memo.set(k, g);
  return g;
}

const ss = (a: number, b: number, x: number) => {
  const t = x <= a ? 0 : x >= b ? 1 : (x - a) / (b - a);
  return t * t * (3 - 2 * t);
};

/** 0..1 gorge depth share at an ABSOLUTE point (0 = untouched ground, 1 = on the floor). */
export function gorgeShare(seed: number, ax: number, az: number): number {
  const C = GORGE.cell;
  const g = gorgeOfCell(seed, Math.floor(ax / C), Math.floor(az / C));
  if (!g) return 0;
  const dx = ax - g.cx;
  const dz = az - g.cz;
  const s = Math.sin(g.yaw);
  const c = Math.cos(g.yaw);
  const u = dx * s + dz * c;
  const au = u < 0 ? -u : u;
  if (au >= GORGE.halfLen) return 0;
  let v = dx * c - dz * s - GORGE.wig * Math.sin(u / 140 + g.ph);
  if (v < 0) v = -v;
  const end = 1 - ss(GORGE.halfLen - GORGE.taper, GORGE.halfLen, au);
  // the walls close in toward the ends, a ledge two thirds of the way up
  const rim = GORGE.floor + (GORGE.rim - GORGE.floor) * (0.35 + 0.65 * end);
  if (v >= rim) return 0;
  const wall = 1 - ss(GORGE.floor, rim, v);
  const ledge = 0.12 * ss(0.55, 0.62, wall) * (1 - ss(0.68, 0.75, wall));
  return end * Math.min(1, wall * wall * (3 - 2 * wall) + ledge);
}

/** Carve the gorge into a height `h` (m) at an ABSOLUTE point (crystalHeight calls this). */
export function gorgeCarve(seed: number, ax: number, az: number, h: number): number {
  const k = gorgeShare(seed, ax, az);
  if (k <= 0) return h;
  const d = Math.min(GORGE.depth, Math.max(0, h - GORGE.minFloor));
  return h - d * k;
}

/** Gorges whose centre lies within `r` m of an ABSOLUTE point (nearest cells first is NOT guaranteed). */
export function gorgesNear(seed: number, ax: number, az: number, r: number, out: Gorge[] = []): Gorge[] {
  out.length = 0;
  const C = GORGE.cell;
  const i0 = Math.floor((ax - r) / C);
  const i1 = Math.floor((ax + r) / C);
  const j0 = Math.floor((az - r) / C);
  const j1 = Math.floor((az + r) / C);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const g = gorgeOfCell(seed, i, j);
      if (g && (g.cx - ax) ** 2 + (g.cz - az) ** 2 <= r * r) out.push(g);
    }
  }
  return out;
}
