import { CONFIG } from '../../config';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { ROOM, roomSet } from '../../terrain/gen/roomsets';
import { checkSeed, onSeedChange } from './terrainSample';

/**
 * ASK-T4 (B21 giant's table) · the room-set furniture standing on the floor as road OBSTACLES (PURE, worker-safe,
 * ABSOLUTE metres).
 *
 * T4's lattice `src/terrain/gen/roomsets.ts` puts one room set per 6 km cell; the live module
 * (src/features/biome-table/furniture.ts `accept`) shows a set only when its table and 8 points on a 2.7 km ring are
 * pure B21 floor (`sampleBiome`: dominant = table, t < 0.12, u < 0.05). Same test here (memoized per cell), so a road
 * through a non-B21 cell is untouched. Obstacles = discs (x, z, r):
 *  - the 4 table legs (80 m square → r 57): the road may pass UNDER the table top between them,
 *  - every floor group (not on the table, not the table itself): chairs, book stacks, the lamp, toys, the ball, each
 *    domino of the line (+ its victim toy), the house of cards, the clock / teapot / book tower.
 * Rugs (raised 1–3 m) are fine to cross. Every obstacle of cell (i, j) lies inside that cell (roomsets `spot`).
 * Users: plan.ts (DP cost + a wider lateral search + a clear-path pick among the fairing scales), lattice.ts /
 * country.ts (junction candidates refuse furniture).
 */

/** m: road clearance added to every disc (half a highway + shoulder + a margin). */
export const TABLE_CLEAR = 45;
const LEG_R = ROOM.leg * 0.71;

const MIX = newBiomeMix();
let tableIdx = -2;
/** cell key → obstacle triples (x, z, r) or null (no furniture: not pure B21 / no biome). */
const CELLS = new Map<number, Float64Array | null>();
onSeedChange(() => CELLS.clear());
const keyOf = (i: number, j: number) => (i + 32768) * 65536 + (j + 32768);

function pure(ax: number, az: number, seed: number): boolean {
  const m = sampleBiome(ax, az, seed, MIX);
  return m.a === tableIdx && m.t < 0.12 && m.u < 0.05;
}

function cellObstacles(i: number, j: number, seed: number): Float64Array | null {
  const k = keyOf(i, j);
  const hit = CELLS.get(k);
  if (hit !== undefined) return hit;
  let v: Float64Array | null = null;
  if (tableIdx === -2) tableIdx = biomeIndexOf('table');
  // cheap gate first: a set is only live when its table (≤ 540 m from the cell centre) AND a 2.7 km ring around it are
  // pure B21, so the cell centre is B21-dominant: one biome sample skips the set generation everywhere else
  if (tableIdx >= 0 && sampleBiome((i + 0.5) * ROOM.cell, (j + 0.5) * ROOM.cell, seed, MIX).a === tableIdx) {
    const s = roomSet(i, j, seed);
    let ok = pure(s.ax, s.az, seed);
    for (let q = 0; ok && q < 8; q++) {
      const a = (q / 8) * Math.PI * 2;
      ok = pure(s.ax + Math.cos(a) * 2700, s.az + Math.sin(a) * 2700, seed);
    }
    if (ok) {
      const out: number[] = [];
      const tg = s.groups[0];
      if (tg && tg.kind === 'table') {
        for (let l = 1; l <= 4; l++) {
          const it = s.items[tg.i0 + l];
          if (it) out.push(it.x, it.z, LEG_R);
        }
      }
      for (const g of s.groups) if (!g.onTable && g.kind !== 'table') out.push(g.x, g.z, g.r);
      v = Float64Array.from(out);
    }
  }
  if (CELLS.size > 4000) CELLS.clear();
  CELLS.set(k, v);
  return v;
}

/**
 * Push the obstacle discs (x, z, r; r WITHOUT the clearance) whose disc meets the ABSOLUTE rectangle onto `out`.
 * Returns the largest radius pushed (0 = none).
 */
export function tableObstaclesInRect(minX: number, minZ: number, maxX: number, maxZ: number, out: number[]): number {
  if (CONFIG.highway.tableAvoid === false) return 0;
  const seed = checkSeed();
  const C = ROOM.cell;
  const i0 = Math.floor(minX / C), i1 = Math.floor(maxX / C);
  const j0 = Math.floor(minZ / C), j1 = Math.floor(maxZ / C);
  if ((i1 - i0 + 1) * (j1 - j0 + 1) > 400) return 0; // map-tile sized rects: not a road planner query
  let maxR = 0;
  for (let i = i0; i <= i1; i++) {
    for (let j = j0; j <= j1; j++) {
      const a = cellObstacles(i, j, seed);
      if (!a) continue;
      for (let q = 0; q < a.length; q += 3) {
        const x = a[q], z = a[q + 1], r = a[q + 2];
        if (x + r < minX || x - r > maxX || z + r < minZ || z - r > maxZ) continue;
        out.push(x, z, r);
        if (r > maxR) maxR = r;
      }
    }
  }
  return maxR;
}

/** Is the ABSOLUTE point within `pad` m (plus the disc) of any floor furniture? (junction candidates) */
export function nearTableObstacle(x: number, z: number, pad: number): boolean {
  if (CONFIG.highway.tableAvoid === false) return false;
  const seed = checkSeed();
  const C = ROOM.cell;
  // the biggest disc is 420 m: pad + 500 covers every cell whose furniture could reach the point
  const R = pad + 500;
  const i0 = Math.floor((x - R) / C), i1 = Math.floor((x + R) / C);
  const j0 = Math.floor((z - R) / C), j1 = Math.floor((z + R) / C);
  for (let i = i0; i <= i1; i++) {
    for (let j = j0; j <= j1; j++) {
      const a = cellObstacles(i, j, seed);
      if (!a) continue;
      for (let q = 0; q < a.length; q += 3) {
        const dx = a[q] - x, dz = a[q + 1] - z, rr = a[q + 2] + pad;
        if (dx * dx + dz * dz < rr * rr) return true;
      }
    }
  }
  return false;
}
