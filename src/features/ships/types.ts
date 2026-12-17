import type * as THREE from 'three';
import type { BreakJoint } from '../../plane/types';

/**
 * SH01 · Ship fleet: the public types (SH02–SH05 compile against these names).
 * Ship space ("root space"): origin = centre of mass, bow +Z, port (left) +X, Y up (CLAUDE.md car conventions).
 * Design space (builders): keel baseline y = 0, waterline y = T, stern −L/2 … stem +L/2; root = design − com.
 */

export type ShipTypeId = 'speedboat' | 'jetski' | 'trawler' | 'yacht' | 'ferry' | 'container' | 'tanker' | 'liner' | 'carrier' | 'megaliner' | 'supercarrier' | 'driftcity' | 'dreadnought' | 'cruiser' | 'fpso';

/** Lineup order: small → big (speedboat to carrier). */
export const SHIP_TYPES: readonly ShipTypeId[] = ['jetski', 'speedboat', 'trawler', 'yacht', 'ferry', 'liner', 'container', 'tanker', 'carrier', 'megaliner', 'supercarrier', 'driftcity', 'cruiser', 'dreadnought', 'fpso'];
/** T7-N01 · warships (places / spawns / squadrons, never in traffic lanes). */
export const WAR_TYPES: readonly ShipTypeId[] = ['dreadnought', 'cruiser'];
export const isWarship = (t: ShipTypeId): boolean => t === 'dreadnought' || t === 'cruiser';
/** SH04 · mega ships (places, not traffic): never in the lineup / lanes. */
export const MEGA_TYPES: readonly ShipTypeId[] = ['megaliner', 'supercarrier', 'driftcity'];
export const isMega = (t: ShipTypeId): boolean => t === 'megaliner' || t === 'supercarrier' || t === 'driftcity';
/** T7-N08 · moored production ships (oil fields): never in the lineup / lanes. */
export const isMoored = (t: ShipTypeId): boolean => t === 'fpso';

export type ShipPartKind = 'hull' | 'super' | 'funnel' | 'mast' | 'engine' | 'cargo' | 'misc';

/** The spec table (real proportions). */
export interface ShipSpec {
  type: ShipTypeId;
  name: string;
  /** "Container ship" */
  kind: string;
  icon: string;
  /** length overall, beam (hull), draft (m) */
  L: number;
  B: number;
  T: number;
  /** deck beam when it overhangs the hull (carrier flight deck), else = B */
  deckB: number;
  /** keel → highest point (m) minus the draft = height above the water */
  airDraft: number;
  /** tonnes */
  displacement: number;
  /** km/h */
  topSpeed: number;
  /** tactical turning diameter (m) */
  turnDia: number;
  /** map glyph colour */
  color: string;
}

export interface ShipPartInfo {
  name: string;
  kind: ShipPartKind;
  index: number;
  /** Empty group child of the root at the part's centre (SH03 parents broken pieces / fires here). */
  object: THREE.Object3D;
  /** kg */
  mass: number;
  /** root space */
  com: THREE.Vector3;
  boxCenter: THREE.Vector3;
  halfExtents: THREE.Vector3;
  /** root-space z range (hull sections; super parts: their box) */
  z0: number;
  z1: number;
  /** watertight compartments (SH02 flooding) */
  compartments: number;
  fuelKg: number;
  oilKg: number;
  /** contiguous triangle range of this part in every LOD geometry (SH03 builds a piece mesh from it) */
  ranges: [{ start: number; count: number }, { start: number; count: number }, { start: number; count: number }];
}

/** Hull stations (root space): SH02 buoyancy, SH03 breaks. */
export interface HullTable {
  z: Float32Array;
  /** at the waterline */
  halfBreadth: Float32Array;
  keelY: Float32Array;
  deckY: Float32Array;
  /** section fullness (area / (2·halfBreadth·draft)) */
  cb: Float32Array;
  waterlineY: number;
}

