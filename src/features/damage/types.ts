import type * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameSystem } from '../../game/contracts';

/**
 * D01 · Destruction core: the ONE damage language of the game (FROZEN API: every lane compiles against these names).
 * A rocket, a crash, a jumbo, a nuke, a punch, a lava bomb, a tsunami front: they all end in `ctx.damage.apply(...)`.
 * Everything that can break registers once (`register`) and receives hits with a falloff, its material's resistance
 * and an HP budget; dying things may explode in turn (chains run by themselves). Coordinates are LOCAL (scene) unless
 * stated otherwise. Consumers call `ctx.damage?.apply(...)` (the member is optional on GameContext).
 */

export type DamageKind = 'explosion' | 'impact' | 'bullet' | 'beam' | 'fire' | 'electric' // X01's six
  | 'crush' | 'lava' | 'flood' | 'shake'; // E01 lava/pyroclastic, E04 tsunami, E05/F13 slides & quakes, S01/E09 falling mass
export type DamageMaterial = 'concrete' | 'brick' | 'stone' | 'glass' | 'wood' | 'metal' | 'foliage' | 'crystal'
  | 'ice' | 'flesh' | 'soft' | 'bone' | 'candy' | 'neon';
export type DestructibleKind = 'building' | 'structure' | 'wonder' | 'tree' | 'prop' | 'vehicle' | 'trailer' | 'train'
  | 'ship' | 'plane' | 'glass' | 'pipe' | 'creature' | 'misc';

export interface DamageInput {
  position: THREE.Vector3; radius: number; impulse: number; kind: DamageKind; // LOCAL coords
  /** 'weapons.rocket' | 'vehicle' | 'plane.impact' | 'chaos.meteor' | 'demolition.charge' … */
  source?: string;
  /** A destructible whose spec.owner === sourceRef is not hit by its own blast. */
  sourceRef?: unknown;
  /** Optional filter: true = this target is neither hit nor pushed (D03: a bridge's other chunk structures, the cars
   *  riding its deck). Keep it allocation-free and free of shared mutable state (deferred applies keep it). */
  skip?: (h: DestructibleHandle) => boolean;
  /** Explicit damage points (else impulse × kindScale[kind]). innerRadius = annulus (shock fronts). Beams: capsule
   *  from position along dir, `length` m long, `radius` thick. */
  damage?: number; innerRadius?: number; dir?: THREE.Vector3; normal?: THREE.Vector3; length?: number;
  /** Collider handle hit directly (X01 hitscan). */
  collider?: number;
  /** Directed damage (D07 charges, H03 combos). */
  target?: DestructibleHandle; part?: number;
  velocity?: THREE.Vector3; falloff?: 'linear' | 'smooth' | 'none'; push?: boolean;
  /** Also emit the old `explosion` event (props, NPCs, audio, towers react). Default false. */
  legacyEvent?: boolean;
  /** Steady ticks (D04 hot crater floors, fires): never enters the dedupe ring, so a legacy explosion event right
   *  there (a car blowing up in the bowl) is not mistaken for this apply's echo and skipped. */
  noDedupe?: boolean;
}

/** One target's share of an apply(). REUSED: copy what you keep. */
export interface DamageHit {
  readonly input: Readonly<DamageInput>; readonly seq: number; readonly amount: number;
  readonly falloff: number; readonly point: THREE.Vector3; readonly dir: THREE.Vector3; readonly part: number;
}

export interface DestructiblePart { offset: THREE.Vector3; half: THREE.Vector3; hp: number; material?: DamageMaterial }

export interface DestructibleSpec {
  /** `center`: LOCAL, copied at register. Floating-origin shifts refresh it lazily (Z02-b, O(near)): it is current
   *  whenever D01 hands the handle out (query / raycast / byCollider / every callback), after setPose, and within
   *  CONFIG.features.damage.shiftSyncRadius (768 m) of the focus. Holding a FAR handle across shifts? Re-query it. */
  kind: DestructibleKind; material: DamageMaterial; center: THREE.Vector3; // LOCAL, copied
  radius?: number; half?: THREE.Vector3; yaw?: number; // sphere or oriented box
  /** Infinity = never dies, still notified. */
  hp: number;
  /** Ship hull sections, train cars, wonder sections, building floors (D07). Offsets in the spec's yawed frame. */
  parts?: DestructiblePart[];
  resist?: Partial<Record<DamageKind, number>>; minAmount?: number; colliders?: number[];
  explodes?: { radius: number; impulse: number; delay?: [number, number]; ignite?: number };
  pushBody?: RAPIER.RigidBody; owner?: unknown; height?: number;
  /** Not listed as an X01 weapon target by D01 (another target source already lists it: X01's city buildings). */
  noTarget?: boolean;
  onHit(h: DestructibleHandle, hit: DamageHit): void;
  onPartDestroyed?(h: DestructibleHandle, part: number, hit: DamageHit): void;
  onDestroyed?(h: DestructibleHandle, hit: DamageHit | null): void;
  onRestore?(h: DestructibleHandle): void;
}

