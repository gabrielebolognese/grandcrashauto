import { defineFeatureConfig } from '../../game/features';

/** X03 guns tunables: CONFIG.features.guns (live in ?debug). Read at use time. */
export const GCFG = defineFeatureConfig('guns', {
  /** Rounds in flight at once (ring; an overflowing slot lands its hit at once). */
  ringCap: 128,
  /** A hit lands after dist / this (m/s), at most maxDelay s late (the tracer arrives then). */
  roundSpeed: 1000,
  maxDelay: 0.6,
  /** People along the ray (they have no colliders) are tested up to this far (m). */
  personRange: 400,
  /** A person hit by a round: knocked over / shoved at this speed (m/s). No blood. */
  personKick: 6.5,
  /** Impact fx (sparks / dust / shards / splashes) per second per weapon; the rest leave only a hole + damage. */
  fxPerS: { low: 15, medium: 30, high: 30 },
  /** Tracer streak (m) and width (m): the river of light. */
  tracerLen: 7,
  tracerWidth: 0.15,
  /** Ricochets: metal / stone hit at a grazing angle below grazeDeg skips off (±jitterDeg); continueP of those fly
   * on as a new ray (≤ 1 bounce, range m, damage × dmgK). */
  ricochet: { grazeDeg: 20, jitterDeg: 8, continueP: 0.3, range: 200, dmgK: 0.5, speed: 650 },
  /** Sustained fire on one spot of a wall: `seconds` of fire within `radius` m (decaying decay s/s when idle) punches
   * a breach (D01 'impact', dp over breachR m). */
  breach: { seconds: 3, radius: 1.3, decay: 0.8, dp: 900, breachR: 2.1 },
  /** Facade hits: chance a wall cell is a window (glass towers / brick / other), cell size (m). */
  windows: { glass: 0.92, brick: 0.45, other: 0.62, floorH: 3.3, colW: 1.9, minY: 2.2 },
  /** Brass casings per quality, lying time (s) before they fade, fade time. */
  casings: { low: 96, medium: 160, high: 256, lieS: 8, fadeS: 1, size: 1.8 },
  /** Bullet holes per quality, life (s), fade (s). */
  decals: { low: 64, medium: 128, high: 256, lifeS: 30, fadeS: 4 },
  /** Muzzle flash life (s) and size (m per mm of calibre). */
  flash: { life: 0.04, sizePerMm: 0.075 },
  /** Smoke wisp every n s while a gun fires. */
  smokeEvery: 0.5,
  /** At night every n-th round strobes a pooled light (0 = never). */
  nightStrobeEvery: 4,
  /** Hood guns: deploy time (s); they stay out idleS after the last shot (or while ALT aims) + foldDelayS, then fold;
   * yaw / pitch limits (deg), track speed. */
  hood: { deployS: 0.3, idleS: 3, foldDelayS: 2, yawDeg: 28, pitchUpDeg: 24, pitchDownDeg: 8, track: 14 },
  /** Soft target scan (twin MG auto-aim) per second. */
  softScanHz: 5,
  /** Built-in synth sounds (ricochet whine, minigun motor, brass tinkle, hood clack, breach crunch). */
  sound: true,
  volume: 0.7,
});
