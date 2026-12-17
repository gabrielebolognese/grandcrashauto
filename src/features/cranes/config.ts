import { defineFeatureConfig } from '../../game/features';

/** Y06 · Wrecking-ball cranes: live-tunable numbers (CONFIG.features.cranes, ?debug panel). Read at use time. */
export const CRANES = defineFeatureConfig('cranes', {
  /** Crawler crane "Rook Pendulum": slew / luff rates (deg/s), luff range (deg), boom length (m), drive speed (km/h,
   *  W/S held `driveHold` s with the boom at its lowest switches W/S to driving), D01 hp, slew pivot height (m). */
  crawler: { slewDeg: 12, luffDeg: 6, luffMin: 30, luffMax: 80, boomLen: 40, driveKmh: 8, driveHold: 1, hp: 1500, pivotY: 2.3 },
  /** The wrecking ball: kg, radius, cable range (m) and rate (m/s), pump force (N), max pumped speed (m/s), speed cap
   *  while hung (relative to the tip), hits (a velocity loss > hitLoss m/s above hitMin m/s → D01 impact = speed ×
   *  √(mass t) × hitK, capped; ≤ 1 per hitCd s), the punch-through share, free (cut) balls kept, rolling friction. */
  ball: {
    mass: 6000, radius: 0.9, cableMin: 8, cableMax: 35, cableRate: 3, pumpN: 18000, maxSwing: 22, maxHung: 32,
    hitMin: 4, hitLoss: 3.5, hitK: 1, hitCap: 180, hitCd: 0.15, punch: 0.55, freeMax: 4, friction: 0.4, links: 8,
  },
  /** Tower crane "Skyhook T-60": mast (m, segments), jib / counter-jib (m), slew (deg/s), trolley (m/s, range), hook
   *  (m/s, max drop m, kg), sling rope (m), grab radius for cars (m), a released load landing faster than dropKill m/s
   *  explodes (D01). */
  tower: {
    mastH: 60, segs: 12, jib: 50, counterJib: 15, slewDeg: 10, trolley: 2, trolleyMin: 6, hookRate: 3, hookMin: 2,
    hookMax: 58, hookMass: 1200, sling: 3, grabR: 4, dropKill: 22, blockMass: 6000, bundleMass: 4000,
  },
  /** Sites beyond simRadius freeze (bodies disabled); at most maxSim cranes simulate. */
  simRadius: 600,
  maxSim: 2,
  /** Orbit camera: distance (m) for the crawler / the tower, default pitch (rad). */
  cam: { dist: 52, towerDist: 80, pitch: 0.3 },
});