export interface ShipProp {
  /** root space */
  position: THREE.Vector3;
  radius: number;
  side: -1 | 0 | 1;
}

export interface DeckRegion {
  name: string;
  /** root-space box */
  center: THREE.Vector3;
  half: THREE.Vector3;
}

export interface ShipVisual {
  readonly type: ShipTypeId;
  readonly spec: ShipSpec;
  readonly root: THREE.Group;
  readonly parts: readonly ShipPartInfo[];
  readonly joints: readonly BreakJoint[];
  readonly hull: HullTable;
  /** root-space y of the design waterline (place root.y = surface − waterlineY) */
  readonly waterlineY: number;
  readonly propellers: readonly ShipProp[];
  readonly rudders: readonly THREE.Vector3[];
  readonly bowThruster: THREE.Vector3 | null;
  /** where a walker / car boards (root space) */
  readonly boardPoints: readonly THREE.Vector3[];
  readonly helmEye: THREE.Vector3;
  readonly funnels: readonly THREE.Vector3[];
  readonly deckRegions: readonly DeckRegion[];
  /** current LOD (0 near … 2 merged far) */
  readonly lod: 0 | 1 | 2;
  setLod(l: 0 | 1 | 2): void;
  lodForDistance(d: number): 0 | 1 | 2;
  /** per-part soot 0..1 (SH03) */
  setCharred(part: number, amount: number): void;
  /** hide / show a part (SH03 detaches it into a piece) */
  setPartHidden(part: number, hidden: boolean): void;
  /** torn caps of a joint (SH03) */
  showBreak(jointId: string, on: boolean): void;
  /** nav / deck lights: 'auto' = with the night, or forced */
  setLights(mode: 'auto' | 'on' | 'off'): void;
  /** surfaces: 'radar' spin, 'visor' (ferry bow visor 0..1), 'ramp' (ferry stern ramp 0..1) */
  setSurface(name: 'visor' | 'ramp', open: number): void;
  repair(): void;
  /** every frame while shown (camera distance for LOD + light size) */
  update(dt: number, camDist: number): void;
  dispose(): void;
}

/** One ship in `ctx.ships.list()` (REUSED objects: copy what you keep). */
export interface ShipInfo {
  /** '12' (stable while it exists) */
  id: string;
  type: ShipTypeId;
  name: string;
  /** ABSOLUTE position */
  ax: number;
  az: number;
  /** compass deg (0 = north, 90 = east) */
  heading: number;
  speedKn: number;
  /**
   * 'far' (traffic data), 'near' (real rail ship), 'spawned', 'anchored'; real ships off the rails: 'held' (on the
   * hero's hands: `grab`), 'adrift' (free dynamic body: thrown, dropped, crippled), 'beached', 'sinking', 'ramming'.
   */
  state: 'far' | 'near' | 'spawned' | 'anchored' | 'held' | 'adrift' | 'beached' | 'sinking' | 'ramming' | 'driven';
  spawned: boolean;
  /** the real ship while materialised (null = data / impostor) */
  visual: ShipVisual | null;
  /** its kinematic body while near */
  body: import('@dimforge/rapier3d-compat').RigidBody | null;
}

export interface ShipSpawnPose {
  /** LOCAL position (water y is found by the ship) */
  position: THREE.Vector3;
  /** rad, 0 = +Z */
  yaw: number;
  /** knots (default: 0.8 × top speed) · 0 = anchored */
  speedKn?: number;
  /** skip the spiral water search (exact spot or fail) */
  exact?: boolean;
}

export interface ShipVec {
  x: number;
  y: number;
  z: number;
}

