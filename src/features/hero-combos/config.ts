import { defineFeatureConfig } from '../../game/features';

/** H03 · Rush combos tunables: CONFIG.features.heroCombos (live in ?debug; read at use time, never copy out). */
export const HC = defineFeatureConfig('heroCombos', {
  // ── acquisition + lunge ──
  /** Auto-lunge reach (m) and cone half-angle (deg; phones: "in view"). */
  reach: 30,
  coneDeg: 35,
  touchConeDeg: 58,
  /**
   * Lunge speed (m/s, × √ form speed) and the stop distance (m) from his centre to the target's surface: a jab's fist
   * lands ~0.65 m in front of him (clips.ts jab key 0.66 m × Kestrel 1.08), the hook 0.5, so 0.62 = the fists touch.
   */
  lungeSpeed: 70,
  stopDist: 0.62,
  // ── chain ──
  /** Rhythm: a tap within this many seconds after a hit's recovery chains (else the chain starts over). */
  window: 0.35,
  /** Seconds a hit needs before the next one can land (taps sooner are buffered). */
  minGap: 0.13,
  /** Δv (m/s) of a 1× hit on a dynamic body (mass × baseDv × multiplier) and the D01 impulse of a 1× hit. */
  baseDv: 9,
  hitImpulse: 10,
  hitRadius: 2.5,
  /**
   * D01 damage points of a 1× hit on a car (× the move's multiplier × the form's damage scale): V05 dents it without
   * killing a 100 hp sedan before the finisher (jab + jab + hook + uppercut = 80 dp at base; Violet wrecks it sooner).
   */
  vehicleDp: 13,
  /** Multipliers: jab, jab, hook (sideways), uppercut (launch). */
  jab: 1,
  hook: 1.6,
  upper: 2.5,
  /** Uppercut launch speeds (m/s up, × √ form speed). */
  launchPerson: 30,
  launchCar: 24,
  launchTruck: 14,
  launchShip: 12,
  /**
   * CONTACT: CLIP seconds from the swing to the hit (the fist's extension key in src/npc/clips.ts: jab 0.1, hook 0.22,
   * uppercut 0.28, hammer 0.23; a touch before it = still driving through). Game s = clip s / STRIKE_RATE (1.25).
   * Live: raise one if its hit lands before the fist, lower it if the fist arrives first.
   */
  contact: { jabL: 0.095, jabR: 0.095, hook: 0.205, uppercut: 0.265, hammer: 0.215 },
  /** Hit-stop (real seconds) per hit / the 4th / the hammer-fist, at this time scale. */
  hitStop: 0.06,
  hitStop4: 0.09,
  hitStopHammer: 0.16,
  hitStopScale: 0.08,
  /** Camera kick per hit: trauma + FOV punch (deg). */
  shake: 0.2,
  fov: 2,
  // ── blink behind + hammer-fist ──
  /** Seconds after a launch V puts him above-behind the target (else V is the normal blink). */
  blinkWindow: 1.2,
  blinkUp: 3,
  blinkBack: 3,
  blinkSlow: 0.35,
  blinkSlowS: 0.5,
  /** He rides above a launched target this long (s) waiting for the hammer-fist. */
  followS: 1.8,
  /** A launched target stays hammerable this long (s) after the launch (FIRE = ki dash above it + hammer). */
  launchS: 3.2,
  hammerSpeed: 80,
  /** The hammer dive: his centre ends this far behind / above the point his fists smash (clips.ts hammer key:
   *  fists 0.52 m ahead, ~0.1 m under his centre × 1.08). */
  hammerFwd: 0.56,
  hammerDown: 0.1,
  craterR: 6,
  craterDepth: 1.6,
  hammerDmgR: 8,
  /** A hammered car meeting the street faster than this (m/s) folds flat (V05 crush; fleet vehicles; traffic when R04 has crush). */
  foldSpeed: 45,
  /** Form damage scale (H04: violet 4) from which a hammer crater comes out molten (glowing cracks, D04). */
  moltenDmg: 4,
  /** Cars within this radius of the hammer crater hop (Δv m/s at the centre). */
  hopR: 18,
  hopDv: 8,
  // ── Storm Rush ──
  rushHold: 0.6,
  rushHits: 30,
  rushS: 1.5,
  rushDmg: 0.3,
  rushFinal: 4,
  rushCar: 90,
  rushPerson: 60,
  /** Final punch climb (deg above the camera direction, min) so a car flies far before it lands. */
  rushLift: 9,
  // ── collateral juggle (uppercut shock) ──
  juggleR: 6,
  juggleUp: 9,
  juggleSlow: 0.45,
  juggleSlowS: 0.55,
  // ── planes / ships / buildings ──
  planeR: 4,
  /** Ships shorter than this (m) snap under a hammer-fist and lift on an uppercut. */
  shipSnapLen: 60,
  /** D01 damage of the 4th hit on a building (punches through a facade). */
  facadeDmg: 2600,
  /** Combo counter: ranks by hits. */
  rankClean: 4,
  rankBrutal: 8,
  rankStorm: 30,
});

export type HeroCombosConfig = typeof HC;
