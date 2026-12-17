import type * as THREE from 'three';

/**
 * C08 · a mover people should get out of the way of, reported fresh every frame (LOCAL coordinates).
 * The box: centre (x, y, z), half extents (hx across, hy up, hz along), heading (fx, fz) = the box's +Z on the ground
 * (0, 0 = along the velocity), yawRate rad/s (curving paths). `big` = bigger than a car (forced; else from hx·hz).
 */
export interface NpcThreat {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  hx: number;
  hy: number;
  hz: number;
  fx: number;
  fz: number;
  yawRate: number;
  big: boolean;
}

/** A threat source: call `emit` once per mover (the object is copied at once: reuse yours). cam = camera (LOCAL). */
export type ThreatFn = (emit: (t: NpcThreat) => void, cam: THREE.Vector3) => void;

/** C08 public API: `ctx.features.reactions`. */
export interface ReactionsApi {
  /** Cabin scream bed level 0..1 now (player cabin, torn sky cabins, `react scream`). */
  readonly screamLevel: number;
  /** Eject from the jet you fly (true = out). */
  ejectPlayer(): boolean;
  /** Eject the pilot of a sky jet (id) or the nearest one. Report text. */
  ejectSky(id?: number): string;
  /** Set the nearest traffic car on fire with its driver inside (bail-out). Report text. */
  bail(): string;
  readonly stats: ReactionsStats;
}

export interface ReactionsStats {
  bails: number;
  ejections: number;
  pilotless: number;
  passengers: number;
  saves: number;
  threats: number;
}

declare module '../../core/events' {
  interface GameEvents {
    /** C08: the action-movie save (one bystander grabs another and both dive clear of something big). */
    heroicSave: { position: THREE.Vector3 };
    /** C08: the cabin scream bed level (0..1), ~10 Hz while it is above 0 (Audio layers vocal voices on it). */
    'reactions.scream': { level: number; position: THREE.Vector3 };
    /** C08: a driver bails out of a burning car / a pilot ejects / a seat rocket fires. */
    'reactions.bail': { position: THREE.Vector3 };
    'reactions.eject': { position: THREE.Vector3; player: boolean };
    /** T5 hook (C08) in R04 traffic: a traffic car caught fire (LOCAL centre, yaw, its index + seed for carPose). */
    'traffic.carFire': { car: number; seed: number; position: THREE.Vector3; yaw: number; halfW: number; heavy: boolean };
  }
}

declare module '../../game/contracts' {
  interface INpcSystem {
    /** C08: register a mover people dive away from (queried every frame); returns the remover. */
    addThreat?(fn: ThreatFn): () => void;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    reactions: ReactionsApi;
  }
}
