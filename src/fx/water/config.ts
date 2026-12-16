import { defineFeatureConfig } from '../../game/features';

/**
 * F09 · CONFIG.features.waterfx (live in ?debug). The fx module owns the impact classes + ring waves (they work for
 * every `fx.splash` caller); src/features/waterfx adds the event dispatch, skipping, sinking, the nuke hole and the
 * water hammer. Meteors (F04) skip their own water fallback when this block exists.
 */
export const WFX = defineFeatureConfig('waterfx', {
  /** Impact classes by splash size S (fx.splash size) and speed (m/s): the first class whose minimums are met wins. */
  classes: {
    cataclysm: { minSize: 40, minSpeed: 0 },
    huge: { minSize: 11, minSpeed: 18 },
    big: { minSize: 2.6, minSpeed: 12 },
  },
  /** Spray curtain (crescent of tall sheets ahead of the impact): arc length (m) and hang time per class. */
  curtain: { bigArc: 22, hugeArc: 120, hangS: 1.5, heightK: 0.75 },
  /** Cataclysm: column height (m) from size, dome = domeK × column, rings. */
  cataclysm: { columnMin: 300, columnMax: 900, domeK: 0.6, steamHeight: 400 },
  /** Fish thrown by huge+ impacts (count range; medium quality halves, low none). */
  fish: { huge: [20, 40] as [number, number], cataclysm: [50, 80] as [number, number], landSplash: 0.5 },
  /** Ring waves: per class [count, amplitude m, width m, speed m/s, life s]; slots per quality (phones: mobile). */
  rings: {
    splash: [1, 0.3, 3, 5, 6] as number[],
    big: [2, 0.6, 6, 9, 12] as number[],
    huge: [3, 1.5, 12, 14, 20] as number[],
    cataclysm: [5, 6, 30, 25, 30] as number[],
    /** seconds between the rings of one impact; amplitude × decay per extra ring */
    every: 0.9,
    decay: 0.7,
    slots: { low: 2, medium: 4, high: 8 } as Record<string, number>,
    mobile: 2,
    /** foam strength on the crests, lift above the water (m), shading */
    foam: 1,
  },
  /** Events: waterImpact for class ≥ big, deduped within this many s / m. */
  dedupeS: 0.3,
  dedupeM: 40,
  /** Skipping (cars, planes, wreck pieces, traffic): angle to the surface (deg), speed (m/s), bounce, skips. */
  skip: { maxAngle: 12, minSpeed: 22, restitution: 0.45, keep: 0.8, maxSkips: 4, maxBank: 25, minUp: 2.5 },
  /** Sinking: buoyancy lost over [min, max] s, bubbles every s, depth (m) at which a body is put to sleep. */
  sink: { minS: 4, maxS: 10, bubbleEvery: 0.3, hideDepth: 25, drag: 1.4, tilt: 0.35 },
  /** Nuke on water: the hole (s, radius m) and the water hammer reach (m) of a cataclysm. */
  hole: { seconds: 15, radius: 140 },
  hammer: { reach: 300, up: 9, out: 7, shipPush: 10, shipRoll: 1.6 },
  /** Rings reaching a shore: spray up the beach + push parked cars inland (m/s). */
  shore: { enabled: true, push: 3.5, minAmp: 0.5 },
});

export type WaterFxCfg = typeof WFX;
