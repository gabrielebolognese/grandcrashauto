import { CONFIG } from '../config';
import { reportError } from '../core/debugOverlay';
import type { GameContext, GameSystem } from './contracts';

/**
 * Z00 · Feature plug-ins. A feature is a folder `src/features/<name>/` whose `index.ts` calls `registerFeature()`.
 * Game.ts discovers every folder (src/game/loadFeatures.ts, import.meta.glob), creates the features in a
 * deterministic order (slot, order, name), splices them into the update loop and inits them after the core systems.
 * See src/features/_template/index.ts for the whole pattern. Owner: T1 (core). Names below are FROZEN.
 */

/** Where a feature's update runs in the frame: after the npcs (before the player vehicle / planes step), after the
 * vehicles + planes + towers, after the camera + walker + missiles, or with the effects (before audio). */
export type FeatureSlot = 'preVehicle' | 'postVehicle' | 'postCamera' | 'fx';

export interface FeatureSystem extends GameSystem {
  /** Every frame in EVERY state (menus, pause, garage), after ui.update: overlays, god menu. realDt = unscaled. */
  uiUpdate?(realDt: number): void;
}

export interface FeatureDef {
  /** Folder name, unique ('hero', 'god', 'traffic'). Namespace of its actions / HUD buttons / events / config. */
  name: string;
  /** Feature IDs implemented here: ['H01', 'H02'] (Codex / health completeness). */
  ids?: string[];
  slot: FeatureSlot;
  /** Inside the slot, default 0 (lower first). */
  order?: number;
  /** Cheap (constructors, registrations); real work in init(). May assign `ctx.<service>` (optional members).
   * Required for 'boot' features; a 'firstUse' feature gives `module` instead (or both: create = the boot stub). */
  create?(ctx: GameContext): FeatureSystem;
  /**
   * Z12 · load time: 'boot' (default) = created + inited at boot. 'firstUse' = the heavy code is a separate chunk:
   * index.ts stays tiny and registers its registry entries (playables, spawnables, codex, god items, commands) eagerly
   * with `feature: '<name>'`: core loads the chunk before any of them runs (src/game/lazy.ts; code that calls the
   * feature directly uses `ctx.lazy.load('<name>', then)`). Prefetched in idle time 3 s after the title (not on
   * save-data / 2g / 3g links). ?agent / ?rec / ?debug / ?only create it at boot like any other (`?lazy` = don't).
   */
  load?: 'boot' | 'firstUse';
  /** Z12: the lazy module, e.g. `module: () => import('./Heavy')` whose default export is `(ctx) => FeatureSystem`. */
  module?: () => Promise<{ default: (ctx: GameContext) => FeatureSystem }>;
  /** Z12: lazy features that only make sense together ('hero' = Kestrel + his 13 power packs): one loads, all load,
   * the member named like the group first. */
  group?: string;
  /** Z12: load at boot anyway for this visit (a share link, a saved character that is worn from the first frame). */
  bootIf?: (params: URLSearchParams, ctx: GameContext) => boolean;
}

/**
 * Augmentable map of public feature APIs:
 *   declare module '../../game/features' { interface FeatureMap { hero: HeroApi } }
 * Game fills `ctx.features[name]` with each created system, unless create() put its own API object there: that one stays.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface FeatureMap {}

const defs: FeatureDef[] = [];
const SLOT_RANK: Record<FeatureSlot, number> = { preVehicle: 0, postVehicle: 1, postCamera: 2, fx: 3 };

export function registerFeature(def: FeatureDef): void {
  if (!def || typeof def.name !== 'string' || !def.name || (typeof def.create !== 'function' && typeof def.module !== 'function')) {
    reportError('[registry] registerFeature: needs { name, slot, create } (or load: "firstUse" + module)', def?.name);
    return;
  }
  if (!(def.slot in SLOT_RANK)) {
    reportError(`[registry] feature "${def.name}": unknown slot "${String(def.slot)}" (preVehicle | postVehicle | postCamera | fx)`);
    return;
  }
  const prev = defs.find((d) => d.name === def.name);
  if (prev) {
    reportError(`[registry] duplicate feature name "${def.name}" (ids ${prev.ids?.join(',') || '-'} vs ${def.ids?.join(',') || '-'}): the second one is ignored`);
    return;
  }
  for (const id of def.ids ?? []) {
    const other = defs.find((d) => d.ids?.includes(id));
    if (other) reportError(`[registry] feature ID ${id} claimed by both "${other.name}" and "${def.name}"`);
  }
  defs.push(def);
  defs.sort(compareFeatures);
}

/** Update order: slot, order, name. */
export function compareFeatures(a: FeatureDef, b: FeatureDef): number {
  return SLOT_RANK[a.slot] - SLOT_RANK[b.slot] || (a.order ?? 0) - (b.order ?? 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** Every registered feature, sorted by (slot, order, name). */
export function featureList(): readonly FeatureDef[] {
  return defs;
}

const configDefaults = new Map<string, Record<string, unknown>>();

/**
 * Registers CONFIG.features[name] = defaults and returns THAT object (live-tunable in the ?debug panel: read its
 * values at use time, never cache them). Call it at module level of your feature's config.ts.
 */
export function defineFeatureConfig<T extends Record<string, unknown>>(name: string, defaults: T): T {
  const all = CONFIG.features;
  if (all[name]) {
    reportError(`[registry] duplicate feature config "${name}": the second definition is ignored`);
    return all[name] as T;
  }
  all[name] = defaults;
  try {
    configDefaults.set(name, JSON.parse(JSON.stringify(defaults)));
  } catch {
    /* non-JSON values: no reset for this block */
  }
  return defaults;
}

/** JSON snapshot of each feature config's defaults (debug panel "reset"). */
export function featureConfigDefaults(): ReadonlyMap<string, Record<string, unknown>> {
  return configDefaults;
}

/** ?only=hero,god (create only these) and ?no=traffic (skip these): kill switches to bisect 8 lanes. */
export function featureFilter(search: string = typeof location !== 'undefined' ? location.search : ''): (name: string) => boolean {
  const p = new URLSearchParams(search);
  const list = (k: string) => (p.get(k) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const only = p.has('only') ? list('only') : null;
  const no = list('no');
  return (name) => (!only || only.includes(name)) && !no.includes(name);
}
