import { CONFIG } from '../../config';
import { newBiomeMix, sampleBiome } from './field';
import { noiseFor } from './noise';
import { swampLand } from './swamp';
import { wetlandAny, wetlandOf } from './waterGlow';

/**
 * B10 · Wetlands (PURE + worker-safe, ABSOLUTE): inside a `wetland` biome (share of the biome mix > 0.5) any ground
 * below the sea level is sea-level water. O01 asks `wetlandAt` where the ground is known to be low (waterInfoAbs, the
 * ocean grid's near-field filter) and `wetlandDepthEstimate` for the coarse far mask (oceanDistance: no ground
 * sample there, the swamp's own land function instead). Zero cost while no def sets `wetland`.
 */

const MIX = newBiomeMix();

/** Is an ABSOLUTE point inside a wetland biome (mix share > 0.5)? */
export function wetlandAt(ax: number, az: number, seed = CONFIG.game.seed): boolean {
  if (!wetlandAny()) return false;
  const m = sampleBiome(ax, az, seed, MIX);
  return wetlandOf(m.a, m.b, m.c, m.t, m.u) > 0.5;
}

/**
 * Estimated water depth (m, ≤ 0 = dry) at an ABSOLUTE point from the swamp's land function (gen/swamp.ts) when the
 * point is wetland, else 0. Cheap (one biome sample + ~12 noise lookups): the far land mask's sampler.
 */
export function wetlandDepthEstimate(ax: number, az: number, seed = CONFIG.game.seed): number {
  if (!wetlandAt(ax, az, seed)) return 0;
  return CONFIG.world.waterLevel - swampLand(noiseFor(seed), ax, az, seed);
}
