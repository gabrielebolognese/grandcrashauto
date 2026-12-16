import { CONFIG } from '../config';
import type { SurfaceMaterial } from '../core/Physics';
import { BIOMES } from './biomes/registry';
import type { BreakMode, ModelRecipe, ScatterCollider, ScatterRule } from './biomes/types';
import { MODEL_COUNT, MODEL_KEYS, MODEL_RECIPES, modelIndex, ST, ST_COUNT, ST_IS_STRUCTURE } from './gen/scatterTypes';
import { TEMPERATE_SCATTER } from './gen/temperate';

/**
 * W03-b · how every scatter model type behaves when hit (main thread; computed at import from the same def files as
 * the workers' model table). Legacy temperate types (0–15) get a hand-made table; biome models take the first scatter
 * rule using them, else their recipe's defaults, else a default by material.
 */

export type DebrisLook = 'crystal' | 'glass' | 'foliage' | 'stone' | 'voxel' | 'candy' | 'wood';

export interface ModelBehaviour {
  breaks: BreakMode;
  collider: ScatterCollider;
  /** Restitution (0 = none). */
  bounce: number;
  /** Impacts faster than this (m/s) start a fire; 0 = never. A negative value = read CONFIG.terrain.scatter.igniteSpeed. */
  ignite: number;
  /** Model height at scale 1 (m). */
  height: number;
  /** Trunk collider radius / height at scale 1 (m). */
  trunkR: number;
  trunkH: number;
  /** Breaking needs Δv > colliders.breakDv × tough (big things are harder to knock over). */
  tough: number;
  /** Share of the hitter's lost momentum given back when it breaks through (0 = stops dead, 1 = no loss). */
  through: number;
  material: SurfaceMaterial;
  look: DebrisLook;
  /** Debris / dust colour (× the instance tint). */
  color: number;
  /** Drive-through: no collider, but a fast body passing over it breaks it (fences, bushes, hay). */
  touch: boolean;
  /** The structures BatchedMesh draws it. */
  structure: boolean;
  /** First scatter rule using it (draw radius, shadow), null for legacy / cluster-only models. */
  rule: ScatterRule | null;
}

const LEGACY: Partial<ModelBehaviour>[] = [];
LEGACY[ST.pine] = { breaks: 'topple', collider: 'trunk', ignite: -1, height: 9, trunkR: 0.42, trunkH: 4.5, tough: 1, through: 0.62, material: 'wood', look: 'foliage', color: 0x3d6b3a };
LEGACY[ST.round] = { breaks: 'topple', collider: 'trunk', ignite: -1, height: 7.5, trunkR: 0.48, trunkH: 4, tough: 1, through: 0.6, material: 'wood', look: 'foliage', color: 0x5a8f3c };
LEGACY[ST.bush] = { breaks: 'pop', collider: 'none', height: 1.3, material: 'foliage', look: 'foliage', touch: true, color: 0x5f9a50 };
LEGACY[ST.rock] = { breaks: 'shatter', collider: 'none', height: 1.2, material: 'rock', look: 'stone', color: 0x9a948c };
LEGACY[ST.fence] = { breaks: 'shatter', collider: 'none', height: 1.3, material: 'wood', look: 'wood', touch: true, color: 0x9a7a55 };
LEGACY[ST.rotor] = { breaks: 'none', collider: 'none', height: 40, material: 'metal', look: 'glass', color: 0xf4f6f8 };
LEGACY[ST.farmhouse] = { breaks: 'squash', collider: 'box', ignite: 34, height: 9, tough: 3, through: 0.35, material: 'wood', look: 'wood', color: 0xe8d6b8 };
LEGACY[ST.barn] = { breaks: 'squash', collider: 'box', ignite: 30, height: 10, tough: 3, through: 0.35, material: 'wood', look: 'wood', color: 0xb2553f };
LEGACY[ST.house] = { breaks: 'squash', collider: 'box', ignite: 34, height: 8, tough: 3, through: 0.35, material: 'concrete', look: 'wood', color: 0xf2e3cc };
LEGACY[ST.cabin] = { breaks: 'squash', collider: 'box', ignite: 26, height: 5, tough: 2, through: 0.45, material: 'wood', look: 'wood', color: 0x8a6a48 };
LEGACY[ST.turbine] = { breaks: 'topple', collider: 'trunk', height: 62, trunkR: 2.1, trunkH: 30, tough: 7, through: 0.15, material: 'metal', look: 'glass', color: 0xf4f6f8 };
LEGACY[ST.pylon] = { breaks: 'none', collider: 'none', height: 34, material: 'metal', look: 'glass', color: 0x8a8f96 };
LEGACY[ST.cable] = { breaks: 'none', collider: 'none', height: 1, material: 'metal', look: 'glass', color: 0x40444a };
LEGACY[ST.palm] = { breaks: 'topple', collider: 'trunk', ignite: -1, height: 9, trunkR: 0.3, trunkH: 4, tough: 1, through: 0.66, material: 'wood', look: 'foliage', color: 0x6a9a48 };
LEGACY[ST.boulder] = { breaks: 'shatter', collider: 'hull', height: 3, tough: 2.2, through: 0.3, material: 'rock', look: 'stone', color: 0x9a948c };
LEGACY[ST.hay] = { breaks: 'pop', collider: 'none', ignite: 18, height: 1.6, material: 'foliage', look: 'foliage', touch: true, color: 0xe2c46a };

