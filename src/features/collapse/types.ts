import type * as THREE from 'three';
import type { DamageHit, DamageMaterial } from '../damage/types';

/**
 * D03 · Structural collapse: public API (`ctx.collapse`, OPTIONAL; = `ctx.features.collapse`). One primitive (a hinged
 * rigid fall) plus one support graph covers every big fall: chimneys, towers, titan trees, bridge spans, wonders,
 * megastructures. An owner registers its structure once as SEGMENTS (boxes) and LINKS ("a supports b"); D03 registers
 * it with D01 (one destructible, one part per segment), runs the support solve when a segment breaks, decides topple vs
 * drop, moves the falling segments (through `write` or `object`) and lands them as static pieces. Coordinates are
 * LOCAL (scene) at the time of the call; D03 keeps them current across origin shifts.
 *
 * Segment matrix contract: `write(i, m)` receives the segment FRAME in LOCAL world space: origin at the segment centre,
 * axes = its (rotated) quaternion, NO scale. Instanced owners multiply by their own instance scale / offset
 * (`m × S`), and subtract their mesh root's position if the root is a top-level group (core shifts it). `null` = the
 * segment is gone (hide it). D03 writes only when something changes (falling, landed, broken, restored).
 */

export interface SegmentDef {
  /** LOCAL centre, half extents (in the segment's own frame), optional rotation. */
  center: THREE.Vector3;
  half: THREE.Vector3;
  quat?: THREE.Quaternion;
  /** kg (any consistent unit works for the solver; impacts use it as kg). */
  mass: number;
  /** D01 part hit points (Infinity = only falls when its support goes). */
  hp: number;
  material: DamageMaterial;
  /** A visual moved by D03 (position / quaternion; its parent's world matrix is taken into account). */
  object?: THREE.Object3D;
  /** Instanced owners: D03 hands the segment frame (see the contract above), null = hidden. */
  write?(i: number, m: THREE.Matrix4 | null): void;
  /** Existing colliders (handles) of this segment: disabled when it moves or breaks, re-enabled on restore. */
  colliders?: number[];
}

/** a supports b with `strength` (0..1 = share of b's support). a = -1 → the ground. */
export interface LinkDef {
  a: number;
  b: number;
  strength: number;
}

export type StructureKind = 'tower' | 'bridge' | 'tree' | 'wonder' | 'building' | 'pylon' | 'crane' | 'misc';

export interface StructureSpec {
  name: string;
  kind: StructureKind;
  segments: SegmentDef[];
  links: LinkDef[];
  /** 'auto' (default): rigid when ≤ 120 m and ≤ 1 km from the player and a rigid slot is free, else kinematic. */
  mode?: 'rigid' | 'kinematic' | 'auto';
  /** Staged failure (wonders, megastructures): every segment fails with a seeded delay in [a, b] s after its support drops. */
  stageDelay?: [number, number];
  /** A block starts falling (segment indices; reused array: copy it if you keep it). */
  onFall?(segments: number[]): void;
  /** A block hit the ground (LOCAL point, kinetic energy MJ). */
  onLand?(p: THREE.Vector3, energy: number): void;
  /** D01 restore put the structure back (segments are re-shown and re-posed by D03 before this). */
  onRestore?(): void;
  /** Optional: D01 kind of the registered destructible (default: 'tree' for trees, 'wonder' for wonders, else 'structure'). */
  damageKind?: 'structure' | 'tree' | 'wonder' | 'building' | 'misc';
  /** Optional: the structure explodes into D01 debris of this look when it lands (default from the material). */
  debrisLook?: DamageMaterial;
  /** Optional: debris / rubble tint (hex). */
  color?: number;
}

export interface StructureHandle {
  readonly id: number;
  readonly name: string;
  /** Any segment broken, falling or fallen. */
  readonly broken: boolean;
  alive(i: number): boolean;
  /** Destroy segment i now (support solve follows). `hit` gives the direction (topple away from it). */
  breakSegment(i: number, hit?: DamageHit): void;
  /** Topple everything above segment i (default 0) toward a horizontal LOCAL direction. */
  topple?(dir: THREE.Vector3, o?: { segment?: number; tilt0?: number; omega0?: number }): void;
  restore(): void;
  unregister(): void;
}

export interface TopplerOpts {
  segments: number[];
  pivot: THREE.Vector3;
  axis: THREE.Vector3;
  length: number;
  mass: number;
  tilt0: number;
  omega0: number;
  mode: 'rigid' | 'kinematic';
}

/** `chain()`: bridges, walls, pipelines (S08, D08). points LOCAL, piers = point indices standing on the ground. */
export interface ChainOpts {
  points: THREE.Vector3[];
  width: number;
  thickness: number;
  piers: number[];
  write(i: number, m: THREE.Matrix4 | null): void;
  material: DamageMaterial;
  massPerM: number;
  /** Optional: max segment length (m, default 24), segment hp (default by material), name, pier height (m, default: down to the ground). */
  maxSeg?: number;
  hp?: number;
  name?: string;
  onLand?(p: THREE.Vector3, energy: number): void;
  onRestore?(): void;
}

/** `column()`: trees, chimneys, pylons, cranes. base LOCAL (ground point of the axis). */
export interface ColumnOpts {
  base: THREE.Vector3;
  height: number;
  radius: number;
  segments: number;
  write(i: number, m: THREE.Matrix4 | null): void;
  material: DamageMaterial;
  massPerM: number;
  crown?: { radius: number; mass: number };
  /** Optional: top radius (taper, default = radius), segment hp (default by material and size), name, kind, existing
   *  colliders per segment, callbacks, mode, debris colour. */
  topRadius?: number;
  hp?: number;
  name?: string;
  kind?: StructureKind;
  colliders?: number[][];
  mode?: 'rigid' | 'kinematic' | 'auto';
  color?: number;
  onFall?(segments: number[]): void;
  onLand?(p: THREE.Vector3, energy: number): void;
  onRestore?(): void;
}

export interface CollapseStats {
  registered: number;
  falling: number;
  toppled: number;
  domino: number;
  rigid: number;
  landed: number;
}

export interface ICollapse {
  register(s: StructureSpec): StructureHandle;
  chain(o: ChainOpts): StructureHandle;
  column(o: ColumnOpts): StructureHandle;
  readonly stats: CollapseStats;
}

// ── events (module augmentation, Z00 rule) ──
declare module '../../core/events' {
  interface GameEvents {
    /** A block starts to fall (LOCAL base point, height m, mode). */
    'collapse.fall': { position: THREE.Vector3; height: number; kind: string; mode: 'rigid' | 'kinematic' | 'drop' };
    /** A falling block hit the ground / a building (LOCAL, kinetic energy MJ, size m). */
    'collapse.impact': { position: THREE.Vector3; energy: number; size: number; kind: string };
    /** A falling tip broke the sound barrier (LOCAL tip position, speed m/s). F11 sound, F15 shatter. */
    'collapse.boom': { position: THREE.Vector3; speed: number };
    /** A domino chain grew (count ≥ 2). */
    'collapse.domino': { position: THREE.Vector3; count: number };
  }
}

// ── public feature API ──
declare module '../../game/features' {
  interface FeatureMap {
    collapse: ICollapse;
  }
}

declare module '../../game/contracts' {
  interface GameContext {
    /** D03 structural collapse (src/features/collapse). */
    collapse?: ICollapse;
  }
}
