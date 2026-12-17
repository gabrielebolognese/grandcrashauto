import type * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { CarVisual, GameContext, GameSystem } from '../../game/contracts';
import type { ControlState } from '../../core/Input';
import type { Pose } from '../../world/types';

/**
 * V01 · Vehicle generator: FROZEN API (V02–V08, R04, S04, Y08 import these names). One parametric body recipe
 * (~25 numbers) → a whole vehicle (side profile with arches, greenhouse, hood, doors, bumpers, lamps, wheels, extras)
 * in ONE shared material, rendered as instances. Coordinates: vehicles face +Z, left side is +X, origin on the ground
 * under the vehicle centre; wheels axle by axle front → rear, LEFT (+X) first (2 axles = FL, FR, RL, RR).
 */

export type VehicleClass = 'micro' | 'compact' | 'sedan' | 'coupe' | 'sports' | 'super' | 'muscle' | 'wagon' | 'suv'
  | 'pickup' | 'van' | 'bus' | 'truck' | 'service' | 'offroad' | 'kart' | 'machine' | 'trailer' | 'bike' | 'absurd';

export interface AxleDef {
  z: number; halfTrack: number; radius: number; width: number;
  steer: number; // share of the steer angle (1 front, 0.6 second front axle, −0.3 rear steer)
  drive: number; // torque share 0..1
  handbrake: boolean;
  dual?: boolean; // twin rear tyres
}

export interface BodyRecipe {
  length: number; width: number; height: number; ground: number; // m
  noseH: number; tailH: number; // bumper-top heights
  hoodLen: number; hoodH: number; // nose → cowl run, cowl height
  wsRake: number; roofLen: number; rearRake: number; deckLen: number; // horizontal runs (m): windshield, roof, rear glass, trunk deck
  cabinInset: number; round: number /*0..1*/; wedge: number /*0..1*/;
  bed?: { len: number; h: number };
  /** style (V02): 'cargo' cream box with painted bands (default) · 'paint' body-coloured box · 'lockers' painted box with roller-shutter lockers. */
  box?: { len: number; h: number; w: number; gap: number; style?: 'cargo' | 'paint' | 'lockers' };
  doors: 0 | 2 | 4 | 5; windowRows?: number; decks?: 1 | 2; open?: boolean;
  lamps: 'slit' | 'round' | 'square' | 'bar'; trim: 'chrome' | 'black' | 'body';
  /** 'roofSign' | 'lightbar' | 'ladder' | 'spoiler' | 'roofRack' | 'bullbar' | 'stopArm' | 'beacon' | 'hook' | 'mixerDrum' | 'dumpBed' | 'snorkel' | 'sideStripe' | ... */
  extras?: string[];
  palette: string[];
}

export interface VehicleDef {
  id: string; name: string; brand: string; cls: VehicleClass; icon: string; mass: number; hp: number;
  axles: AxleDef[]; body: BodyRecipe;
  engine: { torquePerT: number; redline: number; finalDrive: number; topKmh: number; drag: number; brake: number; turbo?: number };
  handling: {
    gripF: number; gripR: number; sideF: number; sideR: number; comH: number; steerMax: number; stiffness: number; damping: number;
    /** V02: player anti-roll assist multiplier (1 = normal; double-deckers 0.2 tip over in fast turns). */
    rollAssist?: number;
    /** V02: suspension rest length / travel (m) instead of CONFIG.vehicle.suspension (monster truck 0.9 m travel). */
    rest?: number; travel?: number;
  };
  seats: number; sound: 'small' | 'v6' | 'v8' | 'diesel' | 'electric' | 'kart' | 'jet';
  hitch?: THREE.Vector3; mounts?: Partial<Record<'roof' | 'hood' | 'rear' | 'front', THREE.Vector3>>;
  /** delay (V03): D01's random secondary-blast delay range in s (default [0.15, 0.6]; a tanker ruptures at once). */
  explodes?: { radius: number; impulse: number; delay?: [number, number] }; special?: string; // special = V02/V03/V07 behaviour hook id
  /** Custom geometry. A plain geometry is painted whole (V06 bikes); one that carries `aVeh` + `color` (VehGeoBuilder
   *  output: paint / glass / lamps / part bits) is used as-is (V03 trucks, trailers). L1 must bake its wheels. */
  build?(lod: 0 | 1): THREE.BufferGeometry;
  /** V03: the chassis as boxes (model space, unscaled: centre + half extents) instead of one box over the body. */
  colliders?: { x: number; y: number; z: number; hx: number; hy: number; hz: number }[];
  /** V03: a moving part drawn through the batch (tipper bed, mixer drum): no Spawn / Become entry, never random. */
  hidden?: boolean;
  /** V03: exhaust outlets (model m) when not at the rear bumper (stacks behind a truck cab: turbo flames, smoke). */
  exhausts?: { x: number; y: number; z: number }[];
}

export interface SpecialHook {
  fixedUpdate?(dt: number, host: { body: RAPIER.RigidBody; def: VehicleDef; input: ControlState }): void;
  onSpecial?(): void; onSpecial2?(): void; label?: [string, string]; dispose?(): void;
  /** V02: every frame while the def is driven (game dt), after the vehicle visual moved. */
  update?(dt: number): void;
  /** V02: phone button icons for special 1 / 2 (default ✦ / ✧). */
  icon?: [string, string];
}

