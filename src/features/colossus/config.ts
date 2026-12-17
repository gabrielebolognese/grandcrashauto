import { defineFeatureConfig } from '../../game/features';

/** T6-N03 · Colossus BW-1 bucket-wheel excavator: live-tunable numbers (CONFIG.features.colossus). Read at use time. */
export const COLOSSUS = defineFeatureConfig('colossus', {
  /** Crawl speed km/h (god gear), ramp time s, turn on the spot deg/s (god gear). */
  drive: { kmh: 4, godKmh: 32, ramp: 4, turnDeg: 3.5, godTurnDeg: 9, tiltRate: 0.5, maxTiltDeg: 12, climbRate: 3 },
  /** Boom: luff range deg (negative = wheel below the crawlers), luff rate deg/s, slew limit deg, slew rate deg/s. */
  boom: { minDeg: -14, maxDeg: 22, rateDeg: 3, godRateDeg: 8, slewMaxDeg: 115, slewDeg: 5, godSlewDeg: 14, startDeg: -3 },
  /** Bucket wheel: spin rpm, bite (D01 impact radius / impulse), bites per s cap, eaten chunks per bite. */
  wheel: { rpm: 3, biteR: 3.5, biteImpulse: 48, bitesPerS: 10, pointsPerStep: 4, liftS: 2 },
  /** Crawlers: crush query period s, building impact radius / impulse, vehicle crush. */
  crawler: { period: 0.1, bldR: 8, bldImpulse: 38, shake: 0.15, pushOut: 9 },
  /** Boom / mast sweep through buildings (D01 impact every period). */
  sweep: { period: 0.25, r: 5, impulse: 30 },
  /** Conveyor: belt speed m/s, piece capacity desktop / phone, real vehicles riding the belt at once. */
  belt: { speed: 4.5, cap: 160, capPhone: 64, riders: 4, spillS: 1 },
  /** Spoil piles: new pile every `spacing` m of travel, height cap m, volume gain per eaten piece (m³), max piles. */
  spoil: { spacing: 40, maxH: 45, volumeK: 38, maxPiles: 24, slope: 1.55 },
  /** Trench (outside the cities): W06 trench modifier every `seg` m with the wheel below ground, depth cap, session cap. */
  trench: { seg: 14, halfWidth: 9, maxDepth: 15, cap: 80 },
  /** D01 hp per part (explosion resist below). */
  hp: { crawler: 9000, frame: 14000, superstructure: 12000, mast: 7000, cables: 900, boom: 8000, wheel: 6000, cab: 800, cwBoom: 7000, discharge: 5000 },
  /** Collapse: lean trigger angle deg, slow-mo hold scale + real seconds, piece density. */
  collapse: { releaseDeg: 20, slowmo: 0.35, slowS: 3, density: 40, sagS: 0.9 },
  /** Runaway wheel: kg, friction, kick m/s, stop speed, stop hold s, max loose wheels. */
  runaway: { mass: 400000, friction: 1, kick: 7, stopV: 0.5, stopS: 3, max: 3 },
  /** Camera: chase distance m, pitch rad, fov. */
  cam: { dist: 300, pitch: 0.32, fov: 55 },
  /** The parked Colossus by the quarry (ABSOLUTE). */
  parked: { ax: 1900, az: -950, yaw: -1.2 },
});
