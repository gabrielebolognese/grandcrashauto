import type { BiomeDef, BiomeInput } from './types';

/**
 * W02 · `export default defineBiome({ … })` in every `defs/bNN-<key>.ts`. Fills the defaults (W03 adds the temperate
 * height / shade / scatter defaults here). PURE: runs in the terrain workers too.
 */
export function defineBiome(d: BiomeInput): BiomeDef {
  return {
    ...d,
    icon: d.icon ?? '🌍',
    weight: d.weight ?? 1,
    centre: d.centre ?? false,
    palette: d.palette ?? {},
  };
}
