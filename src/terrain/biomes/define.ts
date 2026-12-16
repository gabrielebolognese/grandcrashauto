import { CONFIG } from '../../config';
import { TEMPERATE_SCATTER, temperateHeight, temperateShade } from '../gen/temperate';
import type { BiomeDef, BiomeInput } from './types';

/** The weather-odds objects defineBiome filled in (a def without its own odds keeps the global, live-tunable ones). */
export const DEFAULT_WEATHER = new WeakSet<object>();

/**
 * W02 + W03 · `export default defineBiome({ … })` in every `defs/bNN-<key>.ts`. Fills the defaults: today's temperate
 * height / shade / scatter, ground style 'standard', snow line 600 m, beach shores, water multipliers 1, the global
 * weather odds. So a metadata-only def (B01–B03) renders exactly like the pre-part-4 land. PURE: runs in the terrain
 * workers too (no three.js, no DOM).
 */
export function defineBiome(d: BiomeInput): BiomeDef {
  const weather = d.weather ?? { ...(CONFIG.env.weather.weights as unknown as Record<string, number>) };
  if (!d.weather) DEFAULT_WEATHER.add(weather);
  return {
    ...d,
    icon: d.icon ?? '🌍',
    weight: d.weight ?? 1,
    centre: d.centre ?? false,
    palette: d.palette ?? {},
    height: d.height ?? temperateHeight,
    shade: d.shade ?? temperateShade,
    groundStyle: d.groundStyle ?? 'standard',
    snowLine: d.snowLine === undefined ? 600 : d.snowLine,
    shore: d.shore ?? 'beach',
    seas: d.seas ?? 1,
    lakes: d.lakes ?? 1,
    rivers: d.rivers ?? 1,
    wetland: d.wetland ?? false,
    models: d.models ?? {},
    scatter: d.scatter ?? TEMPERATE_SCATTER,
    clusters: d.clusters ?? [],
    weather,
    explosionStyle: d.explosionStyle ?? 'default',
  };
}
