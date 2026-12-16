import type * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { ColliderTag } from '../../core/Physics';
import type { GameContext, GameSystem } from '../../game/contracts';

/**
 * X01 · WEAPON SYSTEM: the shared contract. Every terminal imports these names (hosts, target sources, weapon defs).
 * Frozen once landed: add OPTIONAL members only. The system itself is `ctx.weapons` (src/features/weapons/Weapons.ts).
 */

export type HostKind = 'car' | 'truck' | 'plane' | 'jet' | 'heli' | 'ship' | 'foot' | 'hero' | 'turret' | 'ai';
export type ProjectileKind = 'hitscan' | 'ballistic' | 'rocket' | 'homing' | 'thrown' | 'dropped' | 'beam';
/** X01's six kinds (D01's DamageKind is a superset: crush, lava, flood, shake). */
export type DamageKind = 'explosion' | 'impact' | 'bullet' | 'beam' | 'fire' | 'electric';
export type WeaponCategory = 'gun' | 'launcher' | 'explosive' | 'air' | 'doomsday' | 'weird' | 'tool';
export type AimMode = 'camera' | 'boresight' | 'hybrid';
export type HitFx = 'sparks' | 'small' | 'medium' | 'big' | 'huge' | 'none';

export interface WeaponDef {
  id: string;
  name: string;
  /** Emoji / short glyph for the chip and the wheel. */
  icon: string;
  hosts: HostKind[];
  category: WeaponCategory;
  fire: {
    mode: 'auto' | 'semi' | 'burst' | 'salvo' | 'charge';
    /** Shots per second (auto / burst gap / semi cap). */
    rate: number;
    burst?: number;
    /** Salvo: projectiles spread over this many seconds. */
    salvoS?: number;
    /** Cone half-angle (rad) of the shot jitter. */
    spreadRad: number;
    /** Projectiles per shot (shotgun / salvo count). */
    perShot?: number;
  };
  /** 'cam' (P03 bombs): ALT held = the BOMB CAM rides the last bomb (the jet feature drives it). */
  alt: 'zoom' | 'lock' | 'charge' | 'detonate' | 'none' | 'cam';
  mag: number;
  reloadS: number;
  heatMax?: number;
  coolPerS?: number;
  projectile: {
    kind: ProjectileKind;
    /** m/s (hitscan: the visual tracer speed). */
    speed: number;
    boostS?: number;
    /** × world gravity (ballistic / thrown / dropped; rockets 0). */
    gravity?: number;
    /** Linear drag (1/s). */
    drag?: number;
    /** s before it self-destructs (hitscan: max tracer flight). */
    life: number;
    model?: 'bullet' | 'rocket' | 'missile' | 'bomb' | 'grenade' | 'charge' | string;
    /** One visible tracer every n rounds (0 = none). */
    tracerEvery?: number;
    trail?: 'smoke' | 'ribbon' | 'none';
    fuseS?: number;
    sticky?: boolean;
    /** Restitution 0..1 for bouncing projectiles. */
    bounce?: number;
    /** heat: a heat-seeker (P03): what leaves its cone is lost, it re-acquires the hottest thing (heat × cos angle). */
    seek?: { cone: number; range: number; turnRate: number; terminal: number; fuse?: number; heat?: boolean };
    /** Hitscan range (m), default 1500. */
    range?: number;
    /** Ballistic / thrown / dropped: a hot streak this long (m) behind it, tinted `color` (X05 artillery shells).
     * With tracerEvery (P03 jet cannons: ballistic rounds) only every n-th round draws it. */
    streak?: number;
  };
  hit: {
    kind: DamageKind;
    radius: number;
    /** Push strength (N·s scale: bullet 600, rocket 9000). Radial pushes use impulse / CONFIG weapons.impulsePerDv as Δv. */
    impulse: number;
    fx: HitFx;
    /** Damage points per hit for D01 (default: derived from the impulse). */
    dp?: number;
    /** P03: a missile warhead on a sky plane also breaks the joints around the hit (MissileSystem.strike). */
    warhead?: 'small' | 'medium' | 'big';
    /** P03 (cluster bomblets): blasts within this many m and 0.1 s of a shown one merge into it (damage only, no
     * second fireball); at most 8 shown per 0.25 s (4 on low). */
    merge?: number;
  };
  lock?: { range: number; cone: number; time: number; kinds: TargetKind[] };
  aim?: AimMode;
  /** Tracer / glow colour (0xRRGGBB). */
  color?: number;
  /** Fire sound flavour for the weapon synth. */
  sound?: 'mg' | 'minigun' | 'cannon' | 'rocket' | 'launcher' | 'thump' | 'beam' | 'none';
  /** One-line description (wheel / Codex). */
  blurb?: string;
  /** Escape hatch for special weapons (X06/X07/X08): called instead of the generic projectile. */
  custom?: (w: WeaponFireContext) => void;
}

