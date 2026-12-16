import { defineFeatureConfig } from '../../game/features';

/** X05 airstrikes tunables: CONFIG.features.airstrikes (live in ?debug). Read at use time. */
export const ACFG = defineFeatureConfig('airstrikes', {
  artillery: {
    /** Shells of a barrage called on a spot / by command (the spec's 24), clamped to [minCount, maxCount]. */
    count: 24,
    minCount: 8,
    maxCount: 60,
    /** Low quality: at most this many shells per barrage. */
    lowMax: 30,
    /** Length of a barrage called on a spot / by command (m), clamped to [minLength, maxLength]. */
    length: 400,
    minLength: 100,
    maxLength: 3000,
    /** Drawn map lines: one shell every this many metres. */
    spacing: 17,
    /** Seconds between impacts while it walks (24 shells → 12 s). */
    gap: 0.5,
    /** Seconds a shell is visible (spawned on its descending arc) before it lands. */
    flightS: 1.6,
    /** Arrival: angle below the horizon (deg) and speed (m/s) at impact. */
    arrivalDeg: 65,
    arrivalSpeed: 280,
    /** ± m of scatter around each impact point on the line. */
    jitter: 10,
    /** The ranging round: one shell (white smoke) lands first, then FIRE FOR EFFECT. */
    spotter: true,
    /** s from the call to the ranging round's impact, then to the first round of the barrage. */
    spotS: 3.4,
    ffeS: 3.0,
    /** s from the call to the first impact without a ranging round. */
    leadS: 3.0,
    /** A shell landing this close to you (m) flashes DANGER CLOSE. */
    dangerClose: 60,
    /** The first barrage impact within this distance of the camera (m) dips into slow-mo. */
    slowMoNear: 320,
    slowMoScale: 0.45,
    slowMoS: 1.1,
    /** Barrages at once (a new one beyond it is refused). */
    maxActive: 4,
  },
  /** Whistles + the distant battery (tiny synth on the game's AudioContext). */
  sound: true,
  volume: 1,
});
