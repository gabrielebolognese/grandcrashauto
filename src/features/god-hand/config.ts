import { defineFeatureConfig } from '../../game/features';

/** T2-N04 · Hand of God: live tuning (CONFIG.features.godhand, sliders in ?debug). Read at use time. */
export const GH = defineFeatureConfig('godhand', {
  /** Wrist → fingertip (m). */
  size: 120,
  sizeMin: 30,
  sizeMax: 400,
  sizeMaxPhone: 240,
  /** Palm height over the ground it points at (m). */
  reach: 80,
  reachMin: 5,
  reachMax: 600,
  /** Hand spring (critically damped, rad/s): weight + overshoot. Dives use the fast one. */
  omega: 8,
  omegaDive: 15,
  /** Pose blend time constant (s). */
  poseBlend: 0.12,
  /** Grab search radius × size around the palm column. */
  grabRadius: 0.35,
  /** Heaviest thing the fist takes (kg): 5000 t. */
  grabMaxMass: 5e6,
  /** Hold spring (rad/s) + damping ratio, accel cap (m/s²). */
  holdOmega: 11,
  holdZeta: 0.85,
  holdAccelMax: 900,
  holdAngDamping: 6,
  /** Throw = hand velocity over the last throwWindow s × throwGain, capped (m/s, 700 km/h). */
  throwGain: 1.6,
  throwWindow: 0.15,
  throwMax: 194,
  /** Flick: m/s at size 120, spin rad/s, cooldown s. */
  flickSpeed: 40,
  flickSpin: 8,
  flickCooldown: 0.2,
  /** Slap: palm drop speed (m/s), D01 impulse, radius × size. */
  slapSpeed: 60,
  slapImpulse: 30,
  slapRadius: 0.5,
  /** Press: N × (size / 120)², seconds to collapse a building, damage tick (s), damage per tick. */
  pressForce: 2e6,
  pressCollapseS: 1.2,
  pressTick: 0.25,
  pressDamage: 350,
  /** Clap: cooldown, shockwave reach (m × size / 120), slow-mo scale + seconds, crush damage. */
  clapCooldown: 1.5,
  clapReach: 400,
  clapSlow: 0.3,
  clapSlowS: 0.8,
  clapCrush: 200,
  /** Glass burst radius (m), phones. */
  glassRadius: 400,
  glassRadiusPhone: 200,
  /** Arrival: seconds, start height (m above the target). */
  arrivalS: 1.5,
  arrivalFrom: 800,
  /** Thrown bodies tracked for impacts, the hit-stop mass (kg). */
  thrownMax: 6,
  hitStopMass: 50000,
  /** Camera: high = height (m) + pitch (deg); low = behind the wrist; orbit = distance. Pan m/s per 100 m height. */
  camHigh: 300,
  camHighPitch: 50,
  camOrbit: 380,
  panSpeed: 40,
  /** Look of the hand. */
  opacity: 0.42,
  glow: 1.6,
  color: 0xffe2a8,
  rim: 0xfff6e0,
  /** The god-ray cone (opacity while active, at arrival). */
  beam: 0.09,
  beamArrival: 0.55,
  /** Cloud layer height (m above the hand's ground) where the arm fades in. */
  cloudY: 1100,
});
