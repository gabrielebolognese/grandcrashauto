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
 *
 * Integration recipes (other lanes):
 *  - B16 titan tree / S11 pylon / Y06 crane / any chimney: `const h = ctx.collapse?.column({ base, height: 3000, radius: 60,
 *    topRadius: 22, segments: 40, crown: { radius: 380, mass: 4e9 }, material: 'wood', massPerM: 2e6, kind: 'tree',
 *    write: (i, m) => trunk.setSegment(i, m) })`. Segments 0…n−1 bottom → top, n = the crown. A weapon / crash / blast
 *    that destroys a trunk segment fells everything above it AWAY from the hit (a 3 km tree: ~27 s, its tip goes
 *    supersonic: `collapse.boom`); the landing crushes (D01 'crush') and fells trees (terrain.blastTrees) along the
 *    whole length and a 'huge' F02 ring flips cars within 600 m. Keep drawing it yourself; `h.unregister()` on unload.
 *  - S08 bridge / viaduct / dam crest: `const h = ctx.collapse?.chain({ points (the deck centre line), width, thickness,
 *    piers: [1, 2, 3], material: 'concrete', massPerM: 26000, write })`. Segment order: deck pieces (≤ maxSeg m each,
 *    in point order), then one pier per `piers` entry, then 2 invisible abutments (ignore them in `write`). After it is
 *    built, read each piece with `h.segment(i, out)` to make its visual / collider and `h.bindColliders(i, [handle])`
 *    (disabled while it falls, re-enabled on restore). Losing a pier swings both spans on it down about their other
 *    support (cars ride them down, then slide off); losing both supports drops a span flat.
 *  - S01 wonders / B19 megastructures: `register({ name, kind: 'wonder', segments, links, stageDelay: [0.5, 6] })`.
 *    Links "a supports b" (strength = b's share; −1 = ground); a segment fails under 0.45 of live support. With
 *    stageDelay every failure waits a seeded delay (the structure crumbles in stages); without it, everything that lost
 *    its support falls in the same step, split into connected blocks. An arch: keystone + 2 halves linked to it.
 *  - D02 buildings need nothing: unbalanced floor failures of tall live buildings topple through D03 by themselves.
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
  /** T5 hook (S08): structures sharing a group (one bridge split across streamed chunks) never crush / drag each other
   *  while falling; `riders`: vehicles and people near a falling block ride it (a bridge deck): its sweep doesn't crush
   *  them (the landing still does). */
  group?: string;
  riders?: boolean;
  /** T5 hook (T5-N02): re-pose a landing piece (LOCAL centre + rotation, edit in place) before the ground clamp;
   *  `drop` = the block came straight down (no hinge). Parking decks stack their slabs into a pancake. */
  landPose?(i: number, pos: THREE.Vector3, quat: THREE.Quaternion, drop: boolean): void;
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
  /** Segment count (builders decide it: read it after chain() / column()). */
  readonly count?: number;
  /** Rest box of segment i (LOCAL centre, half extents in its own frame, rotation) → out; false if out of range. */
  segment?(i: number, out: { center: THREE.Vector3; half: THREE.Vector3; quat: THREE.Quaternion }): boolean;
  /** Attach existing colliders to segment i after registration (disabled while it moves / is broken). */
  bindColliders?(i: number, handles: number[]): void;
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
  /** Optional: a block starts falling (segment indices; reused array). R03-b: rail viaducts hide the track on it. */
  onFall?(segments: number[]): void;
  /** Optional: StructureSpec.riders / group (cars on a falling deck ride it down; the landing still crushes them). */
  riders?: boolean;
  group?: string;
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
  /** FR-0027: every structure with something broken (ABSOLUTE place of its first segment, segments down of all). */
  broken?(): { name: string; x: number; z: number; down: number; of: number }[];
  /** T5 hook (FR-0006): the owner put remembered states / poses back on h by hand: D01's boxes follow. */
  settled?(h: StructureHandle): void;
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
