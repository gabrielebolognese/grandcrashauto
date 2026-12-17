import { defineFeatureConfig } from '../../game/features';

/** T6-N08 · Mole: live-tunable numbers (CONFIG.features.mole, ?debug sliders). Read at use time. */
export const MOLE = defineFeatureConfig('mole', {
  /** Bore speed m/s (28 km/h), OVERDRIVE multiplier, acceleration m/s². */
  speed: 7.8,
  overdriveX: 4,
  accel: 2.4,
  /** Steering rate deg/s (also capped by the turn radius), min turn radius m, pitch rate deg/s, pitch limit deg. */
  steerRate: 6,
  turnRadius: 40,
  pitchRate: 4,
  pitchMax: 30,
  /** Shield radius m (the bore is 14 m), lining ring step m (1 ring = 1.5 m), ring cap desktop / phone. */
  radius: 7,
  ringStep: 1.5,
  maxRings: 6000,
  maxRingsPhone: 2000,
  /** Path node cap (one node per ring step: 6 000 = 9 km). */
  pathNodes: 6000,
  /** Surface: tick period s, strength gain, the trough lag behind the nose m, hop Δv per unit strength m/s, pull Δv. */
  surfaceTick: 0.25,
  surfaceK: 1,
  troughLag: 30,
  hopDv: 3.2,
  pullDv: 2.2,
  /** Depth (m) where the surface stops feeling it, and below which the ground is torn open (trench line). */
  feelDepth: 24,
  tearDepth: 4,
  /** Cracks every m along the path while strength > crackMin. */
  crackStep: 6,
  crackMin: 0.2,
  /** Gas: leak above, ignite above (strength); one per m. Water geysers: one per m, life s. */
  gasLeak: 0.3,
  gasIgnite: 0.6,
  gasSpacing: 20,
  igniteSpacing: 70,
  geyserSpacing: 20,
  geyserLife: 8,
  /** Buildings: lean limit deg (over = collapse toward the tunnel), lean gain deg per unit strength per tick. */
  leanLimit: 6,
  leanGain: 1.6,
  /** Terrain trenches outside the flat zones: one per run m, session cap (the terrain keeps 96 for everyone). */
  trenchRun: 40,
  modifierBudget: 20,
  /** Breakout: speed m/s, mound radius / height, explosion radius / impulse, crater radius. */
  breakoutSpeed: 9,
  moundR: 18,
  moundH: 3,
  breakoutR: 22,
  breakoutImpulse: 16,
  portalR: 12,
  /** Blast ring: cooldown s, explosion radius, crater = 10 + 0.3 × depth. */
  blastCooldown: 3,
  blastR: 14,
  /** Explode: blast radius, crater radius, collapse check radius. */
  explodeR: 60,
  explodeCrater: 30,
  explodeCheckR: 80,
  /** Surface driving speed m/s (after a breakout), dive pitch deg. */
  surfaceSpeed: 5,
  /** Gantry train: car count, car length m, gap m. */
  gantries: 8,
  gantryLen: 14,
  gantryGap: 1.2,
  /** Cutter rpm (×2.5 in overdrive). */
  rpm: 4,
  /** X-ray colours (tunnel, machine). */
  xrayTunnel: '#38e1ff',
  xrayMachine: '#ffd36a',
  /** Portal ride: a car within m of a portal, heading into it within deg, at ≥ m/s rides the tunnel. */
  rideR: 9,
  rideCone: 50,
  rideMin: 3,
});
