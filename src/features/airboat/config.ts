import { defineFeatureConfig } from '../../game/features';

/** B10-b · The swamp airboat (CONFIG.features.airboat, live in ?debug). */
export const AIRBOAT = defineFeatureConfig('airboat', {
  /** hull mass (kg) and the collider half extents (m): 2.4 × 0.6 × 5.2 flat-bottom hull */
  mass: 900,
  half: [1.2, 0.3, 2.6] as [number, number, number],
  /** buoyancy spring per corner (N/m) at the rest draft, damping (N·s/m), max counted submersion (m) */
  spring: 19000,
  damping: 2600,
  maxSub: 0.7,
  /** fan thrust (N), × boost (Shift / BOOST), reverse share (an airboat barely backs up) */
  thrust: 9500,
  boost: 1.65,
  reverse: 0.3,
  /** quadratic drag (N per (m/s)²): thrust / drag ≈ 26 m/s on water (94 km/h), 33 m/s boosted */
  dragQ: 14,
  /** side slip damping (1/s) on water / on land, forward drag (1/s) on land (mud, grass: it glides on) */
  sideWater: 1.6,
  sideLand: 3.2,
  landDrag: 0.45,
  /** rudder yaw torque (N·m) per unit steer at full prop wash + per m/s of speed; yaw rate cap (rad/s) */
  rudder: 5200,
  rudderSpeed: 260,
  maxYaw: 1.5,
  /** righting torque (N·m per rad of tilt) while wet / grounded */
  righting: 4200,
  /** collider friction (low: it slides over mud and grass like the real thing) */
  friction: 0.18,
  /** a hit faster than this loss of speed (m/s) dents things (D01 impact); above `wreckDv` the boat blows */
  hitDv: 6,
  wreckDv: 24,
  /** board a parked airboat within this distance (m) */
  boardReach: 9,
  /** a parked loose airboat goes away beyond this distance (m) */
  despawn: 2200,
  /** prop wash: people / loose bodies this far behind the fan get blown away (m) */
  wash: 9,
});
