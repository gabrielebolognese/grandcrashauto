import { CONFIG } from '../../config';
import { hash2 } from '../gen/noise';

/**
 * B27 · Neon metropolis: where the cities can be, PURE + dependency-free (the biome def imports it, so it must never
 * reach terrain/gen/field.ts: the registry evaluates the defs before field.ts' BIOMES exist).
 *
 * A metropolis sits on the CENTRE of a W02 biome site whose biome is B27 (rings 4, plus ring-3 "weirdness bleed"
 * outliers). The def can't ask W02 which biome a site picked, so it shapes the ground around EVERY site of those two
 * lattices (flat city floor within R + 1.5 km): the def only runs where B27 is, so only B27's sites matter. The site
 * formula mirrors W02's `site()` in field.ts (jitter 0.15 + 0.7·hash, salt 1000 + 10k); the live module checks it
 * against `siteOf` once and reports a mismatch (the city would then stand on unflattened ground).
 */

/** Ground level of every metropolis floor (m). */
export const METRO_Y = 6;
/** Rings whose lattices can carry a metropolis (4 = home ring, 3 = its outliers). */
export const METRO_RINGS: readonly number[] = [4, 3];
const R_SALT = 27027;

export interface MetroNear {
  /** Distance to the nearest candidate centre (m). */
  d: number;
  /** That centre (ABSOLUTE) and its city radius (m). */
  cx: number;
  cz: number;
  R: number;
  /** Lattice ring / cell of that centre. */
  k: number;
  i: number;
  j: number;
}

export function newMetroNear(): MetroNear {
  return { d: 1e12, cx: 0, cz: 0, R: 8000, k: 4, i: 0, j: 0 };
}

/** Site (i, j) of ring k's lattice: ABSOLUTE centre (W02's formula). */
export function metroLatticeSite(k: number, i: number, j: number, seed: number, out: { x: number; z: number }): { x: number; z: number } {
  const C = CONFIG.terrain.rings.cell[k];
  const salt = 1000 + 10 * k;
  out.x = (i + 0.15 + 0.7 * hash2(seed, i, j, salt)) * C;
  out.z = (j + 0.15 + 0.7 * hash2(seed, i, j, salt + 1)) * C;
  return out;
}

/** City radius of the metropolis on lattice site (k, i, j): 6–10 km (spec), seeded. */
export function metroRadius(k: number, i: number, j: number, seed: number): number {
  return 6000 + 4000 * hash2(seed, i * 7 + k, j, R_SALT);
}

const P = { x: 0, z: 0 };

/** The nearest candidate metropolis centre to an ABSOLUTE point (both lattices, 2×2 cells each). ~0.2 µs. */
export function metroNear(ax: number, az: number, seed: number, out: MetroNear): MetroNear {
  out.d = 1e12;
  for (let q = 0; q < METRO_RINGS.length; q++) {
    const k = METRO_RINGS[q];
    const C = CONFIG.terrain.rings.cell[k];
    const i0 = Math.floor(ax / C - 0.5);
    const j0 = Math.floor(az / C - 0.5);
    for (let di = 0; di <= 1; di++) {
      for (let dj = 0; dj <= 1; dj++) {
        const i = i0 + di;
        const j = j0 + dj;
        metroLatticeSite(k, i, j, seed, P);
        const dx = P.x - ax;
        const dz = P.z - az;
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d < out.d) {
          out.d = d;
          out.cx = P.x;
          out.cz = P.z;
          out.k = k;
          out.i = i;
          out.j = j;
        }
      }
    }
  }
  out.R = metroRadius(out.k, out.i, out.j, seed);
  return out;
}
