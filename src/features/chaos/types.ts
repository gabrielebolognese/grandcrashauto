import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { RoadEdge, RoadGraph } from '../../world/types';

/**
 * F06 · Chaos director: public types. Other features add their own disasters with `registerChaosEvent` (registry.ts)
 * from their own folders; the director schedules, places, announces and films them. Coordinates are LOCAL unless
 * a field says ABSOLUTE.
 */

export const LEVEL_IDS = ['calm', 'lively', 'wild', 'mayhem', 'apocalypse'] as const;
export const LEVEL_LABELS = ['Calm', 'Lively', 'Wild', 'Mayhem', 'Apocalypse'] as const;
export type ChaosLevel = 0 | 1 | 2 | 3 | 4;

/** A road point the placer snapped to (city streets or the highway network). */
export interface RoadHit {
  graph: RoadGraph;
  edge: RoadEdge;
  /** Segment index (points[seg] → points[seg + 1]) and the parameter along it. */
  seg: number;
  t: number;
  highway: boolean;
}

/** Where an event happens. The director's placer fills it; an entry's own `place` may refine it. */
export interface ChaosWhere {
  /** LOCAL point on the ground / water / road (y = the surface there). */
  position: THREE.Vector3;
  /** Unit XZ direction: along the road (road placements, pointing away from the player), else player → point. */
  dir: THREE.Vector3;
  road: RoadHit | null;
  water: boolean;
  /** Horizontal distance to the player when placed (m). */
  dist: number;
  /** "Chaos favours you": aimed at the player's surroundings. */
  near: boolean;
  /** The player was flying (placements are 300–2500 m out). */
  flying: boolean;
  /** For the ticker: "on Coral Avenue", "in the farmland", "on Highway 7". */
  label: string;
}

/** What the director's placer looks for. */
export type PlaceKind = 'any' | 'ground' | 'land' | 'water' | 'road' | 'street' | 'highway';

export interface PlaceRequest {
  kind: PlaceKind;
  /** Distance band (m) instead of the level default. */
  range?: readonly [number, number];
  /** May land within 40 m of the player. */
  nearMiss?: boolean;
  /** Chaos favours you: the player's surroundings (the road ahead, what you fly toward). */
  near?: boolean;
  /** A fixed LOCAL point (commands: at X Z / ahead N): snapped to the kind, distance rules ignored. */
  at?: THREE.Vector3 | null;
}

/** A started event: how long it counts as running (max concurrent, combos, gca state). */
export interface ChaosRun {
  /** Seconds (game time) it counts as running, unless alive() ends it sooner. */
  duration: number;
  /** Live position (LOCAL) for combos / the gca state; default = the placement. */
  position?: THREE.Vector3 | null;
  alive?(): boolean;
  /** `chaos stop` ends running events (R never does). */
  cancel?(): void;
  /** Replaces the entry's headline for the ticker. */
  headline?: string;
  /** Opaque payload for combos (the falling plane's sky-plane id, a meteor's impact time…). */
  ref?: unknown;
}

export interface ChaosRunOpts {
  level: ChaosLevel;
  /** Triggered by hand (command / god menu / fireAll), not by the scheduler. */
  manual: boolean;
  /** 0.6 (Lively) … 1.6 (Apocalypse): sizes, counts, blast tiers. */
  power: number;
  /** Free word from `chaos event <id> <variant>` (meteor size…). */
  variant: string;
  /** The director's clock now (game s; `ChaosRunning.startedAt` / `until` use the same clock). */
  now: number;
  /** Run `fn` after `seconds` of GAME time at `at` (kept in ABSOLUTE coordinates: floating-origin safe); fn gets the
   * point back in LOCAL coordinates. Pending jobs survive R (they belong to a running event). */
  after(seconds: number, at: THREE.Vector3, fn: (p: THREE.Vector3) => void): void;
}

