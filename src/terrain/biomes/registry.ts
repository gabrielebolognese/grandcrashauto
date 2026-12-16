import { CONFIG } from '../../config';
import { TEMPERATE_SCATTER, temperateHeight, temperateShade } from '../gen/temperate';
import type { BiomeDef, Ring } from './types';

/**
 * W02 · Biome registry (PURE: imported by the terrain workers and the main thread alike). Every file in ./defs/ that
 * `export default defineBiome({…})` is a biome: adding a file adds a biome, no registry edit. Sorted by id, so the
 * biome index (BiomeMix.a/b, chunk region bytes) is the same everywhere.
 */

const mods = import.meta.glob<{ default: BiomeDef }>('./defs/*.ts', { eager: true });
// BIOMES below reads every def's `default` at import time. Safe only while no def imports (even indirectly) this
// registry or a module that does (gen/height, gen/field, …): that cycle would stop the dev server at the loading
// screen the day a feature imports a def's helper first (the recipe.ts ↔ builders bug, v325–v355). Put what a def and
// live code share in a leaf (like gen/violet.ts); after import changes run `node src/terrain/smoke/cycles.mjs`.

function collect(): BiomeDef[] {
  const list: BiomeDef[] = [];
  for (const path of Object.keys(mods)) {
    const d = mods[path]?.default;
    if (!d || typeof d.id !== 'string' || typeof d.key !== 'string') {
      console.warn(`[biomes] ${path}: no default defineBiome({…}) export, skipped`);
      continue;
    }
    list.push(d);
  }
  list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // validation: unique ids / keys, ring 0–4, every ring has at least one site biome
  const ids = new Set<string>();
  const keys = new Set<string>();
  const out: BiomeDef[] = [];
  for (const d of list) {
    if (ids.has(d.id) || keys.has(d.key)) {
      console.error(`[biomes] duplicate biome id/key ${d.id}/${d.key}: the second one is ignored`);
      continue;
    }
    if (!(d.ring >= 0 && d.ring <= 4) || (d.ring | 0) !== d.ring) {
      console.error(`[biomes] ${d.id} ${d.key}: ring ${d.ring} is not 0–4, skipped`);
      continue;
    }
    ids.add(d.id);
    keys.add(d.key);
    out.push(d);
  }
  for (let k = 0; k <= 4; k++) {
    if (!out.some((d) => d.ring === k && !d.centre && d.weight > 0)) console.warn(`[biomes] ring ${k} has no biome: its sites borrow the nearest ring's`);
  }
  if (out.length > 250) console.error('[biomes] more than 250 biomes: region bytes overflow');
  return out;
}

/** Every biome, sorted by id (index = biome index everywhere). */
export const BIOMES: readonly BiomeDef[] = collect();

/** key → index and id → index ('violet' → 13, 'B14' → 13). */
export const BIOME_INDEX: Readonly<Record<string, number>> = (() => {
  const m: Record<string, number> = {};
  BIOMES.forEach((d, i) => {
    m[d.key] = i;
    m[d.id] = i;
  });
  return m;
})();

/** Biome index from an id or key, any case ('b14', 'Violet', 'violet'); −1 when unknown. */
export function biomeIndexOf(idOrKey: string): number {
  if (!idOrKey) return -1;
  const s = idOrKey.trim();
  const direct = BIOME_INDEX[s] ?? BIOME_INDEX[s.toLowerCase()] ?? BIOME_INDEX[s.toUpperCase()];
  if (direct !== undefined) return direct;
  // 'b2' → 'B02'
  const m = /^b(\d{1,2})$/i.exec(s);
  if (m) return BIOME_INDEX[`B${m[1].padStart(2, '0')}`] ?? -1;
  return -1;
}

/** W03: a def that renders exactly like the temperate default (nothing biome-specific to generate). */
function isTemperate(d: BiomeDef): boolean {
  const p = d.palette;
  return (
    d.height === temperateHeight &&
    d.shade === temperateShade &&
    d.scatter === TEMPERATE_SCATTER &&
    d.clusters.length === 0 &&
    d.groundStyle === 'standard' &&
    d.snowLine === 600 &&
    d.shore === 'beach' &&
    d.lakes === 1 &&
    d.rivers === 1 &&
    p.sand === undefined &&
    p.rock === undefined
  );
}

/**
 * W03 generator flags (identical in every worker: computed from the same files at import).
 * `needMix`: some def a site can pick (weight > 0, or the centre) differs from the temperate default, so generators
 * look up the biome mix per sample (with the per-rect fast path); while false the world is byte-identical to the
 * pre-W03 land at zero extra cost. Weight-0 defs (test gardens) only appear when forced: see `mixOn()`.
 */
export const BIOME_FLAGS = {
  needMix: BIOMES.some((d) => (d.weight > 0 || d.centre) && !isTemperate(d)),
  /** Per biome: renders like the temperate default. */
  temperate: BIOMES.map(isTemperate),
};

/** Generators sample the biome mix: some pickable def is not temperate, or a biome is forced (`biome force`). */
export function mixOn(): boolean {
  return BIOME_FLAGS.needMix || CONFIG.terrain.rings.force !== '';
}

const ringCache: (readonly BiomeDef[])[] = [];

/** The biomes of ring k, sorted by id (cached). */
export function ringBiomes(k: Ring | number): readonly BiomeDef[] {
  return (ringCache[k] ??= BIOMES.filter((d) => d.ring === k));
}
