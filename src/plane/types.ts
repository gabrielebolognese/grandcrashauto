import type * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';

/**
 * PLANE CONTRACTS (part 2). Owner: core/lead. Shared by:
 *  - planemodels (src/plane/models)  → builds PlaneVisual (meshes, named parts, break joints, torn caps, cockpit)
 *  - flight      (src/plane/*)       → PlaneSystem: flight model, gear, engines, boarding, out-of-map, assists
 *  - breakup     (src/plane/breakup) → crash detection/outcomes, water forces, breakup into pieces, wreck fires, sinking
 * Extend by ADDING optional members only.
 *
 * Local frame (same as cars): nose points +Z, LEFT wing is +X, up is +Y. Root origin = centre of mass of the
 * intact plane (all parts). Units: m, kg, s, N.
 */

export type PlaneTypeId = 'prop' | 'bizjet' | 'airliner' | 'jumbo' | JetTypeId | AiPlaneTypeId | ExtraPlaneTypeId;
/** The 4 civil planes (stands, menus and pickers built for part 2 iterate these). */
export const PLANE_TYPES: readonly PlaneTypeId[] = ['prop', 'bizjet', 'airliner', 'jumbo'];
/** P01 · the fighter jets (Viper, Hammerhead, Wraith): parked on jet stands, flyable from the first second. */
export type JetTypeId = 'viper' | 'hammerhead' | 'wraith';
export const JET_TYPES: readonly JetTypeId[] = ['viper', 'hammerhead', 'wraith'];
/** Every flyable plane type (civil + jets). */
export const ALL_PLANE_TYPES: readonly PlaneTypeId[] = [...PLANE_TYPES, ...JET_TYPES];
export const isJet = (t: PlaneTypeId | null | undefined): t is JetTypeId => t === 'viper' || t === 'hammerhead' || t === 'wraith';
/** P06 · AI / special planes (the Stormcrow B-12 bomber): never parked, never in civil pickers or ALL_PLANE_TYPES;
 * built on demand (bomber runs, Become). Records keyed by PlaneTypeId carry a key for them. */
export type AiPlaneTypeId = 'bomber';
export const AI_PLANE_TYPES: readonly AiPlaneTypeId[] = ['bomber'];
/**
 * P07 · more aircraft: Packhorse C-7 cargo plane (rear ramp, cargo drops), Gullwing S seaplane (floats), Leviathan
 * flying boat (hull + tip floats, 8 engines), Thermal 3 glider (no engines). Like the bomber they are never parked on
 * stands (Become / spawn / `fly` build them on demand) and never in the civil pickers or ALL_PLANE_TYPES.
 */
export type ExtraPlaneTypeId = 'cargo' | 'seaplane' | 'flyingboat' | 'glider' | 'gyre';
export const EXTRA_PLANE_TYPES: readonly ExtraPlaneTypeId[] = ['cargo', 'seaplane', 'flyingboat', 'glider', 'gyre'];
/** P07 · every type without a parking stand (AI + extra): built on demand, out of the scene when not flown. */
export const SPECIAL_PLANE_TYPES: readonly PlaneTypeId[] = [...AI_PLANE_TYPES, ...EXTRA_PLANE_TYPES];
export const isSpecialPlane = (t: PlaneTypeId | null | undefined): boolean => !!t && (SPECIAL_PLANE_TYPES as readonly string[]).includes(t);
/** Every plane type the model factory can build (flyable + AI + P07 extras). */
export const EVERY_PLANE_TYPE: readonly PlaneTypeId[] = [...ALL_PLANE_TYPES, ...AI_PLANE_TYPES, ...EXTRA_PLANE_TYPES];

/**
 * Canonical part names (a plane uses the subset it has):
 * nose, cockpit, fuselageFwd, fuselageCenter (incl. wing box), fuselageRear, tailCone, fin, tailplaneL, tailplaneR,
 * wingL1 (root), wingL2, wingL3 (tip), wingR1, wingR2, wingR3, engine1..engine4 (button order, left→right from the
 * cockpit), gearNose, gearL, gearR (extra: gearL2, gearR2), strutL, strutR (prop plane wing struts).
 */
export type PlanePartKind = 'fuselage' | 'cockpit' | 'wing' | 'tail' | 'engine' | 'gear' | 'misc';

