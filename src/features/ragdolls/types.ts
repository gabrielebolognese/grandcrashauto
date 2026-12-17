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
  /**
   * ASK-T2-mxrcnaro (pocket planets): the lie clip's +Z (the `yaw` direction) as a unit LOCAL vector on the sphere's
   * tangent plane, and the radial up it lies on. Set only on a planet (yaw is then that direction's world yaw).
   */
  fwd?: { x: number; y: number; z: number };
  up?: { x: number; y: number; z: number };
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

/** X04: a named point of a body (`pointOf`). pelvis = the hip midpoint (as pelvisOf), centroid = the torso centroid. */
export type RagdollPart =
  | 'pelvis'
  | 'chest'
  | 'head'
  | 'centroid'
  | 'handL'
  | 'handR'
  | 'elbowL'
  | 'elbowR'
  | 'kneeL'
  | 'kneeR'
  | 'footL'
  | 'footR';

/** X04: `rayHit` / `nearest` result (REUSED by the caller: pass your own object). */
export interface RagdollRayHit {
  id: number;
  /** LOCAL point on the body surface, normal out of the body. */
  readonly point: THREE.Vector3;
  readonly normal: THREE.Vector3;
  /** Along the ray (rayHit) / to the surface, negative = inside (nearest). */
  distance: number;
  /** Who the body belongs to (null = scenery). Read-only. */
  owner: RagdollOwner | null;
}

/**
 * X04 / C03: a person hit by a ray (`npcs.personRay`). `ref` is a PERSON handle that survives every state change:
 * walking → flying as a ragdoll → lying → getting up (and a body left behind when the NPC despawns). > 0 = an NPC,
 * < 0 = a C03 body without an NPC (−id). Use it with `npcs.personFrame` / `personAlarm` (or PersonGlue).
 */
