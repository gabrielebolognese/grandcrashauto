import { defineFeatureConfig } from '../../game/features';

/** G08 · Contraption kit tunables: CONFIG.features.contraptions (live in ?debug; read at use time). */
export const KIT = defineFeatureConfig('contraptions', {
  /** Live pieces (dominoes, pins, barrels, crates, tower sections, ammo) at once: phones / desktop. */
  capPhone: 400,
  capDesktop: 1500,
  /** Low quality: domino walls over 100 are halved. */
  lowDominoK: 0.5,
  /** Bodies made per frame when a prefab goes live (and a ms budget). */
  bodiesPerFrame: 50,
  buildMs: 3,
  /** Awake pieces beyond this distance from the focus are put to sleep (Z05 policy). */
  freezeDist: 600,
  /** Phones: awake pieces above this are put to sleep, farthest first. */
  awakePhone: 250,
  /** "Fallen" = tipped more than this many degrees from upright (kit list). */
  fallenDeg: 40,

  domino: { massMin: 200, massMax: 25000, friction: 0.55, restitution: 0.04, width: 0.5, thick: 0.16 },
  pin: { massK: 60, friction: 0.45, restitution: 0.35, spacing: 0.82 },
  barrel: { radius: 0.32, height: 0.92, mass: 45, blastRadius: 9, impulse: 15, hp: 18 },
  crate: { size: 1.8, mass: 220, hp: 50, forceBreak: 380000 },
  /** Tower rows: nudgeForce = contact force (N) on a lower section that topples it (a truck at ~30 km/h). */
  tower: { sections: 6, widthK: 0.2, minWidth: 14, maxWidth: 42, sectionHp: 140, massPerM: 90000, chainMargin: 4, nudgeForce: 250000 },
  carWall: { gap: 0.5, rowGap: 0.4, maxPhone: 24, maxDesktop: 80 },
  ramp: { width: 8 },
  loop: { width: 8, assist: 1, minSpeed: 9, entrySpeed: 17 },
  halfpipe: { flat: 6 },
  cannon: { elevationDeg: 35, maxSpeed: 120, pool: 24, wreckS: 30, shakeRange: 100 },
  boost: { length: 8, width: 6, cooldown: 0.6 },
  trampoline: { kick: 21, refSize: 12, cooldown: 0.35, planeKickK: 1, slowmoMinSpeed: 40 },
});
