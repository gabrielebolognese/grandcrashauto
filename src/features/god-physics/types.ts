import type * as THREE from 'three';

/**
 * G09 · Physics sliders: public types. `ctx.physicsSliders` (OPTIONAL member, Z00 rule: consumers read
 * `ctx.physicsSliders?.values.explosion ?? 1` at use time). Feature 'physicsSliders', folder src/features/god-physics.
 */

/** The seven sliders. bounce 0 = off (creators keep their own restitution). */
export interface SliderValues {
  /** × Earth gravity, 0.17–3 (CONFIG.physics.gravity = −14 × g, CONFIG.planes.gravity = 9.81 × g). */
  gravity: number;
  /** × game speed, 0.1–2 (a 'physics' time hold; F08 bullet time / menus still win with their lower holds). */
  time: number;
  /** × explosion impulse (radius × p^⅓), 0.25–4: D01, X01, F01 fireballs, plane breakup blasts, ragdoll launches. */
  explosion: number;
  /** Ragdoll floppiness 0–1 (0.5 = stock): 0 = stiff, flailing, hard to knock out · 1 = limp from the first touch. */
  floppy: number;
  /** Debris lifetime (s), 2–60: D01 / D02 debris, sky-traffic wrecks (× life / 8). */
  debris: number;
  /** × chaos event rate (F06 `rateScale`), 0–3. */
  chaos: number;
  /** Restitution override 0–0.9 for debris, props, ragdolls and wreck pieces (0 = off). */
  bounce: number;
}

export type SliderKey = keyof SliderValues;

/** Preset-only multipliers (no sliders): they stay on while that preset is the base world, even after a tweak. */
export interface PhysicsExtras {
  /** × D02 building chunk hit points (Glass City 0.3). */
  buildingHealth: number;
  /** × glass damage / break reach (Glass City 2). */
  glassBreak: number;
  /** × linear drag on debris / props / wreck pieces / ragdolls (Feather World 3). */
  drag: number;
  /** × body caps (Heavy Metal 1.5): D01 desktop debris + CONFIG.physics.budget.capScale (Z05). */
  bodyCaps: number;
}

export type PresetId = 'earth' | 'moon' | 'blockbuster' | 'glass' | 'feather' | 'heavy' | 'rubber';

export interface GravityZoneOpts {
  /** Show the dome (default: radius ≤ 2 km). */
  dome?: boolean;
  /** Who asked (agent state / map): 'god', 'x06.gravitybomb', 'e09.moonfall'… */
  source?: string;
  /** Lift standing people off their feet and wake traffic cars inside (default: scale ≤ 0.2). */
  lift?: boolean;
}

export interface GravityZoneInfo {
  id: number;
  /** ABSOLUTE centre. */
  ax: number;
  ay: number;
  az: number;
  radius: number;
  scale: number;
  /** Seconds left (game time), Infinity = until removed. */
  left: number;
  bodies: number;
  source: string;
}

export interface IPhysicsSliders {
  /** Live values (tweened while a preset applies). Read at use time; never cache. */
  readonly values: Readonly<SliderValues>;
  /** Restitution override while Bounce is on, else null (D01 / props / C03 / breakup read it at body creation). */
  readonly bounce: number | null;
  /** The preset that is the base world now ('earth' = stock), and whether a slider moved since. */
  readonly presetId: PresetId;
  readonly tweaked: boolean;
  readonly extras: Readonly<PhysicsExtras>;
  /** True while every value is stock and no zone is live. */
  readonly earth: boolean;
  /** Set some sliders (clamped to their ranges). tween = ease over CONFIG tweenS (default: immediate). */
  set(p: Partial<SliderValues>, tween?: boolean): void;
  /** Apply a preset by id or alias ('moon', 'glass city', 'heavy metal'…), eased in. Returns false when unknown. */
  preset(name: string, quiet?: boolean): boolean;
  /** Back to the boot values, zones off. */
  resetEarth(quiet?: boolean): void;
  /**
   * A bubble of scaled gravity: bodies inside get gravity scale × `scale` (stored and restored exactly on exit /
   * removal), C03 ragdolls and the walker read it through gravityAt. `center` is LOCAL (scene coordinates; stored
   * ABSOLUTE). Up to 4 live (the oldest goes). Returns the zone id.
   */
  gravityZone(center: THREE.Vector3, radius: number, scale: number, seconds?: number, opts?: GravityZoneOpts): number;
  removeZone(id: number): void;
  /** Remove every zone (scales restored at once). */
  clearZones(): void;
  readonly zones: readonly GravityZoneInfo[];
  /** Number of live zones (0 = gravityAt is 1 everywhere: check it first in hot loops). */
  readonly zoneCount: number;
  /** Product of the scales of the zones containing this LOCAL point (1 outside every zone). */
  gravityAt(x: number, y: number, z: number): number;
}

declare module '../../game/contracts' {
  interface GameContext {
    /** G09 physics sliders (feature 'physicsSliders'). Optional: the feature may be off (?no=physicsSliders). */
    physicsSliders?: IPhysicsSliders;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** G09: any slider / preset change (also every frame of a preset's 0.6 s tween). The payload object is reused. */
    physicsTuned: { values: Readonly<SliderValues>; preset: PresetId };
    /** G09: a gravity zone appeared / ended. */
    'physicsSliders.zone': { id: number; on: boolean; scale: number; radius: number; position: THREE.Vector3 };
  }
}
