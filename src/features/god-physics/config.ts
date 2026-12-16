import { defineFeatureConfig } from '../../game/features';

/** G09 tunables: CONFIG.features.physicsSliders (live in ?debug; read at use time). */
export const PHYS = defineFeatureConfig('physicsSliders', {
  /** Slider ranges and steps (god menu + command clamps). Gravity never below 0.17 globally (zones may go lower). */
  ranges: {
    gravity: { min: 0.17, max: 3, step: 0.01 },
    time: { min: 0.1, max: 2, step: 0.05 },
    explosion: { min: 0.25, max: 4, step: 0.05 },
    floppy: { min: 0, max: 1, step: 0.05 },
    debris: { min: 2, max: 60, step: 1 },
    chaos: { min: 0, max: 3, step: 0.1 },
    bounce: { min: 0, max: 0.9, step: 0.05 },
  } as Record<string, { min: number; max: number; step: number }>,
  /** Presets (and commands) ease into their values over this many real seconds. */
  tweenS: 0.6,
  /** Existing debris / prop / wreck colliders retuned per frame after a Bounce / drag change. */
  tunePerFrame: 200,
  /** While Bounce or drag is on: new awake bodies are picked up every this many real seconds. */
  tuneScanS: 0.5,
  zone: {
    /** Live zones at once (the oldest ends when a 5th arrives). */
    max: 4,
    /** Body discovery passes per second (one ball query per zone). */
    hz: 4,
    /** Bodies touched per zone per pass. */
    maxBodies: 200,
    /** Defaults of the god-menu button / command. */
    radius: 150,
    seconds: 0,
    /** Domes are drawn up to this radius (m); bigger zones (E09 moonfall 10 km) are invisible unless asked. */
    domeMax: 2000,
    /** Lift zones (scale ≤ liftBelow): people knocked off their feet per pass (max per zone), traffic cars woken. */
    liftBelow: 0.2,
    liftPeople: 5,
    liftPeopleMax: 60,
    liftCars: 8,
    /** Dome fade in / out (real s). */
    fadeS: 0.6,
    /** Zones further than this from the crosshair hit fall back to here (m ahead of you). */
    crosshairRange: 1500,
  },
});
