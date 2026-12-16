import { defineFeatureConfig } from '../../game/features';

/** One row of the F04 size table (docs/part4/F04.md). */
export interface MeteorSizeCfg {
  /** Rock diameter (m). */
  rock: number;
  /** Entry speed (m/s, cinematic). The path length is speed × flight time; the entry angle sets the start height. */
  speed: number;
  /** Nominal altitude it appears at (m): the start is never lower than 60 % of it (shallow entries start further out). */
  alt: number;
  /** Default flight time (s) = the ETA when none is given. */
  flight: number;
  /** F01 blast tier + damage reach (m, 0 = the tier's own). */
  tier: 'small' | 'medium' | 'huge' | 'nuke';
  blast: number;
  /** Crater radius / depth (m) for D04. */
  crater: number;
  depth: number;
  /** Ejecta chunks thrown out and their max range (m). */
  ejecta: number;
  ejectaRange: number;
  /** Ejecta chunk diameter range (m). */
  chunk: [number, number];
  /** F10 far dust plume height (m, 0 = none). */
  plume: number;
  /** Smoke ribbon: seconds it lasts, width at the rock (× rock Ø) and widening (m/√s). */
  ribbonLife: number;
  ribbonW: number;
  ribbonGrow: number;
  /** Camera trauma per second while it roars past close (rumble), and the reach of that rumble (m). */
  rumble: number;
  rumbleRange: number;
  /** Rock density × volume → energy (meteorImpact.energy, J). */
  density: number;
}

/** F04 tunables (CONFIG.features.meteors, live in ?debug). Read at use time. */
export const MC = defineFeatureConfig('meteors', {
  sizes: {
    small: {
      rock: 2, speed: 420, alt: 3000, flight: 7, tier: 'medium', blast: 10, crater: 6, depth: 3, ejecta: 6, ejectaRange: 160,
      chunk: [0.5, 1.1], plume: 0, ribbonLife: 14, ribbonW: 1.6, ribbonGrow: 2.2, rumble: 0.25, rumbleRange: 350, density: 3000,
    },
    big: {
      rock: 8, speed: 600, alt: 5000, flight: 8.5, tier: 'huge', blast: 40, crater: 22.5, depth: 9, ejecta: 14, ejectaRange: 650,
      chunk: [0.9, 2.2], plume: 450, ribbonLife: 26, ribbonW: 1.4, ribbonGrow: 5, rumble: 0.5, rumbleRange: 900, density: 3000,
    },
    giant: {
      rock: 25, speed: 800, alt: 7000, flight: 9, tier: 'huge', blast: 90, crater: 60, depth: 22, ejecta: 22, ejectaRange: 1500,
      chunk: [1.6, 4], plume: 900, ribbonLife: 36, ribbonW: 1.25, ribbonGrow: 11, rumble: 0.8, rumbleRange: 2000, density: 3000,
    },
    extinction: {
      rock: 90, speed: 1000, alt: 10000, flight: 10, tier: 'nuke', blast: 0, crater: 300, depth: 80, ejecta: 30, ejectaRange: 4000,
      chunk: [3, 8], plume: 1800, ribbonLife: 55, ribbonW: 1.1, ribbonGrow: 26, rumble: 1, rumbleRange: 6000, density: 3000,
    },
  } as Record<'small' | 'big' | 'giant' | 'extinction', MeteorSizeCfg>,
  /** Entry elevation range (deg above the horizon). */
  entryMin: 25,
  entryMax: 60,
  /** Half the turn of the arc (deg): it starts a bit shallower than the chord and ends a bit steeper ("drama"). */
  curve: 4,
  /** Random entries come from within ±this of the camera's forward (deg): the rock is always seen coming. */
  frontCone: 55,
  shower: {
    count: 24,
    seconds: 30,
    radius: 1200,
    /** Share of big ones (the rest are small). */
    bigShare: 0.15,
    /** Never closer to the player than this (m) unless aimed. */
    minDist: 60,
    /** At most this many shower impacts per second. */
    maxPerSecond: 2,
  },
  /** Big+ meteors break up at `breakupAlt` (m above the ground) this often (airburst, random drops only). */
  breakupChance: 0.3,
  breakupAlt: 2000,
  fragments: [3, 7] as [number, number],
  ejecta: {
    /** Seconds the ejecta rain lasts (launches are staggered over the first 40 % of it); extinction: extinctionLife. */
    life: 20,
    extinctionLife: 40,
    /** Live ejecta cap per quality. */
    max: { low: 16, medium: 40, high: 64 } as Record<string, number>,
    /** Each landing chunk: an F01 small blast + a mini crater this big (m, × chunk size). */
    craterK: 1.6,
  },
  /** Flying meteors per quality (pool). */
  pool: { low: 6, medium: 10, high: 16 } as Record<string, number>,
  /** Heat-trail particles per second per meteor (× quality particle scale). */
  trailRate: 40,
  /** Sonic boom when its path passes within this of the camera (m). */
  sonicBoomDist: 800,
  /** A meteor or ejecta landing within this of your car launches it (m, × size). */
  nearMiss: 30,
  /** The ground under it glows from this altitude down (m). */
  glowFrom: 1500,
  /** The incoming roar starts this many seconds before impact (when close enough to hear). */
  roarLead: 4.5,
  /** Extinction: the rock becomes the sun (W07 `meteorSky`: light, glow, orange sky toward it) for its last N seconds. */
  skyOrangeS: 6,
  /** The impact winter after a big impact (W07 `impactWinter`: ash lid, dim orange sun, ash fall): [weight 0..1, seconds]. */
  winter: { extinction: [1, 80] as number[], giant: [0.4, 18] as number[] },
  /** Called rocks show a pulsing ring where they will hit for their last N seconds (within 2.5 km of the camera). */
  markerLead: 5,
  /** A rock hunting you ("meteor … on me") stops re-aiming this many seconds before impact: swerve late and live. */
  homingCommit: 2,
});

export type MeteorSize = 'small' | 'big' | 'giant' | 'extinction';
export const METEOR_SIZES: readonly MeteorSize[] = ['small', 'big', 'giant', 'extinction'];

/** Default "ahead" distance (m) per size for commands with no target. */
export const DEFAULT_AHEAD: Record<MeteorSize, number> = { small: 150, big: 400, giant: 700, extinction: 3000 };
