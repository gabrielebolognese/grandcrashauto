import type * as THREE from 'three';
import type { Appearance, LookPreset } from '../../npc/appearance';

/** Plain xyz (THREE.Vector3 fits). */
export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

/** Where a ragdoll goes back to when it gets up (LOCAL ground point under the pelvis). */
export interface RagdollReturn {
  x: number;
  y: number;
  z: number;
  /** Yaw of the lie clip (lieBack: head toward −Z of that yaw, lieFront: head toward +Z). */
  yaw: number;
  /** Face down (getUpFront) or on the back (getUpBack). */
  front: boolean;
  soot: number;
  /** clear() / reset: put the owner back STANDING at x, y, z (no get-up clip). */
  standing?: boolean;
}

/** Who a body belongs to. The owner hides its own character while the body flies and takes it back at onReturn. */
export interface RagdollOwner {
  kind: 'npc' | 'char' | 'player' | 'hero' | 'none';
  id?: number;
  /** Lie this long (s) after settling before getting up; default CONFIG.npc.lieMin..lieMax × lieMul. Infinity = stay. */
  lieTime?: number;
  /** The body blended to its lie pose: put the owner there (it plays getUpBack / getUpFront from t = 0). */
  onReturn?(r: RagdollReturn): void;
  /** The body vanished without a return (release, budget, out of the world): the owner cleans up. */
  onLost?(): void;
}

/** The starting pose of a launch: a placement + a clip frame, or explicit model-space bone matrices (fkPose layout). */
export interface RagdollFrom {
  /** LOCAL model origin (feet, between them) and yaw (0 = facing +Z). Ignored when `matrix` is given. */
  x?: number;
  y?: number;
  z?: number;
  yaw?: number;
  /** LOCAL world matrix of the model origin (rotation + translation, no scale). */
  matrix?: THREE.Matrix4;
  /** Clip name or id + time (default idle at 0). */
  clip?: string | number;
  t?: number;
  /** Model-space bone matrices (14, fkPose layout) instead of a clip, e.g. an Animator pose. */
  bones?: readonly THREE.Matrix4[];
}

export type RagdollSource = 'car' | 'blast' | 'plane' | 'hero' | 'fall' | 'domino' | 'zap' | 'command' | 'other';

export interface RagdollLaunch {
  look?: Appearance | LookPreset;
  seed?: number;
  /** Body scale (default: the appearance's). */
  scale?: number;
  from: RagdollFrom;
  /** m/s, LOCAL. */
  velocity: Vec3Like;
  /** rad/s about the pelvis (cartwheels). */
  spin?: Vec3Like;
  /** The struck point: the nearest particle gets +60 % of the velocity, its neighbours +30 % (the hit limb leads). */
  hit?: { point: Vec3Like };
  owner?: RagdollOwner;
  source?: RagdollSource;
  /** 0..1 soot (C01). */
  soot?: number;
  /** Conscious bodies flail their arms while airborne (default true). */
  conscious?: boolean;
}

export interface RagdollStats {
  /** Simulated bodies now. */
  active: number;
  /** Settled bodies kept as scenery (frozen rows). */
  frozen: number;
  /** Bodies launched since the session started. */
  launched: number;
  /** "Stuck the landing" count. */
  styles: number;
  /** Solver ms per 60 Hz step (smoothed). */
  solverMs: number;
  /** Active cap for this quality level. */
  cap: number;
  /** Rapier shape casts in the last step. */
  casts: number;
  /** Draw calls this frame. */
  drawCalls: number;
  /** Longest flight of the session (m, take-off → first landing). */
  record: number;
}

