import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { StructureSite } from '../structures/types';
import type { ArenaKind } from './gen';
import type { ArenaSound } from './sound';

/** Unit geometries shared by every arena (built once at init). */
export interface ArenaKit {
  stand: THREE.BufferGeometry;
  mast: THREE.BufferGeometry[];
  head: THREE.BufferGeometry;
  ball: THREE.BufferGeometry;
  goal: THREE.BufferGeometry;
  box: THREE.BufferGeometry;
  board: THREE.BufferGeometry;
  tyres: THREE.BufferGeometry;
}

/** What an arena gets from the system. */
export interface ArenaHost {
  readonly ctx: GameContext;
  readonly kit: ArenaKit;
  readonly sound: ArenaSound | null;
  /** The focus (controlled thing / camera) this frame: LOCAL position and velocity (m/s). */
  readonly focus: THREE.Vector3;
  readonly focusVel: THREE.Vector3;
  /** Ragdoll budget across every arena: may launch one more now? (counts it when true). */
  takeRagdoll(): boolean;
  noteRagdoll(id: number): void;
  /** A big moment near the camera (slow-mo breath, toast). */
  moment(text: string, slow: number, at: THREE.Vector3): void;
}

export interface ArenaInfo {
  key: string;
  kind: ArenaKind;
  name: string;
  /** ABSOLUTE centre + floor height. */
  ax: number;
  az: number;
  ay: number;
  yaw: number;
}

/** One live arena (stadium / racetrack / derby bowl). */
export interface Arena extends ArenaInfo {
  readonly site: StructureSite;
  readonly root: THREE.Object3D;
  /** A short live state for the `arenas` list ("match 2–1 · 67'", "race lap 7"). */
  state(): string;
  /** Aim point (ABSOLUTE x / z, y = height) of a part: 'pitch' | 'scoreboard' | 'grandstand' | 'stand' | 'track' | 'ring'. */
  aim(part: string): { x: number; y: number; z: number; name: string } | null;
  update(dt: number): void;
  /** A D01 hit (LOCAL position) somewhere in the world. */
  onHit(pos: THREE.Vector3, radius: number, impulse: number, kind: string): void;
  /** Rebuild what broke (D01 restore near it / `arenas reset`). */
  restore(): void;
  setHidden(on: boolean): void;
  dispose(): void;
  /** Racetracks: the nearest racing car to a LOCAL point (one engine voice for all arenas). */
  engine?(p: THREE.Vector3, out: { d: number; v: number; closing: number }): void;
  /** Debug / state counters. */
  stats(): Record<string, number | string | boolean>;
}