export interface DestructibleHandle {
  readonly id: number; readonly spec: DestructibleSpec; hp: number;
  readonly partHp: Float32Array | null; readonly dead: boolean;
  /** Movers: ≤ 1×/frame, re-buckets only on cell change. LOCAL centre. */
  setPose(center: THREE.Vector3, yaw?: number): void;
  setBounds(r: number | THREE.Vector3): void; bindCollider(handle: number): void;
  /** `silent` (G03 wreck twins, pre-burnt fleet wrecks): dead at once with no onDestroyed, no `damage.destroyed`, no
   *  secondary blast, not counted; still pushed by blasts, restored by restore() / restoreAll() / auto-restore. */
  kill(hit?: DamageHit, o?: { silent?: boolean }): void; restore(): void; unregister(): void;
}

export interface IDamage extends GameSystem {
  /** Returns the destructibles reached (0 when deduped). */
  apply(input: DamageInput): number;
  /** GAME time (slow-mo aware). */
  schedule(input: DamageInput, delayS: number): void;
  /** D08 gas mains, S07 depots, fuses: a blast every `spacing` m along `points`, racing at `speed` m/s. */
  chain(o: { points: THREE.Vector3[]; speed: number; spacing: number; input: Omit<DamageInput, 'position'> }): number;
  register(spec: DestructibleSpec): DestructibleHandle;
  query(center: THREE.Vector3, radius: number, out: DestructibleHandle[], kinds?: readonly DestructibleKind[]): number;
  raycast(origin: THREE.Vector3, dir: THREE.Vector3, max: number): { handle: DestructibleHandle; part: number; dist: number } | null;
  byCollider(handle: number): DestructibleHandle | null;
  readonly debris: IDebrisPool; readonly rubble: IRubble;
  /** Hooks run after every restoreAll (o = its options: a partial restore near a point). */
  onRestore(fn: (o?: { near?: THREE.Vector3; radius?: number }) => void): () => void; restoreAll(o?: { near?: THREE.Vector3; radius?: number }): void;
  readonly stats: { hits: number; reached: number; destroyed: number; registered: number; bodies: number; instances: number; piles: number };
}

export type DebrisShape = 'box' | 'slab' | 'wedge' | 'cylinder';
export type DebrisLook = DamageMaterial | 'facade' | 'dirt' | 'paint' | 'voxel' | 'ash';

export interface FacadeRef {
  style: number; seed: number; floorH: number; baseOff: number; groundH: number; lit: number;
  color: number; accent: number; parent: THREE.Vector3 /* parent box size */; offset: THREE.Vector3 /* piece min corner in parent box */;
}

export interface DebrisSpawn {
  position: THREE.Vector3; quaternion?: THREE.Quaternion; half: THREE.Vector3; shape?: DebrisShape;
  look: DebrisLook; color?: number; velocity?: THREE.Vector3; angular?: THREE.Vector3; mass?: number; life?: number;
  hot?: number; collide?: 'full' | 'world'; settle?: 'rubble' | 'fade'; facade?: FacadeRef;
}

export interface IDebrisPool {
  spawn(s: DebrisSpawn): number;
  burst(center: THREE.Vector3, o: { count: number; size: number; look: DebrisLook; color?: number; velocity?: THREE.Vector3; speed?: number; hot?: number }): number;
  readonly bodies: number; readonly instances: number; clear(): void;
}

export interface IRubble {
  addPile(o: { center: THREE.Vector3; halfX: number; halfZ: number; height: number; yaw?: number; look: DebrisLook; color?: number; smoke?: number }): number;
  removeNear(c: THREE.Vector3, r: number): void; clear(): void; readonly piles: number;
}

// ── events (module augmentation, Z00 rule) ──
declare module '../../core/events' {
  interface GameEvents {
    /** Every apply() (E04 raises waves from water hits, Y13 counts, F11 sounds). */
    'damage.hit': { input: Readonly<DamageInput>; reached: number; surface: 'ground' | 'water' | 'air' };
    /** A destructible died (hp ≤ 0 or kill()). position LOCAL, size = bounding radius (m). */
    'damage.destroyed': { kind: DestructibleKind; material: DamageMaterial; position: THREE.Vector3; size: number; source: string };
    /** restoreAll() / auto-restore rebuilt `count` destructibles. */
    // T1 hook (HEALTH-245): `near` set = a PARTIAL restore (restoreAll({ near, radius }), e.g. S07 `chains reset`):
    // listeners that rebuild the whole world (craters, scatter, giants, neon) must skip it.
    'damage.restored': { count: number; near?: THREE.Vector3 | null; radius?: number };
  }
}

// ── public feature API (ctx.features.damage) ──
declare module '../../game/features' {
  interface FeatureMap {
    damage: IDamage;
  }
}

// ── context (OPTIONAL member, Z00 rule: consumers call ctx.damage?.apply) ──
declare module '../../game/contracts' {
  interface GameContext {
    /** D01 destruction core (src/features/damage). */
    damage?: IDamage;
  }
}