/**
 * A ship on someone's hands (`ctx.ships.grab`, asked by T8's H05-b hero). While held the ship gets NO rail / autopilot
 * / buoyancy / hydro forces, is never demoted to data or recycled, and its visual follows the body (interpolated). The
 * body is KINEMATIC (position based) while held: write it every fixed step (feature fixedUpdate, any slot) with
 * `setNextKinematicTranslation / setNextKinematicRotation` (LOCAL, root frame = centre of mass, bow +Z). The hull
 * colliders keep their tags (`data.ship = id`). `release` hands it back: a free dynamic ship (real gravity, buoyancy per
 * hull station, roll righting, drag, analytic ground contact so it can beach / land anywhere, flooding through any
 * `damage` hole) that sails on once it floats upright again, or stays a wreck (beached, capsized, sinking).
 */
export interface ShipHold {
  readonly id: string;
  readonly visual: ShipVisual;
  readonly body: import('@dimforge/rapier3d-compat').RigidBody;
  /** real displacement (t): the holder applies its own cap (no cap here) */
  readonly massT: number;
  /** false once released, split or removed (the body is gone then) */
  readonly active: boolean;
  /** LOCAL world velocities (m/s, rad/s) the free ship starts with. Idempotent. */
  release(linvel: ShipVec, angvel: ShipVec): void;
}

export interface ShipDamageInfo {
  /** LOCAL world point of the hole (it maps to the nearest hull station + side) */
  point: THREE.Vector3;
  /** hole area (m²): flooding Q = 0.6 · A · √(2 g h) */
  area: number;
  /** impact energy (J): charring + fire on big hits */
  energy?: number;
}

export interface IShips {
  list(): readonly ShipInfo[];
  get(id: string): ShipInfo | null;
  /** null + reason in `lastError` when there is no water within 3 km */
  spawn(type: ShipTypeId, pose: ShipSpawnPose): ShipInfo | null;
  despawn(id: string): boolean;
  clearSpawned(): number;
  readonly lastError: string;
  /** traffic density: 0 off · 1 normal · 2 dense */
  traffic: number;
  /** the spec table */
  specs: Readonly<Record<ShipTypeId, ShipSpec>>;
  /** nearest ship to an ABSOLUTE point (null = none) */
  nearest(ax: number, az: number, maxDist?: number): ShipInfo | null;
  /**
   * Take a ship off the rails (a far ship materialises first): see ShipHold. null = no such ship / its model is still
   * building. Grabbing a held ship hands it over (the previous hold ends). No mass cap.
   */
  grab?(id: string): ShipHold | null;
  /** Hole a ship (SH03 thin): it floods station by station; a ship on the rails stops and drifts. */
  damage?(id: string, o: ShipDamageInfo): void;
  /**
   * Snap a ship in two at the hull joint nearest `at` (0 stern … 1 bow): two free pieces (momentum kept, torn caps,
   * open faces flooding), each grabbable. Ends a hold on it. → [stern piece id (= id), bow piece id] or null (too small).
   */
  split?(id: string, at: number): string[] | null;
  /**
   * T6-N07 Sever: a planar cut (LOCAL point px/py/pz + unit normal nx/ny/nz toward the falling side) snaps every real
   * hull it crosses across its length at the nearest hull joint (the falling side drifts off along the normal).
   * Optional region = only near the segment a → b within reach. → ships split. Registered as Sever adapter 'ships'.
   */
  cutAt?(plane: Readonly<{ px: number; py: number; pz: number; nx: number; ny: number; nz: number }>, region?: Readonly<{ ax: number; ay: number; az: number; bx: number; by: number; bz: number; reach: number }> | null): number;
  /**
   * Helm at OVERDRIVE (×1.25 top speed) toward an ABSOLUTE point; arriving on a coast it drives up the beach (real
   * grounding: ploughs, heels, flattens trees). ram(id, NaN, NaN) = back to its lane (or straight on). false = no ship.
   */
  ram?(id: string, ax: number, az: number): boolean;
  /**
   * SH02: take the helm of the nearest boardable hull (a boarding point within 12 m, big ships 30 m, or her side) from
   * your car / on foot / as the hero (pos LOCAL, default: that controllable's position). true = you are at her helm.
   */
  boardFrom?(from: 'car' | 'foot' | 'hero', pos?: THREE.Vector3): boolean;
  /** SH02: the hull you could board from a LOCAL point (null = none in reach): for prompts. */
  boardable?(pos: THREE.Vector3): { id: string; name: string; dist: number } | null;
  /** SH02: the ship the player drives (null = not at a helm). */
  readonly driving?: ShipInfo | null;
  /** SH02: at a helm, `cam <view>` picks a ship view (chase / bridge / bow / orbit / top / next); null = not at a helm. */
  camView?(name: string): string | null;
  /** SH02: one line for the agent text view (SHIP block) while at a helm, '' otherwise. */
  helmLine?(): string;
  /**
   * SH05 · a wave front for E04 tsunamis / F04 sea impacts: starts at the LOCAL point `origin` (x, z), runs along `dir`
   * (x, z, normalised here) at `speed` m/s, `height` m tall. Every near ship it reaches (within 30 km) is picked up:
   * off the rails as a free hull surfing with the wave (small ones are thrown far enough to land ashore), rolled when
   * beam-on, pitched when bow-on. Returns how many ships it will reach.
   */
  applyWave?(dir: { x: number; z: number }, height: number, speed: number, origin: { x: number; z: number }): number;
}