/** One entry of the chaos catalogue (spec F06: { id, title, weight, minLevel, cooldown, needs, place, run }). */
export interface ChaosEventDef {
  /** Short word used by `chaos event <id>`: 'meteor', 'gasmain', 'tornado'… */
  id: string;
  title: string;
  icon: string;
  /** Owner feature folder. */
  feature: string;
  /** Relative pick weight (the level that introduces an event favours it ×2). */
  weight: number;
  /** First level it appears at (1 Lively … 4 Apocalypse). */
  minLevel: 1 | 2 | 3 | 4;
  /** Seconds before it may be picked again (manual triggers ignore it). */
  cooldown: number;
  /** Its feature is loaded and it can run now (skipped otherwise). */
  needs?(ctx: GameContext): boolean;
  /** The director's placer kind (default 'ground'), or an own placer filling `out` (false = cannot place now). */
  place?: PlaceKind | ((ctx: GameContext, req: PlaceRequest, out: ChaosWhere) => boolean);
  /** Distance band (m) on the ground / when flying, instead of the defaults (150–900 / 300–2500). */
  range?: readonly [number, number];
  rangeFlying?: readonly [number, number];
  /** May happen within 40 m of the player. */
  nearMiss?: boolean;
  /** May be a "chaos favours you" event (default true). */
  favour?: boolean;
  /** Ticker line without the "BREAKING" tag: a string, or built from the placement. */
  headline?: string | ((w: ChaosWhere) => string);
  /** Start it. null = it could not start (the director tries another entry). */
  run(ctx: GameContext, where: ChaosWhere, o: ChaosRunOpts): ChaosRun | null;
  /** Replace an entry with the same id (F13 replacing the built-in quake fallback). */
  override?: boolean;
  /** One "Trigger now" button in Tab → Chaos (default true). */
  menu?: boolean;
}

/** What the director knows about a running event (combos receive these). */
export interface ChaosRunning {
  readonly key: number;
  readonly id: string;
  readonly def: ChaosEventDef;
  /** LOCAL (shifted with the floating origin). */
  readonly position: THREE.Vector3;
  /** The event's own live position (a falling plane), else null: use `live ?? position`. */
  readonly live: THREE.Vector3 | null;
  readonly where: ChaosWhere;
  readonly startedAt: number;
  until: number;
  run: ChaosRun | null;
  combos: number;
}

/**
 * Chaos combo: when an event of kind `a` starts within `radius` m (horizontal) of a running `b` (or the other way
 * round), `run` may fire once for that pair. '*' matches any event.
 */
export interface ChaosCombo {
  id: string;
  a: string;
  b: string;
  title: string;
  /** Default CONFIG.features.chaos.comboRadius (300 m). */
  radius?: number;
  /** 0..1, default 1. */
  chance?: number;
  /** `first` = the event of kind a, `second` = the one of kind b. Return false if it could not happen. */
  run(ctx: GameContext, first: ChaosRunning, second: ChaosRunning, o: ChaosRunOpts): boolean;
}

/** Public API: ctx.features.chaos (G09 rate, E08 fireAll, F14 level, Y13 shares the ticker). */
export interface ChaosApi {
  readonly level: ChaosLevel;
  setLevel(level: ChaosLevel, quiet?: boolean): void;
  /** G09's chaos slider (0–3): multiplies the event rate. */
  rateScale: number;
  /** Start one event now (at a LOCAL point, or placed by the director). '' = ok, else 'error: …'. */
  trigger(id: string, o?: { at?: THREE.Vector3 | null; near?: boolean; variant?: string }): string;
  /** E08: one of everything that can run, staggered, near you. Returns how many were queued. */
  fireAll(): number;
  /** Stop running events and clear pending ones (the level stays). */
  stopAll(): void;
  /** One BREAKING line in the ticker (Y13 live news shares it). */
  news(text: string, tag?: string): void;
  ticker: boolean;
  readonly running: readonly ChaosRunning[];
  /** Seconds until the next scheduled event (null: Calm / paused). */
  readonly nextIn: number | null;
}

declare module '../../core/events' {
  interface GameEvents {
    /** F06: a chaos event started (F03 films it, Y13 counts it, F14 stingers). position LOCAL. */
    chaosEvent: { id: string; position: THREE.Vector3; level: number };
    /** F06: the chaos level changed (F14 music: 4 = 'epic', F11 sirens bed). */
    'chaos.level': { level: number; name: string };
    /** F06: a combo fired ("lightning hits the falling jet"). position LOCAL. */
    'chaos.combo': { id: string; position: THREE.Vector3 };
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    chaos: ChaosApi;
  }
}
