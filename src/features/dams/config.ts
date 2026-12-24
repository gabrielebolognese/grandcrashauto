import { defineFeatureConfig } from '../../game/features';

/** S08 slice C · arch dams + valley floods (CONFIG.features.dams, live in ?debug; read at use time). */
export const DAMS = defineFeatureConfig('dams', {
  /** Site rule (pure gen reads the defaults through `DAM_GEN`; changing these here re-rolls nothing already memoized). */
  chance: 0.85,
  /** Columns along the arch (each = a lower + an upper D03 segment). */
  cols: 24,
  /** D01 hit points of one block segment (a rocket ≈ 200 dp; a jumbo crash a few thousand). Spec 6,000; lowered so a
   *  missile barrage can open a dam in god mode. */
  blockHp: 3000,
  /** FR-0020: × blockHp (`dam strength N`); built dams are registered with it, so change it through the command. */
  strength: 1,
  /** Water pressure: an open column fails its neighbours after this many seconds, until `breachCols` are open. */
  pressureS: 2.2,
  breachCols: 6,
  /** Built (mesh + colliders + D03) within buildR m of the focus, dropped beyond dropR. Scan radius for the list. */
  buildR: 6000,
  dropR: 7500,
  scanR: 22000,
  /** S08-b: far LOD silhouettes (not built) out to farR m (the 16 nearest). */
  farR: 20000,
  /** Lake drawdown: seconds (by lake size), refill seconds on reset. */
  drainMinS: 60,
  drainMaxS: 90,
  refillS: 20,
  flood: {
    /** Wave front speed (m/s) at the dam, × (1 − decay · s / L) downstream. */
    speed: 25,
    speedDecay: 0.45,
    /** Wave height at the dam → at the end (m). */
    h0: 25,
    h1: 3,
    /** Swathe radius for trees (m), body push radius cap, push Δv per tick (m/s), tick (s). */
    treeR: 30,
    pushR: 110,
    pushDv: 3.2,
    tick: 0.1,
    /** D01 'flood' hit at the front every damageTick s. */
    damageTick: 0.25,
    damage: 900,
    /** Spray emitters along the crest (× 0.4 on low quality). */
    spray: 4,
    /** Seconds the camera rides the front (`watch flood`) and its height above it. */
    watchS: 30,
    watchH: 150,
  },
});
