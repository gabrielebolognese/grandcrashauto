import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../config';
import { RAPIER, G, groups, BodyInterpolator } from '../core/Physics';
import { approach, clamp, damp, DEG, lerp, smoothstep, len3, len2 } from '../core/math';
import { reportError } from '../core/debugOverlay';
import type { FlightSnapshot, GameContext, IPlaneSystem, PlaneCameraTarget, TrailHandle } from '../game/contracts';
import {
  ALL_PLANE_TYPES, JET_TYPES, PLANE_TYPES, isJet, isSpecialPlane, type CrashOutcome, type ImpactInfo, type ImpactSurface, type PlaneEngineInfo, type PlaneEngineState,
  type PlaneEngineStatus, type PlaneState, type PlaneTypeId, type PlaneVisual, type TrackedPlane, type WreckPiece, type AutopilotCmd, type AutopilotFn,
  type PlaneFailures,
} from './types';
import { FloatGear, type FloatCfg } from './FloatGear';
import { FlightModel, ceilingOf, defaultInputs, jetCfg, planeCfg, speedPush, type FlightInputs, type JetCfg, type PlaneCfg } from './FlightModel';
import { PlaneGear } from './PlaneGear';
import { TempAirfield, airfieldFromCity, shiftAirfield, type AirfieldInfo } from './airfield';
import { AvionicsBlackout, registerBlackoutCommands } from './Blackout';
import { JetBlast } from './JetBlast';
import type { IRewindable } from '../replay/rewind/types';

/**
 * Flyable planes (SPEC-PART2 §4–§9, §11 flow; SPEC-PART3 §2/§6 geography, weather, night lights). Owner: flight.
 *
 *  - Parked planes: one per type on the airport stands (CityData.airport, or a temporary test airfield until the
 *    world ships one). Static fixed-body colliders + LOD; they stay where the player leaves them.
 *  - Boarding/exit, the player plane (one Rapier dynamic body, compound collider, raycast gear), the flight model
 *    (FlightModel.ts), engines (spool, explosions, fire trails, spread, tear-off), out-of-map over the ocean,
 *    destruction commands (whole / middle / tail) via the breakup system, crash flow and PlaneState.
 *  - Floating origin: bodies, interpolators and scene roots shift automatically; cached stand/runway/parked poses are
 *    shifted in the 'originShift' handler.
 * Debug: `?plane=prop|bizjet|airliner|jumbo` spawns into that plane on the runway after autostart, `&air` at 500 m.
 */

export function emptyPlaneState(): PlaneState {
  return {
    type: null, phase: 'none',
    position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), velocity: new THREE.Vector3(), forward: new THREE.Vector3(0, 0, 1),
    airspeed: 0, airspeedKmh: 0, groundSpeedKmh: 0, altitude: 0, altitudeAgl: 0, verticalSpeed: 0, heading: 0, pitch: 0, bank: 0, aoa: 0,
    throttle: 0, flaps: 0, gear: 1, onGround: true, brake: false, stall: false, stallWarning: false,
    rotationSpeedKmh: 0, stallSpeedKmh: 0, engines: [], assisted: true,
    outOfMap: { state: 'ok', countdown: 0, distance: 0, failed: 0, total: 0 },
    damage: { tailLost: false, split: false, drag: 0 },
    canExit: false,
    blackout: 0,
    afterburner: 0,
    speedBrake: 0,
    mach: 0,
    hook: 0,
  };
}

interface Parked {
  type: PlaneTypeId;
  visual: PlaneVisual;
  body: RAPIER_T.RigidBody | null;
  pos: THREE.Vector3; // ground point under the CoM
  yaw: number;
  occupied: boolean;
  lod: number;
  lights: number;
}

interface EngineRt {
  drag: { point: THREE.Vector3; cdA: number };
  info: PlaneEngineInfo;
  st: PlaneEngineState;
  propAngle: number;
  propSpeed: number;
  windmill: boolean;
  trail: TrailHandle | null;
  trailSize: number;
  spreadAt: number;
  spreadWill: boolean;
  spread: boolean;
  tearAt: number;
}

// ASK-T2 · T2-N05 rewind block of the flown plane (src/replay/rewind/types.ts): ABSOLUTE pose (the rewind ring only
// shifts its own blocks), flight controls, engines alive, structurally intact. No fuel model exists (fuel = blast size).
const RW_FLAGS = 0; // 1 = flying a body · 2 = structurally intact · 4 = on the ground · 8 = crashed
const RW_TYPE = 1;
const RW_POS = 2;
const RW_Q = 5;
const RW_LV = 9;
const RW_AV = 12;
const RW_THR = 15;
const RW_GEAR = 16; // gearPos, gearTarget
const RW_FLAPS = 18; // flaps, flapsTarget
const RW_ENG = 20; // bit i = engine i+1 ok
const RW_SPOOL = 21;
const RW_AIRT = 22;
const RW_AB = 23;
const RW_FLOATS = 24;
const _rwP = new THREE.Vector3();
const _rwD = new THREE.Vector3();
const _rwQ = new THREE.Quaternion();
const _rwV: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _rwR: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };

type SpawnWhere = 'parked' | 'stand' | 'runway' | 'air' | 'catapult'; // SH04: catapult = on a carrier deck (launchFrom)

/** SH02: the BOARD candidate type of a ship (not a plane type: board() routes it to shipBoard). */
export const SHIP_BOARD = 'ship' as unknown as PlaneTypeId;
/** P05: the BOARD candidate type of a helicopter (board() routes it to heliBoard). */
export const HELI_BOARD = 'heli' as unknown as PlaneTypeId;
/** SH05 classifyTouchdown temps (deck velocity, a Rapier read) */
const _tdV = new THREE.Vector3();
const _tdL = { x: 0, y: 0, z: 0 };
/** P07: setTranslation target of the updraft lift (written and passed at once). */
const _lt = { x: 0, y: 0, z: 0 };
const UP = new THREE.Vector3(0, 1, 0);
const ZERO = new THREE.Vector3();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _m = new THREE.Matrix4();
/** Reused Rapier getter targets (no target = a new object per call). _rt/_rv/_rr: read at once, never kept across
 *  calls. _ft/_fv: fixedUpdate's body pose, alive for the whole step (nothing else may use them). */
const _rt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _rv: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _rr: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const _ft: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _fv: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _catE = new THREE.Euler(0, 0, 0, 'YXZ');
const _catQ = new THREE.Quaternion();
const _catZ: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };

/** SH04 · a jet riding a carrier deck: LOCAL position, yaw (0 = +Z), pitch (+ = nose up), velocity (m/s). */
export interface CatapultPose {
  pos: THREE.Vector3;
  yaw: number;
  pitch: number;
  vel: THREE.Vector3;
}
/** Fills `out` for this fixed step; false = the shuttle lets go (fly on with out.vel). */
export type CatapultFollow = (dt: number, out: CatapultPose) => boolean;
const KMH = 3.6;
/** A live tunable read from a feature config block (Record<string, unknown>), else the default. */
const cfgNum = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);

export class PlaneSystem implements IPlaneSystem {
  readonly name = 'planes';
  active = false;
  readonly state: PlaneState = emptyPlaneState();
  visual: PlaneVisual | null = null;
  cameraTarget: PlaneCameraTarget | null = null;
  boardCandidate: { type: PlaneTypeId; name: string } | null = null;
  /**
   * SH02 (ships): a ship's boarding point near the car becomes the BOARD prompt when no parked plane is in reach (its
   * candidate type is SHIP_BOARD); F → board() hands it over. Set by the ships feature.
   */
  shipBoard: { near(car: THREE.Vector3): string | null; board(): boolean } | null = null;
  /** P05: a parked / low-hovering helicopter within reach of the car (set by the heli feature). */
  heliBoard: { near(car: THREE.Vector3): string | null; board(): boolean } | null = null;
  crashed = false;
  crashTime = 0;
  inCockpitSequence = false;

  // world data
  private parked = new Map<PlaneTypeId, Parked>();
  private airfield: AirfieldInfo | null = null;
  private tempField: TempAirfield | null = null;
  private ray: RAPIER_T.Ray | null = null;

  // current flight
  private type: PlaneTypeId | null = null;
  private rec: Parked | null = null;
  private cfg: PlaneCfg | null = null;
  private body: RAPIER_T.RigidBody | null = null;
  private gear: PlaneGear | null = null;
  /** P07 float gear (seaplane floats / flying-boat hull): null for land planes. */
  private floatGear: FloatGear | null = null;
  /**
   * P07 · rising air (thermals, ridge lift; the aircraft feature sets it): m/s of updraft at a LOCAL point for the type
   * flown (0 = still air). The air mass carries the plane up (its aero sees the same airflow), so the assists don't
   * fight it. `airLift` = this step's value (the variometer / V/S add it).
   */
  liftAt: ((x: number, y: number, z: number, type: PlaneTypeId) => number) | null = null;
  airLift = 0;
  /** T7-N05 Mayday: failures on this flight (hydraulics, fuel, torn tail); null = healthy. Reset by every new flight. */
  failures: PlaneFailures | null = null;
  /** T7-N05 Mayday: F / EXIT after a belly slide = evacuate (true = handled, exit() does nothing else). */
  exitHook: (() => boolean) | null = null;
  private readonly fLag = { p: 0, r: 0, y: 0 };
  private model: FlightModel | null = null;
  private interp = new BodyInterpolator();
  private inputs: FlightInputs = defaultInputs();
  private engines: EngineRt[] = [];
  private tracked: TrackedPlane | null = null;
  private colliderByPart = new Map<string, RAPIER_T.Collider>();
  private lostParts = new Set<string>();
  private throttle = 0;
  private flaps = 0.5;
  private flapsTarget = 0.5;
  /** Test hook: force a flap setting (null = automatic schedule). */
  flapsOverride: number | null = null;
  private gearPos = 1;
  private gearTarget = 1;
  private gearCollapsed = false;
  private autoGearUpDone = false;
  private manualGearT = -99;
  private autoGearUpT = -99;
  private parking = true;
  private holdStillT = 0;
  private onGround = true;
  private agl = 0;
  private groundY = 0;
  private airborneT = 0;
  private maxAglAir = 0;
  private simTime = 0;
  private split = false;
  private tailLost = false;
  private tailT = 0;
  private tailExplodeAt = Infinity;
  private tailTrails: TrailHandle[] = [];
  /** Fire escalation (user idea): 0..1 engulf level from several burning engines; stages 1 engulf, 2 dismantle, 3 structural failure. */
  private engulf = 0;
  private engulfStage = 0;
  private engulfTrails: TrailHandle[] = [];
  /** Fire points from re-pressing burning engines, parts carrying a spread fire spot, reusable HUD meter. */
  private firePoints = 0;
  private fireSpotParts = new Set<string>();
  private fireMeterState = { points: 0, needed: 1 };
  /** Fire disintegration countdown (s), current wait, pieces broken so far, wreck hit the ground/water. */
  private breakNextT = Infinity;
  private breakInterval = 0;
  private breakCount = 0;
  private wreckImpact = false;
  /** Crippled-fall ramp: seconds falling while doomed, and the gravity scale currently applied. */
  private fallT = 0;
  /** Piece the player chose to follow with the Switch-part button (overrides the automatic wreck camera). */
  private manualPiece: WreckPiece | null = null;
  private fallG = 0;
  private tailStage = 0;
  private damageDrag = 0;
  private assistPenalty = 0;
  private sideDrag: { point: THREE.Vector3; cdA: number }[] = [];
  private dragList: { point: THREE.Vector3; cdA: number }[] = [];
  private cockpitPiece: WreckPiece | null = null;
  private cockpitEyePart = new THREE.Vector3();
  private cockpitPartName = 'cockpit';
  private middleSplitT = -99;
  private camPiece: WreckPiece | null = null;
  private preferPiece: WreckPiece | null = null;
  private camRestT = 0;
  private lastPieces: WreckPiece[] = [];
  private submergedT = 0;
  private stallWarnOn = false;
  private oom = { state: 'ok' as 'ok' | 'warning' | 'failing', countdown: 0, distance: 0, failT: 0, nextT: 0, failed: 0, lastEngineT: -1, aglAtLast: 0, liftScale: 1, checkT: 0 };
  private turbT = 0;
  private buffet = 0;
  private buffetT = 0;
  private shakeT = 0;
  private busy = false;
  private pending: { type: PlaneTypeId; air: boolean } | null = null;
  /**
   * Where R / Respawn puts this flight back: the spot the plane was boarded from (LOCAL; shifted). `remote` = a
   * `startAt` pose (S02 stands at every airport, SH04 deck spots): the caller keeps a static copy of the plane there.
   * null = the type's home stand.
   */
  private departure: { type: PlaneTypeId; p: THREE.Vector3; yaw: number; remote: boolean } | null = null;
  /** SH04: riding a carrier deck / catapult (launchFrom): the body is kinematic and follows this until it lets go. */
  private catapult: CatapultFollow | null = null;
  private readonly catOut: CatapultPose = { pos: new THREE.Vector3(), yaw: 0, pitch: 0, vel: new THREE.Vector3() };
  /** Set right before startFlight by respawn / retry / startAt: the departure survives that restart. */
  private keepDeparture = false;
  private instT = 0;
  private lightsKey = -1;
  private lodLevel = -1;
  private readonly target: PlaneCameraTarget = { object: new THREE.Object3D(), kind: 'plane', size: 10, velocity: new THREE.Vector3() };
  private readonly propAngles: number[] = [];
  private readonly instEngines: PlaneEngineStatus[] = [];
  /** E03 radome strike: dark glass, dead HUD, no stall warning, then a reboot (`blackout(s)`). */
  private readonly avionics: AvionicsBlackout;
  /** P01: the exhaust throws what stands behind a plane near the ground (`jetBlast` getter for agent state). */
  private readonly blast: JetBlast;
  // ── P01 fighter jets ──
  private jet: JetCfg | null = null;
  /** Afterburner level 0..1 (spools with the throttle past 92 %), lit flag (event edges), speed brake 0..1, hook 0..1. */
  private ab = 0;
  private abLit = false;
  private speedBrake = 0;
  /** P06: bomb-bay doors shown 0 shut … 1 open (the bomber feature animates it while you fly the Stormcrow). */
  bayDoors = 0;
  /** P07 cargo ramp: 0 shut … 1 down, animated toward rampTarget over CONFIG.planes.cargo.ramp.openS (drag while down). */
  rampOpen = 0;
  rampTarget = 0;
  private hookPos = 0;
  private hookTarget = 0;
  private machOver = false;
  private roosterT = 0;
  /** Pad BOOST held: full afterburner while held (jets feature). */
  abBoost = false;
  /** Pad BRAKE / phone SPEED BRAKE held, or seconds left of the `speedbrake N` command (jets feature / P02 autopilot). */
  speedBrakeHeld = false;
  speedBrakeTimer = 0;
  /** Cook-off queue: loaded stores going off one by one after a jet explodes (event `cookOff`). */
  private cookOffs: { t: number; dx: number; dy: number; dz: number; r: number }[] = [];
  private cookT = 0;
  private cookFrom: THREE.Object3D | null = null;
  private readonly cookPos = new THREE.Vector3();
  private readonly cookVel = new THREE.Vector3();

  constructor(private ctx: GameContext) {
    this.avionics = new AvionicsBlackout(ctx);
    this.blast = new JetBlast(ctx);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  /** ms spent in init (debug). */
  initMs = 0;

  init(): void {
    const { ctx } = this;
    const t0 = performance.now();
    this.ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    this.setupAirfield();
    for (const type of ALL_PLANE_TYPES) {
      try {
        const visual = ctx.planeModels.create(type);
        ctx.engine.scene.add(visual.root);
        const st = this.standFor(type);
        const rec: Parked = { type, visual, body: null, pos: st.p.clone(), yaw: st.yaw, occupied: false, lod: -1, lights: -1 };
        this.parked.set(type, rec);
        this.placeParked(rec);
      } catch (err) {
        reportError(`[planes] could not create ${type}`, err);
      }
    }
    ctx.events.on('originShift', ({ delta }) => this.onOriginShift(delta.x, delta.z));
    try {
      registerBlackoutCommands(ctx);
    } catch (err) {
      reportError('[planes] blackout commands', err);
    }
    const params = new URLSearchParams(location.search);
    const p = params.get('plane') as PlaneTypeId | null;
    if (p && (ALL_PLANE_TYPES as readonly string[]).includes(p)) this.pending = { type: p, air: params.has('air') };
    this.initMs = performance.now() - t0;
  }

  dispose(): void {
    this.teardownFlight();
    this.avionics.dispose();
    this.blast.dispose();
    for (const rec of this.parked.values()) {
      this.ctx.physics.removeBody(rec.body);
      this.ctx.engine.scene.remove(rec.visual.root);
      rec.visual.dispose();
    }
    this.parked.clear();
    this.tempField?.dispose();
    this.tempField = null;
  }

  private setupAirfield(): void {
    const ap = this.ctx.world.data?.airport;
    if (ap && ap.stands?.length) {
      this.tempField?.dispose();
      this.tempField = null;
      this.airfield = airfieldFromCity(ap);
    } else if (!this.tempField) {
      this.tempField = new TempAirfield(this.ctx);
      this.airfield = this.tempField.info;
    }
    if (this.airfield) this.addJetStands(this.airfield);
  }

  /**
   * P01 fallback jet stands, only for an airfield without them (the temporary test airfield): S02's home airport has
   * three hardened jet shelters, which win. 3 stands 45 m apart, starting 70 m beyond the jumbo stand along the apron
   * edge (the line through the civil stands), facing the same way. They live in AirfieldInfo, so shiftAirfield moves
   * them with the floating origin.
   */
  private addJetStands(af: AirfieldInfo): void {
    const civil = af.stands.filter((x) => !isJet(x.type));
    if (!civil.length) return;
    const big = civil.find((x) => x.type === 'jumbo') ?? civil[civil.length - 1];
    const first = civil[0];
    const dir = _v.set(big.p.x - first.p.x, 0, big.p.z - first.p.z);
    if (dir.lengthSq() < 1) dir.set(-Math.cos(big.yaw), 0, Math.sin(big.yaw)); // the stand's right side
    dir.normalize();
    JET_TYPES.forEach((t, i) => {
      if (af.stands.some((x) => x.type === t)) return;
      const d = 70 + 45 * i;
      af.stands.push({ type: t, p: new THREE.Vector3(big.p.x + dir.x * d, big.p.y, big.p.z + dir.z * d), yaw: big.yaw });
    });
  }

  private standFor(type: PlaneTypeId): { p: THREE.Vector3; yaw: number } {
    const s = this.airfield?.stands.find((x) => x.type === type) ?? (isJet(type) ? undefined : this.airfield?.stands[PLANE_TYPES.indexOf(type)]);
    if (s) return s;
    return { p: new THREE.Vector3(ALL_PLANE_TYPES.indexOf(type) * 80, 0, -600), yaw: Math.PI };
  }

  private onOriginShift(dx: number, dz: number): void {
    if (this.airfield) shiftAirfield(this.airfield, dx, dz);
    for (const rec of this.parked.values()) {
      rec.pos.x -= dx;
      rec.pos.z -= dz;
    }
    if (this.departure) {
      this.departure.p.x -= dx;
      this.departure.p.z -= dz;
    }
  }

  // ─────────────────────────────── helpers ───────────────────────────────
  /**
   * Ground (or water surface) height below (x, z), searching down from `fromY`. Rapier only sees colliders after a
   * physics step, so callers that know the expected height (stands, runway) pass it as `fallback`.
   */
  private groundAt(x: number, z: number, fromY: number, fallback = -Infinity): number {
    const { physics, world, terrain } = this.ctx;
    let gy = -Infinity;
    const ray = this.ray;
    if (ray) {
      ray.origin.x = x;
      ray.origin.y = fromY;
      ray.origin.z = z;
      ray.dir.x = 0;
      ray.dir.y = -1;
      ray.dir.z = 0;
      const hit = physics.world.castRay(ray, 600, true, undefined, groups(G.ALL, G.WORLD));
      if (hit) gy = fromY - hit.timeOfImpact;
    }
    if (gy === -Infinity) {
      try {
        gy = world.groundHeightAt(x, z);
      } catch {
        gy = 0;
      }
      gy = Math.max(gy, fallback);
    }
    try {
      const w = terrain?.waterAt?.(x, z);
      if (w !== null && w !== undefined) gy = Math.max(gy, w);
    } catch {
      /* terrain not ready */
    }
    return gy;
  }

  private offshore(x: number, z: number): number {
    const { world, terrain } = this.ctx;
    try {
      return world.oceanDistance?.(x, z) ?? terrain.oceanDistance(x, z);
    } catch {
      return 0;
    }
  }

  private fadeThen(cb: () => void): void {
    let done = false;
    const run = () => {
      if (done) return;
      done = true;
      try {
        cb();
      } catch (err) {
        reportError('[planes] transition failed', err);
      } finally {
        this.busy = false;
      }
    };
    this.busy = true;
    try {
      this.ctx.ui.fade(run);
    } catch {
      run();
    }
    window.setTimeout(run, 1500);
  }

  private createColliders(body: RAPIER_T.RigidBody, visual: PlaneVisual, dynamic: boolean, type: PlaneTypeId): void {
    const { physics } = this.ctx;
    const mass = planeCfg(type).mass;
    for (const part of visual.parts) {
      if (dynamic && part.kind === 'gear') continue; // raycast wheels do the gear
      const h = part.halfExtents;
      if (!(h.x > 0.01 && h.y > 0.01 && h.z > 0.01)) continue;
      let desc = RAPIER.ColliderDesc.cuboid(h.x, h.y, h.z)
        .setTranslation(part.boxCenter.x, part.boxCenter.y, part.boxCenter.z)
        .setDensity(0)
        .setFriction(0.5)
        .setRestitution(0.05);
      if (dynamic) {
        desc = desc
          .setCollisionGroups(groups(G.PLANE, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.DEBRIS | G.PLANE))
          .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
          .setContactForceEventThreshold(mass * CONFIG.planes.contactForceFactor);
      } else {
        desc = desc.setCollisionGroups(groups(G.PARKED, G.ALL));
      }
      const col = physics.world.createCollider(desc, body);
      if (dynamic) {
        physics.tag(col, { kind: 'plane', material: 'metal', data: { part: part.name } });
        this.colliderByPart.set(part.name, col);
      } else {
        physics.tag(col, { kind: 'staticProp', material: 'metal', data: { parkedPlane: type, part: part.name } });
      }
    }
  }

  /** Put a parked plane at rec.pos/yaw on the ground with a fixed collider. */
  private placeParked(rec: Parked): void {
    const { physics } = this.ctx;
    physics.removeBody(rec.body);
    rec.body = null;
    // P06: AI types (the bomber) are never parked: "parking" one takes it out of the scene
    if (isSpecialPlane(rec.type)) { // P06 bomber + P07 extras
      rec.visual.root.removeFromParent();
      rec.lights = -1;
      return;
    }
    const cfg = planeCfg(rec.type);
    const gy = this.groundAt(rec.pos.x, rec.pos.z, rec.pos.y + 60, rec.pos.y);
    rec.pos.y = gy;
    const y = gy + PlaneGear.restHeight(rec.visual, cfg);
    const root = rec.visual.root;
    root.position.set(rec.pos.x, y, rec.pos.z);
    root.quaternion.setFromAxisAngle(UP, rec.yaw);
    rec.visual.setControls({ aileron: 0, elevator: 0, rudder: 0, flaps: 0, gear: 1, propAngle: rec.visual.engines.map(() => 0) });
    const body = physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(root.position.x, root.position.y, root.position.z).setRotation(root.quaternion),
    );
    this.createColliders(body, rec.visual, false, rec.type);
    rec.body = body;
    rec.lights = -1;
  }