export interface WeaponMount {
  name: string;
  local: THREE.Vector3;
  /** Local forward. */
  dir: THREE.Vector3;
  /** P03: the store hanging here (a weapon id: 'aam', 'rocketPod', 'bomb'…): that weapon fires from these mounts first. */
  store?: string;
}

export interface WeaponHost {
  id: string;
  kind: HostKind;
  team: string;
  /** Interpolated visual root (mount positions are local to it). */
  object: THREE.Object3D;
  mounts: WeaponMount[];
  aim: AimMode;
  velocity(out: THREE.Vector3): THREE.Vector3;
  /** Own body, excluded from the host's rays (and hit at 30 % by its own blasts). */
  excludeBody?: RAPIER.RigidBody | null;
}

export type TargetKind = 'plane' | 'heli' | 'car' | 'truck' | 'ship' | 'building' | 'structure' | 'person' | 'animal' | 'prop' | 'creature';

export interface WeaponTarget {
  key: string;
  kind: TargetKind;
  label: string;
  /** LOCAL position (live: sources update it in collect()). */
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  radius: number;
  /** 0..1 infrared signature. */
  heat: number;
  /** 0..1 (1 = invisible to seekers). */
  stealth: number;
  alive(): boolean;
  /** Sky-traffic plane id (ctx.missiles.sky). */
  skyId?: number;
  /** Live update of pos / vel: homing projectiles call it every step (moving sources set it; collect() alone runs
   * only when someone gathers targets). */
  refresh?(): void;
}

export interface TargetSource {
  id: string;
  collect(center: THREE.Vector3, radius: number, out: WeaponTarget[]): void;
}

export interface LockState {
  target: WeaponTarget | null;
  progress: number;
  locked: boolean;
  tone: 'none' | 'seek' | 'lock';
}

export interface SlotState {
  def: WeaponDef;
  ammo: number;
  reloadT: number;
  heat: number;
  cooldownT: number;
}

export interface Loadout {
  host: HostKind;
  slots: SlotState[];
  current: number;
}

/** A projectile to launch (fireFrom / custom weapons / airstrikes). Vectors are copied. */
export interface ProjectileSpawn {
  /** Weapon id or def (its projectile + hit blocks are used). */
  weapon: string | WeaponDef;
  position: THREE.Vector3;
  /** Direction (normalised by the pool). */
  dir: THREE.Vector3;
  /** Extra velocity on top of dir × speed (the host's velocity). */
  inherit?: THREE.Vector3;
  /** Overrides the def's speed. */
  speed?: number;
  /** Homing target. */
  target?: WeaponTarget | null;
  /** Charge power 0..1 (scales blast radius / impulse). */
  power?: number;
  /** Ray exclusion during the first 0.25 s (the launcher's own body). */
  exclude?: RAPIER.RigidBody | null;
  /** Who fired (damage source / self-hit rule). */
  host?: WeaponHost | null;
}

