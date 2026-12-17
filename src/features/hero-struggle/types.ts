import type * as THREE from 'three';

export type FinisherKind = 'meteor' | 'overdrive' | 'skyline';

/** H10 · live state of a beam struggle (`ctx.features.heroStruggle`; also `gca.json().features.hero.clash`). */
export interface ClashStatus {
  /** A lock is on. */
  on: boolean;
  /** The opponent's caster id ('rival', 'giant:3', 'kaiju'), '' = none. */
  opponent: string;
  /** Position of the clash point between the hero (0) and the opponent (1). */
  s: number;
  /** Seconds (real) since the lock. */
  t: number;
  /** Mash rates now (taps / s, last second). */
  mash: number;
  foeMash: number;
  /** Overflow arcs fired in this lock / buildings and planes they hit. */
  arcs: number;
  arcHits: number;
  /** 'hero' | opponent id | 'mutual' | '' of the last resolved lock, and its length (s). */
  lastWinner: string;
  lastT: number;
  locks: number;
  /** A finisher is offered (FINISH prompt) / plays now (kind). */
  finishReady: boolean;
  finisher: string;
}

export interface HeroStruggleApi {
  readonly locked: boolean;
  status(): ClashStatus;
  /** Play a finisher now on the nearest finishable opponent (force = even when it is not nearly beaten). */
  finish(kind?: FinisherKind | 'auto', force?: boolean): string;
}

declare module '../../game/features' {
  interface FeatureMap {
    heroStruggle: HeroStruggleApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** H10: two beams locked (LOCAL clash point, shared temp). */
    beamClash: { position: THREE.Vector3; opponent: string };
    /** H10: a struggle resolved: 'hero' | the opponent's id | 'mutual' | 'broken' (a beam went out). */
    beamClashEnd: { winner: string; position: THREE.Vector3 };
    /** H10: a finisher started (LOCAL position of the opponent). */
    finisher: { kind: FinisherKind; position: THREE.Vector3 };
    /** H10: struggle sounds (Audio): lock · pulse (level 0..1) · arc · win · lose · mutual · finImpact · whoosh. */
    'heroStruggle.sound': { kind: 'lock' | 'pulse' | 'crackle' | 'arc' | 'win' | 'lose' | 'mutual' | 'finImpact' | 'whoosh'; position: THREE.Vector3; power: number };
  }
}
