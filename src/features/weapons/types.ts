import type * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { ColliderTag } from '../../core/Physics';
import type { GameContext, GameSystem } from '../../game/contracts';

/**
 * X01 · WEAPON SYSTEM: the shared contract. Every terminal imports these names (hosts, target sources, weapon defs).
 * Frozen once landed: add OPTIONAL members only. The system itself is `ctx.weapons` (src/features/weapons/Weapons.ts).
 */

export type HostKind = 'car' | 'truck' | 'plane' | 'jet' | 'heli' | 'ship' | 'foot' | 'hero' | 'turret' | 'ai' | 'gyre' | 'sub' | 'wig';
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
    /** X04 throwables ('semi'): FIRE throws on RELEASE (or once held this many s) with power 0.6..1 by the hold time
     * (the FIRE ring shows it; agent taps throw at full power). */
    throwHold?: number;
  };
  /** 'cam' (P03 bombs): ALT held = the BOMB CAM rides the last bomb (the jet feature drives it). 'mark' (X02 bunker
   * buster): ALT held = designate a point (the weapon's feature draws and keeps the mark). */
  alt: 'zoom' | 'lock' | 'charge' | 'detonate' | 'none' | 'cam' | 'mark' | 'spin' | 'beam';
  mag: number;
  reloadS: number;
  /** X02 tube racks: the magazine refills ONE round every reloadS (each tube on its own) instead of all at once;
   * the rounds left can still be fired while a tube reloads. */
  reloadEach?: boolean;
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
    /** X02: rockets / homing: called every fixed step before the default guidance (scripted profiles: the bunker
     * buster's climb-tip-dive, the rear-launch loop). See FlightStep. */
    flight?: (f: FlightStep) => void;
    /** Rockets / homing: flame size and nozzle offset (m behind the centre; default missile 1.15, rocket 0.8). */
    flame?: number;
    /** X02 salvo: after dark the flame burns in these colours (round n: colours[n % len]): fireworks fired flat. */
    nightFlares?: number[];
    /** X04: a `sticky` projectile touched something: return true = handled (X04's charge registry takes it over and
     * the projectile goes), false = X01 glues it itself. */
    onStick?: (s: StickInfo) => boolean;
    /** X05: survives `clear()` (Reset / Become): airstrike munitions already in the air keep coming. */
    persist?: boolean;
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
    /** X02 salvo: the merge window (s) for `merge` (default 0.1). */
    mergeS?: number;
    /** X02 bunker buster: on a building / structure contact the blast goes off this many m further along the flight
     * path (through the roof, two floors down). */
    penetrate?: number;
    /** X02 salvo: extra upward Δv for the dynamic bodies in the blast (× the radial Δv there): cars flip over. */
    upBias?: number;
  };
  lock?: LockSpec;
  /** X03 guns: how GunCore fires and draws this gun (calibre, casings, model, spin-up…). Hitscan guns with it go
   * through GunCore (seeded spread, delayed hits, ricochets, decals); every `bullet` impact uses its impact fx. */
  gun?: GunSpec;
  aim?: AimMode;
  /** Tracer / glow colour (0xRRGGBB). */
  color?: number;
  /** Fire sound flavour for the weapon synth. */
  sound?: 'mg' | 'minigun' | 'cannon' | 'rocket' | 'launcher' | 'thump' | 'beam' | 'none';
  /** One-line description (wheel / Codex). */
  blurb?: string;
  /** Escape hatch for special weapons (X06/X07/X08): called instead of the generic projectile. */
  custom?: (w: WeaponFireContext) => void;
  /** X04: an ALT press on an alt 'detonate' weapon calls this instead of X01's own sticky detonation. */
  onAlt?: () => void;
  /** X05 designator: while this weapon is out, [ ] (weapon.next / prev), the phone WEAPON chip tap, the desktop chip
   * click and the pad WHEEL tap call this instead of switching weapons (true = handled). The mouse wheel and the
   * weapon wheel (hold Z / WHEEL / long-press) still switch weapons. */
  onCycle?: (dir: 1 | -1, src?: 'key' | 'pad' | 'touch') => boolean;
  /** X07 gravity gun: the mouse wheel while this weapon is out (dir +1 = wheel down / toward you). true = handled (no
   * weapon switch). */
  onWheel?: (dir: 1 | -1) => boolean;
  /** X04: a live counter shown instead of the magazine on the chip / the phone WEAPON button ('7/10' charges out).
   * Return the SAME string while nothing changed (it is read every frame). */
  counter?: () => string | null;
  /** X07: the FIRE ring (phone) / chip bar 0..1 of this weapon's own charge, -1 = none (read every frame). */
  progress?: () => number;
  /** X08: the ALT meaning shown on the phone ALT button and the desktop chip ('GROW' / 'SHRINK' on the size ray), null =
   * the alt kind's default. Return the SAME string while nothing changed (read every frame). */
  altText?: () => string | null;
}

