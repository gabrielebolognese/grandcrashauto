import { defineFeatureConfig } from '../../game/features';

/** FR-0016 formation framing: CONFIG.features.skyframe (live in ?debug; read at use time). Times are REAL seconds. */
export const SF = defineFeatureConfig('skyframe', {
  /**
   * Default share of the frame the group takes (its larger side; `fillTall` = vertical video, where a wide formation gets
   * small), its limits, the default vertical lens (deg).
   */
  fill: 0.5,
  fillTall: 0.75,
  fillMin: 0.05,
  fillMax: 0.95,
  fov: 40,
  /** Where the camera rides: degrees from the group's nose toward its right wing, and elevation over it (− = under). */
  angles: {
    side: [65, -6],
    left: [-65, -6],
    chase: [162, 14],
    below: [150, -58],
    front: [12, -8],
    above: [160, 50],
  } as Record<string, [number, number]>,
  /** Planes within `link` m of each other are one group; `n nearest` looks this far round the first one. */
  link: 500,
  groupR: 3000,
  /** A plane that left the group by more than this is let go. */
  strayR: 1600,
  /** Ambient airline traffic counts as this much farther than planes a scene put there (m). */
  ambientPenalty: 15000,
  /** How often the group is looked at again (s); a new shot follows newcomers without easing for `settleS`. */
  refreshS: 0.4,
  settleS: 1.2,
  /** A plane that was hit stays in the picture this long, then the framing closes on the others; its ease (s). */
  hitHoldS: 1.6,
  easeS: 0.8,
  /** Follow smoothing of distance / centring, and how fast the rig swings when the group turns (s). */
  smooth: 0.45,
  turn: 0.9,
  /** Slow handheld float (deg). */
  drift: 0.6,
  /** Clearance over ground / water (m); `zoom` lens limits (deg). */
  clear: 5,
  zoomMin: 1.2,
  zoomMax: 75,
});
