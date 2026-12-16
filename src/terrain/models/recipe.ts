import * as THREE from 'three';
import type { ModelPart, ModelRecipe } from '../biomes/types';
import { partsGeometry, randFor, type ModelBuilder, type ModelBuilderFn } from './parts';

/**
 * W03 · Model recipes → geometry (MAIN THREAD only: three.js). A recipe is a list of primitives (box, cyl, cone, ico,
 * sphere, torus, lathe, blob) or a named builder (`./builders/<name>.ts`, found by glob: adding a file adds a builder).
 * Output: NON-indexed, flat-shaded (low-poly look like the legacy models), linear vertex colours (position + normal +
 * color, plus `aGlow` for the glow material), origin on the ground, +Y up. LODs: 0 full, 1 ≈ 60 % segments, 2 ≈ 35 %
 * segments with `minor` parts dropped. Deterministic (jitter from a hash of the model key + vertex position).
 */

export interface BuiltModel {
  geometry: THREE.BufferGeometry;
  tris: number;
}

const builderMods = import.meta.glob<{ default: ModelBuilder }>('./builders/*.ts', { eager: true });
// Read the builders' default exports on first use, never at import time (keep it lazy). Builders import ./parts (the
// leaf), not this module, so there is no cycle today; but if one ever imports recipe.ts again (or anything that leads
// here) and a feature imports that builder directly, the builder is still uninitialised while this module evaluates:
// reading its `default` at top level threw a TDZ ReferenceError that stopped the game at the loading screen (v350–v355).
// Check after import changes: node src/terrain/smoke/cycles.mjs
let BUILDERS: Map<string, ModelBuilderFn> | null = null;
function builders(): Map<string, ModelBuilderFn> {
  if (BUILDERS) return BUILDERS;
  BUILDERS = new Map();
  for (const path of Object.keys(builderMods)) {
    const b = builderMods[path]?.default;
    if (b && typeof b.name === 'string' && typeof b.build === 'function') BUILDERS.set(b.name, b.build);
  }
  return BUILDERS;
}

/** Builds one LOD of a recipe. `key` seeds the jitter (use the model key: same shape everywhere). */
export function buildRecipe(recipe: ModelRecipe, lod: 0 | 1 | 2, key: string): BuiltModel {
  const rand = randFor(`${key}#${lod}`);
  if (recipe.builder) {
    const fn = builders().get(recipe.builder);
    if (fn) {
      try {
        const g = fn(recipe, lod, rand);
        return finishBuilt(g, recipe);
      } catch (err) {
        console.warn(`[terrain] model builder "${recipe.builder}" failed for ${key}`, err);
      }
    } else console.warn(`[terrain] model builder "${recipe.builder}" not found (src/terrain/models/builders/${recipe.builder}.ts)`);
  }
  const parts = recipe.parts?.length ? recipe.parts : [{ prim: 'ico', size: [recipe.height * 0.4], at: [0, recipe.height * 0.4, 0], color: 0xff00ff } as ModelPart];
  return finishBuilt(partsGeometry(parts, lod, key, rand, recipe.mat === 'glow'), recipe);
}

/** Normalise a built geometry: non-indexed, colour + normal present, aGlow iff the glow material. */
function finishBuilt(g: THREE.BufferGeometry, recipe: ModelRecipe): BuiltModel {
  let geo = g;
  if (geo.index) {
    const ng = geo.toNonIndexed();
    geo.dispose();
    geo = ng;
  }
  const n = geo.getAttribute('position').count;
  if (!geo.getAttribute('normal')) geo.computeVertexNormals();
  if (!geo.getAttribute('color')) geo.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(n * 3).fill(1), 3));
  if (recipe.mat === 'glow' && !geo.getAttribute('aGlow')) geo.setAttribute('aGlow', new THREE.Float32BufferAttribute(new Float32Array(n), 1));
  if (recipe.mat !== 'glow' && geo.getAttribute('aGlow')) geo.deleteAttribute('aGlow');
  for (const k of Object.keys(geo.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'color' && k !== 'aGlow') geo.deleteAttribute(k);
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return { geometry: geo, tris: n / 3 };
}

// Compatibility for builders written against recipe.ts: new builders import these from './parts' (no cycle).
export { defineModelBuilder, partsGeometry, randFor } from './parts';
export type { ModelBuilder, ModelBuilderFn } from './parts';
