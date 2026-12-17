import { defineFeatureConfig } from '../../game/features';

export type StormStrength = 'flare' | 'storm' | 'carrington';
export const STRENGTHS: readonly StormStrength[] = ['flare', 'storm', 'carrington'];

/** T4-N05 · CONFIG.features.solarstorm (live in ?debug; read at use time). */
export const SS = defineFeatureConfig('solarstorm', {
  // ── phases (Storm strength; Flare × 0.5 durations, Carrington × 1.5) ──
  flareS: 8,
  arrivalS: 12,
  mainS: 180,
  fadeS: 60,
  /** Sky override weight (copper sun, green cast). */
  skyWeight: 0.6,
  // ── curtains ──
  sheets: 8,
  sheetsPhone: 6,
  /** Segments per sheet polyline (texture width − 1). */
  segs: 24,
  /** Sheet length range (m) and the ring around the player they are dealt into. */
  sheetLen: [2000, 12000] as [number, number],
  ringR: [600, 9000] as [number, number],
  /** Bottom edge (m above the ground) and top (absolute m). */
  bottom: [250, 900] as [number, number],
  top: [6000, 10000] as [number, number],
  /** Low aurora: bottom = this much above the highest roof under the sheet. */
  lowClear: 120,
  /** Roof guess when no collider answers (m): city / elsewhere. */
  roofCity: 190,
  roofElse: 45,
  /** Re-deal the sheets when the player is this far from their anchor (m). */
  redealR: 5000,
  /** Fold amplitude (m) of the ripple across a sheet. */
  fold: 140,
  intensity: 1,
  /** Storm wind drift (m/s). */
  drift: 18,
  // ── through the curtain ──
  crossCooldown: 1.2,
  coughChance: 0.35,
  carStallCooldown: 18,
  // ── grid cascades ──
  /** A cascade every [min, max] s (Storm; Carrington × 0.6, Flare × 1.6). */
  cascadeEvery: [6, 14] as [number, number],
  maxFronts: 3,
  startR: [120, 600] as [number, number],
  speed: [40, 90] as [number, number],
  maxNodes: 40,
  /** Street lamp spacing search: next node within [min, max] m. */
  lampStep: [6, 75] as [number, number],
  pylonStep: [120, 520] as [number, number],
  /** Node dark radius (m) and a lamp-dim grid cell (m). */
  darkR: 14,
  cell: 16,
  district: 400,
  /** Seconds per district cell in the blackout sweep. */
  sweepS: 3,
  /** Cascades in one district before it blacks out. */
  blackoutAfter: 2,
  stallR: 60,
  stallS: 1.5,
  maxEventsPerFrame: 4,
  /** Sky traffic: planes losing power per minute (≤). */
  skyFailsPerMin: 2,
  // ── satellites ──
  satEvery: [8, 20] as [number, number],
  satEveryCarrington: 4,
  satNear: 3000,
  satEntryDeg: 25,
  satFlightS: 16,
  maxSats: 14,
  maxSatsPhone: 8,
  // ── the station ──
  stationCountdown: 60,
  /** Core touchdown: speed (m/s), skips (length m, apex m), slide (m). */
  coreSpeed: 300,
  skips: [[400, 40], [250, 18], [120, 6]] as [number, number][],
  slide: 200,
  craterR: 20,
  pathW: 25,
  wingLand: [30, 70] as [number, number],
  wingFallS: 40,
  slowMoReach: 2000,
});