export interface PersonHit {
  ref: number;
  readonly point: THREE.Vector3;
  readonly normal: THREE.Vector3;
  distance: number;
  /** C03 body id when the person is a ragdoll right now, else -1. */
  ragdoll: number;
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
  /** Bodies held in ice now (X06 freeze). */
  iced: number;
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
  /**
   * H07 gravity well: bodies within radius of c drift into an orbit round it: swirl m/s about the vertical axis through
   * c, pulled toward the shell (m from c), at most dv m/s of change per call. Returns how many.
   */
  swirl?(c: Vec3Like, radius: number, shell: number, swirl: number, dv: number): number;
  // T4 hook (F07): tornado vortex. Bodies within radius (horizontal) of (cx, cz) ask `field(x, y, z, vx, vy, vz, out)`
  // (centroid + velocity, LOCAL) for a velocity change written to out (m/s); false = leave that body. Returns how many.
  vortex?(cx: number, cz: number, radius: number, field: (x: number, y: number, z: number, vx: number, vy: number, vz: number, out: THREE.Vector3) => boolean): number;
  /** H02 Nova Beam: bodies within r of the LOCAL segment s + d·t (d unit, t ∈ [0, len]) fly along d at `speed` m/s. */
  alongSegment?(s: Vec3Like, d: Vec3Like, len: number, r: number, speed: number): number;
  /**
   * X06 freeze bomb: every body within radius of center (flying, tumbling or lying) turns to ice and HOLDS its pose
   * (mid-air too) for `seconds` of game time, then resumes from rest (falls, crumples, gets up). A push of at least
   * `iceShatter` m/s (a blast, a ragdoll blast, a car at any speed) shatters the ice: shards + glass sound, then the
   * push. Returns how many.
   */
  freezeWithin?(center: Vec3Like, radius: number, seconds: number): number;
  /** Ice one body (id from launch / ragdolls.from) for `seconds` (see freezeWithin). False when the id is gone. */
  iceBody?(id: number, seconds: number): boolean;
  /** End the ice early within radius of center: shatter = shards + a small pop outward, else a quiet thaw. Returns how many. */
  thawWithin?(center: Vec3Like, radius: number, shatter?: boolean): number;
  /** T2 hook (T2-N13-b): packed sRGB tint for petrify statues (ice held >= 1e5 s, from freezeWithin / iceBody), -1 = ice. */
  petrifyTint?: number;
  /** Remove a body now (no return to its owner). */
  release(id: number): void;
  /** The owner gives the body up: it stays as scenery and never comes back (onReturn / onLost dropped). */
  disown(id: number): void;
  /** Every body back to its owner (standing, at its pelvis) and gone: R / carReset. */
  clear(): void;
  /** Pelvis position of a body (LOCAL); null when the id is gone. */
  pelvisOf(id: number, out: THREE.Vector3): THREE.Vector3 | null;
  /**
   * X04 (read-only): a named point of a body → out (LOCAL). alpha = the render interpolation of a flying body (1 = the
   * last fixed step, what the solver has now). False when the id is gone.
   */
  pointOf(id: number, part: RagdollPart, out: THREE.Vector3, alpha?: number): boolean;
  /**
   * X04 (read-only): the torso frame of a body → out (LOCAL, rotation + translation, no scale): columns = the person's
   * left, up (toward the head) and forward (out of the chest); origin = the pelvis pivot. Glue things with an offset in
   * this frame and they tumble with the body. False when the id is gone.
   */
  frameOf(id: number, out: THREE.Matrix4, alpha?: number): boolean;
  /** X04: the first body the LOCAL segment s + d·t (d unit, t ∈ [0, len]) touches (limb capsules + pad m): its id, else -1. */
  rayHit(s: Vec3Like, d: Vec3Like, len: number, pad: number, out: RagdollRayHit): number;
  /** X04: the body whose surface is nearest to p, within tol m (inside counts): its id, else -1. */
  nearest(x: number, y: number, z: number, tol: number, out: RagdollRayHit): number;
  /** X04 mines: is a body moving faster than minSpeed m/s within r m (horizontal, ±2.5 m in height) of the point? */
  movingNear(x: number, y: number, z: number, r: number, minSpeed: number): boolean;
  /** T7 hook (X07 gravity gun): steer the pelvis toward the LOCAL point (velocity = offset × rate, ≤ maxV m/s; limbs
   * dangle), waking a lying body. Call every fixed step while held. False when the id is gone. */
  pin?(id: number, tx: number, ty: number, tz: number, rate: number, maxV?: number): boolean;
  /** T7 hook (X07): add this velocity (m/s, LOCAL) to an active body with a random tumble (the throw). */
  fling?(id: number, vx: number, vy: number, vz: number, spin?: number): boolean;
  // T2 hook (T2-N07-b): wormhole gates. visit(prev pelvis, pelvis, out) per body (LOCAL); true = carried: particles ×
  // out.m (rigid), + out.dv m/s (lying bodies wake). Returns how many.
  portalPass?(visit: (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, out: { m: THREE.Matrix4; dv: THREE.Vector3 }) => boolean, out: { m: THREE.Matrix4; dv: THREE.Vector3 }): number;
  /** Is this body still simulated / lying around? */
  /** X08 (T7 hook): resize a simulated body (uniform scale, 1 = normal); false = not simulated now (frozen / gone). */
  rescale?(id: number, scale: number): boolean;
  alive(id: number): boolean;
  // T2 hook (T2-N12): shrapnel cam candidates. Writes [id, pelvis x y z, velocity x y z] (LOCAL, m/s) per simulated
  // (flying / tumbling) body into out, at most max bodies. Returns how many.
  flying?(out: Float64Array, max: number): number;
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
    /** H07 gravity well: up to `max` standing people within radius are torn off their feet toward the point (in / up m/s). */
    ragdollPull?(center: THREE.Vector3, radius: number, inSpeed: number, upSpeed: number, max: number): number;
    /** C03 domino: a fast body at (x, y, z) bowls over standing people within r with velocity (vx, vy, vz). */
    ragdollHit?(x: number, y: number, z: number, r: number, vx: number, vy: number, vz: number): number;
    /** H02 Nova Beam: standing people within r of the LOCAL segment s → e fly along it at `speed` m/s, sooty. */
    ragdollBeam?(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number, r: number, speed: number, max?: number): number;
    /** H08 super-speed wake: standing people within r of the horizontal segment s → e (y = feet band) spin off sideways away from the line. */
    ragdollWake?(sx: number, sz: number, ex: number, ez: number, y: number, r: number, side: number, up: number, along: number, max?: number): number;
    /** H01: nearest standing person within r inside a horizontal cone (cosMin <= -1 = any); feet → out; distance or -1. */
    nearestPerson?(x: number, y: number, z: number, r: number, dirX: number, dirZ: number, cosMin: number, out: THREE.Vector3): number;
    /**
     * C03 / F05 lightning: up to `max` people within radius jolt upward (6–10 m/s) as sooty ragdolls; their pelvis
     * x, y, z, yaw, scale (5 floats each, taken before the jolt) go into `out`. Returns the count.
     */
    zap?(center: THREE.Vector3, radius: number, max: number, out: Float32Array | null): number;
    /**
     * X04: the first PERSON the LOCAL segment o + d·t (d unit, t ∈ [0, len]) touches: standing / walking / sitting /
     * knocked NPCs (their posed body: limb capsules) and C03 bodies (flying or lying), within pad m (default 0.05).
     * The result is REUSED (copy it); null = nobody.
     */
    personRay?(o: Vec3Like, d: Vec3Like, len: number, pad?: number): PersonHit | null;
    /** X04: the person whose body surface is within tol m of the LOCAL point (nearest wins): their ref, 0 = nobody. */
    personAt?(x: number, y: number, z: number, tol: number): number;
    /**
     * X04: where a person is NOW → out (LOCAL torso frame, origin = pelvis pivot, no scale; same layout as
     * ragdolls.frameOf): walking, sitting, knocked, flying as a ragdoll, lying, getting up. alpha = render
     * interpolation of a flying body. False = the person is gone.
     */
    personFrame?(ref: number, out: THREE.Matrix4, alpha?: number): boolean;
    /** X04 mines: is someone moving within r m of the point (a walker faster than minSpeed m/s, a tumbling / flying body)? */
    personWithin?(x: number, y: number, z: number, r: number, minSpeed?: number): boolean;
    /** X04: something deadly is stuck on that person: they run off screaming and the people around them scatter. */
    personAlarm?(ref: number): void;
    /**
     * X06 freeze bomb (C03): up to `max` standing / walking people within radius (nearest first, as a frost wave d/90 s)
     * become ICE STATUES: C03 bodies in their exact pose held for `seconds` (from the call), then they crumple and get
     * up; a blast or a car shatters them. Only near the camera (C03 lodDist). Returns how many were queued.
     */
    freezePeople?(center: THREE.Vector3, radius: number, seconds: number, max?: number): number;
    /** X04 / films: up to `max` standing people nearest to (x, z) LOCAL within r → their refs (nearest first). Count. */
    peopleNear?(x: number, z: number, r: number, max: number, out: Float64Array): number;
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
    /**
     * C03 → X04: an NPC just became the C03 body `id`. collider = the Rapier knockdown capsule it was tumbling on
     * (-1 = none; that capsule is parked under the world right after), npc = pool index, person = its person ref
     * (npcs.personFrame keeps following it through the flight, lying and getting up). position REUSED (pelvis).
     */
    'ragdolls.from': { id: number; collider: number; npc: number; person: number; position: THREE.Vector3 };
  }
}
