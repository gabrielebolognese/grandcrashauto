import { defineFeatureConfig } from '../../game/features';

/** Y11 jumbo formation: CONFIG.features.formation (live in ?debug). Read at use time. */
export const FCFG = defineFeatureConfig('formation', {
  /** Planes per quality (high / medium / low); a command may ask for fewer (never more than `max`). */
  count: { high: 20, medium: 12, low: 8, max: 24 },
  /** Slot spacing: lateral = spanK × wing span, depth = depthK × lateral; rows step up `rise` m (head-on wall). */
  spanK: 1.3,
  depthK: 1.3,
  rise: 30,
  /** Spawn: this many seconds out by default; speed = distance / in, clamped (m/s); distance clamped (m). */
  inS: 35,
  minSpeed: 120,
  maxSpeed: 260,
  jetSpeed: 300,
  spawnDist: 8000,
  minDist: 4000,
  maxDist: 9500,
  /** Height over the target's ground (m): normal / low / high; terrain clearance on the way (m), look-ahead (m). */
  agl: 600,
  aglLow: 150,
  aglHigh: 2000,
  clearance: 80,
  lookAhead: 2500,
  /** Leader: max turn (deg/s), climb (m/s). */
  turnDeg: 4,
  climbMax: 14,
  /** Break & dive: this far (m, horizontal) from the target; impacts `gapS` s apart (leader first); aim radius ≥ minR. */
  breakDist: 2000,
  gapS: 0.4,
  minR: 60,
  /** Flyby: pass `flybyH` m over the target (`flybyMe` m over you), fly on `flybyOn` m, then leave the sky. */
  flybyH: 150,
  flybyMe: 60,
  flybyOn: 15000,
  /** LEAD IT: the wingmen follow your plane lagged this much (s). */
  leadLag: 0.6,
  /** Crash budget: the `full` planes nearest the camera at impact get `fullCap` wreck bodies, the rest `cheapCap`
   * (non-colliding debris for the remainder). Low quality: lowFull / lowFullCap / lowCheapCap. Total ≤ 60 (24 low). */
  full: 3,
  fullCap: 12,
  cheapCap: 1,
  lowFull: 1,
  lowFullCap: 10,
  lowCheapCap: 2,
  /** Domino: a fireball in the formation damages members within radius × dominoR (energy × falloff) on the nearest
   * wing; a member hit in formation goes up in its own fireball after 0.35–1 s with this chance. */
  dominoR: 1.8,
  dominoEnergy: 1800,
  dominoChance: 0.65,
  /** At most this many formations at once. */
  maxActive: 3,
  cam: {
    on: true,
    headS: 5,
    cockpitS: 4,
    sideOut: 260,
    impactSide: 700,
    impactUp: 120,
    slowScale: 0.35,
    slowS: 2,
    craneS: 4,
  },
});
