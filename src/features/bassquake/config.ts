import { defineFeatureConfig } from '../../game/features';

/** T8-N11 · Bassquake tunables: CONFIG.features.bassquake (live in ?debug). Read at use time. */
export const BQ = defineFeatureConfig('bassquake', {
  /** Crowd size: desktop / phones / low quality; the `bassquake <n>` option is clamped to cap. */
  crowd: 15000,
  crowdPhone: 4000,
  crowdLow: 7000,
  cap: 20000,
  capPhone: 5000,
  /** Field (m): depth along the stage axis × width. The stage sits at the far end (+u). */
  fieldD: 360,
  fieldW: 260,
  /** The set: tempo and structure (bars). */
  bpm: 128,
  grooveBars: 16,
  buildBars: 16,
  dropBars: 8,
  /** Every Nth drop opens a wall of death; at night every Nth drop is an encore (fireworks). */
  pitEvery: 4,
  encoreEvery: 6,
  /** Default volume 1..11. */
  volume: 7,
  /** Physics reach of the drop at volume 5 (m): reach = reachAt5 × vol / 5. */
  reachAt5: 60,
  /** Volume 10–11: windows within this distance shatter, car alarms ring out to alarmRing m at 343 m/s. */
  glassWeapon: 400,
  alarmRing: 1000,
  /** Streetlights flicker within this many m at volume ≥ 6 (× vol / 11). */
  lampReach: 1000,
  /** D01 impact impulse at volume 11 (scales with vol²). */
  impulse11: 34,
  /** People per drop thrown as C03 ragdolls at volume 11 (the front rows); fly arcs for the rest. */
  ragdollsPerDrop: 14,
  /** Crowd agents: intrusion radius around a moving body (m), the speed that makes them part (m/s). */
  partR: 4,
  partSpeed: 5,
  /** Home spring (1/s) and wander (m). */
  homeK: 0.6,
  /** Near box people (K nearest) desktop / phones; the near radius cap (m); far cull (m). */
  nearCap: 360,
  nearCapPhone: 100,
  nearDist: 70,
  farDist: 1600,
  /** GPU anchor refresh period (s). */
  refreshS: 1.2,
  /** Crowd surfers riding toward the stage. */
  surfers: 6,
  /** Night: phone lights in the crowd. */
  phoneLights: 1500,
  /** Show: moving heads, laser fans, confetti per drop (desktop / phones). */
  beams: 24,
  lasers: 12,
  confetti: 4000,
  confettiPhone: 1000,
  /** LED wall: render target size desktop (phones: half; low quality: the visualiser), refresh Hz. */
  screenW: 256,
  screenH: 112,
  screenHz: 10,
  /** The stage drone orbits the player within this distance of the stage, else frames the crowd. */
  droneRange: 400,
  /** Music is heard within (m), the F14 soundtrack is ducked within duckRange. */
  hearRange: 1500,
  duckRange: 1500,
  /** T8-N11-b · within this range (m) the F14 soundtrack switches to its 'festival' mood (released 10 % farther). */
  moodRange: 3000,
  /** Wall of death: box (m) and charge speed (m/s). */
  pitLen: 60,
  pitWide: 30,
  pitSpeed: 7,
  /** Destructibles hp. */
  towerHp: 260,
  trussHp: 420,
  tankHp: 60,
  boothHp: 120,
  truckHp: 140,
  fenceHp: 25,
  tileHp: 30,
});
