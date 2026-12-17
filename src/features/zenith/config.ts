import { defineFeatureConfig } from '../../game/features';

/** T5-N12 · Zenith tunables (CONFIG.features.zenith, live in ?debug). Read at use time. */
export const ZEN = defineFeatureConfig('zenith', {
  sway: {
    /** Tower mode period (s) and structural damping ratio. */
    period: 11,
    zeta: 0.012,
    /** Damper: tuned period (s), damping ratio, modal mass ratio. */
    damperPeriod: 11,
    damperZeta: 0.08,
    mu: 0.05,
    /** Mean lean (m at the roof) per (m/s)² of wind; gust forcing near the mode (× mean). */
    windK: 0.004,
    gustK: 0.55,
    /** Blast forcing: Δv at the roof (m/s) per (radius / distance)², blasts within this reach (m). */
    blastK: 900,
    blastReach: 1500,
    /** Above this sway (m) the facade sheds panels (one burst every popEvery s). */
    popAbove: 3,
    popEvery: 0.4,
    /** Clamp (m). */
    max: 12,
  },
  damper: {
    /** D01 hp of a cable anchor; anchors cut before the ball drops. */
    anchorHp: 180,
    dropAt: 5,
    /** Slow-mo when it drops (scale, real seconds). */
    slowmo: 0.4,
    slowFor: 1.2,
    /** Ball: restitution on setbacks, rolling speed on the plaza (m/s), crush radius (m). */
    bounce: 0.35,
    rollSpeed: 24,
    hitR: 30,
  },
  modules: {
    /** D01 hp of a module's core (a jet into it: planeExplosion radius ≥ jetR hinges it at once). */
    hp: 2600,
    jetR: 15,
  },
  fall: {
    /** Initial tilt rate (rad/s) of a topple, slow-mo at the hinge. */
    kick: 0.03,
    slowmo: 0.35,
    slowFor: 1.6,
    /** Sub-stacks detach and fall free past this tilt (deg). */
    releaseDeg: 62,
    /** Implosion: seconds per module pancaked. */
    implodeStep: 0.3,
    /** Damage sphere radius along a falling module's leading edge (m). */
    hitR: 30,
  },
  elevator: {
    speed: 30,
    accel: 2.2,
  },
  led: {
    /** uNight above which the facade becomes a screen. */
    night: 0.3,
    /** Ticker refresh (s). */
    tick: 0.5,
  },
  /** The 🏙 ZENITH context button shows within this distance (m). */
  buttonRange: 6000,
});
