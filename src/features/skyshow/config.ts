import { defineFeatureConfig } from '../../game/features';

/** Y14 sky shows: CONFIG.features.skyshow (live in ?debug). Read at use time. */
export const SCFG = defineFeatureConfig('skyshow', {
  balloons: {
    /** Balloons per fiesta by quality (high / medium / low). */
    count: { high: 60, medium: 40, low: 24 },
    /** Fixed fiesta site (ABSOLUTE, until W03 biome sites): 2 km north of the city. */
    siteAx: 0,
    siteAz: -2600,
    /** The fixed site runs while the camera is within `activeKm` (and stops beyond `dropKm`). */
    activeKm: 18,
    dropKm: 24,
    /** At most this many fiestas at once (the fixed site counts). */
    maxFiestas: 3,
    /** Launch field grid spacing (m) in ascension mode / glow mode (≤ fireJump: the fire jumps across the field). */
    spacing: 34,
    glowSpacing: 21,
    /** Inflation (s), waves of `waveSize` every `waveGap` s. */
    inflateS: 40,
    waveSize: 10,
    waveGap: 20,
    /** Vertical speed: eases (tau s) to ±vMax toward the target altitude (m over the field, min / max). */
    tau: 8,
    vMax: 3,
    altMin: 200,
    altMax: 1500,
    /** Drift: wind × (1 + h / windH), turned `shearDeg` per 1000 m; a calm sky still drifts `minWind` m/s. */
    windH: 600,
    shearDeg: 35,
    minWind: 3.2,
    maxDrift: 22,
    /** Flight length (s) before they land, deflate and relaunch. */
    flightS: 900,
    /** Night glow: burners pulse together every `pulseS` s; a ripple runs across the field every `rippleS` s. */
    pulseS: 1.2,
    rippleS: 11,
    /** Hits: pierced envelopes deflate over 4–8 s and fall at `fallPierced` m/s; burning ones burn in `burnS` s. */
    fallPierced: 12,
    burnS: 3,
    /** Fire jumps to envelopes within `fireJump` m after 2–4 s. */
    fireJump: 25,
    /** Propane tanks: blast radius (m), mid-air chance when the envelope burns. */
    tankRadius: 8,
    tankAirChance: 0.4,
    /** A basket hit faster than this (m/s) tears a wing tip off. */
    basketTear: 50,
    /** Wrecks on the ground stay this long (s) before the balloon relaunches at the site. */
    wreckS: 75,
    /** People thrown out of a hit basket (C03 ragdolls) per balloon, at most `ragdollCap` per 10 s per fiesta. */
    people: 3,
    ragdollCap: 14,
  },
  airshow: {
    /** Show speed (m/s) per team: the geometry scales with it (jets fly a 3 km box, the props a smaller one). */
    jetSpeed: 140,
    propSpeed: 56,
    /** Half length of a pass (m at jet speed) and the crowd line's distance from the show line. */
    halfLen: 1500,
    crowdW: 260,
    /** Slot spacing (m): lateral, depth. */
    lat: 16,
    depth: 16,
    /** Escape after a hit: seconds before the survivors re-form. */
    reformS: 20,
    /** JOIN: within `joinDist` m behind the lead on its heading (± joinDeg) for `joinS` s; stick > `leaveInput` leaves. */
    joinDist: 150,
    joinDeg: 25,
    joinS: 3,
    leaveInput: 0.55,
    /** Finale: `pyroN` blasts of radius `pyroR` every `pyroGap` s along `pyroLen` m. */
    pyroN: 20,
    pyroR: 18,
    pyroGap: 0.12,
    pyroLen: 400,
    /** Spectators along the crowd line (ctx.npcs ambient spots). */
    spectators: 26,
  },
  /** Y14-b show sound (ShowSound.ts): a formation pass roars when a member's closest approach is < passNear m (props
   * passNearProp) within 0.9 s; one roar per team every passGap s at most. */
  sound: {
    passNear: 260,
    passNearProp: 170,
    passGap: 2.2,
  },
  /** Y14-b biome fiesta sites (sites.ts): a site's fiesta runs while the camera is within activeKm (W03 biomes). */
  sites: {
    activeKm: 14,
    dropKm: 20,
  },
  smoke: {
    /** Ribbon points per plane (phones: half), a point every `dt` s, width w0 → w1 m over `life` s. */
    points: 256,
    pointsLow: 128,
    dt: 0.1,
    w0: 1.4,
    w1: 12,
    life: 40,
    drift: 1,
  },
});
