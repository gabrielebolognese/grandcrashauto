import { defineFeatureConfig } from '../../game/features';

/** B11 · Mirror salt flats: live tunables (CONFIG.features.saltflats, ?debug). */
export const CFG = defineFeatureConfig('saltflats', {
  /** the live module wakes when the salt-flat weight within 3 km of the camera is above this */
  nearWeight: 0.02,
  reflect: {
    /** planar reflection only while the camera's salt-flat weight is above this (spec: 0.3) */
    minWeight: 0.3,
    /** render-target scale per quality (× the drawing buffer): high ½, medium ¼; low = analytic sky only */
    scaleHigh: 0.5,
    scaleMedium: 0.25,
    /** frames between reflection renders on medium (1 = every frame) */
    everyMedium: 1,
    /** owners drawn in the reflection (top-level scene children whose userData.owner / perfOwner matches) */
    ownersHigh: 'vehicle,fx,fleet,trucks,traffic,planes,breakup,missiles,skyTraffic,npcs,hero,saltflats,landmarks,giants,ragdolls',
    ownersMedium: 'vehicle,fleet,trucks,planes,saltflats,landmarks',
    /** the env's cumulus are reflected too (one instanced draw) */
    clouds: true,
    /** re-scan the scene for reflectable objects every N s */
    rescan: 1.5,
  },
  strip: {
    /** draw distance of the strip's gates / boards (m) */
    gateDraw: 6000,
    /** a speed board flips back to its km number after N s */
    boardHold: 25,
  },
  joust: {
    /** where the opponent starts (m down the strip ahead of you) and its speed (m/s) */
    distance: 4000,
    speed: 39,
    jumboSpeed: 80,
    /** the far stand-in becomes the real vehicle this close (m) */
    handoff: 360,
  },
  mirage: {
    /** the city floats this far ahead (m), fades out closer than `fadeNear` */
    distance: 15000,
    fadeNear: 3000,
    /** 1 in N mirages hides a real lone tower behind it */
    towerOdds: 5,
  },
  shatter: {
    /** blasts at least this big crack the crust (m radius) */
    minRadius: 10,
    /** dynamic hex plates per blast (≤), instanced plates alive at once */
    bodies: 24,
    plates: 120,
    /** how long a crater stays dark on the mirror (s) */
    craterLife: 240,
  },
});