/** X03 · a gun's look and feel (GunCore, src/features/guns). */
export interface GunSpec {
  /** Calibre (mm): muzzle flash, bullet hole and casing sizes. */
  calibre: number;
  /** After dark a tracer every n rounds instead of projectile.tracerEvery (minigun: 1 = a solid river). */
  nightTracerEvery?: number;
  /** Brass ejected to the host's right / left / down, or none (jets throw theirs overboard: none). */
  casings?: 'right' | 'left' | 'down' | 'none';
  /** Soft auto-aim (deg): shots bend up to this toward the lock / the target nearest the aim ray. */
  autoAimDeg?: number;
  /** Walking speed × this while firing on foot (minigun 0.6). */
  moveK?: number;
  /** Barrel spin-up (s, minigun): FIRE or ALT spins it up; shots start at 35 % and reach full rate at 100 %. */
  spinUpS?: number;
  /** Spin-down time (s) once both are released. */
  spinDownS?: number;
  /** Visible model on hosts that have one: 'hood' (car hood pair), 'minigun' / 'rifle' (held on foot). */
  model?: 'hood' | 'minigun' | 'rifle' | 'none';
  /** ALT on a hood gun: zoom FOV × this (1.6× look-ahead = 0.625). */
  zoomFov?: number;
}

/** X04: a sticky projectile touched something (a REUSED object: copy what you keep). Positions LOCAL. */
export interface StickInfo {
  def: WeaponDef;
  host: WeaponHost | null;
  /** Contact point, surface normal (out of the surface), travel direction (unit), the projectile's velocity. */
  readonly point: THREE.Vector3;
  readonly normal: THREE.Vector3;
  readonly dir: THREE.Vector3;
  readonly velocity: THREE.Vector3;
  /** What it touched (null / -1 = the analytic ground or water). */
  body: RAPIER.RigidBody | null;
  collider: number;
  /** Seconds since launch. */
  t: number;
}

/** Lock-on parameters of a `lock` weapon. */
export interface LockSpec {
  range: number;
  /** Half-angle (rad) around the aim ray. */
  cone: number;
  time: number;
  kinds: TargetKind[];
  /** X02: per-kind lock range (m): air targets / ships farther than ground ones. */
  rangeByKind?: Partial<Record<TargetKind, number>>;
  /** X02: HUD look 'red' = red box while seeking, solid red when locked (default amber → green). */
  style?: 'red';
  /** X02: line of sight blocked this long (s) drops a lock in progress (never a fired missile). */
  losDropS?: number;
  /** X02: phone: a dim box sits on the best candidate; tapping it locks that target at once. */
  tapToLock?: boolean;
}

/**
 * X02: one fixed step of a rocket / homing projectile's `projectile.flight` hook (a REUSED object: copy what you keep).
 * In: pos, dir, speed (the def's boost ramp), inherit (launch velocity), target. Out: dir / speed / inherit / target,
 * `guide` = false when the hook steered itself (else the homing guidance runs as usual), `detonate` = go off now.
 */
export interface FlightStep {
  /** Pool index + its sequence number (slots are reused). */
  i: number;
  seq: number;
  /** Seconds since launch, and this fixed step. */
  t: number;
  dt: number;
  /** LOCAL position (read only). */
  readonly pos: THREE.Vector3;
  /** Nose direction (unit; write it when guide = false). */
  readonly dir: THREE.Vector3;
  /** Own speed along dir (m/s). */
  speed: number;
  /** Inherited launch velocity (m/s). */
  readonly inherit: THREE.Vector3;
  target: WeaponTarget | null;
  host: WeaponHost | null;
  guide: boolean;
  detonate: boolean;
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
  /** X03 spin-up guns: barrel spin 0..1. */
  spin?: number;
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
  /** X03: damage points for D01 instead of the def's hit.dp (ricochets: half). */
  dp?: number;
}

/**
 * X03 · GunCore's hook into X01 (`Weapons.guns`, set by the guns feature). X01 keeps the trigger, magazines, heat and
 * mounts; GunCore fires hitscan guns, owns every bullet impact's look and draws its rounds into X01's tracer mesh.
 */
export interface GunHook {
  /** Fire one round of a hitscan gun from mount `m` (its world muzzle `muzzle`), aimed along `dir` (unit, unjittered). */
  shoot(def: WeaponDef, host: WeaponHost, m: WeaponMount, muzzle: THREE.Vector3, dir: THREE.Vector3, power: number, target: WeaponTarget | null): void;
  /** Muzzle flash + smoke + casings of one shot from mount m (ballistic guns: P03 cannons). */
  muzzle(def: WeaponDef, host: WeaponHost, m: WeaponMount, muzzle: THREE.Vector3, dir: THREE.Vector3): void;
  /** Seeded spread for guns X01 fires itself (ballistic rounds): jitter `dir` inside the def's cone (in place). */
  jitter(def: WeaponDef, dir: THREE.Vector3): void;
  /** The look of a bullet impact (X01 damage() calls it after D01): fx by material, holes, ricochets, breaches. */
  impactFx(req: DamageRequest, def: WeaponDef | undefined, host: WeaponHost | null | undefined, tagKind: string | null, material: string | null): void;
  /** Draw the in-flight rounds into X01's tracer mesh (between its begin / end). */
  render(t: { streak(hx: number, hy: number, hz: number, dx: number, dy: number, dz: number, len: number, width: number, r: number, g: number, b: number): void; sprite(x: number, y: number, z: number, size: number, r: number, g: number, b: number, rot?: number): void }, now: number, alpha: number, night: number): void;
  /** The host draws its own barrels (X01 skips its glow sprites there). */
  hasModel(host: WeaponHost): boolean;
  /** Pending hits, ricochets (Reset / Become). */
  clear(): void;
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
  /** X04: a throw being held right now: 0..1 of its hold time (-1 = none). */
  readonly throwCharge?: number;
  /** X03: walking speed multiplier while a heavy gun fires on foot (1 = none). */
  readonly moveK?: number;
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
