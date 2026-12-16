import { CONFIG } from '../../config';
import { BIOMES, mixOn } from '../biomes/registry';
import { newBiomeMix, sampleBiome } from './field';
import { fieldFuel } from './temperate';

/**
 * B02 · D05 fire data, biome-aware: how well an ABSOLUTE point burns as a field (0..1, −1 = not a field), with the farm
 * weight of the biome dominant there (B02 farmland 1.35, everything else today's 1). PURE + worker-safe (~2 µs: one
 * W02 field sample). D05 calls it (or `ctx.terrain.fieldFuel(x, z)` with LOCAL coordinates) to grade its burn front:
 * wheat / fallow 1, canola 0.8, pasture 0.5, green crops 0.3, ploughed 0.
 */
const MIX = newBiomeMix();
export function fieldFuelAt(ax: number, az: number, seed = CONFIG.game.seed): number {
  let farm = 1;
  if (mixOn()) {
    const m = sampleBiome(ax, az, seed, MIX);
    farm = BIOMES[m.a]?.farmland?.farm ?? 1;
  }
  return fieldFuel(ax, az, seed, farm);
}
