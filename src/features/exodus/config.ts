import { defineFeatureConfig } from '../../game/features';

/** T8-N06 · Exodus tunables: CONFIG.features.exodus (live in ?debug). Read at use time. */
export const EX = defineFeatureConfig('exodus', {
  /** Threats (chaosEvent / meteorIncoming / exodus.threat) evacuate the zone by themselves. */
  autoEvacuate: true,
  /** Phase lengths (game s): alert (sirens, phones up), then the pour-out. */
  alertS: 6,
  pourS: 34,
  /** Evacuate here: circle radius (m). */
  hereRadius: 1500,
  /** Walkers: desktop / phone caps (GPU walkers, one draw call). */
  walkers: 6000,
  walkersPhone: 1500,
  /** Walkers between the jam lanes (part of the cap). */
  jamWalkers: 600,
  jamWalkersPhone: 150,
  /** Per spawn door: people per second (min..max) and doors per lot (0..max). */
  doorRateMin: 1,
  doorRateMax: 3,
  doorsPerLot: 2,
  /** Walk / run speeds (m/s). */
  runMin: 2.6,
  runMax: 4.6,
  walkBack: 1.3,
  /** Walker steering refresh (s): each walker re-reads the flow field this often. */
  refreshS: 0.35,
  /** Flow field cell (m): desktop / phone; max side (m). */
  cell: 8,
  cellPhone: 12,
  maxSide: 3200,
  /** The threat bends the field when it moves more than this (m). */
  rebuildMove: 300,
  /** Jam: total cars desktop / phone, per-exit length (m) min..max, spacing gap (m). */
  jamCars: 2000,
  jamCarsPhone: 500,
  jamMinM: 1000,
  jamMaxM: 5000,
  gapMin: 1.6,
  gapMax: 3.4,
  /** Near band distance (m) for the detailed car meshes, near cap per type, far cull (m). */
  nearDist: 220,
  nearCap: 260,
  farDist: 3000,
  /** Breathing: step (m) per cycle (s), wave speed back down the line (m/s), max creep (m). */
  creepStep: 2.2,
  creepCycle: 9,
  creepWave: 9,
  creepMax: 30,
  /** Promotion: live bodies desktop / phone, chain promotions per second, settle time (s). */
  promoteMax: 60,
  promoteMaxPhone: 20,
  chainPerS: 40,
  settleS: 2.5,
  /** Hard-hit thresholds (m/s): glass + alarm wave, fire. */
  hardHit: 12,
  fireHit: 20,
  fireChance: 0.125,
  alarmChance: 0.33,
  /** Alarm wave speed (m/s) and how long a car keeps flashing (s). */
  alarmWave: 30,
  alarmHold: 16,
  /** Buses (8–16) at 6 m/s, boarding wait (s). */
  buses: 12,
  busSpeed: 6,
  busWait: 9,
  /** Rooftop groups (people per roof) and heli lift period (s). */
  roofs: 3,
  roofPeople: 20,
  liftEvery: 30,
  /** Live threats (kaiju / UFO / tornado): their position is re-sampled this often (game s). */
  trackS: 2,
  /** C01 pool handles for the walkers nearest the camera (real skinned people): count desktop / phone, reach (m). */
  proxies: 24,
  proxiesPhone: 8,
  proxyDist: 55,
  /** Papers blowing through the emptied streets (one instanced draw): count desktop / phone, ring radius (m). */
  papers: 140,
  papersPhone: 48,
  paperRing: 48,
  /** The last stand: people filming within the threat radius when the ETA is below this (s). */
  lastStandEta: 10,
  lastStandPeople: 300,
  /** All clear: the jam unwinds from the front at this speed (m/s); total unwind time (s). */
  unwindSpeed: 3,
  unwindS: 60,
  /** Horn chorus voices near the camera (re-triggered), honks per second. */
  hornsPerS: 2.4,
  sirenPoles: 12,
});
