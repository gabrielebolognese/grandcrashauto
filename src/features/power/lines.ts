import { CONFIG } from '../../config';
import { hash2 } from '../../terrain/gen/noise';
import { PL_CELL, PL_SPAN, powerNode } from '../../terrain/gen/scatter';

/**
 * S11 · the scatter's power-line network, read from its own pure lattice (scatter.ts powerLines: nodes on a 4.6 km
 * lattice, a line to the east / south neighbour by hash, a pylon every ~290 m). ABSOLUTE metres. Used by `power go
 * line` and the Teleport places; the pylons themselves are the scatter's (a pylon on bad ground is skipped there).
 */
export interface PowerLine {
  id: string;
  ax: number;
  az: number;
  bx: number;
  bz: number;
  spans: number;
  /** Distance from the query point to the nearest pylon (m) and that pylon (ABSOLUTE). */
  d: number;
  px: number;
  pz: number;
  k: number;
}

/** Lines with a pylon within `cells` lattice cells of (x, z), nearest first. */
export function linesNear(x: number, z: number, cells = 2, seed = CONFIG.game.seed): PowerLine[] {
  const ci = Math.floor(x / PL_CELL), cj = Math.floor(z / PL_CELL);
  const out: PowerLine[] = [];
  for (let j = cj - cells; j <= cj + cells; j++)
    for (let i = ci - cells; i <= ci + cells; i++) {
      const A = powerNode(seed, i, j);
      if (!A) continue;
      for (let dir = 0; dir < 2; dir++) {
        if (hash2(seed, i, j, 810 + dir) > (dir === 0 ? 0.55 : 0.45)) continue;
        const B = powerNode(seed, dir === 0 ? i + 1 : i, dir === 0 ? j : j + 1);
        if (!B) continue;
        const dx = B.x - A.x, dz = B.z - A.z;
        const spans = Math.max(1, Math.round(Math.sqrt(dx * dx + dz * dz) / PL_SPAN));
        let best = 1e18, bk = 0;
        for (let k = 1; k < spans; k++) {
          const px = A.x + (dx * k) / spans, pz = A.z + (dz * k) / spans;
          const d = (px - x) * (px - x) + (pz - z) * (pz - z);
          if (d < best) {
            best = d;
            bk = k;
          }
        }
        if (!bk) continue;
        out.push({
          id: `${i}_${j}${dir === 0 ? 'e' : 's'}`, ax: A.x, az: A.z, bx: B.x, bz: B.z, spans, d: Math.sqrt(best),
          px: A.x + (dx * bk) / spans, pz: A.z + (dz * bk) / spans, k: bk,
        });
      }
    }
  out.sort((a, b) => a.d - b.d);
  return out;
}