export interface PlanePartInfo {
  name: string;
  kind: PlanePartKind;
  /** Child of PlaneVisual.root at rest (re-parented into wreck pieces by the breakup system). */
  object: THREE.Object3D;
  mass: number; // kg; sum over all parts == plane mass
  com: THREE.Vector3; // centre of mass, root space
  /** Collision/inertia box in root space (axis-aligned in root space). */
  boxCenter: THREE.Vector3;
  halfExtents: THREE.Vector3;
  fuelKg: number; // fuel carried (fire/explosion size); 0 = none
  cdA: number; // drag area (m²) when falling free
  cpOffset: THREE.Vector3; // centre of pressure offset from com (root space) — makes pieces tumble/flutter
  liftArea?: number; // wing/tail pieces: area for a reduced lift model (autorotation)
}

export interface BreakJoint {
  id: string; // `${a}|${b}`
  a: string; // part name
  b: string; // part name
  position: THREE.Vector3; // root-space centre of the break line
  normal: THREE.Vector3; // root-space break-plane normal, pointing from a toward b
  strength: number; // relative (0.3 weak … 2 strong); crashes break the weakest joints near the impact first
  /** Torn-edge cap meshes (jagged skin ring, frames, dark interior), children of part a / part b objects, hidden until broken. */
  capA?: THREE.Object3D;
  capB?: THREE.Object3D;
}

export interface PlaneEngineInfo {
  index: number; // 1-based button number (left → right as seen from the cockpit)
  part: string; // part name ('engine1'…)
  thrustPoint: THREE.Vector3; // root space
  exhaustPoint: THREE.Vector3; // root space (fire/smoke trail origin)
  radius: number; // nacelle radius (fx scale)
  propeller: boolean;
}

export interface PlaneGearInfo {
  name: string; // part name (gearNose, gearL, …)
  wheel: THREE.Vector3; // root-space wheel centre with gear down at rest (strut uncompressed)
  radius: number;
  steerable: boolean;
}

export interface PlaneBreakModes {
  /** Joints broken by "Explode middle" (front section: cockpit + forward cabin, no wings; rear: wings, engines, tail). */
  middle: string[];
  /** Joints broken by "Explode tail" (fin always; tailplanes: tailRequired always, tailOptional randomly). */
  tailRequired: string[];
  tailOptional: string[];
  /** Joint that tears an engine off its mount, per engine index (1-based) — for engine tear-off. */
  engineMount: Record<number, string>;
}

export interface PlaneInstruments {
  airspeedKmh: number;
  altitude: number;
  verticalSpeed: number;
  heading: number;
  throttle: number;
  engines: PlaneEngineStatus[];
  stall: boolean;
  flicker: number; // 0..1 (failing electrics)
  /** Avionics power 0..1 (E03 radome strike blackout): 0 = dark glass, rising = rebooting with red fail flags. Default 1. */
  power?: number;
}

/**
 * Walkable cabin (root space at rest): the main-deck floor of the fuselage sections, sampled half-width / ceiling,
 * seats and aisles. Sections are listed nose → tail; a section's part object carries it (and its interior mesh).
 */
export interface PlaneCabin {
  floorY: number;
  sections: { part: string; z0: number; z1: number }[];
  /** Cabin front wall (cockpit door) and rear pressure bulkhead, root z. */
  frontZ: number;
  rearZ: number;
  /** Samples every `step` m from z = rearZ: walkable half-width at standing height, ceiling height (root y). */
  step: number;
  halfW: Float32Array;
  ceil: Float32Array;
  /** Seat pan centres (root space, at floor level), facing +Z. */
  seats: { x: number; y: number; z: number }[];
  /** Seat pitch (m) and aisle centre lines (root x). */
  pitch: number;
  aisles: number[];
  /**
   * Walkable half-width at any root height y (fuselage curve + overhead bins, 0.12 m in from the skin): the walker
   * keeps its whole body and its eye inside the cabin with it (anti-noclip).
   */
  halfWidthAt?(z: number, y: number): number;
}