declare module '../../game/contracts' {
  interface GameContext {
    /** SH01 ship fleet (src/features/ships): traffic, spawn, list. */
    ships?: IShips;
  }
  interface PlayerModes {
    /** SH02: at the helm of a ship (generic input block: W/S throttle / telegraph, A/D rudder, Shift OVERDRIVE). */
    ship: true;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    ships: IShips;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** SH01: a ship appeared (spawned or materialised near the camera). */
    'ships.spawned': { id: string; type: ShipTypeId; spawned: boolean };
    /** SH01: a ship blew its horn (position LOCAL); `long` = the crossing / bow-crossing blast. */
    'ships.horn': { id: string; position: THREE.Vector3; long: boolean; /** T8 hook (F11 echoes): blasts in this blow */ count?: number };
    /** SH01 → SH03: D01 damage reached a near ship (part index, LOCAL point, amount after resistances). */
    'ships.hit': { id: string; type: ShipTypeId; part: number; point: THREE.Vector3; amount: number; kind: string; radius?: number; source?: string };
    /** A ship snapped in two (LOCAL point of the break): `pieces` = [stern id, bow id]. */
    'ships.split': { id: string; type: ShipTypeId; pieces: string[]; position: THREE.Vector3 };
    /** A held ship was let go (it is a free body now). */
    'ships.released': { id: string; type: ShipTypeId };
    /** A free ship ran aground / slid onto land at speed (LOCAL bow point, speed m/s). */
    'ships.beached': { id: string; type: ShipTypeId; position: THREE.Vector3; speed: number };
    /** A ship (or piece) went under (LOCAL point on the surface). */
    'ships.sunk': { id: string; type: ShipTypeId; position: THREE.Vector3 };
    /**
     * SH02: a free / driven hull hit something hard (contact force > 0.15 m g): LOCAL point on the hull, the ship's
     * velocity, the closing speed along the push (m/s), the energy ½ μ vn² (J), what it hit ('world', 'ship #4 …').
     */
    shipImpact: { shipId: string; position: THREE.Vector3; velocity: THREE.Vector3; normalSpeed: number; energy: number; other: string };
    /** SH02: the player's horn (LOCAL position, ship length m). F11 maps it to a ship horn. */
    shipHorn: { position: THREE.Vector3; size: number; on: boolean };
    /** SH02: the engine-order telegraph was rung ('FULL AHEAD', 'STOP', 'FULL ASTERN'…). */
    shipTelegraph: { shipId: string; order: string };
  }
}
