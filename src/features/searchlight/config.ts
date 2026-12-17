import { defineFeatureConfig } from '../../game/features';

/** T7-N09 · CONFIG.features.searchlight (live in ?debug). Distances m, speeds m/s, times s. */
export const SCFG = defineFeatureConfig('searchlight', {
  /** Raid radius around the centre (m) and how long a raid runs at most (s). */
  radius: 1200,
  maxS: 900,
  /** Phase ends (s since the start): sirens → defences → stream. */
  sirensS: 20,
  defencesS: 90,
  /** Desktop / phone counts (phone = quality low). */
  lights: 12,
  lightsLow: 6,
  quad: 16,
  quadLow: 8,
  heavy: 6,
  heavyLow: 3,
  balloons: 40,
  balloonsLow: 20,
  /** Beam length (m), half-angle (deg), cone catch distance (m), lost after (s) out of the beam, aim lag (s). */
  beamLen: 4200,
  beamDeg: 0.85,
  catchR: 60,
  loseS: 4,
  lagS: 0.9,
  /** Neighbour lights called onto a coned plane. */
  call: 3,
  /** Beam brightness (night, day), cloud-band boost height (m above the centre ground) and width. */
  beamNight: 0.13,
  beamDay: 0.012,
  cloudY: 1400,
  cloudBand: 260,
  cloudBoost: 2.2,
  /** Flak: aim error σ (m) free / coned, shell mean speed (m/s), burst reach (m) 40 mm / 88 mm, damage at the centre. */
  sigma: 60,
  sigmaConed: 25,
  shellV: 780,
  reach40: 25,
  reach88: 45,
  dmg40: 34,
  dmg88: 95,
  /** Battery ranges (slant m) and cadence (s between salvos). */
  range40: 4200,
  range88: 7000,
  gap40: 1.3,
  gap88: 3.2,
  /** Puffs: max (desktop / phone), life (s), size 40 / 88 (m). */
  puffs: 600,
  puffsLow: 200,
  puffLife: 8,
  puff40: 9,
  puff88: 16,
  /** Balloons: curtain spacing (m), altitude band (m above ground), rise speed (m/s), radius of the envelope (m). */
  spacing: 180,
  balloonMin: 600,
  balloonMax: 1500,
  rise: 6,
  envelope: 7,
  /** A wing crossing a cable: slow-mo when the player is the victim or within this (m). */
  cutSlowR: 800,
  cutSlow: 0.35,
  cutSlowS: 1.0,
  /** A cut balloon is dragged down at this speed (m/s) and bursts below this altitude (m above ground). */
  dragV: 25,
  burstAgl: 300,
  /** Falling cables at once (desktop / phone), slice speed (m/s), slice reach (m). */
  ropes: 4,
  ropesLow: 2,
  sliceV: 15,
  sliceR: 3,
  /** Bomber stream: wave gap (s) min / max, wave size min / max, altitude (m) ± spread, speed (m/s). */
  waveMin: 40,
  waveMax: 70,
  sizeMin: 6,
  sizeMax: 15,
  streamAlt: 3000,
  streamAltSpread: 300,
  streamV: 115,
  /** Real bombers at once (desktop / phone) and the promote / demote horizontal distance to the camera (m). */
  real: 6,
  realLow: 3,
  realR: 2500,
  /** Bomber hit points (flak damage units: one close 88 mm burst ≈ 95) and bombs per real bomber. */
  bomberHp: 260,
  bombs: 10,
  /** Flak gun (the playable): shell speed 40 / 88 (m/s), proximity fuse (m), fuse bands (m above the gun). */
  gunV40: 880,
  gunV88: 820,
  prox40: 18,
  prox88: 30,
  fuseBands: [1200, 2400, 3600] as number[],
  /** Mouse / stick look sensitivity (rad per px / per s). */
  mouseK: 0.0022,
  /** End of a raid: a grey dawn (env.setTime 6.2) when a night was made for it. */
  dawn: true,
  stickK: 1.6,
  /** N09-b night fighters: on with the stream (desktop), pairs desktop / phone (phones: 0 = only when asked), they
   * also hunt the player flying over the raid, per-round hit chance at point blank, damage per hit (bomber HP
   * units), the bomber gunners' damage per lucky hit (P03 part energy). */
  fighters: true,
  fighterPairs: 2,
  fighterPairsLow: 0,
  fighterHunt: true,
  fighterHit: 0.45,
  fighterDmg: 16,
  gunnerDmg: 45,
  /** N09-b: beam brightening follows the real cloud base (F17 deck / cumulus layer) and its cover; above a solid
   * deck the beam dims (×(1 − cover · cloudCut)). Off = the fixed cloudY band. */
  cloudAuto: true,
  cloudCut: 0.8,
});
