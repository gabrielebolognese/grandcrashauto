import { defineFeatureConfig } from '../../game/features';

/** B01 · Lake City tunables (CONFIG.features.lakecity, live in ?debug). Read at use time. */
export const CFG = defineFeatureConfig('lakecity', {
  /** Waterfront meshes hide beyond this camera distance (m). */
  viewDistance: 9000,
  /** Boats bob, docks drop… only within this distance of the camera (m). */
  nearDistance: 1600,
  /** Boat heave amplitude (m) at moderate wind. */
  bobAmp: 0.11,
  /** The fuel-dock chain: seconds from the first tank to the barge. */
  fuelChainS: 15,
  /** Gantry cranes: hit points, topple gravity scale, the angle where a falling crane hits the next one / lands. */
  craneHp: 220,
  craneGravity: 1,
  craneDominoDeg: 62,
  craneEndDeg: 82,
  /** Container blocks: hit points; dynamic container pool (bodies). */
  blockHp: 90,
  poolMax: 16,
  /** The Halcyon ferry (local adapter until SH01): knots, departure interval (game minutes), dock times (s), accel. */
  ferryKn: 14,
  ferryEveryMin: 6,
  ferryDockS: 150,
  ferryFarDockS: 90,
  ferryAccel: 0.1,
  /** Ferries render within this camera distance (m); get a physical deck within ferryPhys of the player (m). */
  ferryView: 7000,
  ferryPhys: 1100,
  ferryHp: 900,
  /** Outbound / inbound ferries keep this far to their starboard side mid-crossing (m). */
  ferryOffset: 75,
  /** The terminal linkspan lifts this far (deg) while the berth is empty: a launch ramp. */
  linkLiftDeg: 15,
});
