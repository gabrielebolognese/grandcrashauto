import { defineFeatureConfig } from '../../game/features';

/** T6-N09 · CONFIG.features.gigafactory (live in ?debug; read at use time). */
export const GIGA = defineFeatureConfig('gigafactory', {
  /** Streaming (m from the focus): build within, drop beyond; arms / line animate within animR (beyond: frozen). */
  buildR: 1100,
  dropR: 1700,
  animR: 600,
  /** The production line: carrier speed (m/s), HAYWIRE speed and the end of the haywire ramp. Station length (m). */
  lineSpeed: 1,
  haywireSpeed: 3,
  haywireMax: 9,
  haywireRampS: 25,
  stationS: 20,
  /** The build ride (s): city / town plant; any key skips after skipAfter s. */
  rideS: 40,
  rideTownS: 28,
  skipAfter: 3,
  /** Roll-out speed onto the roof track (m/s). */
  releaseSpeed: 9,
  /** Robot arms: reach (m), hp, IK smoothing. */
  armReach: 7,
  armHp: 300,
  /** HAYWIRE: damage points (sum of D01 hits inside the hall) within haywireWindow s; a player crash above crashKmh. */
  haywireDp: 260,
  haywireWindow: 3,
  crashKmh: 60,
  /** Grab / weld / throw: throw speed range (m/s), weld partner reach (m), live grabbed / thrown bodies desktop / phone. */
  throwMin: 18,
  throwMax: 35,
  weldReach: 8,
  liveDesktop: 16,
  livePhone: 6,
  /** Frankencars: parts 2..4, power share, max defs kept per session, recent builds saved. */
  frankenPower: 0.7,
  maxFranken: 10,
  recentMax: 8,
  /** Silo: cars on the shelves, live physics cars when it pours (the rest tumble as visuals), ram speed (km/h). */
  siloCars: 80,
  siloLive: 24,
  siloLivePhone: 10,
  siloHp: 1600,
  siloRamKmh: 90,
  /** Paint booths: hp, blast radius (m), fire (s). Presses / control room hp. */
  boothHp: 180,
  boothBlastR: 26,
  boothFireS: 120,
  pressHp: 1400,
  controlHp: 90,
  /** Glass roof: panes lift within blast radius × paneK + paneAdd (m); flying panes at once. */
  paneK: 2.2,
  paneAdd: 6,
  paneFly: 64,
});
