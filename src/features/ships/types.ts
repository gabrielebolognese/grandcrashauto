import type * as THREE from 'three';
import type { BreakJoint } from '../../plane/types';

/**
 * SH01 · Ship fleet: the public types (SH02–SH05 compile against these names).
 * Ship space ("root space"): origin = centre of mass, bow +Z, port (left) +X, Y up (CLAUDE.md car conventions).
 * Design space (builders): keel baseline y = 0, waterline y = T, stern −L/2 … stem +L/2; root = design − com.
 */

export type ShipTypeId = 'speedboat' | 'jetski' | 'trawler' | 'yacht' | 'ferry' | 'container' | 'tanker' | 'liner' | 'carrier';

/** Lineup order: small → big (speedboat to carrier). */
export const SHIP_TYPES: readonly ShipTypeId[] = ['jetski', 'speedboat', 'trawler', 'yacht', 'ferry', 'liner', 'container', 'tanker', 'carrier'];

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
  /** 'traffic' (far data), 'near' (real rail ship), 'spawned', 'anchored' */
  state: 'far' | 'near' | 'spawned' | 'anchored';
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
}

declare module '../../game/contracts' {
  interface GameContext {
    /** SH01 ship fleet (src/features/ships): traffic, spawn, list. */
    ships?: IShips;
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
    'ships.horn': { id: string; position: THREE.Vector3; long: boolean };
    /** SH01 → SH03: D01 damage reached a near ship (part index, LOCAL point, amount after resistances). */
    'ships.hit': { id: string; type: ShipTypeId; part: number; point: THREE.Vector3; amount: number; kind: string };
  }
}
