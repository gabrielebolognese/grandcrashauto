import { defineFeatureConfig } from '../../game/features';

/** T6-N01 · CONFIG.features.scrapyard (live in ?debug; read at use time). */
export const YARD = defineFeatureConfig('scrapyard', {
  /** Site streaming (m from the focus): build within, drop beyond; column colliders within colNear. */
  buildR: 900,
  dropR: 1400,
  colNear: 420,
  colFar: 560,
  /** Slab (a flattened car): length × height × width (m), mass (kg), friction. */
  slabL: 4.2,
  slabH: 1.1,
  slabW: 1.6,
  slabMass: 1400,
  slabFriction: 0.9,
  /** Slab pool capacity (all loaded yards): desktop / phone ('low' quality). */
  capDesktop: 900,
  capPhone: 360,
  /** Live (dynamic) slabs at once: desktop / phone. */
  liveDesktop: 60,
  livePhone: 24,
  /** Promotion: closing speed (m/s) of a vehicle / a falling slab that topples a column; margin (m) around the column. */
  hitSpeed: 4,
  dominoSpeed: 2.2,
  margin: 0.5,
  /** Columns promoted per frame (the rest queue). */
  perFrame: 6,
  /** Random nudge (m/s) of a promoted slab, push share of the hitter's closing speed. */
  nudge: 0.6,
  pushK: 0.12,
  /** A live slab settles (static rubble) after this long slow (s), below these speeds. */
  settleS: 1.4,
  settleV: 0.35,
  settleW: 0.4,
  /** Big topple: slow-mo hold (scale, real s) when the player knocks ≥ this many slabs at once. */
  slowmoSlabs: 9,
  slowmo: 0.45,
  slowmoS: 1.1,
  // ── crusher ──
  crushWait: 0.8,
  crushMaxSpeed: 2,
  strokeDown: 0.7,
  strokeUp: 0.4,
  strokes: 3,
  crushCooldown: 2.5,
  /** Cube car: edge (m), mass factor, conveyor speed (m/s). */
  cubeSize: 1.3,
  cubeMassK: 0.8,
  beltSpeed: 1.1,
  // ── shredder ──
  shredPull: 1.2,
  shredTick: 0.25,
  shredDebrisPerS: 6,
  shredFuelChance: 0.4,
  shredPlayerS: 1.5,
  jamTons: 30,
  jamOverloadS: 2,
  jamBlastR: 18,
  // ── tyres / drums ──
  tyreBurnS: 240,
  drumHp: 30,
  drumBlastR: 9,
});
