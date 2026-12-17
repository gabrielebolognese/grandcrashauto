import { defineFeatureConfig } from '../../game/features';

/** T2-N09 · God strings: CONFIG.features.strings (live in ?debug; read at use time). Forces in N, impulses in N·s. */
export const STR = defineFeatureConfig('strings', {
  /** Live strings (the oldest snaps when a new one goes over); phones. */
  max: 24,
  maxPhone: 12,
  /** The crosshair ray (m); nothing hit = YOU. Sky planes within this cone (rad) and range (m) are aim-assisted. */
  hookRange: 800,
  skyCone: 0.06,
  skyRange: 6000,
  /** Breaking strength per kind (N) × `strength`; `unbreakable` = never snaps. */
  ropeStrength: 2e6,
  steelStrength: 8e6,
  bungeeStrength: 1.5e6,
  strength: 1,
  unbreakable: false,
  /** A taut jerk's impulse is spread over this many seconds (cable stretch) before it counts as load. */
  shockTau: 0.5,
  /** Fixed steps over the strength in a row = SNAP. */
  snapSteps: 3,
  /** Bungee: spring ω (rad/s) from the lighter body's mass, damping ratio, hard limit at × the rest length. */
  bungeeOmega: 2.5,
  bungeeZeta: 0.12,
  bungeeMaxStretch: 3,
  /** Steel: pushes back below `steelPush` × length (rigid feel), ω and damping ratio of that push. */
  steelPush: 0.98,
  steelOmega: 7,
  steelZeta: 0.7,
  /** Length = the distance × slack (wheel while 9 is held: 1 = taut … slackMax). */
  slack: 1.1,
  slackMax: 3,
  /** Hold 9 / POWER this long = cut every string within cutRadius m of the crosshair point. */
  cutHold: 0.6,
  cutRadius: 40,
  /** Tower pull: N·s of horizontal tension per 50 m of building height before it topples; leak per second. */
  towerPull: 7e5,
  towerLeak: 0.08,
  /** Clotheslines (both ends on world points): query radius (m), min speed (m/s), stop share per kind, cap (N·s). */
  clothRadius: 1.4,
  clothMinSpeed: 12,
  clothStopSteel: 0.85,
  clothStopRope: 0.55,
  clothBounceBungee: 1.6,
  clothCap: 4e6,
  /** Damage points to the plane part the cable meets (P03: mid wing 200 × type size). */
  clothPlaneDamage: 320,
  /** A clothesline hit over this × strength snaps the cable across the street. */
  clothSnapK: 4,
  /** Loose ends after a snap: verlet points (phones), life s, sweep s (the clothesline whip slices props). */
  strandPoints: 12,
  strandPointsPhone: 8,
  strandLife: 6,
  whipSweep: 0.6,
  /** Director: taut at this relative speed (m/s) or a snap over this force (N) = a big moment (+ slow-mo). */
  tautShock: 30,
  bigSnap: 5e6,
  tautSlowmo: 0.3,
  /** Sky planes on a string fly themselves: thrust cap (m/s²) toward cruise; below stallFrac × cruise they fall. */
  planeThrust: 3.5,
  stallFrac: 0.42,
  /** Look: cable radius (m) per kind, minimum on-screen width (px), segments per cable (phones). */
  ropeRadius: 0.06,
  steelRadius: 0.05,
  bungeeRadius: 0.08,
  minPx: 2,
  segments: 16,
  segmentsPhone: 10,
  /** Wedding cans: chains longer than this rattle. */
  cansChain: 3,
});

export type StringKind = 'rope' | 'steel' | 'bungee';
export const KINDS: readonly StringKind[] = ['rope', 'steel', 'bungee'];
export const KIND_ICON: Record<StringKind, string> = { rope: '🪢', steel: '⛓', bungee: '🎗' };

export function strengthOf(k: StringKind): number {
  if (STR.unbreakable) return Infinity;
  const base = k === 'rope' ? STR.ropeStrength : k === 'steel' ? STR.steelStrength : STR.bungeeStrength;
  return base * Math.max(0.01, STR.strength);
}