  /** P06: the flyable record of a type; AI types (the bomber) get theirs on first use, out of the scene. */
  private recOf(type: PlaneTypeId): Parked | undefined {
    let rec = this.parked.get(type);
    if (rec || !isSpecialPlane(type)) return rec;
    try {
      const visual = this.ctx.planeModels.create(type);
      rec = { type, visual, body: null, pos: new THREE.Vector3(), yaw: 0, occupied: false, lod: -1, lights: -1 };
      this.parked.set(type, rec);
    } catch (err) {
      reportError(`[planes] could not create ${type}`, err);
    }
    return rec;
  }

  // ─────────────────────────────── flight start / end ───────────────────────────────
  private startFlight(type: PlaneTypeId, where: SpawnWhere, pose?: { pos: THREE.Vector3; dir: THREE.Vector3; speed?: number }, leave = false): void {
    const { ctx } = this;
    const keep = this.keepDeparture;
    this.keepDeparture = false;
    const rec = this.recOf(type);
    if (!rec) return;
    // R / Respawn comes back here: where it was boarded (a Spawn spot, its stand), else its home stand
    if (!keep) this.departure = where === 'parked' ? { type, p: rec.pos.clone(), yaw: rec.yaw, remote: false } : null;
    // G03 swap (switchType / board): the plane flown until now flies on, empty; rec may get a fresh visual here
    if (leave && pose) this.leaveInSky({ pos: pose.pos, span: rec.visual.dims.span });
    const prev = this.rec;
    this.teardownFlight();
    if (prev && prev !== rec) {
      // switching planes: the previous one goes back to its stand
      const st = this.standFor(prev.type);
      prev.pos.copy(st.p);
      prev.yaw = st.yaw;
      prev.occupied = false;
      this.placeParked(prev);
    }
    ctx.physics.removeBody(rec.body);
    rec.body = null;
    rec.occupied = true;
    const visual = rec.visual;
    visual.repair();
    if (!visual.root.parent) ctx.engine.scene.add(visual.root);
    const cfg = planeCfg(type);
    const model = new FlightModel(type, visual);
    this.type = type;
    this.rec = rec;
    this.cfg = cfg;
    this.jet = jetCfg(type);
    this.ab = 0;
    this.abLit = false;
    this.speedBrake = 0;
    this.speedBrakeTimer = 0;
    this.bayDoors = 0;
    this.rampOpen = this.rampTarget = 0;
    this.hookPos = this.hookTarget = 0;
    this.machOver = false;
    this.cookOffs.length = 0;
    this.visual = visual;
    this.model = model;

    // Pose.
    const pos = new THREE.Vector3();
    let yaw = rec.yaw;
    const vel = new THREE.Vector3();
    let air = false;
    const rest = PlaneGear.restHeight(visual, cfg);
    if (where === 'catapult' && pose) {
      // SH04: on a carrier deck (the caller's follow() moves it from the first step on)
      pos.copy(pose.pos);
      yaw = Math.atan2(pose.dir.x, pose.dir.z);
    } else if (where === 'runway' || where === 'air') {
      const rw = this.takeoffRunway();
      if (where === 'runway' && rw) {
        pos.copy(rw.start).addScaledVector(rw.dir, visual.dims.length * 0.5 + 25);
        yaw = Math.atan2(rw.dir.x, rw.dir.z);
        pos.y = this.groundAt(pos.x, pos.z, rw.start.y + 60, rw.start.y) + rest;
      } else if (pose) {
        air = true;
        pos.copy(pose.pos);
        const d = _v.copy(pose.dir).setY(0);
        if (d.lengthSq() < 1e-6) d.set(0, 0, 1);
        d.normalize();
        yaw = Math.atan2(d.x, d.z);
        vel.copy(d).multiplyScalar(pose.speed ?? cfg.cruiseKmh / KMH);
      } else {
        air = true;
        const dir = rw ? rw.dir : new THREE.Vector3(-1, 0, 0);
        const from = rw ? rw.start : new THREE.Vector3(-1100, 0, -300);
        pos.copy(from).addScaledVector(dir, -9000);
        yaw = Math.atan2(dir.x, dir.z);
        pos.y = Math.max(0, this.groundAt(pos.x, pos.z, 1500)) + 500;
        vel.set(Math.sin(yaw), 0, Math.cos(yaw)).multiplyScalar(cfg.cruiseKmh / KMH);
      }
    } else {
      const p = where === 'stand' ? this.standFor(type).p : rec.pos;
      if (where === 'stand') yaw = this.standFor(type).yaw;
      pos.set(p.x, 0, p.z);
      pos.y = this.groundAt(pos.x, pos.z, p.y + 60, p.y) + rest + 0.03;
    }
    _q.setFromAxisAngle(UP, yaw);

    // Body.
    const gScale = CONFIG.planes.gravity / Math.abs(CONFIG.physics.gravity || -9.81);
    const I = model.inertia;
    const body = ctx.physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(pos.x, pos.y, pos.z)
        .setRotation(_q)
        .setLinvel(vel.x, vel.y, vel.z)
        .setCanSleep(false)
        .setCcdEnabled(true)
        .setGravityScale(gScale)
        .setLinearDamping(0)
        .setAngularDamping(0)
        .setAdditionalMassProperties(cfg.mass, { x: 0, y: 0, z: 0 }, { x: I.x, y: I.y, z: I.z }, { x: 0, y: 0, z: 0, w: 1 }),
    );
    this.colliderByPart.clear();
    this.lostParts.clear();
    this.createColliders(body, visual, true, type);
    this.body = body;
    this.gear = new PlaneGear(ctx.physics, body, visual, cfg, cfg.mass);
    const fcfg = (cfg as { float?: FloatCfg }).float;
    this.floatGear = visual.floats && fcfg ? new FloatGear(visual, cfg.mass, fcfg) : null;
    this.interp.reset(body);
    visual.root.position.set(pos.x, pos.y, pos.z);
    visual.root.quaternion.copy(_q);

    // Engines.
    this.engines = visual.engines.map((info) => ({
      drag: { point: info.thrustPoint.clone(), cdA: 0.1 * Math.PI * Math.max(0.3, info.radius) ** 2 },
      info, st: { status: 'ok', spool: 0, thrust: 0, fire: 0 }, propAngle: 0, propSpeed: 0, windmill: false, trail: null, trailSize: 1,
      spreadAt: Infinity, spreadWill: false, spread: false, tearAt: Infinity,
    }));
    this.state.engines = this.engines.map((e) => e.st);
    this.propAngles.length = this.engines.length;
    this.instEngines.length = this.engines.length;

    // Flight state.
    this.inputs = defaultInputs();
    this.throttle = 0;
    this.flaps = this.flapsTarget = air ? 0 : 0.5;
    this.gearPos = this.gearTarget = air && cfg.retractable ? 0 : 1;
    this.gearCollapsed = false;
    this.autoGearUpDone = air;
    this.manualGearT = -99;
    this.parking = !air && where !== 'runway' && where !== 'catapult';
    this.holdStillT = 0;
    this.onGround = !air;
    this.airborneT = air ? 5 : 0;
    this.maxAglAir = air ? 500 : 0;
    this.split = false;
    this.tailLost = false;
    this.tailT = 0;
    this.tailExplodeAt = Infinity;
    this.tailStage = 0;
    this.damageDrag = 0;
    this.assistPenalty = 0;
    this.engulf = 0;
    this.engulfStage = 0;
    this.firePoints = 0;
    this.fireSpotParts.clear();
    this.wingFail = null;
    this.gearLock = null;
    this.failures = null; // T7-N05: a new flight is a healthy plane
    this.fLag.p = this.fLag.r = this.fLag.y = 0;
    this.breakNextT = Infinity;
    this.breakInterval = 0;
    this.breakCount = 0;
    this.wreckImpact = false;
    this.fallT = 0;
    this.fallG = 0;
    this.sideDrag = [];
    this.cockpitPiece = null;
    this.camPiece = null;
    this.preferPiece = null;
    this.camRestT = 0;
    this.middleSplitT = -99;
    this.lastPieces = [];
    this.submergedT = 0;
    this.crashed = false;
    this.crashTime = 0;
    this.inCockpitSequence = false;
    this.oom = { state: 'ok', countdown: 0, distance: 0, failT: 0, nextT: 0, failed: 0, lastEngineT: -1, aglAtLast: 0, liftScale: 1, checkT: 0 };
    this.lightsKey = -1;
    this.lodLevel = -1;
    if (air) {
      // Cruise power: the throttle whose speed is the spawn speed (speed response) — never less than level flight needs.
      const v0 = vel.length() > 1 ? vel.length() : cfg.cruiseKmh / KMH;
      const thr = Math.max(this.levelThrottle(v0), this.throttleForSpeed(v0));
      this.throttle = thr;
      for (const e of this.engines) e.st.spool = thr;
    }
    this.prepareCockpitEye(visual);

