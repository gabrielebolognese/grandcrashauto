import { defineFeatureConfig } from '../../game/features';

/** T5-N08 · Gridlock Gate (CONFIG.features.tollgate, live in ?debug; read at use time). Placement numbers live in
 *  `TOLL` (src/highway/net/tollgate.ts): chunkBuild / terrain workers read them too. */
export const TOLLCFG = defineFeatureConfig('tollgate', {
  /** full plaza (meshes, colliders, booth roads, jam) within nearRadius (m), dropped beyond dropRadius */
  nearRadius: 2600,
  dropRadius: 3400,
  /** build slice budget (ms per frame) */
  budgetMs: 1.6,
  /** D01 hit points */
  boothHp: 380,
  columnHp: 900,
  storeyHp: 2200,
  /** a barrier arm breaks when a car crosses it faster than this (m/s) */
  armBreakV: 4,
  /** cash booth service time (s) */
  serviceMin: 4,
  serviceMax: 9,
  /** the holiday jam: dormant cars (≤), spacing (m), stop-and-go cycle (s), wave length (m), promotion radius (m) */
  jamMax: 1000,
  jamSpacing: 10,
  jamCycle: 12,
  jamWave: 60,
  promoteR: 250,
  unpromoteR: 480,
  promotePerFrame: 20,
  /** tanker queue: count, spacing (m), chain reach (m), delay between cook-offs (s) */
  tankers: 12,
  tankerGap: 20,
  chainR: 16,
  chainMin: 1.2,
  chainMax: 2.6,
  /** people out of their cars along the jam (C04 crowd density per m² of the shoulder strip) */
  peopleDensity: 0.05,
  /** canopy fold pacing (s per panel) */
  foldPace: 0.25,
  /** receipt: shown after leaving the plaza window by this (m) or stopping inside it this long (s) */
  receiptLeave: 200,
  receiptStop: 6,
  /** gate run: teleport this far before the plaza on the empty shoulder, at this speed (m/s) */
  runBack: 1500,
  runSpeed: 40,
  /** the price list (original, silly numbers) */
  price: {
    toll: 4.2,
    arm: 400,
    booth: 230000,
    tanker: 800000,
    panel: 1000000,
    canopy: 22000000,
    column: 150000,
    storey: 3100000,
    tower: 9000000,
    led: 12500,
    car: 18000,
    person: 2500,
  },
});