/** Procedural plane visual built by the planemodels module. */
export interface PlaneVisual {
  readonly type: PlaneTypeId;
  readonly root: THREE.Group;
  readonly parts: PlanePartInfo[];
  readonly partByName: Record<string, PlanePartInfo>;
  readonly joints: BreakJoint[];
  readonly breakModes: PlaneBreakModes;
  readonly engines: PlaneEngineInfo[];
  readonly gear: PlaneGearInfo[];
  readonly mass: number;
  /** Diagonal inertia tensor (kg·m²) about the root origin, root axes. */
  readonly inertia: THREE.Vector3;
  readonly dims: { length: number; span: number; height: number };
  /** Root space: boarding marker (by the door, or the cockpit for the small plane), cockpit eye, wing camera. */
  readonly boardPoint: THREE.Vector3;
  readonly cockpitEye: THREE.Vector3;
  readonly wingCam: { position: THREE.Vector3; target: THREE.Vector3 };
  readonly name: string; // fictional model name
  /** Walkable cabin data (null for the small prop plane). */
  readonly cabin?: PlaneCabin | null;
  /** Show every cabin interior (walking inside), or back to "only when torn open". */
  setInteriorVisible?(on: boolean): void;
  /**
   * Crash replay: snapshot / restore of the visual damage state — torn-edge caps, interiors, part visibility, charring,
   * crush dent, engine damage, emergency lighting — so a replayed plane looks intact until the moment it broke.
   */
  captureState?(out?: Float32Array | null): Float32Array;
  applyState?(s: Float32Array): void;
  readonly livery: string; // fictional operator name
  /**
   * Control surfaces / gear / props animation. Values in -1..1 (flaps & gear 0..1). propAngle per engine (rad).
   * Jets (P01): speedBrake 0..1 opens the spine panel, hook 0..1 lowers the tail hook.
   */
  setControls(c: { aileron: number; elevator: number; rudder: number; flaps: number; gear: number; propAngle?: number[]; speedBrake?: number; hook?: number; bay?: number; ramp?: number }): void;
  /**
   * P07 float gear: root-space keel points that ride the water (seaplane floats, flying-boat hull + tip floats), with
   * the share of the plane's weight each carries at its float `sag` (m). Absent = a land plane.
   */
  readonly floats?: { points: readonly THREE.Vector3[]; weight: readonly number[]; sag: number } | null;
  /** P07 cargo plane: rear ramp hinge and the point where dropped cargo leaves the hold (root space), ramp open 0..1. */
  readonly rampExit?: THREE.Vector3 | null;
  /**
   * P01 jets: afterburner flame of engine `index` (1-based). level 0 = off (hidden), 0..1 = how hard it burns (cone
   * 3–9 m, shock diamonds), spool = engine spool 0..1.
   */
  setAfterburner?(index: number, level: number, spool: number): void;
  /** P01 jets (C08): the ejection seat in root space (seat pan centre), and the tail-hook tip (SH05), root space. */
  readonly seat?: THREE.Vector3;
  readonly hookPoint?: THREE.Vector3;
  /** P01 jets: weapon hardpoints in root space (X01 mounts: gun* / pod* / belly*), with their default store (P03 ids). */
  readonly hardpoints?: readonly { name: string; part: string; local: THREE.Vector3; store: string }[];
  /** P03: show / hide the store hanging on a hardpoint (fired → gone until it reloads); repair() shows them all. */
  setStore?(hardpoint: string, shown: boolean): void;
  /** P03: is that hardpoint's store on the jet (true for unknown names)? Cook-offs count only these. */
  storeShown?(hardpoint: string): boolean;
  setEngineDamaged(index: number, damaged: boolean): void;
  /** FR-0004 (T8): lift a jet's canopy on its rear hinge, 0 shut … 1 open; false = no canopy (repair() shuts it). */
  setCanopy?(k: number): boolean;
  setLights(l: { nav: boolean; strobe: boolean; beacon: boolean; landing: boolean }): void;
  setInstruments(i: PlaneInstruments): void;
  /** Show the torn caps of a broken joint. */
  showBreak(jointId: string): void;
  setCharred(partName: string, amount: number): void;
  /** Crumple deformation of a part near a root-space point (nose-first crash). */
  crumple?(partName: string, point: THREE.Vector3, amount: number): void;
  /** 0 = high, 1 = medium, 2 = low. */
  setLod(level: 0 | 1 | 2): void;
  /** Recommended LOD for a camera distance in metres (planemodels: CONFIG.planeModels.lodDistance). */
  lodForDistance?(distance: number): 0 | 1 | 2;
  /** Reattach every part to root with original transforms, hide caps, clear damage/charring. */
  repair(): void;
  update(dt: number): void;
  dispose(): void;
}

