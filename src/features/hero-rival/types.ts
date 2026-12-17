import type * as THREE from 'three';

/**
 * H09 · Rival fighter VANTOR (owner T8): `ctx.features.rival`. An original rival with the hero's powers: blinks,
 * punches through towers, ki blasts whose misses land in the city, a crimson Nova Beam, thrown cars / planes / ships.
 * LOCAL coordinates; vectors are live (copy what you keep).
 */
export interface RivalStatus {
  on: boolean;
  /** Hit points left (0–1000) and in % (0–100). */
  hp: number;
  hpPct: number;
  /** 'base' | 'crimson' | 'eclipse'. */
  form: string;
  /** AI state: approach | rush | zone | beam | throw | dodge | retreat | ascend | knocked | defeated | idle. */
  state: string;
  /** Metres to the hero (−1 = no hero). */
  distance: number;
  difficulty: string;
  /** The hero's stagger meter 0–100. */
  stagger: number;
  /** Collateral of his misses: world hits of his blasts / beam ticks, sky planes hit, buildings hit. */
  misses: { blasts: number; beam: number; planes: number; buildings: number; ships: number };
  knockdowns: number;
  hitsTaken: number;
  defeats: number;
}

export interface RivalApi {
  readonly active: boolean;
  /** Spawn him at a LOCAL point (he drops out of the sky onto it); replaces a live rival. */
  spawn(at: THREE.Vector3): boolean;
  /** Remove him (every object he owns). */
  off(): void;
  /** Set his HP in % (0–100). */
  setHp(pct: number): void;
  status(): RivalStatus;
}

declare module '../../game/features' {
  interface FeatureMap {
    rival: RivalApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** H09: Vantor dropped in (LOCAL landing point). */
    'rival.spawned': { position: THREE.Vector3 };
    /** H09: he took damage (points) and has hp left. */
    'rival.hit': { damage: number; hp: number; kind: string; position: THREE.Vector3 };
    /** H09: HP 0 (LOCAL position). */
    'rival.defeated': { position: THREE.Vector3 };
    /** H09: the hero's stagger meter changed (0–100); knocked = it hit 100 this time. */
    'rival.stagger': { value: number; knocked: boolean };
    /** H09: his sounds (Audio plays the hero's recipes −3 semitones). LOCAL shared temp. */
    'rival.sound': { kind: 'punch' | 'kick' | 'blast' | 'beam' | 'blink' | 'crack' | 'smash' | 'formStart' | 'formBurst' | 'combo' | 'land' | 'boom'; position: THREE.Vector3; power: number };
  }
}
