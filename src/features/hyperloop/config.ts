import { defineFeatureConfig } from '../../game/features';

/** Y09 · Hyperloop tube: live tunables (CONFIG.features.hyperloop, ?debug). Read at use time. */
export const LOOP = defineFeatureConfig('hyperloop', {
  /** Line lattice cell (m): 1–3 lines between wonder sites inside each cell. */
  cell: 60000,
  minLen: 20000,
  maxLen: 60000,
  /** Section length (m, the D01 unit) and the clearance above the highest ground nearby (m). */
  sectionLen: 50,
  clearance: 30,
  /** Tallest pylon (m): deeper valleys pull the tube down. */
  maxPylon: 250,
  /** Stations: at both ends and about every `stationEvery` m. */
  stationEvery: 15000,
  /** Tube radius (m). */
  radius: 3,
  /** Sections drawn within this distance (low: nearLow). */
  near: 6000,
  nearLow: 3000,
  /** D01 handles within regR, colliders within colR (m). */
  regR: 1200,
  colR: 300,
  /** Far ribbon: lines within farR of the camera, rebuilt after it moved farMove (m). */
  farR: 45000,
  farMove: 8000,
  /** Lines farther than dropR leave memory; lattice cells farther than forgetR are surveyed again on return (m). */
  dropR: 60000,
  forgetR: 25000,
  /** New D01 handles / collider sets per sync tick (arrival next to a line: spread over a few ticks). */
  regBudget: 48,
  /** Rebuild the near window after the camera moved this far (m). */
  rebuildMove: 160,
  /** Hit points (D01). */
  sectionHp: 250,
  pylonHp: 800,
  /** Pods: per line (half each direction), cruise (m/s), accel / station decel / emergency brake (m/s²), dwell (s). */
  pods: 8,
  vmax: 280,
  accel: 6,
  decel: 8,
  brake: 15,
  jolt: 30,
  dwell: 20,
  podLen: 24,
  podR: 1.25,
  /** Track offset from the tube axis: lateral (m, right of travel) and down (m). */
  trackX: 1.4,
  trackY: 0.5,
  /** Glass cascade: front speed (m/s), reach min..max (m), section bursts per frame (low: beyond lowBurstR = instant). */
  cascadeSpeed: 300,
  cascadeMin: 1000,
  cascadeMax: 2000,
  burstsPerFrame: 10,
  lowBurstR: 600,
  /** Escaped pod: drag k (1/m), plough decel (m/s² + per m/s), bounce, damage every (s), radius (m). */
  dragK: 0.00005,
  plough: 11,
  ploughV: 0.02,
  bounce: 0.35,
  bounceMin: 7,
  hitEvery: 0.12,
  hitR: 14,
  landR: 20,
  /** Kinematic shove body only within this distance of the player (m). */
  bodyR: 2000,
  /** Wreck fires last (s); wrecks are cleared after (s). */
  fireS: 50,
  wreckS: 240,
  /** Eject: upward speed (m/s) added to the pod velocity. */
  ejectUp: 30,
  /** Board from a station within this horizontal distance (m). */
  boardR: 90,
});
