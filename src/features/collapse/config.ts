import { defineFeatureConfig } from '../../game/features';

/** D03 tunables (CONFIG.features.collapse, live in ?debug). Read at use time. */
export const COLLAPSE = defineFeatureConfig('collapse', {
  /** A segment whose summed live support drops under this fails (the propagation runs in the same step). */
  supportFail: 0.45,
  /** Topple (not a vertical drop) when the mass centroid is off the support centroid by more than this × the
   *  footprint half-width. */
  toppleOffset: 0.15,
  /** Hinge fall θ'' = (3 g / 2 L) sin(θ + tilt0) − damping θ' (a rod about its base; tilt0 = the imperfection). */
  g: 9.81,
  /** Damping × min(1, dampRef / L) (giants barely feel it); giants fall a bit harder (cinema): g × (1 + max(0, L −
   *  giantFrom) / giantPer), so a 3 km tree's tip breaks the sound barrier (~27 s fall). */
  damping: 0.05,
  dampRef: 150,
  giantFrom: 400,
  giantPer: 4000,
  /** ω cap (deg/s): only small things get near it. */
  omegaCapDeg: 50,
  tilt0Deg: 4,
  omega0: 0.06,
  /** Hit kick: ω0 += impulse × kickK / L (rad/s), capped. */
  kickK: 0.35,
  kickMax: 0.25,
  /** Rigid blocks: kinematic hinge until releaseDeg of tilt or releaseS s, then a dynamic body that collides for real.
   *  Only up to maxH m tall, within maxDist m of the player, at most `max` at once (by quality). */
  rigid: { on: true, maxH: 120, maxDist: 1000, max: { low: 1, medium: 3, high: 3 } as Record<string, number>, releaseDeg: 28, releaseS: 1.5, settleS: 9, maxS: 14 },
  /** Ground contact samples along a kinematic block; ground queries refresh when a sample moved this far (m). */
  samples: 12,
  groundRefresh: 6,
  /** Sweep crush while falling: every `crushEvery` s each sample queries D01 around it; ≤ crushPerFrame applies. A
   *  solid thing hit (building, structure, wonder) costs the fall `hitDrag` of its ω. */
  crushEvery: 0.1,
  crushPerFrame: 8,
  crushK: 1,
  hitDrag: 0.22,
  /** Landing: dust every dustEvery m along the length, D01 crush every crushStep m, trees felled in a strip of
   *  half-width + treeExtra m, landed pieces get cuboid colliders within colliderDist m of the player. */
  dustEvery: 25,
  crushStep: 50,
  treeExtra: 6,
  colliderDist: 300,
  /** Landed pieces settle with a little jitter (rad / m). */
  landJitter: 0.09,
  landShift: 0.35,
  /** Big falls: taller than minH m → slow-mo dip (scale, real s) at impact + a director side shot. */
  slowmo: { minH: 100, scale: 0.45, s: 1.5 },
  /** Sonic boom when the tip passes this speed (m/s). */
  boomSpeed: 340,
  /** Impact shock flips cars within this × sqrt(mass t) m (capped at flipMax). */
  flipK: 4,
  flipMax: 600,
  /** Domino toasts from ×2; a chain link counts if it starts within chainS s of the previous impact. */
  chainS: 14,
  /** D02 buildings: an unbalanced failure of a tall stack topples (lots ≥ minH m, the stack ≥ minStack m and ≥ minAspect
   *  × its footprint across the fall); a building hit by a falling block within pushS s falls on in that block's
   *  direction (ω0 + pushOmega). density = kg/m³ of a building block; pieces = facade debris per shatter (by quality);
   *  ≤ rubbleMax piles along the fall line. */
  buildings: {
    on: true, minH: 24, minStack: 12, minAspect: 1.1, pushS: 3.5, pushOmega: 0.06, density: 260,
    pieces: { low: 12, medium: 24, high: 40 } as Record<string, number>, rubbleMax: 6,
  },
  /** Demo chimney (collapse.chimney) and the test column. */
  chimney: { height: 120, baseR: 5.5, topR: 3.2, segments: 16, hp: 130, massPerM: 26000, smokeEvery: 0.35 },
  column: { radius: 9, hp: 900, massPerM: 60000 },
  /** Budget: demo structures alive at once (the oldest is recycled). */
  maxDemo: 8,
});
