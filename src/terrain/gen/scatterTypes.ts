import { BIOMES } from '../biomes/registry';
import type { ModelRecipe } from '../biomes/types';

/**
 * Scatter model table shared by the worker generator and the main-thread renderer. PURE.
 * Indices 0–15 are the legacy temperate types (ST); W03 appends every biome model `${biomeKey}.${model}` sorted by
 * name, computed at import from the same def files in every worker and on the main thread (identical tables).
 */
export const ST = {
  pine: 0,
  round: 1,
  bush: 2,
  rock: 3,
  fence: 4,
  rotor: 5,
  farmhouse: 6,
  barn: 7,
  house: 8,
  cabin: 9,
  turbine: 10,
  pylon: 11,
  cable: 12,
  palm: 13,
  boulder: 14,
  hay: 15,
} as const;
/** Legacy (temperate) type count. */
export const ST_COUNT = 16;
const ST_LEGACY_STRUCT = [false, false, false, false, false, false, true, true, true, true, true, true, true, true, true, true];

/** W03: the full model table: 16 legacy names, then the biome models sorted. */
export const MODEL_KEYS: readonly string[] = (() => {
  const keys = Object.keys(ST);
  const extra: string[] = [];
  for (const d of BIOMES) for (const m of Object.keys(d.models ?? {})) extra.push(`${d.key}.${m}`);
  extra.sort();
  return [...keys, ...extra];
})();
export const MODEL_COUNT = MODEL_KEYS.length;
/** Recipe per model index (null for the legacy types: scatterModels.ts builds those). */
export const MODEL_RECIPES: readonly (ModelRecipe | null)[] = MODEL_KEYS.map((k, i) => {
  if (i < ST_COUNT) return null;
  const dot = k.indexOf('.');
  const d = BIOMES.find((b) => b.key === k.slice(0, dot));
  return d?.models?.[k.slice(dot + 1)] ?? null;
});
const INDEX = new Map<string, number>(MODEL_KEYS.map((k, i) => [k, i]));

/** Model index of a rule's model: the biome's own `${biomeKey}.${model}`, else a legacy name ('pine'); −1 unknown. */
export function modelIndex(biomeKey: string, model: string): number {
  return INDEX.get(`${biomeKey}.${model}`) ?? INDEX.get(model) ?? -1;
}

/** Types drawn with the structures BatchedMesh (few, varied): legacy table + recipes `mat: 'solid'` without LODs. */
export const ST_IS_STRUCTURE: readonly boolean[] = MODEL_KEYS.map((_, i) => {
  if (i < ST_COUNT) return ST_LEGACY_STRUCT[i];
  const r = MODEL_RECIPES[i];
  return !!r && r.mat === 'solid' && !r.lods;
});
/** Floats per instance: 16 (matrix, translation relative to the chunk corner, y absolute) + 3 (rgb tint) + 1 (rank). */
export const ST_MAT = 16;
export const ST_COL = 3;

export interface ScatterData {
  cx: number;
  cz: number;
  counts: Int32Array; // per type (MODEL_COUNT)
  offsets: Int32Array; // per type, instance offset into mats/cols
  mats: Float32Array;
  cols: Float32Array;
  /** per instance, ascending within each type (so "rank < density" is a prefix → memcpy rebuilds) */
  ranks: Float32Array;
}