export interface HitResult {
  point: THREE.Vector3;
  normal: THREE.Vector3;
  distance: number;
  /** Collider handle (-1 = analytic ground / water). */
  collider: number;
  tag: ColliderTag | null;
  body: RAPIER.RigidBody | null;
}

export interface WeaponFireContext {
  ctx: GameContext;
  weapons: IWeapons;
  def: WeaponDef;
  host: WeaponHost;
  slot: SlotState;
  /** World muzzle position and shot direction (normalised). */
  muzzle: THREE.Vector3;
  dir: THREE.Vector3;
  /** Aim point (where the crosshair is). */
  aim: THREE.Vector3;
  target: WeaponTarget | null;
  /** 0..1 charge / everything-at-once scaling (1 = full). */
  power: number;
}

export interface DamageRequest {
  position: THREE.Vector3;
  radius: number;
  impulse: number;
  kind: DamageKind;
  source: string;
  collider?: number;
  dir?: THREE.Vector3;
  normal?: THREE.Vector3;
}

export interface IWeapons extends GameSystem {
  readonly host: WeaponHost | null;
  readonly loadout: Loadout | null;
  readonly current: WeaponDef | null;
  readonly lock: LockState;
  registerWeapon(def: WeaponDef): void;
  registerHostProvider(mode: string, p: () => WeaponHost | null): void;
  registerTargetSource(src: TargetSource): void;
  targets(center: THREE.Vector3, radius: number, out: WeaponTarget[]): WeaponTarget[];
  setLoadout(host: HostKind, ids: string[]): void;
  select(id: string | 'next' | 'prev'): boolean;
  /** UI / agent hold state. */
  trigger(fire: boolean, alt?: boolean): void;
  /** Agent / autopilot aim override (null = back to the player's aim). */
  aimAt(t: WeaponTarget | THREE.Vector3 | null): void;
  /** Force a full lock (P02 handover, puppet). */
  lockTarget(t: WeaponTarget | null): void;
  /** AI, airstrikes: fire a weapon from any host (ignores loadouts and cooldowns). */
  fireFrom(host: WeaponHost, id: string, o?: { target?: WeaponTarget; dir?: THREE.Vector3; at?: THREE.Vector3 }): void;
  spawnProjectile(o: ProjectileSpawn): number;
  hitscan(origin: THREE.Vector3, dir: THREE.Vector3, range: number, exclude?: RAPIER.RigidBody | null): HitResult | null;
  damage(hit: DamageRequest): void;
  /** Remove every live projectile and sticky charge (Reset / Become); loadouts stay. */
  clear(): void;
  // -- optional extras (X01) --
  /** Every registered weapon def, in registration order. */
  readonly defs?: readonly WeaponDef[];
  /** Live projectiles. */
  readonly live?: number;
  /** P03: pool index of the projectile spawned last (-1 none) and its sequence number (pool slots are reused). */
  readonly lastSpawned?: number;
  readonly lastSeq?: number;
}

// ── ctx.weapons (Z00 rule: optional member by module augmentation, consumers call ctx.weapons?.…) ──
declare module '../../game/contracts' {
  interface GameContext {
    weapons?: IWeapons;
  }
}

// ── events (module augmentation) ──
declare module '../../core/events' {
  interface GameEvents {
    /** A weapon fired one shot (per mount). host = the host kind. Vectors are reused: clone to keep. */
    weaponFired: { weapon: string; host: HostKind; position: THREE.Vector3; dir: THREE.Vector3; mount?: string; team?: string };
    /** A projectile / round hit something (or a ricochet, X03). targetKind = what it hit, null = ground / air. */
    weaponHit: { weapon: string; position: THREE.Vector3; kind: DamageKind | 'ricochet'; targetKind: TargetKind | 'ground' | 'water' | null };
    /** Lock-on tone state (F11 / audio play it). */
    lockTone: { state: 'none' | 'seek' | 'lock' };
    /** The current weapon changed. */
    weaponSwitched: { id: string };
  }
}