// rotor (B02 windmill sails): breaks only with the thing it is attached to (COMPANIONS)
const MAT_BREAK: Record<ModelRecipe['mat'], BreakMode> = { foliage: 'topple', rock: 'shatter', glass: 'shatter', glow: 'pop', solid: 'squash', rotor: 'none' };
const MAT_SURF: Record<ModelRecipe['mat'], SurfaceMaterial> = { foliage: 'wood', rock: 'rock', glass: 'glass', glow: 'plastic', solid: 'concrete', rotor: 'wood' };

function lookOfRecipe(key: string, r: ModelRecipe, mode: BreakMode): DebrisLook {
  if (mode === 'pop') return key.startsWith('candy') ? 'candy' : 'voxel';
  if (key.startsWith('candy.') && r.mat !== 'foliage') return 'candy'; // T4 hook (B18): every sugarlands thing breaks into candy chips
  return r.mat === 'glass' ? 'crystal' : r.mat === 'glow' ? 'glass' : r.mat === 'foliage' ? 'foliage' : r.mat === 'rock' ? 'stone' : 'wood';
}

/** The trunk of a recipe: its first cylinder standing on the ground (else 6 % of the height wide, half as tall). */
function trunkOf(r: ModelRecipe): [number, number] {
  for (const p of r.parts ?? []) {
    if (p.prim !== 'cyl' || (p.at?.[1] ?? 0) > 0.5) continue;
    const rad = Math.max(p.size[0] ?? 0.3, p.size[1] ?? 0.3);
    const h = p.size[2] ?? r.height * 0.5;
    return [Math.max(0.15, rad), Math.max(1, h)];
  }
  return [Math.max(0.2, r.height * 0.06), Math.max(1, r.height * 0.5)];
}

/** Colour of a recipe's biggest non-minor part (debris, dust). */
function colorOf(r: ModelRecipe): number {
  let best = 0x9a948c;
  let bv = -1;
  for (const p of r.parts ?? []) {
    if (p.minor) continue;
    const a = p.size[0] ?? 1;
    const b = p.size[1] ?? a;
    const c = p.size[2] ?? a;
    const v = Math.abs(a * b * c);
    if (v > bv) {
      bv = v;
      best = p.color;
    }
  }
  return best;
}

