import { defineFeatureConfig } from '../../game/features';

/** V01 · CONFIG.features.fleet (live in ?debug; read at use time). */
export const FLEET = defineFeatureConfig('fleet', {
  /** L0 → L1 switch distance (m), × quality factor (low / medium / high). */
  lod0: 60,
  lod0Low: 0.6,
  lod0Medium: 0.8,
  /** L1 → class silhouette. */
  lod1: 220,
  /** Hidden beyond (m). */
  far: 1200,
  /** Active physics vehicles per quality tier (others freeze into fixed bodies: still solid, no simulation). */
  activeLow: 8,
  activeMedium: 16,
  activeHigh: 40,
  /** Spawned vehicles cap (all states). */
  maxSpawned: 160,
  /** Frozen vehicles wake when the focus is within this many m (+ focus speed × wakeLead s). */
  wakeRadius: 25,
  wakeLead: 1.2,
  /** Seconds still before a parked vehicle sleeps / may be frozen. */
  settleTime: 1.5,
  /** Despawn: spawned vehicles farther than this (m) and unseen for despawnUnseen s. */
  despawnDist: 1500,
  despawnUnseen: 30,
  /** Z05 'the world remembers': the newest wrecks this many are never despawned for distance (the physics budget
   * freezes them when they settle far away); older far wrecks go. 'Clean up world' removes them all. */
  keepWrecks: 48,
  /** Default damage when a def has no explodes block. */
  explodeRadius: 10,
  explodeImpulse: 12,
  /** Impact → damage: contact closing speed (m/s) that starts denting; dp per m/s above it. */
  impactMinSpeed: 6,
  impactDp: 2.2,
  /** Glass crack / shatter thresholds and part detach threshold (damage points). */
  glassCrack: 30,
  glassShatter: 60,
  partDetach: 45,
  /** V05: a door / hood / trunk springs open (and swings on its hinge) at this part damage; ≤ hingeCars vehicles with
   *  swinging panels, the hingeSim nearest simulated. */
  partOpen: 20,
  hingeCars: 24,
  hingeSim: 16,
  /** V05 fuel: rear-half damage points that rupture a fleet tank (≥, and ≥ the scaled leakDp); a tanker at this many dp. */
  leakMin: 25,
  /** FR-0032: m of air under the body within which a leak still reaches the road (the line is drawn on the ground
   *  below); higher than that (thrown, on top of a pile) it draws nothing. */
  leakDrop: 1.4,
  tankerRupture: 120,
  /** V05: one hit of this many dp (× hp / 120) tears a car in two: the rear slice tumbles away on its own body. */
  splitDp: 150,
  /** V05-b engine: past this share of its hp (or hood + front bumper dp ≥ engineFront) a fleet vehicle smokes white
   *  from the hood; past engineFire it pours black smoke with flame licks (death at 1). A cruising car limps at × limp
   *  speed with its hazards blinking. Particles only (no fx fire slot), within smokeDist m of the camera. */
  engineSmoke: 0.45,
  engineFire: 0.75,
  engineFront: 35,
  limpSmoke: 0.7,
  limpFire: 0.4,
  smokeDist: 240,
  /** Dent depth (m) per damage point, max per slot. */
  dentPerDp: 0.006,
  dentMax: 0.32,
  /** Flying detached parts (show-only instances with a small body). */
  maxParts: 48,
  partLife: 25,
  /** Burning wrecks (pooled fire handles). */
  maxFires: 6,
  fireTime: 22,
  /** Silent wrecks (spawn option `wreck`): default smoulder seconds (embers + smoke column fading out), ember / smoke level. */
  wreckSmoulder: 40,
  wreckEmbers: 0.35,
  wreckSmoke: 0.9,
  /** Rain: spawn height above the ground (m). */
  rainHeight: 55,
  /** Personality quirk chance per spawn. */
  quirkChance: 0.55,
  /** Default spawn scale (god menu slider). */
  spawnScale: 1,
  /** V02 recipe tuning: a def id shows that vehicle on a turntable 7 m to the right of the player ('' = off; `fleet preview <id>`). */
  preview: '',
});

export function lod0Distance(tier: string): number {
  const k = tier === 'low' ? FLEET.lod0Low : tier === 'medium' ? FLEET.lod0Medium : 1;
  return FLEET.lod0 * k;
}

export function activeCap(tier: string): number {
  return tier === 'low' ? FLEET.activeLow : tier === 'medium' ? FLEET.activeMedium : FLEET.activeHigh;
}
