import { defineFeatureConfig } from '../../game/features';

/** H10 · Beam struggle & finishers: CONFIG.features.heroStruggle (live in ?debug; read at use time). */
export const STRUGGLE = defineFeatureConfig('heroStruggle', {
  /** Lock test: closest distance between the beams < (r1 + r2) × pad + extra (m), and the angle between them > lockDeg. */
  lockPad: 1.6,
  lockExtra: 4,
  lockDeg: 120,
  /** Start position shift by the charge difference (± this at a full difference). */
  chargeShift: 0.1,
  /** Every `tick` s: s += push × (mashHero − mashOpponent). The spec's 0.012 resolves 11 vs 8 taps in ~1.3 s (no
   *  overflow ever shows): 0.003 gives the 5–8 s struggle the spec's scenes describe. */
  tick: 0.1,
  push: 0.003,
  /** Opponent mash noise (± taps / s, a slow random walk). */
  noise: 1,
  /** s at or past these ends = that side loses. */
  loseAt: 0.05,
  /** Time cap (real s): whoever is ahead wins; |s − 0.5| < mutualBand at the cap = mutual blast. */
  cap: 8,
  mutualBand: 0.05,
  mutualDome: 120,
  /** Forced lock (`hero clash`): the beams lock when both fire within this many s of each other. */
  forceWindow: 6,
  /** The ball of light: radius grows from → to over the cap. */
  ballFrom: 6,
  ballTo: 25,
  /** Shock pulses every pulseS (cars below within pulseR hop, people ragdoll). */
  pulseS: 0.8,
  pulseR: 60,
  pulseDv: 7,
  /** Cracks + floating rocks under the clash when it is below this height above the ground (m). */
  groundFx: 150,
  /** Game time scale during a lock. */
  slow: 0.5,
  /** Camera orbit distance = camK × the casters' distance (min / max m). */
  camK: 0.6,
  camMin: 45,
  camMax: 420,
  /** Overflow after overflowAfter s: an arc every overflowEvery s, alive arcLife s, radius / length (m), cone (deg). */
  overflowAfter: 4,
  overflowEvery: 0.5,
  arcLife: 0.4,
  arcR: 1.5,
  arcLen: 600,
  arcCone: 70,
  arcDp: 2600,
  /** Win: blast radius at the loser (m). Hero loss: knock speed (m/s). */
  winR: 40,
  heroKnock: 160,
  /** Phone accessibility: a held FIRE counts as this many taps / s ("hold to push"). */
  holdToPush: false,
  holdRate: 7,
  /** The agent's mash rate during a lock (`hero mash N`; 0 = the player mashes). */
  agentMash: 0,
  /** The scar: glass along the clash path, a spinning cloud ring above for scarS s. */
  scarS: 60,
  /** Finishers: slow-mo on the impact, total length cap (s). */
  finSlow: 0.15,
  finSkipAfter: 1,
  /** Meteor Drop: fall speed (m/s), crater radius, dome radius. Skyline Breaker: building search radius, kick speed. */
  meteorFall: 700,
  meteorCrater: 40,
  meteorDome: 90,
  overdriveRise: 2000,
  skylineR: 300,
  skylineSpeed: 220,
});
