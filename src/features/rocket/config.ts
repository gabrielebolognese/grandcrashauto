import { defineFeatureConfig } from '../../game/features';

/** S12 tunables (CONFIG.features.rocket, live in ?debug). Read at use time. */
export const ROCKET = defineFeatureConfig('rocket', {
  /** Build radius (m, focus → site centre); low quality × lowMul. The rocket in flight is drawn while its site is built. */
  view: 9000,
  lowMul: 0.7,
  /** Launch cycle (s of game time): lift-off every `period` s (seeded phase per site). */
  period: 240,
  /** HUD countdown chip from T-chipFrom s when the site is within chipRange m. */
  chipFrom: 60,
  chipRange: 20000,
  /** Ignition (engines light, steam) this many s before lift-off. */
  ignition: 3.5,
  /** Swing arms retract at T-armsAt. */
  armsAt: 30,
  /** Flight: vertical for `vertical` s, then the gravity turn toward +X (absolute) to `turnMax` rad from vertical. */
  vertical: 12,
  turnMax: 1.2,
  turnEnd: 110,
  /** Acceleration ramp (m/s², a = a0 + a1·t). */
  a0: 12,
  a1: 0.15,
  /** Stage 1 separates at T+sep; it lands `fallKm` km downrange after `fallS` s. */
  sep: 70,
  fallS: 55,
  fallKm: [15, 25] as [number, number],
  /** The flyer disappears at T+gone; the next rocket rolls out from T+rollout for rolloutS s at 1 m/s. */
  gone: 125,
  rollout: 100,
  rolloutS: 60,
  /** Any contact / D01 damage ≥ hp → explodes. */
  hp: 800,
  /** Pad apocalypse. */
  padBlast: { radius: 450, fireball: 210, impulse: 42, ring: 1500, slowMo: 0.25, slowS: 2.2 },
  /** Mid-air breakup: fuel blast radius (m) at the break. */
  airBlast: { radius: 250, fireball: 120, impulse: 30 },
  /** Burning debris pieces (low quality: debrisLow); they rain for ~20 s over a ~3 km circle. */
  debris: 60,
  debrisLow: 30,
  /** Exhaust puffs every `puffEvery` s (low quality × 0.4 of them). */
  puffEvery: 0.1,
  /** Viewing stand crowd density (people / m²). */
  crowd: 0.9,
  /** Stage-2 torch: thrust seconds, launch speed (m/s), skid friction (m/s²). */
  torch: { thrustS: 6, speed: 95, thrust: 26, friction: 9 },
});