export type PlaneEngineStatus = 'ok' | 'fire' | 'destroyed' | 'detached';

export interface PlaneEngineState {
  status: PlaneEngineStatus;
  spool: number; // 0..1
  thrust: number; // N, current
  fire: number; // 0..1 fire size (spreads)
}

export type PlanePhase = 'none' | 'parked' | 'ground' | 'flying' | 'crashed' | 'destroyed';

export interface PlaneState {
  type: PlaneTypeId | null;
  phase: PlanePhase;
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  velocity: THREE.Vector3;
  forward: THREE.Vector3;
  airspeed: number; // m/s
  airspeedKmh: number;
  groundSpeedKmh: number;
  altitude: number; // m above sea level
  altitudeAgl: number;
  verticalSpeed: number; // m/s
  heading: number; // deg, 0 = north (-Z), 90 = east (+X)
  pitch: number; // deg, + nose up
  bank: number; // deg, + right wing down
  aoa: number; // deg
  throttle: number; // 0..1 commanded
  flaps: number; // 0..1
  gear: number; // 0 up .. 1 down
  onGround: boolean;
  brake: boolean;
  stall: boolean;
  stallWarning: boolean;
  rotationSpeedKmh: number;
  stallSpeedKmh: number;
  engines: PlaneEngineState[];
  assisted: boolean;
  outOfMap: { state: 'ok' | 'warning' | 'failing'; countdown: number; distance: number; failed: number; total: number };
  damage: { tailLost: boolean; split: boolean; drag: number };
  canExit: boolean;
  /** Seconds of avionics blackout left (E03 radome strike: dark PFD, dead flight HUD, no stall warning); 0 = normal. */
  blackout?: number;
  /** P01 jets: afterburner 0..1 (0 = dry), speed brake 0..1, Mach number, tail hook 0 up .. 1 down (SH05). */
  afterburner?: number;
  speedBrake?: number;
  mach?: number;
  hook?: number;
}

export type CrashOutcome = 'landing' | 'hardLanding' | 'groundCrash' | 'waterCrash' | 'ditching' | 'building'
  | 'bellySlide'; // T7-N05 Mayday: a controlled gear-up / collapsed-gear slide (one body, no impact break, no fireball)
export type ImpactSurface = 'runway' | 'ground' | 'water' | 'building' | 'other';

export interface ImpactInfo {
  position: THREE.Vector3; // world
  velocity: THREE.Vector3; // body velocity at impact
  normalSpeed: number; // m/s into the surface
  tangentSpeed: number;
  angleDeg: number; // flight path angle to the surface
  part: string; // first part to touch
  energy: number; // J
  surface: ImpactSurface;
}

/** A free-flying wreck piece (one rigid body made of one or more parts). Owned by the breakup system. */
export interface WreckPiece {
  readonly id: number;
  readonly body: RAPIER.RigidBody;
  readonly object: THREE.Group; // contains the re-parented part objects
  readonly parts: string[];
  readonly mass: number;
  readonly hasCockpit: boolean;
  burning: number; // 0..1
}

/**
 * The intact (or partially broken) plane, as registered by the PlaneSystem with the breakup system.
 * The breakup system calls the callbacks; the PlaneSystem keeps flying `body` while it is non-null.
 */