    // Breakup tracking.
    this.tracked = this.makeTracked(type, visual, body);
    this.tracked.floating = !!this.floatGear; // P07: floats / the hull carry it on water (breakup water forces off)
    try {
      ctx.breakup.track(this.tracked);
    } catch (err) {
      reportError('[planes] breakup.track failed', err);
    }
    this.active = true;
    if (ctx.game.mode !== 'plane') ctx.game.setMode('plane');
    this.updateCameraTarget();
    try {
      ctx.cameraRig.snap();
    } catch {
      /* camera not ready */
    }
    ctx.events.emit('planeSpawned', { type, inAir: air });
  }

  /** The throttle the speed response maps to airspeed v (m/s). */
  private throttleForSpeed(v: number): number {
    const m = this.model;
    if (!m) return 0.6;
    const vMin = m.vStall * CONFIG.planes.speedResponse.minStall;
    const J = this.jet;
    if (J) {
      // P01: dry power up to dryTopFrac × top (throttle 0..0.92), the afterburner above it (0.92..1)
      const vDry = Math.max(vMin + 1, m.vTop * J.dryTopFrac);
      if (v <= vDry) return clamp((0.92 * (v - vMin)) / Math.max(1, vDry - vMin), 0.15, 0.92);
      return clamp(0.92 + (0.08 * (v - vDry)) / Math.max(1, m.vTop - vDry), 0.92, 1);
    }
    return clamp((v - vMin) / Math.max(1, m.vTop - vMin), 0.15, 1);
  }

  private levelThrottle(v: number): number {
    const m = this.model;
    const cfg = this.cfg;
    if (!m || !cfg) return 0.6;
    const q = 0.5 * m.rho * v * v;
    const cl = (cfg.mass * CONFIG.planes.gravity) / (q * m.S);
    const mach = v / m.vTop - 0.75;
    const cd = cfg.cd0 + m.k * cl * cl + (mach > 0 ? cfg.waveDrag * mach * mach : 0) + 0.004;
    const D = q * m.S * cd;
    const n = Math.max(1, this.engines.length);
    const T = cfg.thrust * n * this.lapse(v) * 0.98;
    const thr = clamp((D / Math.max(1, T) - cfg.idle) / (1 - cfg.idle), 0.15, 1);
    return this.jet && thr > 0.92 ? 0.95 : thr; // jets: past full dry power the afterburner lights
  }

  private takeoffRunway(): { start: THREE.Vector3; dir: THREE.Vector3 } | null {
    const rw = this.airfield?.runways[0];
    if (!rw) return null;
    const dir = _v.copy(rw.b).sub(rw.a).setY(0).normalize().clone();
    const beyondA = this.offshore(rw.a.x - dir.x * 4000, rw.a.z - dir.z * 4000);
    const beyondB = this.offshore(rw.b.x + dir.x * 4000, rw.b.z + dir.z * 4000);
    // Take off toward the sea: start at the end farther from the ocean.
    if (beyondB >= beyondA) return { start: rw.a.clone(), dir };
    return { start: rw.b.clone(), dir: dir.negate() };
  }

  private prepareCockpitEye(visual: PlaneVisual): void {
    const part = visual.partByName.cockpit ?? visual.partByName.nose ?? visual.parts[0];
    this.cockpitPartName = part?.name ?? 'cockpit';
    if (!part) return;
    _m.compose(part.object.position, part.object.quaternion, part.object.scale).invert();
    this.cockpitEyePart.copy(visual.cockpitEye).applyMatrix4(_m);
  }

  private makeTracked(type: PlaneTypeId, visual: PlaneVisual, body: RAPIER_T.RigidBody): TrackedPlane {
    const self = this;
    const t: TrackedPlane = {
      type,
      visual,
      body,
      brokenJoints: new Set<string>(),
      isGearDown: () => self.gearPos >= 0.98 && !self.gearCollapsed && !!self.gear && self.gear.wheels.some((w) => w.alive),
      onGearCollapse: () => self.onGearCollapse(t),
      onPartsLost: (parts) => self.onPartsLost(t, parts),
      onSplit: (pieces, cockpit) => self.onSplit(t, pieces, cockpit),
      onCrash: (outcome, info) => self.onCrash(t, outcome, info),
    };
    return t;
  }

  /** Remove the player plane's body/gear/trails and tracking (does NOT re-park it). */
  /** Crashed planes left in the world (user request): visual + main body, root follows the body until it settles. */
  private wrecks: { visual: PlaneVisual; body: RAPIER_T.RigidBody | null; t: number; tracked: TrackedPlane }[] = [];
  /** G03: fires of airframes handed to the sky (they fly on with it), stopped once that sky plane is gone. */
  private skyFires: { h: TrailHandle; id: number }[] = [];
  private skyFireT = 0;
  /** G03: the breakup records of handed-over airframes (what they had shed before), budgeted like the wrecks. */
  private shed: TrackedPlane[] = [];

  /** G03: an intact plane in the air, and T2's leave-behind is on (Become's ghost planes): it can fly on without you. */
  private canLeaveBehind(): boolean {
    const { ctx } = this;
    const body = this.body;
    if (!this.active || !this.type || !this.rec || !this.visual || !this.tracked || !body) return false;
    if (this.wrecked || this.inCockpitSequence || this.onGround || ctx.features.become?.leaveBehind !== true || !ctx.skyTraffic) return false;
    if (!ctx.physics.world.bodies.contains(body.handle)) return false;
    const B = CONFIG.features.become ?? {};
    const lv = this.frozenAt?.lv ?? body.linvel();
    const speed = len3(lv.x, lv.y, lv.z);
    return this.agl >= 6 && (speed >= cfgNum(B.minSpeed, 20) || this.agl >= cfgNum(B.minAgl, 50));
  }

  /**
   * G03 LEAVE-BEHIND (T2 ask): you switched away from an intact plane in the air (Become, a mid-air swap, boarding a
   * sky plane). The REAL airframe — torn parts, broken joints, charring, burning engines and their fires — goes on as a
   * pilotless sky plane (ctx.skyTraffic.adopt; T2's ghost controller noses it into its spiral dive) instead of back to
   * its stand; the stand (and the next flight of the type) gets a fresh airframe, like retireWreck. `next`: where the
   * plane you swap to starts (LOCAL) and its span — the old one slides aside (left, back, down) when the two would
   * touch. Emits 'planes.leftBehind' synchronously. Returns the sky id, or null (nothing handed: it re-parks as before).
   * The caller tears the flight down right after (teardownFlight finds no visual / tracked to repair or untrack).
   */
  private leaveInSky(next: { pos: THREE.Vector3; span: number } | null): number | null {
    const { ctx } = this;
    const sky = ctx.skyTraffic;
    const body = this.body, visual = this.visual, tracked = this.tracked, rec = this.rec, type = this.type;
    if (!sky || !body || !visual || !tracked || !rec || !type || !this.canLeaveBehind()) return null;
    const t = body.translation(), r = body.rotation();
    const lv = this.frozenAt?.lv ?? body.linvel();
    const pos = new THREE.Vector3(t.x, t.y, t.z);
    const quat = new THREE.Quaternion(r.x, r.y, r.z, r.w);
    const vel = new THREE.Vector3(lv.x, lv.y, lv.z);
    const B = CONFIG.features.become ?? {};
    if (next) {
      const need = (visual.dims.span + next.span) * 0.5 + cfgNum(B.swapGap, 22);
      if (next.pos.distanceToSquared(pos) < need * need * 1.6) {
        // left = (fz, 0, -fx) (CLAUDE.md: right = (-cos yaw, 0, sin yaw)); a little back; down, never into the ground
        const f = this.headingDir(_v4);
        const back = visual.dims.length * 0.3;
        pos.x += f.z * need - f.x * back;
        pos.z += -f.x * need - f.z * back;
        pos.y -= Math.min(cfgNum(B.swapDrop, 14), Math.max(0, this.agl - 15));
      }
    }
    // engines still on the airframe that burn (their fires come along); everything else that burns there too
    const burning: number[] = [];
    for (const e of this.engines) {
      if (e.st.status !== 'fire') continue;
      const m = /^engine(\d+)$/.exec(e.info.part);
      if (m && visual.partByName[e.info.part]?.object.parent === visual.root) burning.push(Number(m[1]));
    }
    let id: number;
    try {
      id = sky.adopt({ type, pos, quat, vel, visual, tracked, pilotless: true, burning });
    } catch (err) {
      reportError('[planes] leave-behind: the sky did not take the plane', err);
      return null;
    }
    // from here on the airframe is the sky's: this flight lets go of it
    const W = CONFIG.planes.wreck;
    const rr = (a: number[]) => a[0] + Math.random() * (a[1] - a[0]);
    for (const e of this.engines) {
      if (!e.trail) continue;
      // on the airframe: flies on with it; on an engine that fell off: fades like a wreck fire
      if (visual.partByName[e.info.part]?.object.parent === visual.root) this.skyFires.push({ h: e.trail, id });
      else this.looseFires.push({ h: e.trail, t: 0, life: rr(W.fireHold), fade: rr(W.fireFade), fire: 0.8, size: e.trailSize });
      e.trail = null;
    }
    for (const h of this.tailTrails) this.skyFires.push({ h, id });
    for (const h of this.engulfTrails) this.skyFires.push({ h, id });
    this.tailTrails = [];
    this.engulfTrails = [];
    // a torn half-wing burns "for ever" on your plane: on the ghost it gets a wreck's schedule
    for (const f of this.looseFires) {
      if (f.life !== Infinity) continue;
      f.life = f.t + rr(W.fireHold);
      f.fade = rr(W.fireFade);
    }
    // nobody holds the throttle: the afterburner goes out
    if (this.jet && visual.setAfterburner) for (const e of this.engines) visual.setAfterburner(e.info.index, 0, 0);
    try {
      if (ctx.breakup.handOver) ctx.breakup.handOver(tracked);
      else ctx.breakup.untrack(tracked);
    } catch (err) {
      reportError('[planes] leave-behind: breakup hand-over failed', err);
    }
    this.shed.push(tracked);
    const lvl = ctx.quality.level as 'low' | 'medium' | 'high';
    const max = (W.keep as Record<string, number>)[lvl] ?? 2;
    while (this.shed.length > max) {
      const old = this.shed.shift()!;
      try {
        ctx.breakup.dropRetired?.(old);
      } catch {
        /* already gone */
      }
    }
    this.tracked = null;
    this.visual = null;
    this.frozenAt = null;
    // a fresh airframe of the type for the stand / the next flight
    const fresh = ctx.planeModels.create(type);
    ctx.engine.scene.add(fresh.root);
    rec.visual = fresh;
    rec.lod = -1;
    ctx.events.emit('planes.leftBehind', { skyId: id, type });
    return id;
  }

  /** G03: the fires that flew on with a handed-over airframe go out once its sky plane is gone (2 Hz). */
  private updateSkyFires(realDt: number): void {
    this.skyFireT -= realDt;
    if (this.skyFireT > 0) return;
    this.skyFireT = 0.5;
    const sky = this.ctx.skyTraffic;
    let n = 0;
    for (const f of this.skyFires) {
      const p = sky?.byId(f.id) ?? null;
      if (!p || p.gone) f.h.stop();
      else this.skyFires[n++] = f;
    }
    this.skyFires.length = n;
  }

  /**
   * A crashed plane stays where it is (user request): its visual, main body (still collidable), wreck pieces and fires
   * stay in the world and the fires fade slowly; the stand gets a fresh plane for the next flight. The oldest wrecks
   * beyond the per-quality budget are removed.
   */
  private retireWreck(): void {
    const { ctx } = this;
    const rec = this.rec, visual = this.visual, tracked = this.tracked;
    if (!rec || !visual || !tracked) return;
    const W = CONFIG.planes.wreck;
    const r = (a: number[]) => a[0] + Math.random() * (a[1] - a[0]);
    // the plane's own fires (engines, tail, engulf, wing breaks) burn on and fade instead of being cut
    const keep = (h: TrailHandle | null, size: number) => {
      if (h) this.looseFires.push({ h, t: 0, life: r(W.fireHold), fade: r(W.fireFade), fire: 0.8, size });
    };
    for (const e of this.engines) {
      keep(e.trail, e.trailSize);
      e.trail = null;
    }
    for (const tr of this.tailTrails) keep(tr, NaN);
    this.tailTrails = [];
    for (const tr of this.engulfTrails) keep(tr, NaN);
    this.engulfTrails = [];
    for (const f of this.looseFires) {
      if (f.life !== Infinity) continue;
      f.life = f.t + r(W.fireHold);
      f.fade = r(W.fireFade);
    }
    try {
      ctx.breakup.retire?.(tracked);
    } catch (err) {
      reportError('[planes] breakup.retire failed', err);
    }
    const body = this.body;
    this.body = null; // handed over to the wreck (keeps its colliders: cars still hit it)
    this.colliderByPart.clear();
    this.wrecks.push({ visual, body, t: 0, tracked });
    this.tracked = null;
    this.visual = null;
    // a fresh plane of the same type for the stand / the next flight
    const fresh = ctx.planeModels.create(rec.type);
    ctx.engine.scene.add(fresh.root);
    rec.visual = fresh;
    rec.lod = -1; // the fresh one gets its stand LOD on the next frame (it was left at full detail)
    // budget: the oldest wrecks go
    const lvl = ctx.quality.level as 'low' | 'medium' | 'high';
    const max = (W.keep as Record<string, number>)[lvl] ?? 2;
    while (this.wrecks.length > max) this.dropWreck(this.wrecks.shift()!);
  }

  private dropWreck(w: { visual: PlaneVisual; body: RAPIER_T.RigidBody | null; tracked: TrackedPlane }): void {
    const { ctx } = this;
    try {
      ctx.breakup.dropRetired?.(w.tracked);
    } catch (err) {
      reportError('[planes] breakup.dropRetired failed', err);
    }
    if (w.body) ctx.physics.removeBody(w.body);
    w.visual.dispose();
  }

  private partPrev = new WeakMap<THREE.Object3D, THREE.Vector3>();
  private treeT = 0;
  /**
   * Planes vs trees (user request): every part of the flown plane and of its wreck pieces that is low over the ground
   * mows the trees it crosses — glancing / slow hits knock them over the way the part moves, fast low hits smash them.
   * Each tree takes a little momentum out of the body that hit it. 30 Hz.
   */
  private treeStrikes(visual: PlaneVisual, dt: number): void {
    const { ctx } = this;
    const terrain = ctx.terrain;
    if (!terrain?.hitTrees) return;
    this.treeT += dt;
    if (this.treeT < 1 / 30) return;
    const step = this.treeT;
    this.treeT = 0;
    const S = CONFIG.terrain.scatter;
    for (const p of visual.parts) {
      const o = p.object;
      if (!o.parent || !o.visible) continue;
      o.updateWorldMatrix(true, false);
      const c = _v.copy(p.boxCenter).sub(p.com).applyMatrix4(o.matrixWorld);
      let prev = this.partPrev.get(o);
      if (!prev) this.partPrev.set(o, (prev = c.clone()));
      const vel = _v2.subVectors(c, prev).divideScalar(step);
      prev.copy(c);
      if (vel.lengthSq() < 4 || vel.lengthSq() > 400 * 400) continue; // still (or a teleport)
      let g = -1e9;
      try {
        g = ctx.world.groundHeightAt(c.x, c.z);
      } catch {
        /* no ground info */
      }
      const reach = Math.max(p.halfExtents.x, p.halfExtents.y, p.halfExtents.z);
      if (c.y - reach - g > 14) continue; // above the treetops
      o.matrixWorld.decompose(_v3, _q, _v4);
      const mass = terrain.hitTrees(c, _q, p.halfExtents, vel);
      if (mass <= 0) continue;
      // momentum: the body carrying this part loses a little speed per tree
      const body = this.tracked && this.body && o.parent === visual.root ? this.body : ctx.breakup.pieces.find((w) => w.parts.includes(p.name))?.body ?? null;
      if (!body) continue;
      const m = body.mass();
      const k = Math.min(0.25, (mass * S.treeDrag) / Math.max(1, m));
      const lv = body.linvel();
      body.applyImpulse({ x: -lv.x * k * m, y: 0, z: -lv.z * k * m }, true);
    }
  }

  /** Wreck main bodies: the visual follows its body until it settles, then the body is frozen in place. */
  private updateWrecks(dt: number): void {
    for (const w of this.wrecks) {
      const b = w.body;
      if (!b) continue;
      w.t += dt;
      const t = b.translation(_rt), q = b.rotation(_rr);
      w.visual.root.position.set(t.x, t.y, t.z);
      w.visual.root.quaternion.set(q.x, q.y, q.z, q.w);
      const lv = b.linvel(_rv);
      const slow = lv.x * lv.x + lv.y * lv.y + lv.z * lv.z < 0.3;
      if (!b.isFixed() && (b.isSleeping() || slow || w.t > CONFIG.planes.wreck.settleS)) b.setBodyType(RAPIER.RigidBodyType.Fixed, true);
    }
  }

  private teardownFlight(): void {
    const { ctx } = this;
    this.catapult = null;
    this.blast.reset();
    if ((this.crashed || this.wrecked) && this.visual && this.tracked && this.rec) this.retireWreck();
    // ends intact (re-parked + repaired): a torn half-wing's endless stub fire goes out (wrecks / hand-overs converted theirs)
    for (const f of this.looseFires) {
      if (f.life !== Infinity) continue;
      f.life = f.t;
      f.fade = 1.5;
    }
    for (const e of this.engines) e.trail?.stop();
    for (const tr of this.tailTrails) tr.stop();
    this.tailTrails = [];
    for (const tr of this.engulfTrails) tr.stop();
    this.engulfTrails = [];
    this.engulf = 0;
    this.engulfStage = 0;
    this.firePoints = 0;
    this.fireSpotParts.clear();
    this.breakNextT = Infinity;
    this.breakInterval = 0;
    this.breakCount = 0;
    this.wreckImpact = false;
    this.fallT = 0;
    this.fallG = 0;
    this.engines = [];
    if (this.tracked) {
      try {
        ctx.breakup.untrack(this.tracked);
      } catch (err) {
        reportError('[planes] breakup.untrack failed', err);
      }
    }
    if (this.visual) {
      this.visual.repair();
      if (!this.visual.root.parent) ctx.engine.scene.add(this.visual.root);
    }
    if (this.tracked) {
      try {
        ctx.breakup.clear();
      } catch (err) {
        reportError('[planes] breakup.clear failed', err);
      }
    }
    this.tracked = null;
    this.gear?.dispose();
    this.gear = null;
    this.floatGear = null;
    if (this.body) ctx.physics.removeBody(this.body);
    this.body = null;
    this.colliderByPart.clear();
    this.model = null;
    this.cockpitPiece = null;
    this.lastPieces = [];
    if (this.stallWarnOn) {
      this.stallWarnOn = false;
      ctx.events.emit('stallWarning', { on: false });
    }
    if (this.oom.state !== 'ok') ctx.events.emit('outOfMap', { state: 'ok', countdown: 0 });
    this.oom.state = 'ok';
    this.avionics.clear();
  }

  /** Current plane goes back to its stand (repaired, parked) — the flight is over. */
  private endFlightToStand(): void {
    const rec = this.rec;
    this.teardownFlight();
    if (rec) {
      const st = this.standFor(rec.type);
      rec.pos.copy(st.p);
      rec.yaw = st.yaw;
      rec.occupied = false;
      this.placeParked(rec);
    }
    this.clearFlightRefs();
  }

  private clearFlightRefs(): void {
    this.active = false;
    this.type = null;
    this.rec = null;
    this.cfg = null;
    this.visual = null;
    this.cameraTarget = null;
    this.manualPiece = null;
    this.crashed = false;
    this.crashTime = 0;
    this.inCockpitSequence = false;
    this.split = false;
    Object.assign(this.state, emptyPlaneState());
  }

  // ─────────────────────────────── public API ───────────────────────────────
  board(): boolean {
    const c = this.boardCandidate;
    if (!c || this.busy || this.ctx.game.mode !== 'car' || this.ctx.game.state !== 'driving') return false;
    if (c.type === SHIP_BOARD) {
      this.boardCandidate = null;
      return this.shipBoard?.board() ?? false;
    }
    if (c.type === HELI_BOARD) {
      this.boardCandidate = null;
      return this.heliBoard?.board() ?? false;
    }
    this.boardCandidate = null;
    this.fadeThen(() => this.startFlight(c.type, 'parked'));
    return true;
  }

  exit(): boolean {
    const { ctx } = this;
    if (this.exitHook?.()) return true; // T7-N05: after a Mayday slide F = evacuate
    if (!this.active || !this.state.canExit || this.busy || !this.body || !this.rec || !this.visual) return false;
    const car = ctx.vehicle;
    const bt = this.body.translation();
    const far = car.active && len2(car.state.position.x - bt.x, car.state.position.z - bt.z) > CONFIG.planes.carTeleportDist;
    const doExit = () => {
      if (!this.body || !this.rec || !this.visual) return;
      const t = this.body.translation();
      const fwd = _v.set(0, 0, 1).applyQuaternion(this.visual.root.quaternion);
      const yaw = Math.atan2(fwd.x, fwd.z);
      const rec = this.rec;
      const visual = this.visual;
      // Car pose: beside the boarding point, a few metres out from the fuselage.
      const bp = visual.boardPoint;
      const side = bp.x >= 0 ? 1 : -1;
      const local = _v2.set(bp.x + side * 6, 0, bp.z);
      local.applyAxisAngle(UP, yaw);
      const cx = t.x + local.x;
      const cz = t.z + local.z;
      this.teardownFlight();
      const dep = this.departure;
      if (dep && dep.remote && dep.type === rec.type && len2(t.x - dep.p.x, t.z - dep.p.z) < 30) {
        // left on the remote stand it came from: the caller's static copy shows there again, this one flies home
        const st = this.standFor(rec.type);
        rec.pos.copy(st.p);
        rec.yaw = st.yaw;
      } else {
        rec.pos.set(t.x, t.y - PlaneGear.restHeight(visual, planeCfg(rec.type)), t.z);
        rec.yaw = yaw;
      }
      rec.occupied = false;
      this.placeParked(rec);
      this.departure = null;
      this.clearFlightRefs();
      if (far && car.active) {
        const cy = this.groundAt(cx, cz, t.y + 30);
        car.reset({ position: { x: cx, y: cy, z: cz }, yaw });
      }
      ctx.game.setMode('car');
      try {
        ctx.cameraRig.setMode('chase');
        ctx.cameraRig.snap();
      } catch {
        /* camera */
      }
    };
    if (far) this.fadeThen(doExit);
    else doExit();
    return true;
  }

  /** The pilot is walking in the cabin (set by the walker): neutral stick + assisted flight = autopilot. */
  walking = false;
  /** Agent autopilot: flight-path angle (rad) held while the stick is neutral, or null. Set every step by the agent. */
  autopilotGamma: number | null = null;
  /** Agent: gear held up (0) / down (1) in the air instead of the automatic schedule, or null. Reset per flight. */
  gearLock: 0 | 1 | null = null;
  /** Wing break button failure (null = none). */
  private wingFail: { side: 'L' | 'R'; mode: 'far' | 'half'; t: number; stage: number } | null = null;

  get wingFailure(): { side: 'L' | 'R'; mode: 'far' | 'half'; t: number } | null {
    return this.active ? this.wingFail : null;
  }

  /**
   * Wing break buttons (user request). far = the outermost joint (wingtip): asymmetric lift + weakened assist, the
   * plane stays flyable. half = the inner joint (the outer half of the wing, 2/3 of the span on the big jets): control
   * fades over CONFIG.planes.wingBreak.spinAfterS into a full stall and an unrecoverable spin.
   */
  breakWing(side: 'L' | 'R', mode: 'far' | 'half'): void {
    const { ctx } = this;
    const visual = this.visual;
    const tracked = this.tracked;
    const body = this.body;
    if (!this.active || !body || !visual || !tracked || this.crashed) return;
    const segs = [1, 2, 3].map((k) => `wing${side}${k}`).filter((n) => !!visual.partByName[n]);
    if (segs.length < 2) return;
    const far = `${segs[segs.length - 2]}|${segs[segs.length - 1]}`;
    const half = `${segs[0]}|${segs[1]}`;
    const id = mode === 'far' ? far : half;
    const joint = visual.joints.find((j) => j.id === id);
    if (!joint) return;
    const done = tracked.brokenJoints.has(id) || (mode === 'far' && tracked.brokenJoints.has(half));
    if (!done) {
      const c = this.worldPoint(joint.position, new THREE.Vector3());
      const v = body.linvel();
      ctx.fx.sparks(c, _v.set(0, 1, 0), 1.6);
      ctx.fx.debrisBurst?.({ position: c, velocity: _v2.set(v.x, v.y, v.z), count: 16, size: 0.6, kind: 'panel' });
      ctx.events.emit('planeBreak', { position: c, velocity: _v2.clone(), pieces: 1, intensity: 1 });
      ctx.events.emit('vibrate', { pattern: [70, 30, 110] });
      try {
        ctx.breakup.breakJoints(tracked, [id]);
      } catch (err) {
        reportError('[planes] breakWing failed', err);
      }
      this.wingBreakFire(visual, joint, mode);
      if (!this.body) return;
    }
    const name = side === 'L' ? 'Left' : 'Right';
    const prev = this.wingFail;
    if (mode === 'half' && (!prev || prev.mode === 'far')) {
      this.wingFail = { side, mode: 'half', t: 0, stage: 0 };
      ctx.events.emit('masterCaution', { text: `${name.toUpperCase()} WING FAILURE`, level: 'warning' });
      ctx.events.emit('toast', { text: `⚠ ${name} wing torn in half — spin in ${CONFIG.planes.wingBreak.spinAfterS} s`, ms: 2400 });
    } else if (!prev) {
      this.wingFail = { side, mode: 'far', t: 0, stage: 0 };
      ctx.events.emit('masterCaution', { text: `${name.toUpperCase()} WINGTIP LOST`, level: 'caution' });
      ctx.events.emit('toast', { text: `✂ ${name} wingtip gone — hold it level!`, ms: 2000 });
    }
  }

  /**
   * Fire + smoke + light where a wing was torn (user request): on the stub that stays on the plane — fades after
   * ~15 s for a lost tip, keeps burning for a wing torn in half — and a short-lived one on the piece that falls away.
   */
  private wingBreakFire(visual: PlaneVisual, joint: { a: string; b: string; position: THREE.Vector3 }, mode: 'far' | 'half'): void {
    const fx = this.ctx.fx;
    if (!fx.attachTrail) return;
    const size = clamp(visual.dims.span * 0.022, 0.35, 1.5);
    const W = CONFIG.planes.wingBreak;
    for (const [name, stub] of [[joint.a, true], [joint.b, false]] as const) {
      const part = visual.partByName[name];
      if (!part) continue;
      const local = joint.position.clone().sub(part.com);
      const h = fx.attachTrail(part.object, local, { fire: stub ? 1 : 0.8, smoke: 1, size: stub ? size : size * 0.7 });
      const life = stub ? (mode === 'far' ? W.tipFireS : Infinity) : W.pieceFireS;
      this.looseFires.push({ h, t: 0, life, fade: stub ? 3 : 2.5, fire: stub ? 1 : 0.8, size: stub ? size : size * 0.7 });
    }
  }

  /** Fires that live on their own clock (wing breaks): fade at the end of their life, outlive the flight a while. */
  private updateLooseFires(dt: number): void {
    if (!this.looseFires.length) return;
    for (const f of this.looseFires) {
      f.t += dt;
      if (f.t > f.life) {
        const k = Math.max(0, 1 - (f.t - f.life) / f.fade);
        f.h.setIntensity(f.fire * k * Math.sqrt(k), 0.3 + 0.7 * k, Number.isFinite(f.size) ? f.size * (0.5 + 0.5 * k) : undefined);
        if (k <= 0) {
          f.h.stop();
          f.t = -1;
        }
      }
    }
    this.looseFires = this.looseFires.filter((f) => f.t >= 0);
  }
  private looseFires: { h: TrailHandle; t: number; life: number; fade: number; fire: number; size: number }[] = [];

  /** Wing failure effects on the flight inputs (before the flight model step). Returns lift scale multiplier. */
  private wingFailInputs(dt: number, fi: { pitch: number; roll: number; yaw: number; assistFactor: number; rollAssist: number; controlScale: THREE.Vector3 }): number {
    const w = this.wingFail;
    if (!w) return 1;
    const B = CONFIG.planes.wingBreak;
    w.t += dt;
    if (w.mode === 'far') {
      fi.rollAssist *= B.farRollAssist;
      fi.assistFactor *= B.farAssist;
      return 0.92;
    }
    const f = clamp(w.t / B.spinAfterS, 0, 1);
    if (w.stage === 0 && f > 0.5) {
      w.stage = 1;
      this.ctx.events.emit('masterCaution', { text: 'CONTROLS FAILING', level: 'warning' });
    }
    if (w.stage === 1 && f >= 1) {
      w.stage = 2;
      this.ctx.events.emit('masterCaution', { text: 'STALL — SPIN', level: 'warning' });
      this.ctx.events.emit('vibrate', { pattern: [120, 60, 120, 60, 200] });
    }
    const keep = 1 - f;
    fi.assistFactor *= keep;
    fi.rollAssist *= keep * 0.5;
    fi.controlScale.multiplyScalar(1 - B.controlLoss * f);
    if (f >= 1) {
      fi.pitch = fi.roll = fi.yaw = 0;
      return B.spin.lift;
    }
    return 1 - B.liftLoss * f;
  }

  /** Wing failure torques (after the flight model step): the broken side drops / drags, then the forced spin. */
  private wingFailTorque(dt: number, body: RAPIER_T.RigidBody): void {
    const w = this.wingFail;
    const model = this.model;
    if (!w || !model || this.onGround) return;
    const B = CONFIG.planes.wingBreak;
    const I = model.inertia;
    const s = w.side === 'L' ? 1 : -1; // L = +X wing: it drops (negative roll about +Z), the nose yaws toward it (+Y)
    const r = body.rotation(_rr);
    _q.set(r.x, r.y, r.z, r.w);
    const tau = _v.set(0, 0, 0);
    if (w.mode === 'far') {
      if (Math.random() < B.farJolt * dt * 10) tau.set((Math.random() - 0.5) * 0.6 * I.x, 0, -s * Math.random() * 0.8 * I.z);
    } else {
      const f = clamp(w.t / B.spinAfterS, 0, 1);
      if (f < 1) {
        // the torn side pulls harder and harder while a fading stabiliser fights it: hard → harder → impossible
        const pull = B.rollStart + (B.rollEnd - B.rollStart) * f;
        const hold = 1 - f * f; // holds on for most of the 30 s, then lets go
        const left = _v2.set(1, 0, 0).applyQuaternion(_q);
        const roll = Math.asin(clamp(left.y, -1, 1)); // + = left wing up (rotation about +Z)
        const av = body.angvel(_rv);
        const wz = _v3.set(av.x, av.y, av.z).applyQuaternion(_q2.copy(_q).invert()).z;
        tau.set(0, s * B.yawPull * (0.5 + f) * I.y, (-s * pull - (B.holdBank * roll + B.holdRate * wz) * hold) * I.z);
      } else {
        // full stall: drive the body rates toward an autorotating spin
        const av = body.angvel(_rv);
        const wl = _v2.set(av.x, av.y, av.z).applyQuaternion(_q2.copy(_q).invert());
        const S = B.spin;
        tau.set((S.pitch - wl.x) * I.x * S.gain, (s * S.yaw - wl.y) * I.y * S.gain, (-s * S.roll - wl.z) * I.z * S.gain);
      }
    }
    if (tau.lengthSq() === 0) return;
    tau.applyQuaternion(_q).multiplyScalar(dt);
    body.applyTorqueImpulse({ x: tau.x, y: tau.y, z: tau.z }, true);
  }

  get currentType(): PlaneTypeId | null {
    return this.active ? this.type : null;
  }

  /** P01 jet blast: cone length behind the flown plane (m, 0 = none) and bodies thrown in the last tick. */
  get jetBlast(): { reach: number; thrown: number } {
    return { reach: this.blast.reach, thrown: this.blast.thrown };
  }

  get currentTracked(): TrackedPlane | null {
    return this.tracked;
  }

  /**
   * Menu "click and fly" (user request): straight into the air in this plane — no driving to the airport, no boarding.
   * Scenic start: east of the city at ~380 m, heading west along the coast (city, beach, concert ahead).
   */
  quickFly(type: PlaneTypeId, at?: { x: number; z: number; dirX: number; dirZ: number }): void {
    const { ctx } = this;
    const o = ctx.origin.offset;
    const Q = CONFIG.planes.quickFly;
    const x = at ? at.x : Q.x - o.x, z = at ? at.z : Q.z - o.z;
    const g = Math.max(0, this.groundAt(x, z, 2000));
    ctx.fx.clearAll();
    this.startFlight(type, 'air', { pos: new THREE.Vector3(x, g + Q.agl, z), dir: new THREE.Vector3(at ? at.dirX : Q.dirX, 0, at ? at.dirZ : Q.dirZ) });
  }

  // ─────────────────────────────── ASK-T2 · T2-N05 rewind ───────────────────────────────
  /**
   * The flown plane's exact state for T2's rewind (the plane playables expose it): pose + velocities, throttle, gear,
   * flaps, engines alive, afterburner, and whether it is still whole. A plane that broke up / crashed / lost an engine
   * AFTER the cursor is rebuilt whole at the recorded pose (the retired wreck and its pieces are dropped: that future
   * never happened); scrubbing (final = false) only poses it, release (final = true) restores everything + velocity.
   */
  readonly rewindable: IRewindable = {
    rewindFloats: RW_FLOATS,
    rewindWrite: (buf, o) => this.rewindWrite(buf, o),
    rewindRead: (buf, o, final) => this.rewindRead(buf, o, final),
  };

  /** Structurally whole (no crash, split, torn part, lost tail, failing wing). Engines are counted apart. */
  private get rwIntact(): boolean {
    return !!this.body && !this.wrecked && this.lostParts.size === 0 && !this.tailLost && !this.wingFail;
  }

  private rwEngineMask(): number {
    let m = 0;
    const E = this.engines;
    for (let i = 0; i < E.length && i < 30; i++) if (E[i].st.status === 'ok') m |= 1 << i;
    return m;
  }

  private rewindWrite(buf: Float64Array, o: number): void {
    const body = this.body;
    const live = this.active && !!body && this.ctx.physics.world.bodies.contains(body.handle);
    buf[o + RW_FLAGS] = (live ? 1 : 0) | (live && this.rwIntact ? 2 : 0) | (this.onGround ? 4 : 0) | (this.crashed ? 8 : 0);
    buf[o + RW_TYPE] = this.type ? ALL_PLANE_TYPES.indexOf(this.type) : -1;
    if (live && body) {
      const off = this.ctx.origin.offset;
      const t = body.translation(_rwV);
      buf[o + RW_POS] = t.x + off.x;
      buf[o + RW_POS + 1] = t.y;
      buf[o + RW_POS + 2] = t.z + off.z;
      const r = body.rotation(_rwR);
      buf[o + RW_Q] = r.x;
      buf[o + RW_Q + 1] = r.y;
      buf[o + RW_Q + 2] = r.z;
      buf[o + RW_Q + 3] = r.w;
      const lv = this.frozenAt?.lv ?? body.linvel(_rwV);
      buf[o + RW_LV] = lv.x;
      buf[o + RW_LV + 1] = lv.y;
      buf[o + RW_LV + 2] = lv.z;
      const av = this.frozenAt?.av ?? body.angvel(_rwV);
      buf[o + RW_AV] = av.x;
      buf[o + RW_AV + 1] = av.y;
      buf[o + RW_AV + 2] = av.z;
    } else for (let i = RW_POS; i < RW_THR; i++) buf[o + i] = NaN;
    buf[o + RW_THR] = this.throttle;
    buf[o + RW_GEAR] = this.gearPos;
    buf[o + RW_GEAR + 1] = this.gearTarget;
    buf[o + RW_FLAPS] = this.flaps;
    buf[o + RW_FLAPS + 1] = this.flapsTarget;
    buf[o + RW_ENG] = this.rwEngineMask();
    let spool = 0;
    let n = 0;
    for (const e of this.engines) {
      if (e.st.status !== 'ok') continue;
      spool += e.st.spool;
      n++;
    }
    buf[o + RW_SPOOL] = n ? spool / n : 0;
    buf[o + RW_AIRT] = this.airborneT;
    buf[o + RW_AB] = this.ab;
  }

  private rewindRead(buf: Float64Array, o: number, final: boolean): void {
    const type = this.type;
    if (!this.active || !type || this.busy) return;
    const flags = buf[o + RW_FLAGS] | 0;
    if (!(flags & 1)) return; // already in pieces at the cursor: the rewind poses the pieces itself
    if (buf[o + RW_TYPE] !== ALL_PLANE_TYPES.indexOf(type)) return;
    const off = this.ctx.origin.offset;
    const x = buf[o + RW_POS] - off.x, y = buf[o + RW_POS + 1], z = buf[o + RW_POS + 2] - off.z;
    _rwQ.set(buf[o + RW_Q], buf[o + RW_Q + 1], buf[o + RW_Q + 2], buf[o + RW_Q + 3]);
    if (!Number.isFinite(x + y + z + _rwQ.x + _rwQ.y + _rwQ.z + _rwQ.w) || _rwQ.lengthSq() < 0.5) return;
    _rwQ.normalize();
    const engT = buf[o + RW_ENG] | 0;
    // whole then, broken now (crash, split, torn parts, an engine blown after the cursor): rebuilt whole there
    if (flags & 2 && (!this.rwIntact || (engT & ~this.rwEngineMask()) !== 0)) {
      if (!this.rewindRebuild(type, x, y, z, buf[o + RW_LV], buf[o + RW_LV + 1], buf[o + RW_LV + 2])) return;
      this.rewindEngines(engT);
    }
    const body = this.body;
    if (!body || !this.ctx.physics.world.bodies.contains(body.handle)) return;
    _rwV.x = x;
    _rwV.y = y;
    _rwV.z = z;
    body.setTranslation(_rwV, final);
    _rwR.x = _rwQ.x;
    _rwR.y = _rwQ.y;
    _rwR.z = _rwQ.z;
    _rwR.w = _rwQ.w;
    body.setRotation(_rwR, final);
    this.interp.reset(body);
    if (this.visual) {
      this.visual.root.position.set(x, y, z);
      this.visual.root.quaternion.copy(_rwQ);
    }
    // gear / flaps are seen: they follow the cursor while scrubbing too
    this.gearPos = clamp(buf[o + RW_GEAR], 0, 1);
    this.gearTarget = clamp(buf[o + RW_GEAR + 1], 0, 1);
    this.flaps = clamp(buf[o + RW_FLAPS], 0, 1);
    this.flapsTarget = clamp(buf[o + RW_FLAPS + 1], 0, 1);
    if (!final) return;
    // released: physics resumes from here
    const fz = this.frozenAt; // held still (missile control room): its motion comes back when it lets go
    const lv = fz ? fz.lv : _rwV;
    lv.x = buf[o + RW_LV];
    lv.y = buf[o + RW_LV + 1];
    lv.z = buf[o + RW_LV + 2];
    if (!fz) body.setLinvel(lv, true);
    const av = fz ? fz.av : _rwV;
    av.x = buf[o + RW_AV];
    av.y = buf[o + RW_AV + 1];
    av.z = buf[o + RW_AV + 2];
    if (!fz) body.setAngvel(av, true);
    this.throttle = clamp(buf[o + RW_THR], 0, 1);
    const spool = clamp(buf[o + RW_SPOOL], 0, 1.5);
    for (const e of this.engines) if (e.st.status === 'ok') e.st.spool = spool;
    this.onGround = (flags & 4) !== 0;
    this.airborneT = Math.max(0, buf[o + RW_AIRT] || 0);
    if (this.jet) this.ab = clamp(buf[o + RW_AB] || 0, 0, 1);
    if (this.model) this.model.gammaHold = 0;
    if (flags & 2) this.rewindEngines(engT); // scrubbed forward past an engine kill: it is dead again
  }

  /**
   * The plane broke up after the cursor: a fresh airframe at the recorded pose. The teardown retires the wreck (its
   * pieces were born after the cursor: the rewind hid them); it is dropped here with its pieces and fires, so a
   * release back at the present doesn't show the whole plane next to its own wreck.
   */
  private rewindRebuild(type: PlaneTypeId, x: number, y: number, z: number, vx: number, vy: number, vz: number): boolean {
    if (!this.recOf(type)) return false;
    const old = this.tracked;
    const fires0 = this.looseFires.length;
    _rwP.set(x, y, z);
    _rwD.set(0, 0, 1).applyQuaternion(_rwQ);
    this.keepDeparture = true; // R / Respawn still go where this flight began
    try {
      this.startFlight(type, 'air', { pos: _rwP, dir: _rwD, speed: len3(vx, vy, vz) });
    } catch (err) {
      reportError('[planes] rewind rebuild failed', err);
      return false;
    }
    if (!this.body) return false;
    // the undone crash: its wreck, pieces and fires go
    for (let i = this.wrecks.length - 1; i >= 0; i--) {
      const w = this.wrecks[i];
      if (old && w.tracked === old) {
        this.wrecks.splice(i, 1);
        this.dropWreck(w);
      }
    }
    for (let i = this.looseFires.length - 1; i >= fires0; i--) this.looseFires[i].h.stop();
    if (this.looseFires.length > fires0) this.looseFires.length = fires0;
    this.ctx.events.emit('planes.rewound', { type });
    return true;
  }

  /** After a rebuild: the engines already dead at the cursor die again, quietly (no new blast). */
  private rewindEngines(mask: number): void {
    const visual = this.visual;
    for (let i = 0; i < this.engines.length && i < 30; i++) {
      if (mask & (1 << i)) continue;
      const e = this.engines[i];
      if (e.st.status !== 'ok') continue;
      e.st.status = 'destroyed';
      e.st.spool = 0;
      e.st.thrust = 0;
      visual?.setEngineDamaged(i + 1, true);
    }
  }

  /** Agent forecasts: the live flight model, inputs and body (the agent clones them and never mutates). */
  flightSnapshot(): FlightSnapshot | null {
    const body = this.body;
    const model = this.model;
    const visual = this.visual;
    const cfg = this.cfg;
    if (!this.active || !body || !model || !visual || !cfg || this.crashed) return null;
    let spool = 0;
    let n = 0;
    for (const e of this.engines) {
      if (e.st.status !== 'ok') continue;
      spool += e.st.spool;
      n++;
    }
    return {
      model, inputs: this.inputs, body, rest: PlaneGear.restHeight(visual, cfg), throttle: this.throttle, spool: n ? spool / n : 0, idle: cfg.idle,
      share: this.engines.length ? n / this.engines.length : 0,
      tailExplodeIn: this.tailLost && Number.isFinite(this.tailExplodeAt) ? Math.max(0, this.tailExplodeAt - this.tailT) : null,
    };
  }

  /** Agent: straight into the air at local (x, z) with the wheels `agl` m above the ground/water, heading (dirX, dirZ). */
  spawnAir(type: PlaneTypeId, x: number, z: number, agl: number, dirX: number, dirZ: number, speed?: number, opts?: { leaveBehind?: boolean }): void {
    const rec = this.recOf(type);
    if (!rec) return;
    const rest = PlaneGear.restHeight(rec.visual, planeCfg(type));
    const g = Math.max(0, this.groundAt(x, z, 2500));
    // G03: a plane left flying keeps its smoke and fires (and so does the sky around it)
    const leave = !!opts?.leaveBehind && this.canLeaveBehind();
    if (!leave) this.ctx.fx.clearAll();
    this.startFlight(type, 'air', { pos: new THREE.Vector3(x, g + rest + Math.max(2, agl), z), dir: new THREE.Vector3(dirX, 0, dirZ), speed }, leave);
  }

  /** Swap planes mid-air (user request): same spot and heading, the new plane at its cruise speed. */
  switchType(type: PlaneTypeId): void {
    const { ctx } = this;
    if (!this.active || this.busy) return;
    const p = new THREE.Vector3();
    const dir = new THREE.Vector3();
    if (this.body) {
      const t = this.body.translation();
      p.set(t.x, t.y, t.z);
      this.headingDir(dir);
    } else {
      const obj = this.cameraTarget?.object;
      if (obj) obj.getWorldPosition(p);
      else if (this.visual) p.copy(this.visual.root.position);
      this.headingDir(dir);
    }
    const g = Math.max(0, this.groundAt(p.x, p.z, p.y + 100));
    p.y = Math.max(p.y, g + (this.crashed || !this.body ? 400 : 150));
    // G03: an intact plane you swap away from flies on, empty (with its smoke and fires: no fx wipe then)
    const leave = this.canLeaveBehind();
    if (!leave) ctx.fx.clearAll();
    this.startFlight(type, 'air', { pos: p, dir }, leave);
    ctx.events.emit('toast', { text: `✈ ${this.visual?.name ?? type}`, ms: 1400 });
  }

  respawnPlane(): void {
    const type = this.type;
    if (!this.active || !type || this.busy) return;
    this.fadeThen(() => {
      this.ctx.fx.clearAll();
      const dep = this.departure;
      const rec = this.parked.get(type);
      if (dep && dep.type === type && rec) {
        // back where it was boarded: the stand at the airport it left from (S02), a Spawn spot, its home stand
        rec.pos.copy(dep.p);
        rec.yaw = dep.yaw;
        this.keepDeparture = true;
        this.startFlight(type, 'parked');
        const name = dep.remote ? this.airportNameAt(dep.p) : null;
        if (name) this.ctx.events.emit('toast', { text: `🛫 ${this.visual?.name ?? type} · back at ${name}`, ms: 2200 });
      } else this.startFlight(type, isSpecialPlane(type) ? 'air' : 'stand'); // P06: the bomber has no stand
    });
  }

  retryInAir(): void {
    const type = this.type;
    if (!this.active || !type || this.busy) return;
    this.fadeThen(() => {
      this.ctx.fx.clearAll();
      const app = this.departureApproach();
      this.keepDeparture = true;
      if (app) this.startFlight(type, 'air', app);
      else this.startFlight(type, 'air');
    });
  }

  /** S02: name of the airport around a LOCAL point (≤ 5 km), or null. */
  private airportNameAt(p: THREE.Vector3): string | null {
    const ap = this.ctx.airports;
    if (!ap) return null;
    const off = this.ctx.origin.offset;
    const ax = p.x + off.x, az = p.z + off.z;
    try {
      const site = ap.nearest(ax, az);
      return site && len2(site.ax - ax, site.az - az) < 5000 ? site.name : null;
    } catch {
      return null;
    }
  }

  /**
   * Retry in air after a flight from another airport (S02): 9 km out on the final approach of the runway it left
   * from, 450 m above the highest ground under the approach (mountain fields). null = the start airport's approach.
   */
  private departureApproach(): { pos: THREE.Vector3; dir: THREE.Vector3 } | null {
    const dep = this.departure;
    const ap = this.ctx.airports;
    if (!dep || !dep.remote || !ap) return null;
    const off = this.ctx.origin.offset;
    const ax = dep.p.x + off.x, az = dep.p.z + off.z;
    try {
      const site = ap.nearest(ax, az);
      if (!site || site.id === 'home' || len2(site.ax - ax, site.az - az) > 5000) return null;
      const rw = ap.runwayFor(site.id);
      if (!rw) return null;
      const dir = rw.dir.clone().setY(0);
      if (dir.lengthSq() < 1e-6) return null;
      dir.normalize();
      let top = rw.start.y;
      for (let k = 0; k <= 9; k++) top = Math.max(top, this.groundAt(rw.start.x - dir.x * k * 1000, rw.start.z - dir.z * k * 1000, 5000));
      const pos = rw.start.clone().addScaledVector(dir, -9000);
      pos.y = Math.max(0, top) + 450;
      return { pos, dir };
    } catch {
      return null;
    }
  }

  /** Horizontal unit heading of the intact body (falls back to the visual). */
  private headingDir(out: THREE.Vector3): THREE.Vector3 {
    const body = this.body;
    if (body) {
      const r = body.rotation();
      _q.set(r.x, r.y, r.z, r.w);
    } else if (this.visual) _q.copy(this.visual.root.quaternion);
    out.set(0, 0, 1).applyQuaternion(_q).setY(0);
    if (out.lengthSq() < 1e-6) out.set(0, 0, 1);
    return out.normalize();
  }

  /** Put the intact body in the air at (x, y, z) on `dir`, level, at speed v, gear/flaps set, engines ≥ minThrottle. */
  private placeAirborne(x: number, y: number, z: number, dir: THREE.Vector3, v: number, flaps: number, minThrottle: number): void {
    const body = this.body;
    const cfg = this.cfg;
    const model = this.model;
    if (!body || !cfg || !model) return;
    const yaw = Math.atan2(dir.x, dir.z);
    _q.setFromAxisAngle(UP, yaw);
    body.setTranslation({ x, y, z }, true);
    body.setRotation(_q, true);
    body.setLinvel({ x: dir.x * v, y: 0, z: dir.z * v }, true);
    body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    if (cfg.retractable) {
      this.gearPos = this.gearTarget = 0;
      this.autoGearUpDone = true;
      this.autoGearUpT = this.simTime;
    }
    this.flaps = this.flapsTarget = flaps;
    this.throttle = Math.max(this.throttle, minThrottle);
    for (const e of this.engines) if (e.st.status === 'ok') e.st.spool = Math.max(e.st.spool, this.throttle);
    this.parking = false;
    this.holdStillT = 0;
    this.onGround = false;
    this.airborneT = Math.max(this.airborneT, 1);
    this.maxAglAir = Math.max(this.maxAglAir, y - this.groundAt(x, z, y));
    model.gammaHold = 0;
    model.trim = 0;
  }

  /**
   * Quick placement (crash-toy request): move the intact plane `forward` m along its horizontal heading and `up` m
   * vertically, keeping velocity, attitude and engines. Clamped above ground/water; a plane lifted off the ground gets
   * flying speed (≥ 1.3 × Vs), gear up and ≥ 70 % throttle so it doesn't drop like a stone. Spammable.
   */
  nudge(forward: number, up: number): void {
    const body = this.body;
    const visual = this.visual;
    const cfg = this.cfg;
    const model = this.model;
    if (!this.active || !body || !visual || !cfg || !model || this.crashed || this.split || this.busy) return;
    if (!Number.isFinite(forward) || !Number.isFinite(up)) return;
    const t = body.translation();
    const dir = this.headingDir(new THREE.Vector3());
    const x = t.x + dir.x * forward;
    const z = t.z + dir.z * forward;
    const rest = PlaneGear.restHeight(visual, cfg);
    const gy = this.groundAt(x, z, Math.max(t.y, t.y + up) + 60, this.groundY);
    const groundRoot = gy + rest;
    if (this.onGround && up <= 0) {
      // rolling on the ground: slide along the heading, following the surface
      body.setTranslation({ x, y: groundRoot + 0.02, z }, true);
    } else if (this.onGround) {
      // lifted off the ground: give it flight
      const v = body.linvel();
      const speed = Math.max(len2(v.x, v.z), 1.3 * model.vStall);
      this.placeAirborne(x, Math.max(t.y + up, groundRoot + 3), z, dir, speed, Math.min(this.flaps, 0.5), 0.7);
    } else {
      // in the air: keep everything, never below ground/water + clearance
      body.setTranslation({ x, y: Math.max(t.y + up, groundRoot + 4), z }, true);
    }
    this.interp.reset(body);
    this.updateCameraTarget();
  }

  /** "AIRBORNE" button: from the ground, put the plane in flight right here (~300 m up, ~1.7 × Vs, gear/flaps up). */
  takeOff(): void {
    const body = this.body;
    const visual = this.visual;
    const cfg = this.cfg;
    const model = this.model;
    if (!this.active || !body || !visual || !cfg || !model || this.crashed || this.split || this.busy) return;
    const t = body.translation();
    const dir = this.headingDir(new THREE.Vector3());
    const gy = this.groundAt(t.x, t.z, t.y + 60, this.groundY);
    this.placeAirborne(t.x, gy + PlaneGear.restHeight(visual, cfg) + 300, t.z, dir, 1.7 * model.vStall, 0, 0.7);
    this.interp.reset(body);
    this.updateCameraTarget();
    try {
      this.ctx.cameraRig.snap();
    } catch {
      /* camera */
    }
  }

  backToCar(opts?: { leaveBehind?: boolean }): void {
    const { ctx } = this;
    if (this.active) {
      // G03 (Become away from an intact plane in the air): it flies on, empty; its stand gets a fresh one
      if (opts?.leaveBehind) this.leaveInSky(null);
      this.endFlightToStand();
    }
    if (ctx.game.mode === 'plane') ctx.game.setMode('car');
    try {
      ctx.cameraRig.setMode('chase');
      ctx.cameraRig.snap();
    } catch {
      /* camera */
    }
  }

  private frozenAt: { lv: { x: number; y: number; z: number }; av: { x: number; y: number; z: number } } | null = null;
  /** Hold your plane still (missile control room) and give it back its exact motion afterwards. */
  freeze(on: boolean): void {
    const b = this.body;
    if (on && !this.frozenAt && b && this.active && !this.crashed) {
      const lv = b.linvel(), av = b.angvel();
      this.frozenAt = { lv: { x: lv.x, y: lv.y, z: lv.z }, av: { x: av.x, y: av.y, z: av.z } };
      b.setEnabled(false);
    } else if (!on && this.frozenAt) {
      const f = this.frozenAt;
      this.frozenAt = null;
      if (b && this.ctx.physics.world.bodies.contains(b.handle)) {
        b.setEnabled(true);
        b.setLinvel(f.lv, true);
        b.setAngvel(f.av, true);
      }
    }
  }

  /** Ram autopilot target provider (missiles system: a sky plane's intercept point). */
  ramTarget: (() => THREE.Vector3 | null) | null = null;
  /** SH05: the approach assist's deck target (the carrier LSO sets it while it flies you down; others may read it). */
  approachTarget: (() => { point: THREE.Vector3; dir: THREE.Vector3; slope: number; deckVel: THREE.Vector3 } | null) | null = null;
  ramSpeed: (() => number | null) | null = null;

  // ── P02 SHOOT DOWN: the intercept autopilot (src/missiles/Intercept.ts) flies through this hook ──
  /** Called every fixed step while flying (not on the ground, not crashed); true = it flies this step. */
  autopilot: AutopilotFn | null = null;
  /** Speed brake the autopilot wants (0..1, jets): folded into the speed brake with the pilot's own. */
  autopilotBrake = 0;
  private apOn = false;
  private readonly apCmd: AutopilotCmd = { bank: 0, gamma: 0, speed: 0, brake: 0 };
  /** V on an intact plane (P02: cycle the SHOOT DOWN candidates); true = handled. After a split V cycles the pieces. */
  onCycleIntact: (() => boolean) | null = null;

  /** The autopilot flew the last fixed step. */
  get autopilotOn(): boolean {
    return this.apOn;
  }

  /** How hard the pilot moves the stick right now (0..1, max of pitch / roll / rudder): autopilots hand over on it. */
  get pilotInput(): number {
    if (!this.active || this.crashed || this.walking || this.ctx.game.mode !== 'plane') return 0;
    const s = this.ctx.input.state;
    return Math.max(Math.abs(s.pitch), Math.abs(s.roll), Math.abs(s.yaw));
  }

  /** The throttle an autopilot sets for airspeed v: like throttleForSpeed, but down to idle (it must be able to slow
   * to the minimum speed the speed response holds). */
  private apThrottle(v: number): number {
    const m = this.model;
    if (!m) return 0.6;
    const vMin = m.vStall * CONFIG.planes.speedResponse.minStall;
    if (v <= vMin + 1) return 0;
    return this.throttleForSpeed(v);
  }

  /** P07: the floats / boat hull are on the water right now (seaplane, flying boat). */
  get onWater(): boolean {
    return !!this.floatGear && this.floatGear.wet > 0;
  }

  /** Crashed or otherwise wrecked (user: no engine blasts after a crash, hard landings included). */
  get wrecked(): boolean {
    return this.crashed || this.split || this.gearCollapsed || this.wreckImpact;
  }

  explodeEngine(index: number, failure = false): void {
    const { ctx } = this;
    const body = this.body;
    const visual = this.visual;
    if (!this.active || !body || !visual || this.split || (this.wrecked && !failure)) return;
    const e = this.engines[index - 1];
    if (!e) return;
    // already burning: pressing again fans the fire (fire point) instead of a new explosion
    if (e.st.status === 'fire') {
      if (!failure) this.addFirePoint(index - 1);
      return;
    }
    if (e.st.status !== 'ok') return;
    e.st.status = 'fire';
    e.st.spool = 0;
    e.st.thrust = 0;
    e.st.fire = 0.6;
    visual.setEngineDamaged(index, true);
    const pos = this.worldPoint(e.info.thrustPoint, new THREE.Vector3());
    const pv = body.velocityAtPoint(pos);
    const vel = new THREE.Vector3(pv.x, pv.y, pv.z);
    const r = Math.max(0.4, e.info.radius);
    const blastR = Math.max(2.5, r * 3.2);
    ctx.fx.explosionEx?.({ position: pos, velocity: vel, radius: blastR, kind: 'engine' });
    ctx.fx.debrisBurst?.({ position: pos, velocity: vel, count: 6 + Math.floor(Math.random() * 7), size: r * 0.5, kind: 'metal' });
    const out = _v2.set(Math.sign(e.info.thrustPoint.x) || 1, 0.4, 0).applyQuaternion(visual.root.quaternion).normalize();
    ctx.fx.sparks(pos, out, 1.2);
    const part = visual.partByName[e.info.part];
    if (part && ctx.fx.attachTrail) {
      _m.compose(part.object.position, part.object.quaternion, part.object.scale).invert();
      const off = e.info.exhaustPoint.clone().applyMatrix4(_m);
      e.trailSize = r * 1.6;
      e.trail = ctx.fx.attachTrail(part.object, off, { fire: 0.8, smoke: 1, size: e.trailSize });
    }
    // The blast and the suddenly dead, windmilling nacelle yaw the nose toward the dead side.
    const side = Math.sign(e.info.thrustPoint.x);
    if (side !== 0 && this.model) {
      const I = this.model.inertia;
      const up = _v.set(0, 1, 0).applyQuaternion(visual.root.quaternion);
      const fwd = _v2.set(0, 0, 1).applyQuaternion(visual.root.quaternion);
      const ky = I.y * 0.12 * side;
      const kr = -I.z * 0.04 * side;
      body.applyTorqueImpulse({ x: up.x * ky + fwd.x * kr, y: up.y * ky + fwd.y * kr, z: up.z * ky + fwd.z * kr }, true);
    }
    e.windmill = e.info.propeller ? Math.random() < 0.5 : true;
    e.spreadAt = this.simTime + 6 + Math.random() * 6;
    e.spreadWill = Math.random() < 0.3;
    if ((this.type === 'jumbo' || this.type === 'bizjet') && Math.random() < 0.15) e.tearAt = this.simTime + 0.3 + Math.random() * 0.9;
    this.assistPenalty += 0.12;
    ctx.events.emit('engineExplode', { type: this.type!, engine: index, position: pos, velocity: vel, radius: blastR });
    if (!failure) ctx.events.emit('masterCaution', { text: `ENGINE ${index} FIRE`, level: 'warning' });
    ctx.events.emit('vibrate', { pattern: [40, 30, 90] });
    try {
      ctx.cameraRig.shake(0.35, 0.6);
    } catch {
      /* camera */
    }
  }

  explode(): void {
    const { ctx } = this;
    if (!this.active || !this.tracked || this.split) return;
    const body = this.body;
    const visual = this.visual;
    this.inCockpitSequence = false;
    const pos = new THREE.Vector3();
    const vel = new THREE.Vector3();
    if (body) {
      const t = body.translation();
      const v = body.linvel();
      pos.set(t.x, t.y, t.z);
      vel.set(v.x, v.y, v.z);
    }
    try {
      ctx.breakup.explodeTotal(this.tracked);
    } catch (err) {
      reportError('[planes] explodeTotal failed', err);
    }
    ctx.game.slowMo(0.3, 1.5);
    // Fallback when the breakup module did not split the plane (stub): fireball + charred, still crashed.
    if (this.tracked && this.tracked.body && ctx.breakup.pieces.length === 0 && body && visual) {
      ctx.fx.explosionEx?.({ position: pos, velocity: vel, radius: this.cfg?.explosionRadius ?? 20, kind: 'plane' });
      if (!ctx.fx.explosionEx) ctx.fx.explosion(pos, (this.cfg?.explosionRadius ?? 20) / 6);
      visual.setCharred('*', 1);
      for (const e of this.engines) if (e.st.status === 'ok') e.st.status = 'destroyed';
    }
    this.markCrashed();
  }

  explodeMiddle(): void {
    const { ctx } = this;
    const visual = this.visual;
    const body = this.body;
    if (!this.active || !this.tracked || !visual || !body || this.split || this.crashed) return;
    const ids = visual.breakModes.middle;
    const j = visual.joints.find((x) => x.id === ids[0]);
    const center = this.worldPoint(j ? j.position : ZERO, new THREE.Vector3());
    const v = body.linvel();
    const vel = new THREE.Vector3(v.x, v.y, v.z);
    const r = Math.max(2, visual.dims.height * 0.35);
    // No cockpit ride (user feedback): the camera stays outside and follows the front section, framing both halves.
    this.inCockpitSequence = false;
    this.middleSplitT = this.simTime;
    let pieces: WreckPiece[] = [];
    try {
      pieces = ctx.breakup.breakJoints(this.tracked, ids, { center, energy: this.blastEnergy(0.35), kind: 'middle' });
    } catch (err) {
      reportError('[planes] breakJoints(middle) failed', err);
    }
    if (!pieces.length) {
      // The breakup module does the ring blast, mist and debris; this is only the fallback.
      ctx.fx.explosionEx?.({ position: center, velocity: vel, radius: r * 2.2, kind: 'plane' });
      ctx.fx.mist?.(center, vel, r * 2);
      ctx.fx.debrisBurst?.({ position: center, velocity: vel, count: 14, size: r * 0.25, kind: 'panel' });
      ctx.fx.debrisBurst?.({ position: center, velocity: vel, count: 18, size: r * 0.15, kind: 'paper' });
      ctx.events.emit('planeExplosion', { position: center, velocity: vel, radius: r * 2.2, kind: 'middle' });
    }
    ctx.game.slowMo(0.45, 1.2);
  }

  explodeTail(): void {
    const { ctx } = this;
    const visual = this.visual;
    const body = this.body;
    if (!this.active || !this.tracked || !visual || !body || this.split || this.crashed || this.tailLost) return;
    const bm = visual.breakModes;
    const ids = [...bm.tailRequired, ...bm.tailOptional.filter(() => Math.random() < 0.5)];
    const tailPart = visual.partByName.tailCone ?? visual.partByName.fuselageRear;
    const center = this.worldPoint(tailPart ? tailPart.com : new THREE.Vector3(0, 0, -visual.dims.length * 0.4), new THREE.Vector3());
    const v = body.linvel();
    const vel = new THREE.Vector3(v.x, v.y, v.z);
    const r = Math.max(2, visual.dims.height * 0.3);
    // Flight-model side: the tail surfaces are gone whatever the breakup does with the meshes.
    const lost = new Set<string>(['fin']);
    for (const id of ids) {
      const jj = visual.joints.find((x) => x.id === id);
      if (jj) lost.add(jj.b);
    }
    for (const jj of visual.joints) if (jj.a === 'fin' && jj.b.startsWith('tailplane')) lost.add(jj.b); // T-tail goes with the fin
    let pieces: WreckPiece[] = [];
    try {
      pieces = ctx.breakup.breakJoints(this.tracked, ids, { center, energy: this.blastEnergy(0.25), kind: 'tail' });
    } catch (err) {
      reportError('[planes] breakJoints(tail) failed', err);
    }
    if (!pieces.length) {
      ctx.fx.explosionEx?.({ position: center, velocity: vel, radius: r * 2, kind: 'plane' });
      ctx.fx.debrisBurst?.({ position: center, velocity: vel, count: 12, size: r * 0.25, kind: 'metal' });
      ctx.events.emit('planeExplosion', { position: center, velocity: vel, radius: r * 2, kind: 'tail' });
    }
    if (!this.split) {
      this.model?.loseParts(lost);
      this.setTailLost();
      if (!pieces.length && tailPart && ctx.fx.attachTrail) {
        const target = (visual.partByName.fuselageRear ?? tailPart).object;
        this.tailTrails.push(ctx.fx.attachTrail(target, new THREE.Vector3(0, 0, 0), { fire: 1, smoke: 1, size: r * 0.9 }));
      }
      this.tailExplodeAt = 25 + Math.random() * 15;
    }
    ctx.game.slowMo(0.5, 1.0);
    ctx.events.emit('masterCaution', { text: 'FIRE — TAIL', level: 'warning' });
  }

  /**
   * Avionics blackout (T4's E03 ask: a bolt into the nose / radome): the cockpit glass goes dark, the flight HUD dies,
   * the stall warning goes silent and weapon locks drop for `seconds` (a longer one extends it; 0 = power back now),
   * then the screens reboot with red fail flags clearing one by one.
   */
  blackout(seconds: number): void {
    if (!(seconds > 0)) {
      this.avionics.clear();
      this.state.blackout = 0;
      return;
    }
    if (!this.active || !this.visual) return;
    this.avionics.start(seconds);
    this.state.blackout = this.avionics.left;
    this.instT = 0; // the panel goes dark on the next frame
  }

  skipSequence(): void {
    // The explode-middle cockpit ride was removed (outside camera instead); nothing to skip.
    this.inCockpitSequence = false;
  }

  // ─────────────────────────────── breakup callbacks ───────────────────────────────
  private onGearCollapse(t: TrackedPlane): void {
    if (t !== this.tracked) return;
    this.gearCollapsed = true;
  }

  private onPartsLost(t: TrackedPlane, parts: string[]): void {
    if (t !== this.tracked || !this.visual) return;
    const { physics } = this.ctx;
    const fresh = parts.filter((p) => !this.lostParts.has(p));
    if (!fresh.length) return;
    for (const p of fresh) {
      this.lostParts.add(p);
      const col = this.colliderByPart.get(p);
      if (col) {
        physics.removeCollider(col);
        this.colliderByPart.delete(p);
      }
      const ei = this.engines.findIndex((e) => e.info.part === p);
      if (ei >= 0) {
        const e = this.engines[ei];
        if (e.st.status === 'ok') this.visual.setEngineDamaged(ei + 1, true);
        const wasBurning = e.st.status === 'fire';
        e.st.status = 'detached';
        if (wasBurning) this.resetFireSpread();
        e.st.thrust = 0;
        e.st.spool = 0;
      }
      this.gear?.setWheelAlive(p, false);
    }
    this.model?.loseParts(fresh);
    if (fresh.some((p) => p.startsWith('fin') || p.startsWith('tailplane') || p === 'tailCone')) this.setTailLost();
    this.damageDrag += 0.004 * fresh.length;
    this.assistPenalty += 0.1 * fresh.length;
    this.syncMassFromBody();
  }

  private onSplit(t: TrackedPlane, pieces: WreckPiece[], cockpit: WreckPiece | null): void {
    if (t !== this.tracked) return;
    t.body = null;
    this.gear?.dispose();
    this.gear = null;
    this.floatGear = null;
    this.body = null;
    this.split = true;
    this.lastPieces = pieces.slice();
    this.cockpitPiece = cockpit;
    this.inCockpitSequence = false;
    // camera: the front section first after a middle split, else the breakup's focus (largest burning) piece
    this.camPiece = null;
    this.camRestT = 0;
    this.preferPiece = this.simTime - this.middleSplitT < 1 && cockpit ? cockpit : null;
    this.markCrashed();
    if (this.stallWarnOn) {
      this.stallWarnOn = false;
      this.ctx.events.emit('stallWarning', { on: false });
    }
    this.updateCameraTarget();
  }

  private onCrash(t: TrackedPlane, outcome: CrashOutcome, info: ImpactInfo): void {
    if (t !== this.tracked || outcome === 'landing') return;
    void info;
    this.wreckImpact = true; // the fire disintegration stops once the wreck has hit something
    this.markCrashed();
  }

  private markCrashed(): void {
    if (this.crashed) return;
    this.crashed = true;
    this.crashTime = 0;
    this.throttle = 0;
    this.ctx.game.slowMo(0.3, 1.5);
    if (this.jet) this.startCookOff();
  }

  // ─────────────────────────────── P01 fighter jets ───────────────────────────────
  /** Afterburner on (throttle to full) / off (back to full dry power at most). False when not flying a jet. */
  setAfterburner(on: boolean): boolean {
    if (!this.active || !this.jet || !this.body || this.crashed) return false;
    this.throttle = on ? 1 : Math.min(this.throttle, 0.9);
    return true;
  }

  /** Speed brake out for `seconds` (the P02 autopilot and the `speedbrake` command); 0 retracts it. */
  speedBrakeFor(seconds: number): boolean {
    if (!this.active || !this.jet) return false;
    this.speedBrakeTimer = Math.max(0, seconds);
    return true;
  }

  /** SH05: lower / raise the tail hook (state.hook follows in ~1 s). */
  setHook(down: boolean): void {
    if (!this.jet) return;
    this.hookTarget = down ? 1 : 0;
  }

  /**
   * S02 / SH04: start the flight of `type` parked at a pose (LOCAL ground point + yaw), e.g. a jet stand at another
   * airport or a carrier deck spot. The type's flyable record moves there; the previous plane goes back to its stand.
   * `opts.fade` boards through a fade like the home planes; `opts.before` runs right before the plane appears (the
   * caller hides its static copy). R / Respawn comes back to this pose, Retry in air flies that airport's approach,
   * and leaving the plane within 30 m of the pose sends it home so the caller's copy can show again.
   * False (nothing happens) while a transition runs or for an unknown type.
   */
  startAt(type: PlaneTypeId, pose: { pos: THREE.Vector3; yaw: number }, where: 'ground' = 'ground', opts?: { fade?: boolean; before?: () => void }): boolean {
    void where;
    const rec = this.parked.get(type);
    if (!rec || this.busy) return false;
    const px = pose.pos.x, py = pose.pos.y, pz = pose.pos.z, yaw = pose.yaw; // the caller may reuse its vector
    const go = () => {
      opts?.before?.();
      const far = this.ctx.engine.camera.position.distanceTo(_v.set(px, py, pz)) > 800;
      if (this.active && this.rec === rec) this.teardownFlight();
      rec.pos.set(px, py, pz);
      rec.yaw = yaw;
      rec.occupied = false;
      this.placeParked(rec);
      if (far) this.ctx.fx.clearAll(); // a teleport start: the smoke and fires of the old scene stay behind
      this.departure = { type, p: new THREE.Vector3(px, py, pz), yaw, remote: true };
      this.keepDeparture = true;
      this.startFlight(type, 'parked');
    };
    if (opts?.fade) this.fadeThen(go);
    else go();
    return true;
  }

  /**
   * Spawn → a parked plane at a LOCAL ground pose (the type's flyable record moves there: drive up and press F to
   * board). `null` pose = back to its stand. False while that plane is being flown.
   */
  parkAt(type: PlaneTypeId, pose: { pos: THREE.Vector3; yaw: number } | null): boolean {
    const rec = this.parked.get(type);
    if (!rec || rec.occupied) return false;
    const st = pose ?? this.standFor(type);
    const p = 'pos' in st ? st.pos : st.p;
    rec.pos.set(p.x, p.y, p.z);
    rec.yaw = st.yaw;
    this.placeParked(rec);
    return true;
  }

  /**
   * SH04 · catapult launch: your flight starts in `type` on a carrier deck. Every fixed step `follow(dt, out)` gives
   * the jet's LOCAL pose + velocity while it taxis / hooks up / rides the shuttle (the body is kinematic: no gear
   * raycast forces, no contacts with the deck); when it returns false the shuttle lets go and the jet flies on with
   * `out.vel` (deck velocity + the stroke's end speed). False while a transition runs.
   */
  launchFrom(type: PlaneTypeId, follow: CatapultFollow): boolean {
    if (this.busy) return false;
    const o = this.catOut;
    follow(0, o);
    this.startFlight(type, 'catapult', { pos: o.pos.clone(), dir: new THREE.Vector3(Math.sin(o.yaw), 0, Math.cos(o.yaw)), speed: 0 });
    const b = this.body;
    if (!b || this.type !== type) return false;
    b.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    this.catapult = follow;
    this.departure = null;
    return true;
  }

  /**
   * SH05 · arrestor trap / deck rollout: the plane you fly (in the air or rolling) rides a carrier deck from now on —
   * kinematic, `follow(dt, out)` every fixed step (the arresting wire pulls it to a stop, then it may taxi on to a
   * catapult through the same follow); false from follow lets it go as a dynamic body with out.vel. False when there
   * is no live intact flight or it already rides something.
   */
  rideFrom(follow: CatapultFollow): boolean {
    const b = this.body;
    if (!this.active || !b || this.crashed || this.catapult || this.busy) return false;
    b.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    this.catapult = follow;
    return true;
  }

  /** The jet you fly is on a carrier deck / catapult (SH04). */
  get onCatapult(): boolean {
    return !!this.catapult;
  }

  /** Commanded throttle 0..1 (SH04 reads it on the catapult: full = launch). */
  get throttleCmd(): number {
    return this.throttle;
  }

  private stepCatapult(dt: number, body: RAPIER_T.RigidBody): void {
    const o = this.catOut;
    let on = true;
    try {
      on = this.catapult!(dt, o);
    } catch (err) {
      reportError('[planes] catapult follow failed', err);
      on = false;
    }
    _catE.set(-o.pitch, o.yaw, 0);
    _catQ.setFromEuler(_catE);
    if (on) {
      body.setNextKinematicTranslation(o.pos);
      body.setNextKinematicRotation(_catQ);
      return;
    }
    // the shuttle lets go: a dynamic body again, flying at the deck's velocity + the stroke's end speed
    this.catapult = null;
    body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    body.setTranslation(o.pos, true);
    body.setRotation(_catQ, true);
    body.setLinvel(o.vel, true);
    body.setAngvel(_catZ, true);
    this.interp.reset(body);
    this.parking = false;
    this.onGround = false;
    this.autoGearUpDone = false;
    this.flaps = this.flapsTarget = 0.5;
    // flung off the bow at full power (afterburner on the jets): pull up, then throttle back yourself
    this.throttle = 1;
    for (const e of this.engines) e.st.spool = Math.max(e.st.spool, 0.9);
  }

  /** Lined up on the start airport's runway, engines spooled to 60 % (Codex TRY IT, `runway <type>`). */
  startOnRunway(type: PlaneTypeId): void {
    if (!this.parked.has(type) || this.busy) return;
    this.ctx.fx.clearAll();
    this.startFlight(type, 'runway');
    this.throttle = 0.6;
    for (const e of this.engines) e.st.spool = 0.6;
    this.parking = false;
  }

  // T8 hook (FR-0004): the character on foot climbs into a parked plane (src/features/boarding)
  parkedPlane(type: PlaneTypeId): PlaneVisual | null {
    const rec = this.parked.get(type);
    return rec && !rec.occupied && rec.body && rec.visual.root.parent ? rec.visual : null;
  }
  boardParked(type: PlaneTypeId): boolean {
    if (this.busy || !this.parkedPlane(type)) return false;
    this.startFlight(type, 'parked');
    return this.active && this.type === type;
  }

  /** World position of a parked plane (spawn handles), or null. */
  parkedPosition(type: PlaneTypeId): THREE.Vector3 | null {
    const rec = this.parked.get(type);
    return rec && !rec.occupied ? rec.visual.root.position : null;
  }

  /** Per frame while flying a jet: afterburner edges, Mach crossings (sonic boom), the low-level rooster tail. */
  private updateJet(dt: number): void {
    const { ctx } = this;
    const s = this.state;
    const lit = this.ab > 0.08 && !!this.body;
    if (lit !== this.abLit) {
      this.abLit = lit;
      ctx.events.emit('afterburner', { on: lit, type: this.type ?? 'viper' });
      if (lit) {
        try {
          ctx.cameraRig.shake(0.22, 0.45); // the afterburner kicks the camera
        } catch {
          /* camera */
        }
        ctx.events.emit('vibrate', { pattern: [35] });
      }
    }
    if (!this.body || this.crashed) return;
    const mach = s.mach ?? 0;
    if (!this.machOver && mach >= 1) {
      this.machOver = true;
      ctx.events.emit('sonicBoom', { position: s.position.clone(), velocity: s.velocity.clone() });
      ctx.events.emit('toast', { text: '💥 MACH 1', ms: 1100 });
      if (s.altitudeAgl < 200) {
        // breaking the sound barrier on the deck: a heartbeat of slow motion and a hard camera jolt
        ctx.game.slowMo(0.35, 0.9);
        try {
          ctx.cameraRig.shake(0.4, 0.6);
        } catch {
          /* camera */
        }
        ctx.events.emit('vibrate', { pattern: [60, 40, 90] });
      }
    } else if (this.machOver && mach < 0.96) this.machOver = false;
    // rooster tail: below 60 m above 1000 km/h — dust over land, a spray sheet over water (30 Hz)
    if (!s.onGround && s.altitudeAgl < 60 && s.airspeedKmh > 1000) {
      this.roosterT -= dt;
      if (this.roosterT <= 0) {
        this.roosterT = 1 / 30;
        const k = (1 - s.altitudeAgl / 60) * Math.min(1.6, s.airspeedKmh / 1200);
        const f = s.forward;
        const x = s.position.x - f.x * 6;
        const z = s.position.z - f.z * 6;
        const w = this.waterAt(x, z);
        const wet = w !== null && w >= this.groundY - 0.4;
        _v.set(x, this.groundY + 0.2, z);
        _v2.copy(s.velocity).multiplyScalar(0.35).setY(6 + 10 * k);
        if (wet && ctx.fx.spraySheet) ctx.fx.spraySheet(_v, _v2, 0.6 + 0.8 * k);
        else if (!wet) ctx.fx.dust(_v, 0.5 + 1.3 * k);
      }
    }
  }

  /** Every loaded store goes off: one secondary blast per store, 0.2–0.8 s apart, along the wreck's fall line. */
  private startCookOff(): void {
    const visual = this.visual;
    if (!visual || this.cookOffs.length) return;
    // P03: only the stores still hanging on the jet (fired ones are gone until they reload)
    const stores = (visual.hardpoints ?? []).filter((h) => !h.name.startsWith('gun') && (visual.storeShown?.(h.name) ?? true)).length;
    if (!stores) return;
    const span = visual.dims.span;
    let t = 0.15 + Math.random() * 0.25;
    for (let k = 0; k < stores; k++) {
      t += 0.2 + Math.random() * 0.6;
      this.cookOffs.push({ t, dx: (Math.random() - 0.5) * span * 0.6, dy: (Math.random() - 0.3) * span * 0.25, dz: (Math.random() - 0.5) * span * 0.6, r: 0.28 + Math.random() * 0.2 });
    }
    this.cookT = 0;
    this.cookFrom = this.cameraTarget?.object ?? visual.root;
  }

  private updateCookOff(dt: number): void {
    const { ctx } = this;
    this.cookT += dt;
    while (this.cookOffs.length && this.cookOffs[0].t <= this.cookT) {
      const c = this.cookOffs.shift()!;
      const from = this.cameraTarget?.object ?? this.cookFrom;
      if (!from) continue;
      from.getWorldPosition(this.cookPos);
      this.cookPos.x += c.dx;
      this.cookPos.y += c.dy;
      this.cookPos.z += c.dz;
      this.cookVel.copy(this.cameraTarget?.velocity ?? ZERO).multiplyScalar(0.6);
      const w = this.waterAt(this.cookPos.x, this.cookPos.z);
      if (w !== null && this.cookPos.y < w + 0.5) continue; // stores don't cook off under water
      const radius = (this.cfg?.explosionRadius ?? 20) * c.r;
      ctx.fx.explosionEx?.({ position: this.cookPos, velocity: this.cookVel, radius, kind: 'secondary' });
      ctx.fx.sparks(this.cookPos, _v.set(0, 1, 0), 1.2);
      ctx.fx.debrisBurst?.({ position: this.cookPos, velocity: this.cookVel, count: 8, size: 0.35, kind: 'metal' });
      ctx.events.emit('planeExplosion', { position: this.cookPos.clone(), velocity: this.cookVel.clone(), radius, kind: 'secondary' });
      ctx.events.emit('cookOff', { position: this.cookPos.clone() });
      try {
        ctx.cameraRig.shake(0.18, 0.35);
      } catch {
        /* camera */
      }
    }
  }

  private setTailLost(): void {
    if (this.tailLost) return;
    this.tailLost = true;
    this.tailT = 0;
    if (this.tailExplodeAt === Infinity) this.tailExplodeAt = 25 + Math.random() * 15;
    this.state.damage.tailLost = true;
  }

  private blastEnergy(f: number): number {
    return (this.cfg?.fuelKg ?? 1000) * f;
  }

  /**
   * The breakup system owns the surviving body's mass properties (it sets them before calling onPartsLost);
   * read them back so the flight model's torques/CoM stay consistent.
   */
  private syncMassFromBody(): void {
    const body = this.body;
    const model = this.model;
    if (!body || !model) return;
    const m = body.mass();
    if (!(m > 0)) return;
    model.mass = m;
    const c = body.localCom();
    model.comOffset.set(c.x, c.y, c.z);
    // Principal inertia → diagonal in body axes (the principal frame may be rotated/permuted).
    const pi = body.principalInertia();
    const f = body.principalInertiaLocalFrame();
    _q.set(f.x, f.y, f.z, f.w);
    const ax = [_v.set(1, 0, 0).applyQuaternion(_q).clone(), _v.set(0, 1, 0).applyQuaternion(_q).clone(), _v.set(0, 0, 1).applyQuaternion(_q).clone()];
    const pv = [pi.x, pi.y, pi.z];
    const I = model.inertia;
    I.set(0, 0, 0);
    for (let k = 0; k < 3; k++) {
      const a = ax[k];
      I.x += pv[k] * a.x * a.x;
      I.y += pv[k] * a.y * a.y;
      I.z += pv[k] * a.z * a.z;
    }
  }

  private worldPoint(local: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const body = this.body;
    if (body) {
      const t = body.translation();
      const r = body.rotation();
      _q.set(r.x, r.y, r.z, r.w);
      return out.copy(local).applyQuaternion(_q).add(_v2.set(t.x, t.y, t.z));
    }
    if (this.visual) return this.visual.root.localToWorld(out.copy(local));
    return out.copy(local);
  }

  private lapse(v: number): number {
    const cfg = this.cfg!;
    if (cfg.propV0 > 0) return Math.max(0, 1 - v / cfg.propV0);
    return Math.max(0.1, 1 - (cfg.thrustLapse * v) / (cfg.topKmh / KMH));
  }

  // ─────────────────────────────── fixed step ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (this.frozenAt) return; // in a missile control room: your plane waits where it is
    this.simTime += dt;
    const body = this.body;
    const model = this.model;
    const cfg = this.cfg;
    const gear = this.gear;
    const visual = this.visual;
    if (!body && this.split) this.updateEngulfAfterSplit(dt);
    if (!body || !model || !cfg || !gear || !visual) return;
    const { ctx } = this;
    if (!ctx.physics.world.bodies.contains(body.handle)) {
      // The body was removed behind our back (breakup replaced it without onSplit): treat as split.
      if (this.tracked) this.onSplit(this.tracked, [], null);
      return;
    }
    const A = CONFIG.planes.assist;
    const t = body.translation(_ft);
    const lv = body.linvel(_fv);
    const vyPre = lv.y;
    const gs = len2(lv.x, lv.z);
    const inp = ctx.input.state;
    const controllable = !this.crashed && ctx.game.mode === 'plane' && ctx.game.state === 'driving';
    const assisted = this.walking || ctx.settings.values.flightAssisted !== false;

    // Throttle.
    if (controllable) {
      if (inp.throttleSet >= 0) this.throttle = clamp(inp.throttleSet, 0, 1);
      else if (inp.throttleAxis !== 0) this.throttle = clamp(this.throttle + inp.throttleAxis * 0.55 * dt, 0, 1);
    } else if (this.crashed) this.throttle = 0;

    // Height above ground / water.
    this.groundY = this.groundAt(t.x, t.z, t.y + 2);
    const rest = PlaneGear.restHeight(visual, cfg);
    this.agl = Math.max(0, t.y - rest - this.groundY);

    // Engines.
    const V = model.airspeed;
    const ceiling = ceilingOf(this.type);
    const ceil = 1 - 0.92 * smoothstep(ceiling - 300, ceiling + 500, t.y);
    const thrusts = this.inputs.thrust;
    thrusts.length = this.engines.length;
    // P01 jets: throttle 0..0.92 = dry power, past 0.92 the afterburner (pad BOOST held = full AB)
    const J = this.jet;
    const thr = controllable && this.abBoost ? 1 : this.throttle; // pad BOOST held = full power (jets: full AB)
    const dryCmd = J ? Math.min(1, thr / 0.92) : thr;
    let abMul = 1;
    if (J) {
      const anyOk = this.engines.some((e) => e.st.status === 'ok');
      const abT = anyOk && !this.crashed && thr > 0.92 ? Math.min(1, (thr - 0.92) / 0.08) : 0;
      this.ab = approach(this.ab, abT, dt / (abT > this.ab ? 0.45 : 0.3));
      abMul = 1 + (J.abMul - 1) * this.ab;
    }
    for (let i = 0; i < this.engines.length; i++) {
      const e = this.engines[i];
      const ok = e.st.status === 'ok';
      const FT = this.failures ? this.failures.thrust : 1; // T7-N05: fuel starvation spools them down
      const target = ok ? dryCmd * FT : 0;
      const rate = (target > e.st.spool ? 1 : 1.5) / cfg.spoolS;
      e.st.spool = approach(e.st.spool, target, rate * dt);
      const T = ok ? cfg.thrust * (cfg.idle + (1 - cfg.idle) * e.st.spool) * this.lapse(V) * ceil * abMul * FT : 0;
      e.st.thrust = T;
      thrusts[i] = T;
      const spinT = ok ? (e.info.propeller ? lerp(45, 260, e.st.spool) : lerp(20, 90, e.st.spool)) : e.windmill ? V * (e.info.propeller ? 0.9 : 0.4) : 0;
      e.propSpeed = damp(e.propSpeed, spinT, ok ? 2 : e.windmill ? 1 : 6, dt);
      e.propAngle = (e.propAngle + e.propSpeed * dt) % (Math.PI * 2);
      // fire spread / tear-off
      if (e.st.status === 'fire') {
        if (!e.spread && this.simTime >= e.spreadAt) {
          e.spreadAt = Infinity;
          if (e.spreadWill) {
            e.spread = true;
            e.st.fire = 1;
            const p = e.info.thrustPoint;
            this.sideDrag.push({ point: new THREE.Vector3(p.x * 0.7, p.y, p.z), cdA: 0.006 * model.S });
            this.assistPenalty += 0.15;
            this.ctx.events.emit('engineFireSpread', { engine: i + 1, position: this.worldPoint(p, new THREE.Vector3()) });
          }
        }
        if (this.simTime >= e.tearAt) {
          e.tearAt = Infinity;
          const mount = visual.breakModes.engineMount[i + 1];
          if (mount && this.tracked) {
            try {
              const c = this.worldPoint(e.info.thrustPoint, new THREE.Vector3());
              ctx.breakup.breakJoints(this.tracked, [mount], { center: c, energy: this.blastEnergy(0.02), kind: 'engine' });
            } catch (err) {
              reportError('[planes] engine tear-off failed', err);
            }
            if (!this.body) return;
          }
        }
      }
    }

    // Jet blast: near the ground the exhaust throws whatever stands behind the plane (20 Hz, one shape query).
    const bb = this.body;
    if (bb && !this.crashed) this.blast.step(dt, bb, this.engines, this.agl, this.groundY);
    else this.blast.reach = 0;

    // SH04: on a carrier deck / catapult shuttle the caller moves the (kinematic) jet; it flies once it lets go
    if (this.catapult) {
      this.stepCatapult(dt, bb ?? body);
      if (this.onCatapult) return;
    }

    // Fire escalation: several engine fires engulf the airframe, then it comes apart (no explosion at the end).
    if (this.updateEngulf(dt)) return;

    // Gear: automatic in both modes (there is no GEAR button; G stays as an override for 8 s).
    // Up after lift-off (Assisted > autoGearUpAgl, Realistic > autoGearUpAglRealistic, climbing); down on approach
    // (descending below autoGearDownAgl under autoGearDownSpeed × Vs) or whenever close to the ground and slow.
    if (cfg.retractable && controllable && !this.gearCollapsed && !this.onGround && this.simTime - this.manualGearT > 8) {
      const upAgl = assisted ? A.autoGearUpAgl : A.autoGearUpAglRealistic;
      if (this.gearTarget === 1 && !this.autoGearUpDone && this.agl > upAgl && vyPre > 1) {
        this.gearTarget = 0;
        this.autoGearUpDone = true;
        this.autoGearUpT = this.simTime;
      }
      const approachDown = this.agl < A.autoGearDownAgl && vyPre < -1 && V < A.autoGearDownSpeed * model.vStall && this.simTime - this.autoGearUpT > 10;
      const nearGround = this.agl < A.autoGearNearAgl && V < 2 * model.vStall && vyPre < 0.5;
      if (this.gearTarget === 0 && (approachDown || nearGround)) this.gearTarget = 1;
    }
    if (this.gearLock !== null && cfg.retractable && !this.gearCollapsed && !this.onGround) this.gearTarget = this.gearLock;
    if (!cfg.retractable) this.gearTarget = 1;
    if (this.onGround && !this.gearCollapsed) this.gearTarget = 1;
    const gS = this.failures?.gearFreeFall ? this.failures.gearS : this.type === 'jumbo' ? 7 : this.jet ? 3.5 : 5; // T7-N05: free fall
    this.gearPos = approach(this.gearPos, this.gearTarget, dt / gS);

    // Flaps (automatic schedule by speed; the HUD shows them).
    const kmh = V * KMH;
    if (this.flapsOverride !== null) this.flapsTarget = this.flapsOverride;
    else if (this.onGround) this.flapsTarget = gs > 25 && this.throttle < 0.3 && this.airborneT === 0 && this.maxAglAir === 0 && this.flaps > 0.75 ? 1 : 0.5;
    else if (kmh > cfg.flapsUpKmh) this.flapsTarget = 0;
    else if (kmh < cfg.flapsLandKmh && (this.gearPos > 0.5 || !cfg.retractable) && this.airborneT > 10 && (vyPre < -1 || this.agl < 300)) this.flapsTarget = 1;
    else if (kmh < cfg.flapsUpKmh - 25 && this.flapsTarget === 0) this.flapsTarget = 0.5;
    this.flaps = approach(this.flaps, this.flapsTarget, 0.22 * dt);

    // Brakes: automatic (no BRAKE button). On the ground with the throttle at/near idle the wheel brakes work
    // (landing rollout, stopping on the apron) and the parking brake sets once stopped; any throttle releases both.
    // B / Space stay as a manual override.
    const idleish = this.throttle <= A.autoBrakeThrottle;
    const autoBrake = controllable && this.onGround && idleish && this.airborneT === 0;
    const brakeIn = controllable && (inp.planeBrake || autoBrake || (this.speedBrakeHeld && this.onGround)) ? 1 : 0;
    if (this.parking && !this.crashed && controllable && !idleish) this.parking = false;
    if (this.onGround && gs < 0.5 && idleish && controllable) {
      this.holdStillT += dt;
      if (this.holdStillT > 0.4) this.parking = true;
    } else this.holdStillT = 0;

    // Nose-wheel steering: tiller below 60 km/h, pedal steering above; assisted heading hold.
    const gkmh = gs * KMH;
    let steer = 0;
    if (controllable) {
      const maxSteer = lerp(cfg.steerDeg, 4, smoothstep(10, 60, gkmh)) * DEG * (gkmh > 160 ? 0.5 : 1);
      const cmd = clamp(inp.roll + inp.yaw, -1, 1);
      steer = -cmd * maxSteer;
      if (assisted && gs > 3) steer += (A.groundSteerK * model.r) / Math.max(1, gs / 8);
      steer = clamp(steer, -cfg.steerDeg * DEG, cfg.steerDeg * DEG);
    }
    const grip = ctx.env.weather?.grip ?? 1;
    const gearActive = this.gearPos >= 0.98 && !this.gearCollapsed;
    gear.update(dt, gearActive, steer, brakeIn, this.parking, clamp(grip, 0.3, 1));
    // P07 float gear: floats / the boat hull on the water surface (no collider; forces added after the flight model)
    const FG = this.floatGear;
    if (FG) FG.sample(body, FG.alive && this.agl < 30 ? this.waterAt(t.x, t.z) : null, controllable ? clamp(inp.roll + inp.yaw, -1, 1) : 0);
    const floatOn = !!FG && FG.wet > 0;
    const wasGround = this.onGround;
    this.onGround = gear.contacts > 0 || floatOn;

    // Touchdown classification (SPEC-PART2 §11).
    if (gear.contacts > 0 || floatOn) {
      if (!wasGround && this.airborneT > 0.5 && this.maxAglAir > 2.5 && !this.crashed) {
        if (gear.contacts > 0) this.classifyTouchdown(vyPre, gs, t);
        else this.classifyWaterTouchdown(vyPre, gs);
      }
      this.airborneT = 0;
      this.maxAglAir = 0;
      this.autoGearUpDone = false;
    } else {
      this.airborneT += dt;
      this.maxAglAir = Math.max(this.maxAglAir, this.agl);
    }
    if (!this.body) return; // a crash call may have split the plane

    // Out of map (ocean side only).
    this.updateOutOfMap(dt, t);
    if (!this.body) return;

    // Weather: wind + storm turbulence.
    const wind = ctx.env.wind;
    if (wind) this.inputs.wind.copy(wind);
    else this.inputs.wind.set(0, 0, 0);
    const wx = ctx.env.weather;
    const storm = clamp((wx?.storm ?? 0) + (wx?.gust ?? 0) * CONFIG.planes.turbulence.gustToStorm, 0, 1);
    const tb = this.inputs.turb;
    tb.multiplyScalar(Math.exp(-dt / 0.3));
    this.inputs.turbVert *= Math.exp(-dt / 0.4);
    if (storm > 0.02 && !this.onGround) {
      this.turbT -= dt;
      if (this.turbT <= 0) {
        this.turbT = (0.25 + Math.random() * 0.9) / (0.4 + storm);
        const k = storm * cfg.turbulence * CONFIG.planes.turbulence.jolt * Math.min(1, V / Math.max(1, model.vStall));
        tb.x += (Math.random() - 0.5) * 2.4 * k;
        tb.z += (Math.random() - 0.5) * 3.2 * k;
        tb.y += (Math.random() - 0.5) * 1.0 * k;
        this.inputs.turbVert += (Math.random() - 0.5) * 2 * CONFIG.planes.turbulence.vertical * storm * cfg.turbulence * 2;
      }
    }

    // Stall buffet (feel cue — the HUD has no speed tape): shaking grows as the AoA nears the stall.
    const aWarn = model.alphaStallBody - A.stallMarginDeg * DEG;
    const depth = this.onGround || this.crashed ? 0 : clamp((model.alpha - aWarn) / ((A.stallMarginDeg + 3) * DEG), 0, 1);
    this.buffet = depth;
    if (depth > 0) {
      this.buffetT -= dt;
      if (this.buffetT <= 0) {
        this.buffetT = 0.06 + Math.random() * 0.06;
        const k = depth * (0.2 + 0.8 * cfg.turbulence);
        tb.x += (Math.random() - 0.5) * k;
        tb.z += (Math.random() - 0.5) * k * 1.4;
      }
    }

    // Failure-sequence forcing: after the last engine, the plane must reach the sea within ~40 s.
    let liftScale = 1 - 0.4 * smoothstep(ceiling, ceiling + 800, t.y);
    let noseDown = 0;
    let gammaCap = 99;
    let failCd = 0;
    if (this.oom.state === 'failing' && this.oom.lastEngineT >= 0) {
      const tau = this.simTime - this.oom.lastEngineT;
      const within = CONFIG.planes.outOfMap.crashWithin;
      // ~40 s after the last engine; from very high up the dive is capped at ~30 m/s sink instead
      const total = Math.max(within, this.oom.aglAtLast / 30 + 5);
      const remaining = Math.max(3, total - 5 - tau);
      const vsReq = -this.agl / remaining;
      const Vg = Math.max(20, V);
      const gReq = Math.asin(clamp(vsReq / Vg, -0.7, 0));
      gammaCap = Math.min(-(3 + 0.5 * tau) * DEG, gReq * 1.15);
      noseDown = 0.02 + 0.004 * tau;
      failCd = 0.008 + 0.0015 * tau;
      // backup: if the pilot fights it (holding altitude), the wing gives up progressively
      if (vyPre > vsReq + 4) this.oom.liftScale = Math.max(0.15, this.oom.liftScale - 0.12 * dt);
      else this.oom.liftScale = Math.min(1, this.oom.liftScale + 0.06 * dt);
      liftScale *= this.oom.liftScale;
    }

    // Crippled fall (user feedback): a doomed plane (tail gone, airframe engulfed) must not glide down gracefully —
    // the longer it falls, the more lift it loses and the harder gravity pulls, so it accelerates and smashes in.
    {
      const F = CONFIG.planes.fall;
      const crippled = (this.tailLost || this.engulfStage >= 2) && !this.onGround && !this.crashed;
      if (crippled && vyPre < -F.startSinkMs) this.fallT += dt;
      else if (!crippled) this.fallT = Math.max(0, this.fallT - 2 * dt);
      const f = smoothstep(0, F.rampS, this.fallT);
      liftScale *= 1 - F.liftLoss * f;
      const baseG = CONFIG.planes.gravity / Math.abs(CONFIG.physics.gravity);
      const gs = baseG + (F.maxGravityScale - baseG) * f;
      if (Math.abs(gs - this.fallG) > 0.01) {
        this.fallG = gs;
        body.setGravityScale(gs, true);
      }
    }

    // Tail lost: timer, fire spreading forward, final explosion if still airborne.
    if (this.tailLost) {
      this.tailT += dt;
      this.updateTailFire(visual);
      if (CONFIG.planes.engulf.tailExplodes && !this.onGround && !this.crashed && this.tailT >= this.tailExplodeAt) {
        this.explode();
        return;
      }
    }

    // Flight model.
    const fi = this.inputs;
    fi.pitch = controllable ? inp.pitch : 0;
    fi.roll = controllable ? inp.roll : 0;
    fi.yaw = controllable ? inp.yaw : 0;
    fi.assisted = assisted && !this.crashed;
    const failFade = this.oom.state === 'failing' && this.oom.lastEngineT >= 0 ? Math.max(0.4, 1 - (this.simTime - this.oom.lastEngineT) / 60) : 1;
    const ht = model.htailAlive;
    const fin = model.finAlive;
    fi.assistFactor = clamp(1 - this.assistPenalty, 0, 1) * failFade * (this.tailLost ? 0.35 * ht : 1);
    fi.rollAssist = clamp(1 - this.assistPenalty, 0, 1) * failFade * (this.tailLost ? 0.7 : 1);
    fi.onGround = this.onGround;
    fi.agl = Math.max(0, t.y - this.groundY + (model.surfaces[0]?.pos.y ?? 0));
    fi.wheelAgl = this.agl;
    fi.gear = cfg.retractable ? this.gearPos : 1;
    fi.gearDown = gearActive;
    fi.flaps = this.flaps;
    fi.liftScale = liftScale;
    fi.extraCd = this.damageDrag + failCd + (this.tailLost ? 0.004 + 0.0004 * this.tailT : 0);
    if (this.failures) fi.extraCd += this.failures.drag; // T7-N05: Mayday spoilers (glide autopilot)
    // P01 speed brake (in the air: B / pad BRAKE / phone SPEED BRAKE / `speedbrake N`; on the ground B stays the wheel brake)
    if (J) {
      if (this.speedBrakeTimer > 0) this.speedBrakeTimer = Math.max(0, this.speedBrakeTimer - dt);
      const want = !this.onGround && !this.crashed && (this.speedBrakeTimer > 0 || (controllable && (inp.planeBrake || this.speedBrakeHeld)));
      // P02: the intercept autopilot opens it part way (its brake command) on top of the pilot's
      const apB = this.apOn && !this.onGround && !this.crashed ? clamp(this.autopilotBrake, 0, 1) : 0;
      this.speedBrake = approach(this.speedBrake, Math.max(want ? 1 : 0, apB), dt / 0.6);
      fi.extraCd += J.speedBrakeCd * this.speedBrake;
      this.hookPos = approach(this.hookPos, this.hookTarget, dt / 1.2);
    }
    // P07 cargo ramp: opens / closes over ramp.openS and drags (+dragK × cd0) while down
    const RP = (cfg as { ramp?: { openS: number; dragK: number } }).ramp;
    if (RP) {
      if (!this.crashed) this.rampOpen = approach(this.rampOpen, this.rampTarget, dt / Math.max(0.1, RP.openS));
      fi.extraCd += cfg.cd0 * RP.dragK * this.rampOpen;
    }
    // P07 glider: throttle back = airbrakes (spoilers out)
    const airbrake = (cfg as { airbrakeCd?: number }).airbrakeCd;
    if (airbrake && !this.crashed) fi.extraCd += airbrake * (1 - this.throttle);
    // asymmetric drag: fire spread + dead (windmilling / torn-open) nacelles still on the wing
    const dl = this.dragList;
    dl.length = 0;
    for (const sd of this.sideDrag) dl.push(sd);
    for (const e of this.engines) if (e.st.status === 'fire' || e.st.status === 'destroyed') dl.push(e.drag);
    fi.sideDrag = dl;
    fi.noseDown = noseDown;
    fi.gammaCap = gammaCap;
    fi.tailLost = this.tailLost;
    fi.tailTime = this.tailT;
    fi.controlScale.set(0.3 + 0.7 * ht, fin, this.tailLost ? 0.6 + 0.3 * ht : 1);
    // T7-N05 Mayday: hydraulics = weak, lagging surfaces; torn tail = no rudder
    const FF = this.failures;
    if (FF) {
      const lk = FF.lag > 0.01 ? 1 - Math.exp(-dt / FF.lag) : 1;
      this.fLag.p += (fi.pitch - this.fLag.p) * lk;
      this.fLag.r += (fi.roll - this.fLag.r) * lk;
      this.fLag.y += (fi.yaw - this.fLag.y) * lk;
      fi.pitch = this.fLag.p;
      fi.roll = this.fLag.r;
      fi.yaw = this.fLag.y * FF.yaw;
      fi.controlScale.x *= FF.ctl;
      fi.controlScale.z *= FF.ctl;
      fi.controlScale.y *= FF.yaw;
    }
    fi.rotationHelp = true;
    fi.liftScale *= this.wingFailInputs(dt, fi);
    if (this.autopilotGamma !== null && fi.assisted && Math.abs(fi.pitch) < 0.06 && !this.onGround) model.gammaHold = this.autopilotGamma;
    // ram autopilot (user request: "secretly" fly into another plane): steer + climb / dive at the intercept point
    const ram = this.ramTarget?.() ?? null;
    fi.bankCmd = null;
    if (ram && !this.crashed && !this.onGround && fi.assisted) {
      const dx = ram.x - t.x, dz = ram.z - t.z;
      const brg = (Math.atan2(dx, -dz) * 180) / Math.PI;
      let err = brg - this.state.heading;
      err = ((((err + 180) % 360) + 360) % 360) - 180;
      // a bank-angle command (P02): a jet's stick is a roll RATE, so the old stick deflection rolled it endlessly
      const lim = CONFIG.planes.assist.bankLimitDeg;
      fi.bankCmd = clamp(err * 1.6, -lim, lim) * DEG;
      fi.roll = 0;
      fi.pitch = 0;
      model.gammaHold = clamp(Math.atan2(ram.y - t.y, Math.max(1, len2(dx, dz))), -0.6, 0.45);
      // fast, not flat out: at 1050 km/h the two planes close too fast to meet (≈ 1.3 × cruise, as rams always flew)
      // (WATCH IT asks for the speed that keeps its distance)
      this.throttle = this.throttleForSpeed(this.ramSpeed?.() ?? (1.3 * cfg.cruiseKmh) / KMH);
    }
    // P02 SHOOT DOWN: the intercept autopilot holds a bank, a flight path and a speed (+ speed brake); it takes the
    // assists along even in Realistic (it flies through them)
    this.apOn = false;
    const ap = this.autopilot;
    if (ap && controllable && !this.crashed && !this.onGround && !this.walking) {
      const c = this.apCmd;
      if (ap(dt, t, lv, c)) {
        this.apOn = true;
        fi.assisted = true;
        fi.pitch = 0;
        fi.roll = 0;
        fi.yaw = 0;
        fi.bankCmd = clamp(c.bank, -85 * DEG, 85 * DEG);
        model.gammaHold = clamp(c.gamma, -0.6, 0.6);
        this.throttle = this.apThrottle(c.speed);
        this.autopilotBrake = c.brake;
      }
    }
    if (!this.apOn) this.autopilotBrake = 0;
    model.step(dt, body, fi);
    if (controllable && !this.onGround) {
      // speed follows the throttle (user request)
      let ok = 0, sp = 0;
      for (const e of this.engines) if (e.st.status === 'ok') {
        ok++;
        sp += e.st.spool;
      }
      let a = speedPush(model, model.airspeed, ok ? sp / ok : 0, (this.engines.length ? ok / this.engines.length : 0) * (this.failures ? this.failures.thrust : 1), this.ab);
      if (a > 0 && this.speedBrake > 0) a *= 1 - this.speedBrake; // P01: the speed push never fights the speed brake
      if (a !== 0) {
        const v = body.linvel(_rv);
        const V = len3(v.x, v.y, v.z);
        if (V > 1) {
          const k = (a * body.mass()) / V;
          body.addForce({ x: v.x * k, y: v.y * k, z: v.z * k }, true);
        }
      }
    }
    this.wingFailTorque(dt, body);
    if (this.failures && this.failures.slip !== 0 && !this.onGround && !this.crashed) this.slipTorque(body, model, this.failures.slip);
    // P07: the water carries the floats / hull (FlightModel.step reset the forces; add them on top)
    if (FG && FG.wet > 0 && this.body === body) FG.apply(body);
    // P07: rising air carries light planes up (the air mass moves, the airflow over the wing stays the same)
    this.airLift = 0;
    const lift = this.liftAt;
    if (lift && this.type && !this.onGround && !this.crashed && this.agl > 2 && this.body === body) {
      const w = lift(t.x, t.y, t.z, this.type);
      if (w !== 0 && Number.isFinite(w)) {
        this.airLift = w;
        _lt.x = t.x;
        _lt.y = t.y + w * dt;
        _lt.z = t.z;
        body.setTranslation(_lt, true);
      }
    }

    // Fallbacks when nobody else classified the crash: under water, or falling out of the world.
    const water = FG?.waterY ?? this.waterAt(t.x, t.z);
    if (water !== null && t.y < water - 1.2 && !(FG?.alive && t.y > water - 6 && !this.crashed)) {
      this.submergedT += dt;
      if (this.submergedT > 0.25 && !this.crashed && this.tracked) {
        const info = this.impactInfo(body, 'water', 'fuselageCenter');
        try {
          ctx.breakup.crash(this.tracked, 'waterCrash', info);
        } catch (err) {
          reportError('[planes] breakup.crash(water) failed', err);
        }
        this.markCrashed();
      }
      // Last-resort water drag so a body nobody handles doesn't sink forever.
      if (this.body && t.y < water - 15) {
        const v = this.body.linvel(_rv);
        this.body.setLinvel({ x: v.x * 0.9, y: Math.max(v.y * 0.85, -0.5), z: v.z * 0.9 }, true);
        this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      }
    } else this.submergedT = 0;
    if (this.body && t.y < CONFIG.world.killY - 200) this.markCrashed();
  }

  private waterAt(x: number, z: number): number | null {
    try {
      return this.ctx.terrain?.waterAt?.(x, z) ?? null;
    } catch {
      return null;
    }
  }

  private impactInfo(body: RAPIER_T.RigidBody, surface: ImpactSurface, part: string, at?: THREE.Vector3): ImpactInfo {
    const t = body.translation();
    const v = body.linvel();
    const vel = new THREE.Vector3(v.x, v.y, v.z);
    const h = len2(v.x, v.z);
    return {
      position: at ? at.clone() : new THREE.Vector3(t.x, t.y, t.z),
      velocity: vel,
      normalSpeed: Math.max(0, -v.y),
      tangentSpeed: h,
      angleDeg: Math.atan2(-v.y, Math.max(0.01, h)) / DEG,
      part,
      energy: 0.5 * (this.model?.mass ?? 1) * vel.lengthSq(),
      surface,
    };
  }

  /** SH05: velocity (LOCAL) of the body under a ground collider at a point (a ship's deck); false = static ground. */
  private deckVel(handle: number, p: THREE.Vector3, out: THREE.Vector3): boolean {
    const c = handle >= 0 ? this.ctx.physics.world.getCollider(handle) : null;
    const b = c?.parent();
    if (!b || b.isFixed()) return false;
    const tr = b.translation(_tdL);
    const rx = p.x - tr.x, ry = p.y - tr.y, rz = p.z - tr.z;
    const w = b.angvel(_tdL);
    const wx = w.x, wy = w.y, wz = w.z;
    const v = b.linvel(_tdL);
    out.set(v.x + wy * rz - wz * ry, v.y + wz * rx - wx * rz, v.z + wx * ry - wy * rx);
    return true;
  }

  /** P07: spray sheets off the floats / hull while moving on the water (both sides: the flying boat's spray walls). */
  private updateSpray(): void {
    const FG = this.floatGear;
    if (!FG || !FG.wet || FG.speed < 5 || !this.body) return;
    const k = clamp((FG.speed / 22) * (this.type === 'flyingboat' ? 1.7 : 0.8) * Math.max(0.3, Math.min(1, FG.load)), 0.2, 3);
    const v = this.state.velocity;
    if (FG.sprayLn) this.ctx.fx.spraySheet?.(FG.sprayL, v, k);
    if (FG.sprayRn) this.ctx.fx.spraySheet?.(FG.sprayR, v, k);
  }

  /**
   * P07 · the floats / hull touched the water after flying: below the type's landVs (sink m/s), < 15° bank and not
   * nose-down it is a landing (splash, `planes.splashdown`), else a water crash (the breakup's water model takes over).
   */
  private classifyWaterTouchdown(vyPre: number, gs: number): void {
    const { ctx } = this;
    const FG = this.floatGear;
    const body = this.body;
    const model = this.model;
    const fc = (this.cfg as { float?: FloatCfg } | null)?.float;
    if (!FG || !body || !model || !this.tracked || !fc) return;
    const vs = Math.max(0, -vyPre);
    const bank = Math.abs(model.bank) / DEG;
    const info = this.impactInfo(body, 'water', 'fuselageCenter', FG.contact);
    info.normalSpeed = vs;
    info.tangentSpeed = gs;
    const v = body.linvel(_rv);
    _v.set(v.x, v.y, v.z);
    const big = Math.cbrt(model.mass) / 10;
    if (vs < fc.landVs && bank < 15 && model.pitch > -6 * DEG) {
      ctx.events.emit('touchdown', { position: info.position, verticalSpeed: vs, hard: vs > fc.landVs * 0.6 });
      ctx.fx.splash?.({ position: FG.contact, velocity: _v, size: Math.min(8, big * (0.6 + gs / 40)) });
      ctx.events.emit('planes.splashdown', { type: this.type ?? 'seaplane', position: FG.contact.clone(), speed: gs, verticalSpeed: vs });
      return;
    }
    // too hard / too steep / a wing in: a water crash
    FG.alive = false;
    this.tracked.floating = false;
    ctx.events.emit('touchdown', { position: info.position, verticalSpeed: vs, hard: true });
    try {
      ctx.breakup.crash(this.tracked, 'waterCrash', info);
    } catch (err) {
      reportError('[planes] crash(water) failed', err);
    }
    this.markCrashed();
  }

  private classifyTouchdown(vyPre: number, gs: number, t: { x: number; y: number; z: number }): void {
    const { ctx } = this;
    const body = this.body;
    const model = this.model;
    const gear = this.gear;
    if (!body || !model || !gear || !this.tracked) return;
    const L = CONFIG.planes.landing;
    let vs = Math.max(0, -vyPre);
    const bank = Math.abs(model.bank) / DEG;
    const tag = gear.groundHandle >= 0 ? ctx.physics.tagOf(gear.groundHandle) : null;
    // SH05: a ship's deck moves (and heaves): sink rate and ground speed relative to it
    const onShip = !!(tag?.data as { ship?: unknown } | undefined)?.ship;
    if (onShip && this.deckVel(gear.groundHandle, gear.contactPoint, _tdV)) {
      vs = Math.max(0, _tdV.y - vyPre);
      const lv = body.linvel(_tdL);
      gs = len2(lv.x - _tdV.x, lv.z - _tdV.z);
    }
    const water = this.waterAt(t.x, t.z);
    if (water !== null && gear.contactPoint.y < water - 0.1 && !onShip) return; // in the sea: the breakup handles water
    const surface: ImpactSurface =
      onShip ? 'runway' : tag?.material === 'water' ? 'water' : tag && (tag.kind === 'road' || tag.material === 'asphalt' || tag.material === 'concrete') ? 'runway' : 'ground';
    const wheel = gear.wheels[Math.max(0, gear.firstContact)]?.name ?? 'gearL';
    const info = this.impactInfo(body, surface, wheel, gear.contactPoint);
    info.normalSpeed = vs;
    info.tangentSpeed = gs;
    // T7-N05 Mayday: the gear folds on a firm (> 4 m/s) or crabbed (> 25°) touchdown: the breakup turns it into a belly slide
    let crab = 0;
    if (this.failures && gs > 10) {
      const r = body.rotation(_rr);
      _v.set(0, 0, 1).applyQuaternion(_q.set(r.x, r.y, r.z, r.w));
      const lv = body.linvel(_rv);
      crab = Math.acos(clamp((_v.x * lv.x + _v.z * lv.z) / Math.max(1e-3, len2(_v.x, _v.z) * len2(lv.x, lv.z)), -1, 1)) / DEG;
    }
    if (this.failures && (vs > 4 || crab > 25) && vs < 8) {
      ctx.events.emit('touchdown', { position: info.position, verticalSpeed: vs, hard: true });
      try {
        ctx.breakup.hardLanding(this.tracked, info);
      } catch (err) {
        reportError('[planes] hardLanding failed', err);
      }
    } else if (vs < L.normalVs && bank < L.maxBankDeg && model.pitch > -3 * DEG) {
      ctx.events.emit('touchdown', { position: info.position, verticalSpeed: vs, hard: false });
      for (const w of gear.wheels) {
        if (w.steerable || !w.contact) continue;
        ctx.fx.smoke(info.position, 0.5 + vs * 0.25 + gs * 0.005);
      }
      ctx.fx.dust(info.position, 0.3 + vs * 0.1);
    } else if (vs < L.hardVs) {
      ctx.events.emit('touchdown', { position: info.position, verticalSpeed: vs, hard: true });
      ctx.fx.smoke(info.position, 1.2);
      try {
        ctx.breakup.hardLanding(this.tracked, info);
      } catch (err) {
        reportError('[planes] hardLanding failed', err);
      }
    } else {
      ctx.events.emit('touchdown', { position: info.position, verticalSpeed: vs, hard: true });
      try {
        ctx.breakup.crash(this.tracked, 'groundCrash', info);
      } catch (err) {
        reportError('[planes] crash failed', err);
      }
      this.markCrashed();
    }
  }

  private updateOutOfMap(dt: number, t: { x: number; y: number; z: number }): void {
    const o = this.oom;
    const C = CONFIG.planes.outOfMap;
    const { events } = this.ctx;
    o.checkT -= dt;
    if (o.checkT <= 0) {
      o.checkT = 0.1;
      o.distance = this.offshore(t.x, t.z);
    }
    if (this.crashed || this.split) return;
    const warn = CONFIG.world.planeWarnOffshore;
    const fail = CONFIG.world.planeFailOffshore;
    if (o.state === 'ok') {
      if (o.distance > fail) this.startFailure();
      else if (o.distance > warn) {
        o.state = 'warning';
        o.countdown = C.countdown;
        events.emit('outOfMap', { state: 'warning', countdown: o.countdown });
        events.emit('masterCaution', { text: 'OUT OF MAP — TURN BACK', level: 'caution' });
      }
    } else if (o.state === 'warning') {
      o.countdown = Math.max(0, o.countdown - dt);
      if (o.distance < warn) {
        o.state = 'ok';
        o.countdown = 0;
        events.emit('outOfMap', { state: 'ok', countdown: 0 });
      } else if (o.countdown <= 0 || o.distance > fail) this.startFailure();
    } else {
      o.failT += dt;
      if (o.failT >= o.nextT) {
        const next = this.engines.findIndex((e) => e.st.status === 'ok');
        if (next >= 0) {
          o.nextT = o.failT + C.engineInterval;
          o.failed++;
          this.explodeEngine(next + 1, true);
          events.emit('masterCaution', { text: `ENGINE FAILURE — ${o.failed}/${this.engines.length}`, level: 'warning' });
        }
      }
      if (o.lastEngineT < 0 && !this.engines.some((e) => e.st.status === 'ok')) {
        o.lastEngineT = this.simTime;
        o.aglAtLast = this.agl;
      }
    }
  }

  private startFailure(): void {
    const o = this.oom;
    o.state = 'failing';
    o.countdown = 0;
    o.failT = 0;
    o.nextT = 0;
    o.failed = this.engines.filter((e) => e.st.status !== 'ok').length;
    this.ctx.events.emit('outOfMap', { state: 'failing', countdown: 0 });
  }

  private updateTailFire(visual: PlaneVisual): void {
    const fx = this.ctx.fx;
    if (!fx.attachTrail) return;
    const r = Math.max(2, visual.dims.height * 0.3);
    const grow = Math.min(1.8, 1 + this.tailT / 20);
    for (const tr of this.tailTrails) tr.setIntensity(1, 1, r * 0.9 * grow);
    const stages: [number, string][] = [[8, 'fuselageRear'], [16, 'fuselageCenter']];
    if (this.tailStage < stages.length && this.tailT >= stages[this.tailStage][0]) {
      const part = visual.partByName[stages[this.tailStage][1]];
      if (part && !this.lostParts.has(part.name)) this.tailTrails.push(fx.attachTrail(part.object, new THREE.Vector3(0, part.halfExtents.y * 0.5, 0), { fire: 0.9, smoke: 1, size: r * 0.8 }));
      this.tailStage++;
    }
  }

  postStep(): void {
    if (this.body) this.interp.capture(this.body);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** P04-b: your planes standing around (not flown, LOCAL ground points): runway blockers for the sky traffic. */
  forEachParked(fn: (x: number, y: number, z: number) => void): void {
    for (const rec of this.parked.values()) if (!rec.occupied && rec.visual.root.parent) fn(rec.pos.x, rec.pos.y, rec.pos.z);
  }

  update(dt: number, alpha: number): void {
    const { ctx } = this;
    const realDt = ctx.engine.realDt;
    this.updateLooseFires(dt);
    if (this.skyFires.length) this.updateSkyFires(realDt);
    if (this.wrecks.length) this.updateWrecks(dt);
    if (this.active && this.visual && dt > 0) this.treeStrikes(this.visual, dt);
    // Real airport appeared after init → drop the temporary airfield and re-park.
    if (this.tempField && ctx.world.data?.airport?.stands?.length) {
      this.setupAirfield();
      for (const rec of this.parked.values()) {
        if (rec.occupied) continue;
        const st = this.standFor(rec.type);
        rec.pos.copy(st.p);
        rec.yaw = st.yaw;
        this.placeParked(rec);
      }
    }
    if (this.pending && ctx.game.state === 'driving' && !this.busy) {
      const p = this.pending;
      this.pending = null;
      this.startFlight(p.type, p.air ? 'air' : 'runway');
    }
    if (ctx.game.mode === 'plane' && ctx.input.consume('gear')) this.toggleGear();

    const cam = ctx.engine.camera.position;
    const night = ctx.env.nightFactor ?? 0;
    for (const rec of this.parked.values()) {
      if (rec.occupied || !rec.visual.root.parent) continue;
      this.applyLod(rec.visual, cam, rec);
      const key = night > 0.3 ? 1 : 0;
      if (rec.lights !== key) {
        rec.lights = key;
        rec.visual.setLights({ nav: key === 1, strobe: false, beacon: false, landing: false });
      }
      rec.visual.update(dt);
    }

    if (this.active && this.visual) {
      const visual = this.visual;
      if (this.body) this.interp.apply(visual.root, alpha);
      // buffet felt through the camera too
      this.shakeT -= realDt;
      if (this.buffet > 0.05 && this.shakeT <= 0) {
        this.shakeT = 0.25;
        try {
          ctx.cameraRig.shake(0.04 + 0.16 * this.buffet, 0.3);
        } catch {
          /* camera */
        }
      }
      this.avionics.update(dt);
      this.updateVisual(dt, realDt, visual, night);
      this.fillState();
      if (this.jet) this.updateJet(dt);
      if (this.floatGear) this.updateSpray();
    } else if (this.avionics.left > 0) this.avionics.clear();
    if (this.cookOffs.length) this.updateCookOff(dt);
    if (this.active) {
      if (this.crashed) this.crashTime += realDt;
      this.updateCameraTarget(realDt);
    }
    this.updateBoardCandidate();
  }

  /** T7-N05: a torn tail holds a fixed sideslip the rudder can't take out (the plane crabs). PD on beta about body up. */
  private slipTorque(body: RAPIER_T.RigidBody, model: FlightModel, slip: number): void {
    const V = model.airspeed;
    if (V < 20) return;
    const q = body.rotation(_rr);
    _v.set(0, 1, 0).applyQuaternion(_q.set(q.x, q.y, q.z, q.w));
    const w = body.angvel(_rv);
    const r = w.x * _v.x + w.y * _v.y + w.z * _v.z;
    const k = model.inertia.y * Math.min(1, V / 60) * (1.6 * (slip - model.beta) - 1.8 * r);
    body.addTorque({ x: _v.x * k, y: _v.y * k, z: _v.z * k }, true);
  }

  private toggleGear(): void {
    const cfg = this.cfg;
    if (!cfg || !cfg.retractable || this.crashed || this.gearCollapsed || !this.body) return;
    // T7-N05 Mayday: the gear is locked up (no auto gear); G drops it (hydraulics gone: free fall, never back up)
    const FF = this.failures;
    if (FF && this.gearLock !== null) {
      if (this.gearLock === 1 && FF.gearFreeFall) return;
      this.gearLock = this.gearLock === 1 ? 0 : 1;
      this.manualGearT = this.simTime;
      this.ctx.events.emit('toast', { text: this.gearLock ? (FF.gearFreeFall ? '⚙ GEAR · free fall (8 s)' : '⚙ GEAR DOWN') : '⚙ GEAR UP · belly landing', ms: 1400 });
      return;
    }
    if (this.gearTarget === 1) {
      if (this.onGround) return;
      this.gearTarget = 0;
    } else this.gearTarget = 1;
    this.manualGearT = this.simTime;
  }

  private applyLod(visual: PlaneVisual, cam: THREE.Vector3, rec?: Parked): void {
    const L = Math.max(8, visual.dims.length);
    let d = cam.distanceTo(visual.root.position);
    // split: the pieces fly away from the old root — use the nearest part (cockpit view / walking inside a piece)
    if (!rec && !this.body) {
      for (const p of visual.parts) {
        p.object.getWorldPosition(_v);
        d = Math.min(d, cam.distanceTo(_v));
      }
    }
    const lod = CONFIG.planes.lod;
    let level: 0 | 1 | 2 = d < L * lod.high || d < 60 ? 0 : d < L * lod.medium ? 1 : 2;
    if (rec && isJet(rec.type)) {
      // P01: parked jets go to the merged 1-draw-call LOD early (3 jets ≤ 6 draw calls at the airport)
      const J = CONFIG.planeModels.parkedJetLod;
      level = d < J[0] ? 0 : d < J[1] ? 1 : 2;
    }
    if (rec) {
      if (rec.lod !== level) {
        rec.lod = level;
        visual.setLod(level);
      }
    } else if (this.lodLevel !== level) {
      this.lodLevel = level;
      visual.setLod(level);
    }
  }

  private updateVisual(dt: number, realDt: number, visual: PlaneVisual, night: number): void {
    const model = this.model;
    this.applyLod(visual, this.ctx.engine.camera.position, undefined);
    for (let i = 0; i < this.engines.length; i++) this.propAngles[i] = this.engines[i].propAngle;
    const c = model?.controls;
    visual.setControls({
      aileron: c?.aileron ?? 0, elevator: c?.elevator ?? 0, rudder: c?.rudder ?? 0,
      flaps: this.flaps, gear: this.cfg?.retractable ? this.gearPos : 1, propAngle: this.propAngles,
      speedBrake: this.speedBrake, hook: this.hookPos, bay: this.bayDoors, ramp: this.rampOpen,
    });
    if (this.jet && visual.setAfterburner) {
      for (const e of this.engines) visual.setAfterburner(e.info.index, e.st.status === 'ok' && !!this.body ? this.ab : 0, e.st.spool);
    }
    // Lights: nav/strobe/beacon in flight; landing lights low (and at night / gear down).
    const flying = !!this.body && !this.onGround;
    const running = !!this.body && this.engines.some((e) => e.st.status === 'ok');
    const gsp = this.state.groundSpeedKmh;
    const stealth = this.type === 'wraith'; // P01: the Wraith flies dark (nav lights off at night)
    const nav = !!this.body && (running || night > 0.3) && !stealth;
    const strobe = (flying || (running && gsp > 40)) && !stealth;
    const beacon = (running || flying) && !stealth;
    const landing = !!this.body && (this.agl < 450 || (this.onGround && gsp > 15)) && (night > 0.2 || (this.gearPos > 0.9 && (flying || gsp > 15)));
    const key = (nav ? 1 : 0) | (strobe ? 2 : 0) | (beacon ? 4 : 0) | (landing ? 8 : 0);
    if (key !== this.lightsKey) {
      this.lightsKey = key;
      visual.setLights({ nav, strobe, beacon, landing });
    }
    // Cockpit instruments (~15 Hz; flicker in the explode-middle sequence or with failing engines).
    this.instT -= realDt;
    if (this.instT <= 0) {
      this.instT = 1 / 15;
      for (let i = 0; i < this.engines.length; i++) this.instEngines[i] = this.engines[i].st.status;
      const s = this.state;
      const dark = this.avionics.left > 0; // E03 radome strike: flicker 1 + the glass dark / rebooting
      const flicker = dark ? 1 : this.inCockpitSequence ? 0.5 + Math.random() * 0.5 : this.oom.state === 'failing' ? 0.25 : this.tailLost ? 0.35 : 0;
      visual.setInstruments({
        airspeedKmh: s.airspeedKmh, altitude: s.altitude, verticalSpeed: s.verticalSpeed, heading: s.heading, throttle: this.throttle,
        engines: this.instEngines, stall: s.stallWarning, flicker, power: dark ? this.avionics.power : 1,
      });
    }
    // Fire trails stretch and grow with airspeed.
    const V = model?.airspeed ?? 0;
    for (const e of this.engines) {
      if (!e.trail) continue;
      const k = Math.min(1, V / 60);
      e.trail.setIntensity(e.st.fire * (0.7 + 0.3 * k), 1, e.trailSize * (e.spread ? 1.8 : 1) * (1 + Math.min(1.2, V / 160)));
    }
    visual.update(dt);
  }

  private fillState(): void {
    const s = this.state;
    const model = this.model;
    const visual = this.visual;
    const cfg = this.cfg;
    if (!visual || !cfg) return;
    s.type = this.type;
    s.rotationSpeedKmh = cfg.rotationKmh;
    s.stallSpeedKmh = cfg.stallKmh;
    s.assisted = this.ctx.settings.values.flightAssisted !== false;
    s.damage.tailLost = this.tailLost;
    s.damage.split = this.split;
    s.damage.drag = this.damageDrag;
    const o = this.oom;
    s.outOfMap.state = o.state;
    s.outOfMap.countdown = o.countdown;
    s.outOfMap.distance = o.distance;
    s.outOfMap.failed = o.failed;
    s.outOfMap.total = this.engines.length;
    const body = this.body;
    if (body && model) {
      s.position.copy(visual.root.position);
      s.quaternion.copy(visual.root.quaternion);
      const v = body.linvel(_rv);
      s.velocity.set(v.x, v.y, v.z);
      s.forward.set(0, 0, 1).applyQuaternion(s.quaternion);
      s.airspeed = model.airspeed;
      s.airspeedKmh = model.airspeed * KMH;
      s.groundSpeedKmh = len2(v.x, v.z) * KMH;
      s.altitude = s.position.y;
      s.altitudeAgl = this.agl;
      s.verticalSpeed = v.y + this.airLift; // P07: the rising air the glider rides
      s.heading = ((model.heading / DEG) % 360 + 360) % 360;
      s.pitch = model.pitch / DEG;
      s.bank = model.bank / DEG;
      s.aoa = model.alpha / DEG;
      s.onGround = this.onGround;
      s.stall = model.stall && !this.onGround;
      s.stallWarning = model.stallWarning && !this.crashed && this.avionics.left <= 0; // blind in a blackout
    } else {
      const obj = this.cameraTarget?.object;
      if (obj) obj.getWorldPosition(s.position);
      s.velocity.copy(this.cameraTarget?.velocity ?? ZERO);
      s.airspeed = s.velocity.length();
      s.airspeedKmh = s.airspeed * KMH;
      s.altitude = s.position.y;
      s.stall = false;
      s.stallWarning = false;
    }
    s.throttle = this.throttle;
    s.flaps = this.flaps;
    s.gear = cfg.retractable ? (this.gearCollapsed ? 0 : this.gearPos) : 1;
    s.brake = this.parking || this.ctx.input.state.planeBrake;
    s.canExit = !!body && !this.crashed && this.onGround && s.groundSpeedKmh < CONFIG.planes.exitMaxKmh && !this.busy;
    s.phase = this.split ? 'destroyed' : this.crashed ? 'crashed' : this.onGround ? (this.parking && s.groundSpeedKmh < 1 ? 'parked' : 'ground') : 'flying';
    s.blackout = this.avionics.left;
    s.afterburner = this.ab;
    s.speedBrake = this.speedBrake;
    s.mach = s.airspeed / 343;
    s.hook = this.hookPos;
    if (s.stallWarning !== this.stallWarnOn) {
      this.stallWarnOn = s.stallWarning;
      this.ctx.events.emit('stallWarning', { on: s.stallWarning });
    }
  }

  private pieceAlive(p: WreckPiece, list: readonly WreckPiece[]): boolean {
    if (!list.includes(p)) return false;
    try {
      return this.ctx.physics.world.bodies.contains(p.body.handle);
    } catch {
      return false;
    }
  }

  private pieceSpeed(p: WreckPiece): number {
    try {
      const v = p.body.linvel(_rv);
      return len3(v.x, v.y, v.z);
    } catch {
      return 0;
    }
  }

  private pickWreckPiece(realDt: number): WreckPiece | null {
    let list: readonly WreckPiece[] = [];
    try {
      list = this.ctx.breakup.pieces;
    } catch {
      list = [];
    }
    if (!list.length) list = this.lastPieces;
    if (!list.length) return null;
    let cur = this.camPiece && this.pieceAlive(this.camPiece, list) ? this.camPiece : null;
    if (!cur && this.preferPiece && this.pieceAlive(this.preferPiece, list)) cur = this.preferPiece;
    if (cur) {
      if (this.pieceSpeed(cur) < 1.5) this.camRestT += realDt;
      else this.camRestT = 0;
      if (this.camRestT < 0.8) return (this.camPiece = cur);
    }
    let best: WreckPiece | null = null;
    let bestM = 0;
    for (const p of list) {
      if (!this.pieceAlive(p, list) || this.pieceSpeed(p) < 3) continue;
      if (p.mass > bestM) {
        best = p;
        bestM = p.mass;
      }
    }
    if (!best) {
      let focus: WreckPiece | null = null;
      try {
        focus = this.ctx.breakup.focusPiece;
      } catch {
        focus = null;
      }
      if (focus && this.pieceAlive(focus, list)) best = focus;
      else {
        for (const p of list) {
          if (!this.pieceAlive(p, list)) continue;
          const score = p.mass * (p.burning > 0 ? 3 : 1);
          if (score > bestM) {
            best = p;
            bestM = score;
          }
        }
      }
    }
    if (best && best !== cur) {
      this.camRestT = 0;
      this.preferPiece = null;
    }
    this.camPiece = best ?? cur ?? this.camPiece; // keep the last one (its mesh may outlive its body)
    return best ?? cur;
  }

  /** Distance from `p` to the farthest other big piece (framing both halves after a middle split). */
  private spreadAround(p: WreckPiece): number {
    let list: readonly WreckPiece[] = [];
    try {
      list = this.ctx.breakup.pieces;
    } catch {
      return 0;
    }
    const a = p.object.position;
    let d = 0;
    for (const o of list) if (o !== p && o.mass > p.mass * 0.3) d = Math.max(d, a.distanceTo(o.object.position));
    return d;
  }

  private updateCameraTarget(realDt = 0): void {
    const visual = this.visual;
    if (!this.active || !visual) {
      this.cameraTarget = null;
      return;
    }
    const tg = this.target;
    if (this.body) {
      tg.object = visual.root;
      tg.kind = 'plane';
      tg.size = visual.dims.length;
      this.body.linvel(tg.velocity); // Rapier writes into the target (no allocation)
      tg.cockpitEye = visual.cockpitEye;
      tg.wingCam = visual.wingCam;
    } else {
      // Wreck camera — never frozen: follow the largest still-moving piece (switch when it comes to rest while
      // others still fall); once everything has settled, the biggest burning piece (the rig orbits it).
      const manual = this.manualPiece && this.bigPieces().includes(this.manualPiece) ? this.manualPiece : null;
      if (!manual) this.manualPiece = null;
      const focus = manual ?? this.pickWreckPiece(realDt);
      if (focus) {
        tg.object = focus.object;
        let size = Math.max(5, visual.dims.length * Math.cbrt(focus.mass / Math.max(1, visual.mass)));
        // right after a middle split, widen to frame both halves
        if (this.simTime - this.middleSplitT < 8) size = Math.max(size, this.spreadAround(focus) * 1.1, visual.dims.length * 0.8);
        tg.size = size;
        this.pieceVelocity(focus, tg.velocity);
      } else if (this.camPiece && this.camPiece.object.parent) {
        // every piece was frozen/removed by the breakup: stay on the last followed wreck
        tg.object = this.camPiece.object;
        tg.velocity.set(0, 0, 0);
      } else {
        tg.object = visual.root;
        tg.size = visual.dims.length;
        tg.velocity.set(0, 0, 0);
      }
      tg.kind = 'wreck';
      tg.cockpitEye = undefined;
      tg.wingCam = undefined;
    }
    this.cameraTarget = tg;
  }

  /** Big wreck pieces worth following (front section first, then by mass). */
  private bigPieces(): WreckPiece[] {
    const visual = this.visual;
    if (!visual) return [];
    const min = visual.mass * 0.04;
    const world = this.ctx.physics.world;
    return this.ctx.breakup.pieces
      .filter((p) => p.mass >= min && world.bodies.contains(p.body.handle))
      .sort((a, b) => Number(b.hasCockpit) - Number(a.hasCockpit) || b.mass - a.mass);
  }

  get canCycleTarget(): boolean {
    return this.active && !this.body && this.bigPieces().length >= 2;
  }

  cycleTarget(): void {
    // P02: an intact plane has no pieces to switch between: V cycles the SHOOT DOWN candidates instead
    if (this.body && !this.split && this.onCycleIntact?.()) return;
    const list = this.bigPieces();
    if (list.length < 2) return;
    const cur = this.manualPiece ?? (this.cameraTarget ? list.find((p) => p.object === this.cameraTarget!.object) ?? null : null);
    const next = list[(cur ? list.indexOf(cur) + 1 : 1) % list.length];
    this.manualPiece = next;
    const parts = next.parts.join(' ');
    const label = next.hasCockpit ? 'Front section' : /fin|tail/.test(parts) && /fuselage/.test(parts) ? 'Rear section' : /wing/.test(parts) ? 'Wing' : /engine/.test(parts) ? 'Engine' : /fuselage/.test(parts) ? 'Fuselage section' : 'Wreckage';
    this.ctx.events.emit('toast', { text: '🎥 ' + label, ms: 900 });
    this.updateCameraTarget();
  }

  private pieceVelocity(p: WreckPiece, out: THREE.Vector3): void {
    try {
      if (this.ctx.physics.world.bodies.contains(p.body.handle)) {
        p.body.linvel(out); // Rapier writes into the target (no allocation)
        return;
      }
    } catch {
      /* body gone */
    }
    out.set(0, 0, 0);
  }

  /** After the airframe cracked, the burning halves keep coming apart piece by piece — still no explosion. */
  private updateEngulfAfterSplit(dt: number): void {
    const visual = this.visual;
    if (!visual || !this.tracked || this.engulfStage < 1 || this.engulfStage >= 3) return;
    const E = CONFIG.planes.engulf;
    this.engulf = Math.min(1.05, this.engulf + (E.selfSustain * dt) / E.secondsToFull);
    const g = this.engulf;
    const r = Math.max(1, visual.dims.span * 0.05);
    for (const t of this.engulfTrails) t.setIntensity(0.7 + 0.3 * g, 1, r * (0.7 + 1.3 * g));
    this.updateDisintegration(dt);
  }

  private firePointsNeeded(): number {
    const E = CONFIG.planes.engulf;
    return E.pointsBase + E.pointsPerEngine * this.engines.length;
  }

  get fireMeter(): { points: number; needed: number } | null {
    if (!this.active || !this.body || this.firePoints <= 0 || this.engulfStage >= 1) return null;
    this.fireMeterState.points = this.firePoints;
    this.fireMeterState.needed = this.firePointsNeeded();
    return this.fireMeterState;
  }

  /** Re-pressing a burning engine: the fire flares up and creeps one part further (wing root → fuselage → across). */
  private addFirePoint(i: number): void {
    const { ctx } = this;
    const visual = this.visual;
    const e = this.engines[i];
    if (!visual || !this.body || !e || this.crashed) return;
    const E = CONFIG.planes.engulf;
    const pos = this.worldPoint(e.info.thrustPoint, new THREE.Vector3());
    const out = _v2.set(Math.sign(e.info.thrustPoint.x) || 1, 0.6, 0).applyQuaternion(visual.root.quaternion).normalize();
    ctx.fx.sparks(pos, out, 1.4);
    ctx.events.emit('vibrate', { pattern: [25] });
    if (this.engulfStage >= 1) return; // already engulfed: the disintegration runs on its own clock
    this.firePoints++;
    const need = this.firePointsNeeded();
    const f = Math.min(1, this.firePoints / need);
    this.engulf = Math.max(this.engulf, E.stage1 * f);
    if (e.trail) e.trail.setIntensity(1, 1, e.trailSize * (1 + E.flameGrow * f));
    if (this.firePoints === 1) ctx.events.emit('masterCaution', { text: 'FIRE SPREADING', level: 'warning' });
    // a new fire spot creeps from this engine's wing toward the fuselage, then across
    const S = e.info.thrustPoint.x >= 0 ? 'L' : 'R';
    const O = S === 'L' ? 'R' : 'L';
    const order = ['wing' + S + '1', 'fuselageCenter', 'wing' + S + '2', 'fuselageRear', 'fuselageFwd', 'wing' + O + '1'];
    if (this.fireSpotParts.size < E.maxSpots && ctx.fx.attachTrail) {
      const r = Math.max(1, visual.dims.span * 0.05);
      for (const name of order) {
        if (this.fireSpotParts.has(name) || this.lostParts.has(name)) continue;
        const part = visual.partByName[name];
        if (!part) continue;
        this.fireSpotParts.add(name);
        this.engulfTrails.push(ctx.fx.attachTrail(part.object, new THREE.Vector3(0, part.halfExtents.y * 0.6, 0), { fire: 0.8, smoke: 1, size: r * 0.6 }));
        break;
      }
    }
  }

  /** A burning engine fell off before the airframe caught: the build-up starts over (the spread spots go out). */
  private resetFireSpread(): void {
    if (this.engulfStage >= 1 || this.firePoints <= 0) return;
    this.firePoints = 0;
    if (!this.tailLost) this.engulf = 0;
    for (const t of this.engulfTrails) t.stop();
    this.engulfTrails = [];
    this.fireSpotParts.clear();
    this.ctx.events.emit('toast', { text: '🔥 Burning engine fell off: fire reset', ms: 1400 });
  }

  /** Returns true if the intact body is gone and the caller must stop this step. */
  private updateEngulf(dt: number): boolean {
    const { ctx } = this;
    const visual = this.visual;
    if (!visual || !this.tracked || this.split || this.crashed) return false;
    const E = CONFIG.planes.engulf;
    // Engine fires never escalate on their own (user design): only fire points (re-pressing a burning engine) do —
    // see addFirePoint, which raises this.engulf directly.
    let drive = 0;
    // the fire spreading forward from a lost tail engulfs the airframe too
    if (this.tailLost && this.tailT >= E.tailDelay) drive = Math.max(drive, E.tailDrive);
    // Once the airframe itself is burning it keeps going even after the burning engines tore off.
    if (this.engulfStage >= 1) drive = Math.max(drive, E.selfSustain);
    if (drive > 0) this.engulf = Math.min(1.05, this.engulf + (drive * dt) / E.secondsToFull);
    if (this.engulf <= 0) return false;
    const g = this.engulf;
    // Flames grow with the engulf level.
    for (const e of this.engines) if (e.trail && e.st.status === 'fire') e.trail.setIntensity(1, 1, e.trailSize * (1 + E.flameGrow * g));
    const r = Math.max(1, visual.dims.span * 0.05);
    for (const t of this.engulfTrails) t.setIntensity(0.7 + 0.3 * g, 1, r * (0.7 + 1.3 * g));

    // Stage 1: flames engulf wings + fuselage.
    if (this.engulfStage < 1 && g >= E.stage1) {
      this.engulfStage = 1;
      for (const name of this.tailLost ? ['wingL1', 'wingR1'] : ['fuselageCenter', 'wingL1', 'wingR1', 'fuselageRear']) {
        const part = visual.partByName[name];
        if (!part || this.lostParts.has(name) || this.fireSpotParts.has(name) || !ctx.fx.attachTrail) continue;
        this.fireSpotParts.add(name);
        this.engulfTrails.push(ctx.fx.attachTrail(part.object, new THREE.Vector3(0, part.halfExtents.y * 0.6, 0), { fire: 0.8, smoke: 1, size: r * 0.7 }));
      }
      this.assistPenalty += 0.2;
      ctx.events.emit('masterCaution', { text: 'AIRFRAME ON FIRE', level: 'warning' });
      // the airframe is burning: start the one-piece-at-a-time disintegration countdown
      this.breakInterval = E.disintegrate.firstS;
      this.breakNextT = E.disintegrate.firstS;
    }
    return this.updateDisintegration(dt);
  }

  /**
   * Fire disintegration (user design): once the airframe burns, pieces come off ONE AT A TIME — tail, then the
   * middle, then wings outer→inner, engines, the rest. The first takes firstS, each next one waits factor (2/3) × the
   * previous wait (never below minS). No blasts, no kicks. Returns true if the intact body is gone.
   */
  private updateDisintegration(dt: number): boolean {
    const visual = this.visual;
    const tracked = this.tracked;
    if (!visual || !tracked || this.engulfStage < 1 || this.engulfStage >= 3 || this.wreckImpact) return false;
    this.breakNextT -= dt;
    if (this.breakNextT > 0) return false;
    const D = CONFIG.planes.engulf.disintegrate;
    this.breakInterval = Math.max(D.minS, this.breakInterval * D.factor);
    this.breakNextT = this.breakInterval;
    const groups = this.disintegrationGroups(visual, tracked);
    const bk = this.ctx.breakup;
    for (const ids of groups) {
      const before = bk.pieces.length;
      try {
        bk.breakJoints(tracked, ids); // no blast: it just comes apart
      } catch (err) {
        reportError('[planes] disintegration failed', err);
      }
      if (bk.pieces.length > before || !this.body) break; // something visibly came off → wait for the next one
    }
    this.breakCount++;
    if (this.breakCount === 1) this.ctx.events.emit('masterCaution', { text: 'AIRFRAME FAILING', level: 'warning' });
    else if (this.breakCount === 3) this.ctx.events.emit('masterCaution', { text: 'STRUCTURAL FAILURE', level: 'warning' });
    if (this.engulfStage < 2) this.engulfStage = 2; // crippled: the fall ramps up
    if (!this.disintegrationGroups(visual, tracked).length) this.engulfStage = 3;
    return !this.body;
  }

  /** Remaining break steps in order (each = the joints that free one piece). */
  private disintegrationGroups(visual: PlaneVisual, tracked: TrackedPlane): string[][] {
    const broken = tracked.brokenJoints;
    const used = new Set<string>();
    const out: string[][] = [];
    const add = (ids: string[]): void => {
      const f = ids.filter((id) => !broken.has(id) && !used.has(id) && !/gear/i.test(id));
      for (const id of f) used.add(id);
      if (f.length) out.push(f);
    };
    const bm = visual.breakModes;
    // the whole tail section as ONE piece (tail cone + fin + tailplanes), not three at once
    const tailJ = visual.joints.find((j) => (j.a === 'fuselageRear' && j.b === 'tailCone') || (j.a === 'tailCone' && j.b === 'fuselageRear'));
    if (tailJ) add([tailJ.id]);
    else add([...bm.tailRequired, ...bm.tailOptional]);
    add(bm.middle);
    const wing = (side: string) =>
      visual.joints.filter((j) => /^wing[LR][0-9]$/.test(j.b) && j.b[4] === side).sort((a, b) => Number(b.b.slice(5)) - Number(a.b.slice(5)));
    const L = wing('L');
    const R = wing('R');
    for (let i = 0; i < Math.max(L.length, R.length); i++) {
      if (L[i]) add([L[i].id]);
      if (R[i]) add([R[i].id]);
    }
    for (const k of Object.keys(bm.engineMount)) add([bm.engineMount[Number(k)]]);
    for (const j of visual.joints) add([j.id]);
    return out;
  }

  private updateBoardCandidate(): void {
    const { ctx } = this;
    const prev = this.boardCandidate;
    this.boardCandidate = null;
    if (ctx.game.mode !== 'car' || ctx.game.state !== 'driving' || this.busy) return;
    const car = ctx.vehicle;
    if (!car.active || car.state.exploded || car.state.speedKmh > CONFIG.planes.boardMaxKmh) return;
    const cp = car.state.position;
    let best = Infinity;
    let pick: Parked | null = null;
    for (const rec of this.parked.values()) {
      if (rec.occupied || !rec.visual.root.parent) continue;
      const root = rec.visual.root;
      const bp = rec.visual.boardPoint;
      const dims = rec.visual.dims;
      // Big planes: the left door often faces the jet bridge / terminal, so accept the door point on EITHER side and a
      // spot in front of the nose, with a radius that grows with the plane (lead fix: user couldn't board airliner/jumbo).
      const reach = Math.max(CONFIG.planes.boardRadius, dims.span * 0.22);
      // Z02: no per-frame arrays (the three spots: door left, door right, in front of the nose)
      for (let k = 0; k < 3; k++) {
        if (k < 2) _v.set(k === 0 ? bp.x : -bp.x, bp.y, bp.z);
        else _v.set(0, bp.y, dims.length * 0.5 + 5);
        _v.applyQuaternion(root.quaternion).add(root.position);
        const d = len2(_v.x - cp.x, _v.z - cp.z);
        if (d < reach && d < best) {
          best = d;
          pick = rec;
        }
      }
    }
    if (pick) this.boardCandidate = prev && prev.type === pick.type ? prev : { type: pick.type, name: pick.visual.name };
    else if (this.shipBoard) {
      // SH02: a ship within reach of the car (no allocation unless the name changed)
      const nm = this.shipBoard.near(cp);
      if (nm) this.boardCandidate = prev && prev.type === SHIP_BOARD && prev.name === nm ? prev : { type: SHIP_BOARD, name: nm };
    }
    if (!this.boardCandidate && this.heliBoard) {
      // P05: a helicopter within reach of the car
      const nm = this.heliBoard.near(cp);
      if (nm) this.boardCandidate = prev && prev.type === HELI_BOARD && prev.name === nm ? prev : { type: HELI_BOARD, name: nm };
    }
  }

  // ─────────────────────────────── test / debug helpers ───────────────────────────────
  /** Snapshot of the flight state straight from the body (tests read this while stepping the sim manually). */
  telemetry(): Record<string, number | string | boolean> | null {
    const body = this.body;
    const m = this.model;
    if (!body || !m) return null;
    const t = body.translation();
    const v = body.linvel();
    return {
      t: +this.simTime.toFixed(3), x: t.x, y: t.y, z: t.z, vx: v.x, vy: v.y, vz: v.z,
      kmh: m.airspeed * KMH, gs: len2(v.x, v.z) * KMH, agl: this.agl, pitch: m.pitch / DEG, bank: m.bank / DEG,
      heading: m.heading / DEG, aoa: m.alpha / DEG, beta: m.beta / DEG, gamma: m.gamma / DEG, onGround: this.onGround, stall: m.stall,
      stallWarn: m.stallWarning, flaps: this.flaps, gear: this.gearPos, throttle: this.throttle, thrust: this.engines.reduce((a, e) => a + e.st.thrust, 0),
      de: m.controls.elevator, da: m.controls.aileron, dr: m.controls.rudder, crashed: this.crashed, oom: this.oom.state, failed: this.oom.failed,
      offshore: this.oom.distance, liftScale: this.oom.liftScale, p: m.p / DEG, q: m.qRate / DEG, r: m.r / DEG,
      ab: this.ab, speedBrake: this.speedBrake, mach: m.airspeed / 343,
    };
  }
}