export interface FleetSpawnOpts {
  color?: string; seed?: number; scale?: number; ai?: 'parked' | 'cruise' | 'none';
  speed?: number; physics?: boolean; velocity?: THREE.Vector3;
  /**
   * A silent burnt-out wreck (G03 'wreck stays', `fleet wrecks`): dead from the first frame, fully charred, glass out,
   * lights off, crumpled (4 dents), the hood and a few panels gone, tyres burnt flat. NO blast, no D01 death
   * (`damage.destroyed`), no flying panels / wheels, no specials (sirens, dummies, sprinkles). Still a physics body:
   * blasts push it, cars hit it; `fleet repair` / restoreAll bring it back like new.
   */
  wreck?: boolean;
  /** G06 world editor: full orientation (overrides the pose yaw). */
  rotation?: THREE.Quaternion;
  /** G06: an editor placement (scale 0.1–10, never frozen / evicted / despawned by the budget). */
  editor?: boolean;
  /** G06 BUILD: spawn held (body disabled at its exact pose, no AI) until the editor's PLAY. */
  frozen?: boolean;
  /** S04-b · paint finish: 'stock' (default) · 'gloss' · 'metallic' · 'matte' · 'pearl' · 'chrome' (CarBuild's 'shift' = pearl). */
  finish?: string;
  /** With `wreck`: seconds of embers + a thinning smoke column (default CONFIG.features.fleet.wreckSmoulder, 0 = none). */
  smoulder?: number;
}

export interface FleetVehicleHandle {
  readonly id: number; readonly def: VehicleDef; readonly body: RAPIER.RigidBody | null;
  readonly alive: boolean; readonly position: THREE.Vector3; readonly destructible: unknown | null;
  setAi(ai: 'parked' | 'cruise' | 'none', speed?: number): void; explode(): void; despawn(): void;
  /**
   * ASK-T2-mxrg6lr5 (T2-N18 war table): drive toward a LOCAL (x, z) at `speed` m/s (the cruise AI re-aims at it every
   * physics step, slows into sharp turns, backs up and re-tries when it is stuck). Call it again to move the goal (cheap,
   * no reset). The goal follows origin shifts. No arrival braking (rammers ram): brake with `stop()` / a lower speed.
   * `setAi(…)` clears the goal.
   */
  driveTo?(x: number, z: number, speed: number): void;
  /** Brake to a stop and hold (parked AI); clears a driveTo goal. */
  stop?(): void;
  /** The driveTo goal's distance (m, LOCAL xz) or −1 when there is none. */
  goalDistance?(): number;
}

export interface FleetBatch {
  add(m: THREE.Matrix4, color: THREE.Color, seed?: number): number;
  set(slot: number, m: THREE.Matrix4): void;
  setState(slot: number, s: { lights?: number; char?: number; glass?: number }): void;
  /** S04-b · paint finish code (render/FleetMaterial FINISH). */
  setFinish?(slot: number, code: number): void;
  remove(slot: number): void;
  readonly count: number;
}

export interface IFleet extends GameSystem {
  readonly defs: readonly VehicleDef[]; registerDef(d: VehicleDef): void; def(id: string): VehicleDef | null;
  spawn(defId: string, pose: Pose, o?: FleetSpawnOpts): FleetVehicleHandle | null;
  near(center: THREE.Vector3, radius: number, out: FleetVehicleHandle[]): number;
  batch(defId: string): FleetBatch; // R04 traffic, parked cars, carriers
  instancingGeometry(defId: string): THREE.BufferGeometry | null; // same contract as ICarFactory.instancingGeometry
  createVisual(defId: string, o?: FleetSpawnOpts): CarVisual; // Slice C
  registerSpecial(id: string, make: (ctx: GameContext, def: VehicleDef) => SpecialHook): void;
  createPreview(defId: string, color: string, scale?: number): THREE.Object3D; // standalone mesh for other scenes (S04 garage)
  clear(): void;
  readonly stats: { defs: number; live: number; physics: number; instances: number; draws: number };
}

/** Part bit indices of the vertex attribute `aVeh.y` (V05 damage, show-only instances of detached parts). */
export const PART = {
  front: 0, mid: 1, rear: 2, hood: 3, trunk: 4, doorL: 5, doorR: 6, doorL2: 7, doorR2: 8,
  bumperF: 9, bumperR: 10, roof: 11, glass: 12, extras: 13, box: 14, misc: 15,
} as const;
export type PartName = keyof typeof PART;

/** Light bits (FleetBatch.setState lights / aState.z low byte). */
export const LIGHT = { head: 1, brake: 2, reverse: 4, beacon: 8, indL: 16, indR: 32, hazard: 64 } as const;

/** Personality quirk bits (aState.z high byte; geometry tagged with a quirk mask shows only when one of its bits is set). */
export const QUIRK = { roofBox: 1, surfboard: 2, stickers: 4, oddDoor: 8, bikeRack: 16 } as const;

// ── context (OPTIONAL member, Z00 rule: consumers call ctx.fleet?.…) + public feature API ──
declare module '../../game/contracts' {
  interface GameContext {
    /** V01 vehicle generator (src/features/fleet). */
    fleet?: IFleet;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    fleet: IFleet;
  }
}