/** C03 · pooled verlet ragdolls (`ctx.ragdolls`, feature 'ragdolls'). LOCAL coordinates everywhere. */
export interface IRagdolls {
  /** Throw a person. Returns the body id, or -1 when it can't (feature off / no rows): the caller falls back. */
  launch(o: RagdollLaunch): number;
  /** A blast: every active and frozen body within radius is thrown (speed `strength` m/s at the centre, falling off). */
  impulseAt(center: Vec3Like, radius: number, strength: number, upBias?: number): number;
  /** F02: a shock front sweeping the horizontal annulus [inner, outer] m throws the bodies in it at dv m/s (no falloff). */
  ringImpulse?(center: Vec3Like, inner: number, outer: number, dv: number, upBias?: number): number;
  /** Something big ploughs through (a plane, a wreck piece): bodies within radius take its velocity (falling off). */
  throwAt(center: Vec3Like, radius: number, vx: number, vy: number, vz: number): number;
  /** H02 Nova Beam: bodies within r of the LOCAL segment s + d·t (d unit, t ∈ [0, len]) fly along d at `speed` m/s. */
  alongSegment?(s: Vec3Like, d: Vec3Like, len: number, r: number, speed: number): number;
  /** Remove a body now (no return to its owner). */
  release(id: number): void;
  /** The owner gives the body up: it stays as scenery and never comes back (onReturn / onLost dropped). */
  disown(id: number): void;
  /** Every body back to its owner (standing, at its pelvis) and gone: R / carReset. */
  clear(): void;
  /** Pelvis position of a body (LOCAL); null when the id is gone. */
  pelvisOf(id: number, out: THREE.Vector3): THREE.Vector3 | null;
  /** Is this body still simulated / lying around? */
  alive(id: number): boolean;
  /** Get up as soon as possible (the player pressing a key): no lying time once it has settled. */
  standUp(id: number): void;
  /** F12 replay: copy the active bodies (anchor + particles) / put them back. */
  snapshot(out?: Float32Array): Float32Array;
  restore(snap: Float32Array): void;
  readonly stats: RagdollStats;
}

declare module '../../game/contracts' {
  interface GameContext {
    /** C03 · pooled verlet ragdolls (feature 'ragdolls'). Optional: the feature may be off. */
    ragdolls?: IRagdolls;
  }
  interface AvatarHandle {
    /** C03: the player's look and current clip frame (src/npc/Avatar.ts), so the player's ragdoll matches. */
    readonly appearance?: Appearance;
    readonly clipId?: number;
    readonly clipTime?: number;
  }
  interface INpcSystem {
    /** C03 `ragdoll here`: `count` calm people standing in a tight block centred at (x, z) LOCAL, facing yaw. */
    holdBlock?(x: number, z: number, count: number, yaw: number, spacing?: number): number;
    /** C03 `ragdoll launch`: the `count` people nearest to center fly outward at ~speed m/s. */
    knockNearest?(center: THREE.Vector3, count: number, speed: number): number;
    /** C03 `ragdoll blast`: everyone within radius flies outward (speed at the centre, falling off), no fire. */
    ragdollBlast?(center: THREE.Vector3, radius: number, speed: number): number;
    /** C03 domino: a fast body at (x, y, z) bowls over standing people within r with velocity (vx, vy, vz). */
    ragdollHit?(x: number, y: number, z: number, r: number, vx: number, vy: number, vz: number): number;
    /** H02 Nova Beam: standing people within r of the LOCAL segment s → e fly along it at `speed` m/s, sooty. */
    ragdollBeam?(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number, r: number, speed: number, max?: number): number;
    /** H01: nearest standing person within r inside a horizontal cone (cosMin <= -1 = any); feet → out; distance or -1. */
    nearestPerson?(x: number, y: number, z: number, r: number, dirX: number, dirZ: number, cosMin: number, out: THREE.Vector3): number;
    /**
     * C03 / F05 lightning: up to `max` people within radius jolt upward (6–10 m/s) as sooty ragdolls; their pelvis
     * x, y, z, yaw, scale (5 floats each, taken before the jolt) go into `out`. Returns the count.
     */
    zap?(center: THREE.Vector3, radius: number, max: number, out: Float32Array | null): number;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** C03: a person was launched as a ragdoll (Y13 counts "people launched"). */
    ragdollLaunched: { position: THREE.Vector3; speed: number; source: RagdollSource };
    /** C03: a body slammed into something (ground, wall, car). material: what it hit. */
    ragdollImpact: { position: THREE.Vector3; speed: number; material: string };
    /** C03: a body came to rest. */
    ragdollSettled: { position: THREE.Vector3 };
    /** C03: a body landed in style (upright on a seat / roof: "Stuck the landing!"). */
    ragdollStyle: { position: THREE.Vector3; kind: 'upright' | 'roof' | 'seat' };
    /** C03: airborne > 0.8 s above 12 m/s (audio: a scream, nearest first). */
    ragdollScream: { position: THREE.Vector3; speed: number };
  }
}