export interface TrackedPlane {
  /** Y11: per-plane wreck body cap (overrides CONFIG.breakup.maxBodies[type] for every split: formation cheap crashes). */
  maxBodies?: number;
  /** P06: bomb-bay doors open 0..1 (bombers): hits on fuselageCenter count × CONFIG.planes.bomber.bay.bayHitMul while > 0.5. */
  bayOpen?: number;
  /** Sky traffic: not the player's — kept through the player's respawns, never the crash camera's focus. */
  persistent?: boolean;
  /** P07 float gear: true while floats / a boat hull carry the plane on water (the breakup's water forces, ditching
   * and water-crash outcomes stay off for the intact body until a real water crash clears it). */
  floating?: boolean;
  readonly type: PlaneTypeId;
  readonly visual: PlaneVisual;
  /** Intact body (null once the plane has split into pieces). */
  body: RAPIER.RigidBody | null;
  readonly brokenJoints: Set<string>;
  isGearDown(): boolean;
  /** Breakup → plane system: the gear collapsed (hard landing); plane continues as one body sliding on its belly. */
  onGearCollapse(): void;
  /** Breakup → plane system: parts detached but the main body survives (e.g. engine torn off, wing tip lost). */
  onPartsLost(parts: string[]): void;
  /** Breakup → plane system: the intact body was replaced by pieces (body is now null). cockpit = piece with the cockpit. */
  onSplit(pieces: WreckPiece[], cockpit: WreckPiece | null): void;
  /** Breakup → plane system: crash outcome classified (for camera/UI/slow-mo flow). */
  onCrash(outcome: CrashOutcome, info: ImpactInfo): void;
  /**
   * P03 · breakup.damagePart crossed a threshold on this plane: an engine caught fire ('fire') or tore off ('torn'), a
   * wing / tail / fuselage section broke ('break'), or the whole plane went up ('total'). side = +1 left, -1 right,
   * 0 centre. Sky traffic limps on fires, falls (death roll toward `side`) on breaks.
   */
  onPartDamage?(part: string, what: 'fire' | 'torn' | 'break' | 'total', side: number): void;
}

/** P03 · per-part damage kinds (X01's six): electric ×1.5 on engines, fire ×0.5. */
export type PartDamageKind = 'bullet' | 'explosion' | 'impact' | 'electric' | 'beam' | 'fire';

/** P03 · options of `breakup.damagePart`. */
export interface PartDamageOpts {
  kind: PartDamageKind;
  /** LOCAL point of the hit (fx, splash centre); default = the part's centre. */
  at?: THREE.Vector3;
  /** Splash radius (m): every other part within it takes amount × (1 − d/r) too (explosive hits). */
  radius?: number;
  /** Who did it ('weapons.cannon20', 'e03', 'sky'…): `planes.partDamage` carries it. */
  source?: string;
}

export interface BlastInfo {
  center: THREE.Vector3; // world
  energy: number; // relative blast energy (fuel-scaled)
  kind: 'total' | 'middle' | 'tail' | 'engine' | 'impact';
}

/**
 * P02 · what an autopilot wants from the player's plane this fixed step (SHOOT DOWN intercept, src/missiles/Intercept):
 * PlaneSystem holds the bank and the flight path, sets the throttle for the speed and opens the speed brake.
 */
export interface AutopilotCmd {
  /** Bank angle to hold (rad, + = right wing down). */
  bank: number;
  /** Flight-path angle to hold (rad, + = climbing). */
  gamma: number;
  /** Airspeed to fly (m/s): the throttle follows it (jets: past dry power the afterburner lights). */
  speed: number;
  /** Speed brake 0..1 (jets; ignored by civil planes). */
  brake: number;
}

/** P02 · the autopilot hook: called every fixed step with the body's position + velocity (LOCAL, live); fill `out`
 * and return true to fly this step, false to leave the controls to the pilot. */
export type AutopilotFn = (dt: number, pos: { x: number; y: number; z: number }, vel: { x: number; y: number; z: number }, out: AutopilotCmd) => boolean;

/**
 * T7-N05 · Mayday failures on the player's flight (`PlaneSystem.failures`, written by src/features/mayday; null = a
 * healthy plane, reset by every new flight). Multipliers are 1 when the system works.
 */
export interface PlaneFailures {
  /** Pitch / roll authority × (hydraulics gone: 0.35). */
  ctl: number;
  /** Stick lag (s) before the surfaces follow (hydraulics: 0.6). */
  lag: number;
  /** Rudder authority × (tail torn: 0). */
  yaw: number;
  /** Fixed sideslip the torn tail holds (rad, + = nose left of the flight path; tail: 3°). */
  slip: number;
  /** Engine thrust × (fuel out: 1 → 0 over 20 s). */
  thrust: number;
  /** Hydraulics gone: G free-falls the gear in `gearS` s and it never comes back up. */
  gearFreeFall: boolean;
  gearS: number;
  /** Extra drag coefficient (the glide autopilot's spoilers / dirty configuration to lose height): 0 = clean. */
  drag: number;
}