/** First rule per model type, draw radius (max over rules) and the model types of each biome. */
export const MODEL_RULE: (ScatterRule | null)[] = new Array(MODEL_COUNT).fill(null);
/** B02: companion model types per type (`ScatterRule.attach`: windmill → its sails); instance i pairs with instance i. */
export const COMPANIONS: (number[] | null)[] = new Array(MODEL_COUNT).fill(null);
export const MODEL_RADIUS = new Float32Array(MODEL_COUNT);
export const BIOME_MODELS: number[][] = BIOMES.map(() => []);
{
  BIOMES.forEach((d, bi) => {
    const add = (t: number) => {
      if (t >= ST_COUNT && !BIOME_MODELS[bi].includes(t)) BIOME_MODELS[bi].push(t);
    };
    if (d.scatter !== TEMPERATE_SCATTER) {
      for (const r of d.scatter) {
        const t = modelIndex(d.key, r.model);
        if (t < 0) continue;
        if (!MODEL_RULE[t]) MODEL_RULE[t] = r;
        MODEL_RADIUS[t] = Math.max(MODEL_RADIUS[t], r.radius);
        add(t);
        for (const a of r.attach ?? []) {
          const ct = modelIndex(d.key, a.model);
          if (ct < 0) continue;
          const list = (COMPANIONS[t] ??= []);
          if (!list.includes(ct)) list.push(ct);
          MODEL_RADIUS[ct] = Math.max(MODEL_RADIUS[ct], r.radius);
          add(ct);
        }
      }
    }
    for (const cl of d.clusters) for (const p of cl.parts) add(modelIndex(d.key, p.model));
  });
  for (let t = ST_COUNT; t < MODEL_COUNT; t++) if (!(MODEL_RADIUS[t] > 0)) MODEL_RADIUS[t] = 600;
}

/** Behaviour of every model type. */
export const BEHAVIOUR: readonly ModelBehaviour[] = MODEL_KEYS.map((key, t): ModelBehaviour => {
  const base: ModelBehaviour = {
    breaks: 'none',
    collider: 'none',
    bounce: 0,
    ignite: 0,
    height: 4,
    trunkR: 0.3,
    trunkH: 2,
    tough: 1,
    through: 0.5,
    material: 'wood',
    look: 'wood',
    color: 0x9a948c,
    touch: false,
    structure: ST_IS_STRUCTURE[t],
    rule: MODEL_RULE[t],
  };
  if (t < ST_COUNT) return { ...base, ...LEGACY[t] };
  const r = MODEL_RECIPES[t];
  if (!r) return base;
  const rule = MODEL_RULE[t];
  const breaks = rule?.breaks ?? r.breaks ?? MAT_BREAK[r.mat];
  const collider = rule?.collider ?? r.collider ?? (ST_IS_STRUCTURE[t] ? 'box' : 'none');
  const [trunkR, trunkH] = trunkOf(r);
  const tough = r.tough !== undefined ? Math.max(0.5, Math.min(8, r.tough)) : Math.max(1, Math.min(8, r.height / 9));
  return {
    ...base,
    breaks,
    collider,
    bounce: Math.max(0, Math.min(1, rule?.bounce ?? r.bounce ?? 0)),
    ignite: Math.max(0, rule?.ignite ?? r.ignite ?? 0),
    height: r.height,
    trunkR,
    trunkH: Math.min(trunkH, r.height),
    tough,
    through: Math.max(0.1, Math.min(0.8, 0.75 - 0.05 * r.height)),
    material: MAT_SURF[r.mat],
    look: lookOfRecipe(key, r, breaks),
    color: colorOf(r),
  };
});

/** Ignition speed of a type (m/s; Infinity = never). */
export function igniteSpeed(t: number): number {
  const v = BEHAVIOUR[t]?.ignite ?? 0;
  if (v < 0) return CONFIG.terrain.scatter.igniteSpeed > 0 ? CONFIG.terrain.scatter.igniteSpeed : Infinity;
  return v > 0 ? v : Infinity;
}

/** Types that may get colliders near the player / drive-through breaks (scanned by ScatterColliders). */
export const COLLIDER_TYPES: readonly number[] = BEHAVIOUR.map((b, t) => (b.collider !== 'none' ? t : -1)).filter((t) => t >= 0);
export const TOUCH_TYPES: readonly number[] = BEHAVIOUR.map((b, t) => (b.touch && b.breaks !== 'none' ? t : -1)).filter((t) => t >= 0);
