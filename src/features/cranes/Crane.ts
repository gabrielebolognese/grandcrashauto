import type * as THREE from 'three';
import type { CraneKind } from './types';
import type { CraneDraw } from './Draw';

/** What the cab (player / agent) asks of a crane this frame. Axes −1..1. */
export interface CraneInput {
  slew: number;
  /** Crawler: boom up / down (or drive when in DRIVE). Tower: trolley out / in. */
  luff: number;
  /** +1 = cable up (shorter), −1 = down. */
  cable: number;
  pump: boolean;
  /** Horizontal unit vector: where the camera looks (the pump direction). */
  readonly aim: THREE.Vector3;
}

/** The two crane kinds behind one interface (CraneSystem, the cab, the agent). */
export interface Crane {
  readonly kind: CraneKind;
  readonly id: number;
  /** Site id, −1 = spawned on its own. */
  readonly site: number;
  /** LOCAL ground point of the base / mast. */
  readonly position: THREE.Vector3;
  readonly alive: boolean;
  readonly input: CraneInput;
  operated: boolean;
  /** Simulated this step (near enough, within the budget). */
  sim: boolean;
  fixedUpdate(dt: number): void;
  postStep(): void;
  update(dt: number, alpha: number, draw: CraneDraw): void;
  /** Camera orbit centre (LOCAL) and the yaw the view follows (house / jib heading). */
  camPivot(out: THREE.Vector3): THREE.Vector3;
  viewYaw(): number;
  camDist(): number;
  /** V: cut the cable / release the load. Returns a report. */
  primary(): string;
  setSim(on: boolean): void;
  originShift(dx: number, dz: number): void;
  /** Agent: slew toward a LOCAL point (and frame it: reach, cable height). */
  aimAt(x: number, y: number, z: number): void;
  /** Agent servos (null = off). */
  cableTo(len: number): void;
  pumpFor(s: number): void;
  restore(): void;
  /** X: wreck it (D01 kill). */
  explode?(): void;
  /** Tower: hook a car / block / bundle and hoist it. */
  lift?(what: string): string;
  remove(): void;
  stats(): Record<string, unknown>;
  /** Exit pose next to the cab (LOCAL) + facing yaw. */
  exitPoint(out: THREE.Vector3): number;
}
