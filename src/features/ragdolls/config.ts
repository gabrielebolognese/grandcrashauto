import { defineFeatureConfig } from '../../game/features';

/** C03 · ragdoll tunables: CONFIG.features.ragdolls (live sliders in ?debug; read at use time). */
export const RAG_CFG = defineFeatureConfig('ragdolls', {
  enabled: true,
  /** Simulated bodies at once per quality level (the furthest / oldest freezes on the spot over the cap). */
  max: { low: 32, medium: 64, high: 256 },
  /** Settled (frozen) bodies kept as scenery per quality level (the oldest get up / fade over the cap). */
  frozen: { low: 256, medium: 512, high: 1024 },
  /** Constraint iterations per 60 Hz step (phone / desktop). */
  itersPhone: 4,
  itersDesktop: 6,
  /** Air drag k in v *= 1 − k·|v|·dt (terminal ≈ 55–60 m/s at gravity 14). */
  airDrag: 0.0025,
  /** Ground contact. */
  friction: 0.55,
  frictionSoft: 0.8,
  frictionIce: 0.1,
  restitution: 0.3,
  /** m/s: slower normal impacts do not bounce. */
  bounceMin: 4,
  /** Launch speed caps (m/s). */
  capCar: 45,
  capBlast: 120,
  /** Blast launch speed at the centre: min(capBlast, blastBase + blastK·√radius) m/s (falls off outward). */
  blastBase: 8,
  blastK: 5,
  /** Flail: airborne longer than flailAfter s and conscious → arms windmill / legs pedal: limbs pulled (stiffness
   * flailK per step) toward the C01 'flail' clip in the torso frame, played at flailHz cycles per second. */
  flailAfter: 0.3,
  flailHz: 2.2,
  flailK: 0.12,
  /** m/s: the first impact above this knocks the body limp (ends the flail). */
  limpImpact: 9,
  /** Settle: every particle slower than settleSpeed for settleTime s → frozen. Hard limit maxSim (phones maxSimPhone). */
  settleSpeed: 0.25,
  settleTime: 0.5,
  maxSim: 10,
  maxSimPhone: 6,
  /** World sweep: ball radius (m) cast from the old to the new centroid above sweepMin m/s; slower = a point projection every 6th step. */
  sweepRadius: 0.45,
  sweepMin: 2,
  /** Dynamic bodies hit (cars, planes): particles inherit their point velocity × carry; the body gets reaction × of the impulse. */
  carry: 1.1,
  reaction: 0.3,
  /** Bodies further than this from the camera use the NPC's cheap analytic tumble instead (m). */
  lodDist: 150,
  /** Owners: NPCs lie CONFIG.npc.lieMin..lieMax × lieMul before getting up; the blend to the lie pose takes blendTime s. */
  lieMul: 2,
  blendTime: 0.35,
  /** Domino: a body faster than this (m/s) knocks standing people it touches with domino × its velocity. */
  dominoSpeed: 15,
  domino: 0.6,
  /** Impacts: dust above dustSpeed (m/s), a ring of puffs + a small camera shake above ringSpeed. */
  dustSpeed: 8,
  ringSpeed: 20,
  /** m/s: a body hitting a wall / car / window faster than this damages it (D01 'impact'). */
  smashSpeed: 22,
  /** A high launch (apex above this, m) draws a thin dust trail. */
  trailApex: 60,
  /** Rendering: hero mesh (real shadows) for the nearest heroCap bodies within heroDist m, mid mesh within midDist. */
  heroCap: 24,
  heroDist: 22,
  midDist: 70,
  /** X06 freeze: a push below this (m/s) leaves an iced body standing; at or above it the ice shatters. */
  iceShatter: 7,
  /** Iced look: how far each colour is mixed toward the ice tint (0..1). */
  iceTint: 0.62,
  /** m: bodies are not drawn beyond this. */
  cullDist: 450,
});

/** Launch speed (m/s) at the centre of a blast of this damage radius (falls off outward). */
export function blastSpeed(radius: number): number {
  return Math.min(RAG_CFG.capBlast, RAG_CFG.blastBase + RAG_CFG.blastK * Math.sqrt(Math.max(0, radius)));
}
