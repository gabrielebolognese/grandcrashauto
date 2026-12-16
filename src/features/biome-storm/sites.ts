import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { anvilCell, bowlCell, STORM_LAT, teslaCell, treeCell, type AnvilSite, type BowlSite, type TeslaLine, type TreeSite } from '../../terrain/storm/kit';
import { realmWeightAt } from './core';

/**
 * B25 · finding the realm's landmarks for places + commands (main thread, sync, small scans). The kit's lattices are
 * biome-blind: a site counts when the realm weight at it is ≥ `accept` (the live module uses the same test, so what
 * the Teleport menu lists is what gets built).
 */

export const ACCEPT = 0.85;

/** Where to search from: you when you are in / near the realm, else the nearest storm realm's centre (W02). */
export function searchFrom(ctx: GameContext, fromAx: number, fromAz: number): { x: number; z: number } | null {
  if (realmWeightAt(fromAx, fromAz) > 0.3) return { x: fromAx, z: fromAz };
  const s = ctx.terrain?.findBiome?.('storm', fromAx, fromAz);
  return s ? { x: s.ax, z: s.az } : null;
}

/** Spiral over lattice cells (cell size C) around a point, nearest ring first; `fn` returns a distance or null. */
function nearestCell<T>(x: number, z: number, C: number, rings: number, fn: (i: number, j: number) => { site: T; d: number } | null): T | null {
  const i0 = Math.floor(x / C);
  const j0 = Math.floor(z / C);
  let best: T | null = null;
  let bd = Infinity;
  for (let r = 0; r <= rings; r++) {
    for (let di = -r; di <= r; di++) {
      for (let dj = -r; dj <= r; dj++) {
        if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
        const f = fn(i0 + di, j0 + dj);
        if (f && f.d < bd) {
          bd = f.d;
          best = f.site;
        }
      }
    }
    // a hit within this ring can't be beaten by the next ring's cells
    if (best && bd < r * C) break;
  }
  return best;
}

export function nearestBowl(x: number, z: number): BowlSite | null {
  const seed = CONFIG.game.seed;
  return nearestCell(x, z, STORM_LAT.bowlCell, 4, (i, j) => {
    const b = bowlCell(i, j, seed, { i: 0, j: 0, ax: 0, az: 0, r: 0, depth: 0 });
    if (!b || realmWeightAt(b.ax, b.az) < ACCEPT) return null;
    return { site: b, d: len2(b.ax - x, b.az - z) };
  });
}

export function nearestTree(x: number, z: number): TreeSite | null {
  const seed = CONFIG.game.seed;
  return nearestCell(x, z, STORM_LAT.treeCell, 5, (i, j) => {
    const t = treeCell(i, j, seed, { i: 0, j: 0, ax: 0, az: 0, H: 0, yaw: 0, seed: 0 });
    if (!t || !treeOk(t)) return null;
    return { site: t, d: len2(t.ax - x, t.az - z) };
  });
}

/** A lightning tree stands where the realm is (and not in a Glass Bowl). */
export function treeOk(t: TreeSite): boolean {
  return realmWeightAt(t.ax, t.az) >= ACCEPT;
}

export function nearestTesla(x: number, z: number): TeslaLine | null {
  const seed = CONFIG.game.seed;
  return nearestCell(x, z, STORM_LAT.teslaCell, 5, (i, j) => {
    const L = teslaCell(i, j, seed);
    if (!L || !teslaOk(L)) return null;
    const mx = L.ax + L.dx * L.along[L.count - 1] * 0.5;
    const mz = L.az + L.dz * L.along[L.count - 1] * 0.5;
    return { site: L, d: len2(mx - x, mz - z) };
  });
}

/** A tesla line stands when both its ends are in the realm. */
export function teslaOk(L: TeslaLine): boolean {
  const e = L.along[L.count - 1];
  return realmWeightAt(L.ax, L.az) >= ACCEPT && realmWeightAt(L.ax + L.dx * e, L.az + L.dz * e) >= ACCEPT;
}

/** An anvil floats where the realm is. */
export function anvilOk(a: AnvilSite): boolean {
  return realmWeightAt(a.ax, a.az) >= ACCEPT;
}

/** The nearest anvil pair < 600 m apart (an Anvil Gate) around a point: the two sites + the gate midpoint. */
export function nearestGate(x: number, z: number, maxPair = 600): { a: AnvilSite; b: AnvilSite } | null {
  const seed = CONFIG.game.seed;
  const C = STORM_LAT.anvilCell;
  const i0 = Math.floor(x / C);
  const j0 = Math.floor(z / C);
  let best: { a: AnvilSite; b: AnvilSite } | null = null;
  let bd = Infinity;
  const R = 9;
  for (let di = -R; di <= R; di++) {
    for (let dj = -R; dj <= R; dj++) {
      const a = anvilCell(i0 + di, j0 + dj, seed, newAnvil());
      if (!a) continue;
      // pair with the right / lower neighbours only (each pair once)
      for (const [ei, ej] of PAIR_OFFS) {
        const b = anvilCell(a.i + ei, a.j + ej, seed, newAnvil());
        if (!b) continue;
        const pd = len2(a.ax - b.ax, a.az - b.az);
        if (pd > maxPair) continue;
        const mx = (a.ax + b.ax) / 2;
        const mz = (a.az + b.az) / 2;
        const d = len2(mx - x, mz - z);
        if (d >= bd) continue;
        if (!anvilOk(a) || !anvilOk(b)) continue;
        bd = d;
        best = { a, b };
      }
    }
  }
  return best;
}

export const PAIR_OFFS: readonly [number, number][] = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
];

export function newAnvil(): AnvilSite {
  return { i: 0, j: 0, ax: 0, az: 0, agl: 0, size: 0, yaw: 0, v0: 0, v1: 0 };
}
