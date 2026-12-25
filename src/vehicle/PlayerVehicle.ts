import { iceGripAt } from '../features/thinice/hook';
import * as THREE from 'three';
import { CONFIG } from '../config';
import { RAPIER, G, groups, BodyInterpolator, type SurfaceMaterial } from '../core/Physics';
import { KMH, approach, clamp, damp, lerp, smoothstep, len2, len3 } from '../core/math';
import { stockBuild, type CarBuild, type CarModelId } from './CarBuild';
import type { CarVisual, FireHandle, GameContext, IPlayerVehicle, VehicleState, WheelState } from '../game/contracts';
import type { Playable } from '../game/registry';
import type { Pose } from '../world/types';
import { createParams, predictTopSpeed, resolveParams, resolveParamsDef, type GenPhysicsDef, type VehicleParams } from './tuning';
import { Drivetrain } from './Drivetrain';
import { DebrisSystem } from './Debris';
import { Damage, Z_FRONT, Z_LEFT, Z_REAR, Z_RIGHT, Z_ROOF, ZONE_NAMES, type DamageHost } from './Damage';
import { PANEL_NAMES, Panels, type PanelFrame, type PanelHost, type PanelName, type PanelState } from './Panels';
import { DentLog } from './DentLog';
import type { IRewindable } from '../replay/rewind/types';
import { sfxClunk, sfxTear } from './sfx';
import { bindDamage2 } from './damage2';
import { FuelTrail } from './FuelTrail';
import { Wreckage, type WreckageHost } from './Wreckage';
import type { DamageHit, DestructibleHandle } from '../features/damage/types';
import { Turbo } from './Turbo';
import { Stunts, type StuntFrame, type StuntHost } from './Stunts';
import { Headlights } from './Headlights';
import { EngineStall } from './Stall';
import { Tyres } from './Tyres';
import { Shield } from './Shield';
import { WATER_HOOK } from '../features/water/hook'; // T3 hook (O01)
import { JUNK_HOOK, type JunkHost } from './junkHook';
import { VOID_HOOK } from '../features/god-void/hook'; // T2 hook (T2-N16)

/**
 * The player car (spec §6, §10, part 3 §6–§8b). Owner: src/vehicle.
 *
 * Rapier DynamicRayCastVehicleController (4 wheels) + our own layer on top:
 *  - drivetrain (torque curve, auto 5-speed + reverse, shift cuts, limiter, soft top-gear governor) → driven wheels,
 *  - brakes with ABS cap, brake-to-reverse, engine braking, parking hold, handbrake that locks the rear and drops grip,
 *  - per-wheel grip from surface × weather, aquaplaning, handbrake / power-slide rear grip state,
 *  - speed-sensitive steering with rate smoothing (keys/touch) and auto-countersteer on the body slip angle,
 *  - assists as impulses: aero drag, rolling resistance, downforce, anti-roll + body roll, yaw-rate ESC, slip limiter,
 *    bump stops, crosswind, air control with auto-level and takeoff pitch damping,
 *  - turbo (meter, push, raised top speed, the "semi-uncontrollable" wobble/shake/lift-off kick), glide, airborne mode,
 *    barrel rolls and landing verdicts (Turbo, Stunts), headlight spot pair (Headlights),
 *  - impacts/damage (Damage), debris (DebrisSystem), explosion & repair-on-reset, flip & stuck recovery,
 *  - frozen chassis after reset/teleport until terrain colliders are loaded; parked & frozen while the player flies.
 * Coordinates: car faces +Z, left = +X, wheels FL FR RL RR. Positive Rapier steering turns toward +X (left).
 */

const WHEEL_NAMES = ['FL', 'FR', 'RL', 'RR'];
/** V03: most raycast wheels a driven vehicle can have (6 axles); per-wheel arrays are sized to it once. */
export const MAX_WHEELS = 32; // T6-N15: Junkworks builds (tracks = 4 rays each); hero / fleet ≤ 12
const perWheel = <T>(v: () => T): T[] => Array.from({ length: MAX_WHEELS }, v);
/** T6 (ASK-T2 · T2-N05 rewind): floats per sample and their layout (see PlayerVehicle.rewindWrite). */
const REWIND_FLOATS = 32;
const RW_DMG = 3; // Damage.REWIND_FLOATS (15)
const RW_MASK_A = 18;
const RW_MASK_B = 19;
const RW_TURBO = 20;
const RW_GEAR = 21;
const RW_RPM = 22;
const RW_FIRE = 23;
const RW_LEAK = 24;
const RW_HEAT = 25;
const RW_PANELS = 26; // 6 panels
/** Thrown to hand a car blown up after the cursor to T2's fallback (rebuilt there); the next read re-applies the rest. */
const REWIND_FALLBACK = new Error('vehicle: blown up after the cursor');
const BUMPER_F = /bumper.?f|front.?bumper|bumperfront/i;
const BUMPER_R = /bumper.?r|rear.?bumper|bumperrear/i;
const HARD_GROUND: ReadonlySet<SurfaceMaterial> = new Set<SurfaceMaterial>(['asphalt', 'concrete', 'metal', 'rock']);

/** A recent huge / nuke blast (F01 `blast` event): where its pressure wave comes from (ABSOLUTE x/z). */
interface BlastSource {
  x: number;
  y: number;
  z: number;
  /** performance.now() / 1000 at the flash. */
  t: number;
  nuke: boolean;
}
const DETACH_ON_EXPLODE = /hood|bonnet|door|bumper|trunk|boot|tailgate|spoiler|wing/i;
const UP = new THREE.Vector3(0, 1, 0);

interface FlipAnim {
  t: number;
  fromP: THREE.Vector3;
  fromQ: THREE.Quaternion;
  toP: THREE.Vector3;
  toQ: THREE.Quaternion;
  /** lift direction of the hop (world up, or the planet's radial up: T2-N14). */
  up: THREE.Vector3;
}

interface PristinePart {
  p: THREE.Vector3;
  q: THREE.Quaternion;
  s: THREE.Vector3;
}

interface Freeze {
  t: number;
  x: number;
  y: number;
  z: number;
  park: boolean;
}

export class PlayerVehicle implements IPlayerVehicle, DamageHost, StuntHost, PanelHost, WreckageHost {
  readonly name = 'vehicle';
  active = false;
  object: THREE.Object3D | null = null;
  visual: CarVisual | null = null;
  chassis: RAPIER.RigidBody | null = null;
  chassisCollider: RAPIER.Collider | null = null;
  build: CarBuild | null = null;
  /** V01: the generated (fleet) def being driven, else null (garage build). */
  defId: string | null = null;
  /** V01: the Become entry that owns the car (fleet.<id>), null = the core car. */
  playable: Playable | null = null;
  private gen: { def: GenPhysicsDef; scale: number; model: CarModelId } | null = null;
  /** T6-N15: the Junkworks machine being driven (build.junk), else null. */
  junk: JunkHost | null = null;
  readonly state: VehicleState;
  /** Chassis velocity before the current physics step (impact speeds). */
  readonly preVelocity = new THREE.Vector3();
  halfLength = 2.1;
  /** T2-N10 hook (ask T2): uniform size of the driven body (setScale; 1 = stock). Physics lengths × sz, mass / forces × szM. */
  private sz = 1;
  private szM = 1;
  /** sz the wheel hard points were last written for (syncSetup). */
  private hardSz = 1;
  private hs = new THREE.Vector3();

  private controller: RAPIER.DynamicRayCastVehicleController | null = null;
  private interp = new BodyInterpolator();
  private params = createParams();
  private drivetrain: Drivetrain;
  private debris: DebrisSystem;
  private damage: Damage;
  private turbo: Turbo;
  private stunts: Stunts;
  private headlights: Headlights | null = null;
  private engineStall: EngineStall;
  private fire: FireHandle | null = null;
  private tyres: Tyres;
  /** G02-b: invincibility timer + the hex bubble (IPlayerVehicle.invincible). */
  private shield: Shield;
  /** V05: sprung doors / hood / trunk swinging on their hinges. */
  private panels: Panels;
  /** V05: engine smoke / fire / cook-off and the fuel leak (FuelTrail: the shared road trails). */
  private wreckage: Wreckage;
  private fuel: FuelTrail;
  private panelFrame: PanelFrame = { field: new THREE.Vector3(), vF: 0 };
  private accPrev = new THREE.Vector3();
  private accInit = false;
  /** V05: wheels torn off (no suspension, no grip: the corner rides on the chassis). */
  private wheelGone = perWheel(() => false);
  /** T6 (ASK-T2 rewind): the debris clone of each torn-off wheel (a rewind takes it back). */
  private wheelClone = perWheel<THREE.Object3D | null>(() => null);
  /** T6 (ASK-T2 rewind): every dent / crumple of the body, replayable from pristine. */
  private dentLog = new DentLog();
  private wheelsOffMask = 0;
  /** V05: the car's D01 handle (explosions, bullets, beams reach it; never dies through D01). */
  private dmgHandle: DestructibleHandle | null = null;
  /** V05: true while our own explosion event is out (its D01 bridge must not hit us again). */
  private selfBlast = false;
  /** V05 split: the rear half's visual (a debris body moves it), mass share kept, the cut (car z), slow-mo timer. */
  private splitHalf: CarVisual | null = null;
  private splitK = 1;
  private splitCom = 0;
  private splitZ = 0;
  private splitWheels = 0;
  private splitPlane = new THREE.Vector4();
  private splitSlowT = 0;
  private hitLp = new THREE.Vector3();
  private hitOut = new THREE.Vector3();
  private hitIn = new THREE.Vector3();
  private dmgCenter = new THREE.Vector3();
  /** F01 blast waves: the last huge / nuke flashes, so blastWave knows which side the wave hits (ring of 4). */
  private blastSrc: BlastSource[] = [0, 1, 2, 3].map(() => ({ x: 0, y: 0, z: 0, t: -1e9, nuke: false }));
  private blastHead = 0;
  private hub = new THREE.Vector3();
  private side = new THREE.Vector3();
  private qb = new THREE.Quaternion();
  private wheelScore = perWheel(() => 0);
  private flipAnim: FlipAnim | null = null;
  private frozen: Freeze | null = null;
  private pristine = new Map<THREE.Object3D, PristinePart>();

  // driving state
  private time = 0;
  private throttleS = 0;
  private brakeS = 0;
  private steerS = 0;
  private steerAngle = 0;
  private reverse = false;
  private dirTimer = 0;
  private rearSide = 1;
  private esc = 1;
  private airTime = 0;
  private nContact = 0;
  private drivePedal = 0;
  private brakePedal = 0;
  private stuckT = 0;
  private parkStill = 0;
  private promptShown = false;
  private resetRequested = false;
  private charT = 1;
  private stepCount = 0;
  private wheelbase = 2.6;
  private inertia = new THREE.Vector3(1, 1, 1);
  private massSig = '';
  /** V08 armour plates: extra kg, zone-threshold multiplier, glass immunity below this many dp (0 = none). */
  private armour = { mass: 0, hpK: 1, glassMin: 0 };
  private eventThreshold = 0;
  private lastLights = { brake: false, reverse: false, headlights: false, underglow: false };
  private lightsDirty = true;
  private yawRate = 0;
  private slipAngle = 0;
  private latAcc = 0;
  private turboTop = 90;
  private onHighway = false;
  private restStop = false;
  private onBridge = false;
  private inTunnel = false;
  private aquaT = 0;
  private wild = 1;
  private liftAccel = 0;

  // per wheel (V03: N wheels = 2 per axle, axle by axle front → rear, LEFT (+X) first; hero cars FL FR RL RR)
  /** Raycast wheels of the vehicle driven now (dims.wheelPositions.length, ≤ MAX_WHEELS). */
  private nW = 4;
  private hardY = perWheel(() => 0);
  private suspPrev = perWheel(() => 0);
  private suspCurr = perWheel(() => 0);
  private suspForce = perWheel(() => 0);
  private contact = perWheel(() => false);
  private wheelNormal = perWheel(() => new THREE.Vector3(0, 1, 0));
  private contactPoint = perWheel(() => new THREE.Vector3());
  private surfaceGrip = perWheel(() => 1);
  private surfaceDrag = perWheel(() => 0);
  private spinAngle = perWheel(() => 0);
  private spinVel = perWheel(() => 0);
  private readonly lockW0 = { x: 0, y: 0, z: 0 }; // T6 hook (T6-N02)
  private absActive = perWheel(() => false);
  // V03 wheel roles (setupWheels): hero cars = steer [1,1,0,0], front grip/brake bias on FL FR, handbrake on RL RR
  /** Share of the steer angle (1 front, 0.6 second steer axle, −0.3 rear steer, 0 fixed). */
  private steerK = perWheel(() => 0);
  /** Front tyre: front grip / side stiffness / brake bias / aquaplaning; the rest use the rear grip states. */
  private frontW = perWheel(() => false);
  /** Locked by the handbrake (its drive is cut while held). */
  private hbW = perWheel(() => false);
  /** Wheel radius ÷ the first axle's (Rapier radius = params.wheelRadius × this). */
  private radiusK = perWheel(() => 1);
  /** > 2 axles: the axle's share of the drive torque (null = the front / rear split of params.driveFront). */
  private axleDrive: number[] | null = null;
  /** V03 hitch load: per-wheel suspension stiffness / max force multiplier (1 = only the vehicle's own weight). */
  private loadK = perWheel(() => 1);
  /** V03: extra chassis colliders (dims.colliders after the first box). */
  private extraCols: RAPIER.Collider[] = [];

  // temps (no per-frame allocation)
  private rv = { x: 0, y: 0, z: 0 };
  private rq = { x: 0, y: 0, z: 0, w: 1 };
  /** Translation target for the per-step reads (postStep, airControl): no Rapier object per call. */
  private rt = { x: 0, y: 0, z: 0 };
  private q = new THREE.Quaternion();
  private fwd = new THREE.Vector3();
  private left = new THREE.Vector3();
  private up = new THREE.Vector3();
  private vel = new THREE.Vector3();
  private pos = new THREE.Vector3();
  private w = new THREE.Vector3();
  private groundN = new THREE.Vector3();
  private landingN = new THREE.Vector3(0, 1, 0);
  private imp = new THREE.Vector3();
  private torque = new THREE.Vector3();
  private aW = new THREE.Vector3();
  private v1 = new THREE.Vector3();
  private v2 = new THREE.Vector3();
  private m4 = new THREE.Matrix4();
  private ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  private wheelGroups = groups(G.ALL, G.WORLD | G.PARKED);
  private wheelPredicate = (col: RAPIER.Collider) => col.parent()?.handle !== this.chassis?.handle;
  private frame: StuntFrame;

  constructor(readonly ctx: GameContext) {
    this.drivetrain = new Drivetrain(ctx.events);
    this.debris = new DebrisSystem(ctx);
    this.damage = new Damage(this);
    this.turbo = new Turbo(ctx.events);
    this.stunts = new Stunts(this);
    this.engineStall = new EngineStall(ctx);
    this.tyres = new Tyres(ctx);
    this.shield = new Shield(ctx);
    this.panels = new Panels(this);
    this.fuel = FuelTrail.of(ctx);
    this.wreckage = new Wreckage(this, this.fuel);
    bindDamage2(ctx);
    this.state = {
      position: new THREE.Vector3(),
      quaternion: new THREE.Quaternion(),
      velocity: new THREE.Vector3(),
      forward: new THREE.Vector3(0, 0, 1),
      speed: 0,
      speedKmh: 0,
      rpm: 900,
      rpmNorm: 0,
      gear: 1,
      throttle: 0,
      brake: 0,
      steer: 0,
      handbrake: false,
      airborne: false,
      upsideDown: false,
      exploded: false,
      boost: 0,
      wheels: [0, 1, 2, 3].map(
        (): WheelState => ({ position: new THREE.Vector3(), normal: new THREE.Vector3(0, 1, 0), contact: false, slip: 0, surface: 'asphalt', rpm: 0 }),
      ),
      turboCharge: 1,
      turboActive: false,
      airborne3: this.stunts.info,
      headlights: 'off',
      aquaplaning: false,
      stalled: 0,
      lampLevel: 1,
      invincible: 0,
    };
    this.frame = {
      body: null as unknown as RAPIER.RigidBody,
      nContact: 0,
      pos: this.pos,
      vel: this.vel,
      fwd: this.fwd,
      left: this.left,
      up: this.up,
      groundN: this.groundN,
      gravity: 14,
      liftAccel: 0,
      barrel: 0,
    };
  }

  get exploded(): boolean {
    return this.state.exploded;
  }

  // T6 hook (T6-N02): crash-lab payload lock. While set, the chassis follows `lock` every step (pose p / q of the
  // body, velocity v; wheels spin to match, input ignored); Q / E (pad SPECIAL1 / 2) land in `lock.cycle` (−1 / +1).
  lock: { p: THREE.Vector3; q: THREE.Quaternion; v: THREE.Vector3; cycle: number } | null = null;
  /** T6-N06: while it returns true (on a pinball table) Q / E / pad D-pad ← → are the flippers: no barrel roll. */
  flipperOwner: (() => boolean) | null = null;
  // T2 hook (T2-N14): pocket planets hand the radial "up" (null = world up) to the air auto-level + upside-down checks
  private upOv: THREE.Vector3 | null = null;
  setUp(v: THREE.Vector3 | null): void {
    this.upOv = v ? (this.upOv ?? new THREE.Vector3()).copy(v).normalize() : null;
  }
  /** Chassis height over the surface the wheels stand on, settled (place the lock pose with it: the wheels are drawn
   *  at static sag while locked, so the tyres touch the deck; the spawn drop would leave them 12 cm in the air). */
  get lockLift(): number {
    return this.params.rideOffset;
  }
  lockTo(l: PlayerVehicle['lock']): void {
    this.lock = l;
    this.accInit = false;
    if (!l) this.chassis?.wakeUp();
  }

  // ─────────────────────────────── T2-N05 rewind (ASK-T2) ───────────────────────────────
  /**
   * The car's exact state beyond its chassis body (T2's ring poses the body): damage points, the dented body (op log
   * replayed from pristine), glass, bumpers, panels, torn-off wheels, flat tyres, the split, engine smoke / fire, the
   * leak, turbo charge, gear. The playables `car`, `fleet.*`, `trucks.*`, `absurd.*` expose it.
   */
  readonly rewindable: IRewindable = {
    rewindFloats: REWIND_FLOATS,
    rewindWrite: (buf, o) => this.rewindWrite(buf, o),
    rewindRead: (buf, o, final) => this.rewindRead(buf, o, final),
  };

  /** DamageHost: a dent through the log. */
  dentBody(lp: THREE.Vector3, dir: THREE.Vector3, strength: number): void {
    if (this.visual) this.dentLog.dent(this.visual, lp, dir, strength);
  }

  private rewindWrite(buf: Float64Array, o: number): void {
    const s = this.state;
    const D = this.damage;
    const W = this.wreckage;
    buf[o] = (s.exploded ? 1 : 0) | (this.splitK !== 1 ? 2 : 0) | (D.glassLevel << 2) | (W.engine << 4) | (D.bumperBits << 6);
    buf[o + 1] = this.dentLog.serial;
    buf[o + 2] = this.dentLog.repairAt;
    D.rewindWrite(buf, o + RW_DMG);
    buf[o + RW_MASK_A] = (this.panels.goneMask & 63) | ((this.panels.openMask & 63) << 6);
    buf[o + RW_MASK_B] = (this.wheelsOffMask & 0xfff) | ((this.tyres.mask & 0xfff) << 12);
    buf[o + RW_TURBO] = this.turbo.charge;
    buf[o + RW_GEAR] = this.drivetrain.gear;
    buf[o + RW_RPM] = this.drivetrain.rpm;
    buf[o + RW_FIRE] = W.fireT;
    buf[o + RW_LEAK] = W.leakT;
    buf[o + RW_HEAT] = W.heat;
    for (let i = 0; i < 6; i++) buf[o + RW_PANELS + i] = this.panels.rewindPack(i);
  }

  private rewindRead(buf: Float64Array, o: number, final: boolean): void {
    const visual = this.visual;
    if (!this.active || !visual || !this.chassis) return;
    const flags = buf[o] | 0;
    if (this.state.exploded) {
      // blown up after the cursor: T2's fallback rebuilds the car at the cursor (vehicle.reset); the next read
      // re-applies the sample's damage onto the fresh car
      if (!(flags & 1)) throw REWIND_FALLBACK;
      return;
    }
    if (flags & 1) return;
    const D = this.damage;
    // scrubbing: the body as it was (dents replayed from pristine) and the glass
    const bodyOk = this.dentLog.rollTo(visual, buf[o + 2], buf[o + 1]);
    D.setGlassLevel(((flags >> 2) & 3) as 0 | 1 | 2);
    if (!final) return;
    // released: everything, physics resumes from here
    if (bodyOk) this.dentLog.truncate(buf[o + 2], buf[o + 1]);
    D.rewindRead(buf, o + RW_DMG);
    if (this.splitK !== 1 && !(flags & 2)) {
      // whole again: the rear half's debris goes
      if (this.splitHalf) this.debris.take(this.splitHalf.root);
      this.unsplit(true);
      this.dropSplitHalf();
    }
    const bT = (flags >> 6) & 15;
    const bC = D.bumperBits;
    if (bT !== bC) {
      this.rewindBumper('F', 1, 4, bT, bC);
      this.rewindBumper('R', 2, 8, bT, bC);
      D.bumperBits = bT;
    }
    const mA = buf[o + RW_MASK_A] | 0;
    const pn = this.panels;
    for (let i = 0; i < 6; i++) {
      const name = PANEL_NAMES[i];
      if (!pn.has(name)) continue;
      const goneT = (mA >> i) & 1;
      const part = visual.parts[name];
      const attached = !!part && part.parent === visual.root;
      if (goneT && attached) this.rewindDetach(name);
      else if (!goneT && !attached) this.rewindAttach(name);
      pn.rewindSet(i, (goneT ? 2 : (mA >> (6 + i)) & 1 ? 1 : 0) as PanelState, buf[o + RW_PANELS + i]);
    }
    this.state.hoodOpen = pn.hoodOpen;
    const mB = buf[o + RW_MASK_B] | 0;
    for (let i = 0; i < this.nW; i++) {
      const offT = ((mB >> i) & 1) !== 0;
      const wv = visual.wheels[i];
      if (this.wheelGone[i] && !offT) {
        const c = this.wheelClone[i];
        if (c) this.debris.take(c);
        this.wheelClone[i] = null;
        this.wheelGone[i] = false;
        if (wv) wv.pivot.visible = true;
      } else if (!this.wheelGone[i] && offT) {
        this.wheelGone[i] = true;
        if (wv) wv.pivot.visible = false;
        this.contact[i] = false;
        this.state.wheels[i].contact = false;
      }
      this.tyres.setFlat(i, ((mB >> (12 + i)) & 1) !== 0);
    }
    this.wheelsOffMask = mB & 0xfff & ((1 << this.nW) - 1);
    this.state.wheelsOff = this.wheelsOffMask;
    this.state.flatTyres = this.tyres.mask;
    this.turbo.cut();
    this.turbo.charge = clamp(buf[o + RW_TURBO], 0, 1);
    const gear = buf[o + RW_GEAR] | 0;
    this.drivetrain.gear = gear;
    this.drivetrain.rpm = buf[o + RW_RPM];
    this.drivetrain.shiftTimer = 0;
    this.state.gear = gear;
    this.state.rpm = buf[o + RW_RPM];
    const W = this.wreckage;
    const eng = ((flags >> 4) & 3) as 0 | 1 | 2;
    if (eng !== W.engine) W.setEngine(eng);
    W.fireT = buf[o + RW_FIRE];
    W.heat = buf[o + RW_HEAT];
    const leak = buf[o + RW_LEAK];
    if (!(leak > 0)) {
      if (W.leaking) W.stopLeak();
    } else if (W.leaking) W.leakT = leak;
    this.lightsDirty = true;
  }

  /** Rewind: one bumper back to its state at the cursor (bits: hung = h, gone = g). */
  private rewindBumper(end: 'F' | 'R', h: number, g: number, bT: number, bC: number): void {
    const v = this.visual;
    const part = this.findPart(end === 'F' ? BUMPER_F : BUMPER_R, end === 'F' ? 'bumperF' : 'bumperR');
    if (!v || !part) return;
    if (bT & g) {
      if (part.obj.parent === v.root) this.rewindDetach(part.name);
      return;
    }
    const back = part.obj.parent !== v.root && this.rewindAttach(part.name);
    if (part.obj.parent !== v.root) return;
    if (!back && (bT & h) === (bC & h)) return;
    const pr = this.pristine.get(part.obj);
    if (pr) {
      part.obj.position.copy(pr.p);
      part.obj.quaternion.copy(pr.q);
      part.obj.scale.copy(pr.s);
    }
    if (bT & h) this.hangBumper(end, true);
  }

  /** Rewind: a part that was gone at the cursor (its piece already lies somewhere in that timeline): off, no debris. */
  private rewindDetach(name: string): void {
    const v = this.visual;
    const part = v?.parts[name];
    if (!v || !part || part.parent !== v.root) return;
    this.rememberPristine(part);
    v.detachPart(name);
  }

  /** Rewind: a part torn off after the cursor back on the car (its debris body goes), at its pristine pose. */
  private rewindAttach(name: string): boolean {
    const v = this.visual;
    const part = v?.parts[name];
    if (!v || !part || part.parent === v.root || !v.reattachPart) return false;
    this.debris.take(part);
    if (!v.reattachPart(name)) return false;
    const pr = this.pristine.get(part);
    if (pr) {
      part.position.copy(pr.p);
      part.quaternion.copy(pr.q);
      part.scale.copy(pr.s);
    }
    return true;
  }

  get mass(): number {
    return this.params.mass + this.armour.mass;
  }

  /** DamageHost (V05): zone thresholds × this: hero cars 1, generated vehicles by their hp (a 120 hp sedan = 1). V08 armour × hpK. */
  get zoneScale(): number {
    const g = this.gen;
    return (g ? clamp(((g.def.hp ?? 120) * Math.pow(g.scale, 1.5)) / 120, 0.6, 8) : 1) * this.armour.hpK;
  }

  /** DamageHost (V08): armour plates over the glass: only huge contact hits crack it. */
  get glassArmoured(): boolean {
    return this.armour.glassMin > 0;
  }

  /**
   * V08 armour plates (ctx.features.mounts): + `mass` kg on the chassis, zone thresholds × `hpK`, glass immune to D01
   * hits below `glassMin` dp (and to all but huge contact hits). Off = back to stock.
   */
  setArmour(on: boolean, o?: { mass: number; hpK: number; glassMin: number }): void {
    const a = this.armour;
    const mass = on ? Math.max(0, o?.mass ?? 300) : 0;
    const hpK = on ? Math.max(1, o?.hpK ?? 2) : 1;
    const glassMin = on ? Math.max(0, o?.glassMin ?? 80) : 0;
    if (a.mass === mass && a.hpK === hpK && a.glassMin === glassMin) return;
    a.mass = mass;
    a.hpK = hpK;
    a.glassMin = glassMin;
    this.applyMassProps(true);
  }

  /** V04: the raycast-wheel controller of what is driven (wheel crush reads ground objects + suspension forces). */
  get raycast(): RAPIER.DynamicRayCastVehicleController | null {
    return this.controller;
  }

  /** DamageHost (V05): raycast wheels of what is driven. */
  get wheelCount(): number {
    return this.nW;
  }

  /** DamageHost (G02-b): invincible right now (Damage skips dents / glass / bumpers / crash()). */
  get invulnerable(): boolean {
    return this.shield.left > 0;
  }

  /** Live numbers for tuning / tests (not part of the contract). */
  get telemetry() {
    return {
      yawRate: this.yawRate,
      slipDeg: this.slipAngle * 57.2958,
      contacts: this.nContact,
      rearSide: this.rearSide,
      esc: this.esc,
      steerAngle: this.steerAngle,
      reverse: this.reverse,
      airTime: this.airTime,
      debris: this.debris.count,
      glass: this.damage.glassLevel,
      stuck: this.stuckT,
      flipping: !!this.flipAnim,
      frozen: !!this.frozen,
      suspension: this.suspCurr.slice(0, this.nW),
      wheels: this.nW,
      turboLevel: this.turbo.level,
      turboTopKmh: this.turboTop * 3.6,
      wild: this.wild,
      liftAccel: this.liftAccel,
      params: this.params,
    };
  }

  init(): void {
    if (this.ctx.debug) (window as unknown as { __RAPIER: typeof RAPIER }).__RAPIER = RAPIER; // test scripts build tracks
    this.headlights = new Headlights(this.ctx.engine.scene);
    this.shield.init();
    this.fuel.init();
    this.ctx.events.on('contact', (e) => {
      const col = this.chassisCollider;
      if (!this.active || !col) return;
      if (e.h1 === col.handle) this.damage.onContact(e.h2, e.tag2, e.force);
      else if (e.h2 === col.handle) this.damage.onContact(e.h1, e.tag1, e.force);
      else {
        // V03: the multi-box chassis of a truck (cab + chassis rails)
        for (const c of this.extraCols) {
          if (e.h1 === c.handle) this.damage.onContact(e.h2, e.tag2, e.force, c);
          else if (e.h2 === c.handle) this.damage.onContact(e.h1, e.tag1, e.force, c);
          else continue;
          break;
        }
      }
    });
    this.ctx.events.on('originShift', ({ delta }) => this.onOriginShift(delta.x, delta.z));
    // F01: remember where big blasts flash, so their pressure wave (blastWave, d / 343 s later) bursts the facing tyres
    this.ctx.events.on('blast', (e) => {
      if (e.tier !== 'huge' && e.tier !== 'nuke') return;
      const b = this.blastSrc[this.blastHead];
      this.blastHead = (this.blastHead + 1) % this.blastSrc.length;
      const o = this.ctx.origin.offset;
      b.x = e.position.x + o.x;
      b.y = e.position.y;
      b.z = e.position.z + o.z;
      b.t = performance.now() / 1000;
      b.nuke = e.tier === 'nuke';
    });
  }

  /** Floating origin: bodies/scene/interpolators are shifted by core — shift the world positions we cache. */
  private onOriginShift(dx: number, dz: number): void {
    if (this.frozen) {
      this.frozen.x -= dx;
      this.frozen.z -= dz;
    }
    if (this.flipAnim) {
      this.flipAnim.fromP.x -= dx;
      this.flipAnim.fromP.z -= dz;
      this.flipAnim.toP.x -= dx;
      this.flipAnim.toP.z -= dz;
    }
    this.stunts.shift(dx, dz);
    for (const p of this.contactPoint) (p.x -= dx), (p.z -= dz);
    const s = this.state;
    s.position.x -= dx;
    s.position.z -= dz;
    for (const w of s.wheels) (w.position.x -= dx), (w.position.z -= dz);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  spawn(build: CarBuild, pose: Pose): void {
    this.despawn();
    // T6-N15: a Junkworks machine: its own visual + physics def through the generated-vehicle path
    const jh = build.junk && JUNK_HOOK.make ? JUNK_HOOK.make(build.junk) : null;
    if (jh) {
      this.junk = jh;
      this.gen = { def: jh.def, scale: 1, model: 'suv' };
      this.spawnWith(build, pose, jh.visual);
      if (this.chassis && this.chassisCollider) jh.attached(this.chassis, [this.chassisCollider, ...this.extraCols]);
      return;
    }
    this.spawnWith(build, pose, this.ctx.cars.create(build));
  }

  /**
   * V01 Slice C: drive a GENERATED vehicle (ctx.fleet def) at scale 0.5–4. A synthesized stock build (paint = the
   * def colour) keeps the headlight / turbo / audio code paths; the physics come from the def (resolveParamsDef).
   */
  spawnDef(defId: string, pose: Pose, o?: { scale?: number; color?: string; seed?: number; finish?: string }, playable?: Playable | null): boolean {
    const fleet = this.ctx.fleet;
    const def = fleet?.def(defId);
    if (!fleet || !def) return false;
    this.despawn();
    const scale = clamp(o?.scale ?? 1, 0.5, 4);
    const color = o?.color ?? def.body.palette[0] ?? '#ff7a6b';
    // engine voice: V8 → muscle, small / kart → hatch (revvy), V6 / electric → coupe (smooth; V02 layers a whine), diesel → suv
    const sd = def.sound;
    const model: CarModelId = sd === 'v8' ? 'muscle' : sd === 'small' || sd === 'kart' ? 'hatch' : sd === 'v6' || sd === 'electric' ? 'coupe' : 'suv';
    const build = stockBuild(model);
    build.paint.color = color;
    this.gen = { def, scale, model };
    this.defId = def.id;
    this.spawnWith(build, pose, fleet.createVisual(def.id, { color, scale, seed: o?.seed, finish: o?.finish }));
    this.playable = playable ?? null;
    return true;
  }

  /** Physics parameters of what is driven now (garage build or generated def). */
  private resolve(dims: { mass: number; wheelRadius: number } | null): ReturnType<typeof resolveParams> {
    const g = this.gen;
    const P = g ? resolveParamsDef(g.def, g.model, g.scale, this.params) : resolveParams(this.build!, dims, this.params);
    if (this.sz !== 1) this.scaleParams(P);
    // T6 hook (T6-N10): pancaked = top speed × flatSpeed (final drive ↑, torque ↓: same pull), springs × flatRest
    this.flatDrop = 0;
    if (this.flatK !== 1) {
      P.finalDrive /= this.flatSpeed;
      P.peakTorque *= this.flatSpeed;
      P.maxReverseSpeed *= this.flatSpeed;
      const r0 = P.restLength;
      P.restLength = Math.max(0.07, r0 * this.flatRest);
      P.travel = Math.min(P.travel, P.restLength - 0.035);
      this.flatDrop = r0 - P.restLength;
    }
    return P;
  }

  /** Current uniform size (setScale), 1 = stock. */
  get sizeScale(): number {
    return this.sz;
  }

  /**
   * T2-N10 (ask from T2, the size ray "ME"): uniform live re-size of the driven car, 0.1–12, called ~10 Hz while a
   * spring moves. Chassis colliders (same handles), wheel radius / suspension / hard points × s, mass, engine, brakes
   * and suspension limits × s^2.2, visual root × s; the wheels' contact point stays on the ground, velocity is kept.
   * s = 1 restores exactly. A new body (spawn / Become) starts at 1 again.
   */
  setScale(sIn: number): void {
    const s = clamp(Number.isFinite(sIn) ? sIn : 1, 0.1, 12);
    const body = this.chassis;
    const visual = this.visual;
    if (!this.active || !body || !visual || Math.abs(s - this.sz) < 1e-5) return;
    const k = s / this.sz;
    // wheel bottoms (car frame, at the old size): the contact point the car keeps
    const P0 = this.params;
    let b = 0;
    for (let i = 0; i < this.nW; i++) b += this.hardY[i] - this.suspCurr[i] - P0.wheelRadius * this.radiusK[i] * this.tyres.radius[i];
    b = this.nW > 0 ? b / this.nW : -P0.rideOffset;
    this.sz = s === 1 || Math.abs(s - 1) < 1e-6 ? 1 : s;
    this.szM = this.sz === 1 ? 1 : Math.pow(this.sz, 2.2);
    // suspension state follows the new size (no spring kick on the first step)
    for (let i = 0; i < this.nW; i++) {
      this.suspCurr[i] *= k;
      this.suspPrev[i] *= k;
    }
    this.resolve(visual.dims);
    if (this.splitK !== 1) this.params.mass *= this.splitK;
    this.applyColliderScale();
    this.syncSetup();
    // lift / lower along the car's up so the tyres stay on the ground
    const r = body.rotation(this.rq);
    const up = this.v1.set(0, 1, 0).applyQuaternion(this.q.set(r.x, r.y, r.z, r.w));
    const t = body.translation(this.rt);
    const dy = b * (1 - k);
    this.rt.x = t.x + up.x * dy;
    this.rt.y = t.y + up.y * dy;
    this.rt.z = t.z + up.z * dy;
    body.setTranslation(this.rt, true);
    visual.root.scale.setScalar(this.sz);
    this.halfLength = visual.dims.halfExtents.z * this.sz;
    this.turboTop = predictTopSpeed(this.params) * this.turbo.topFactorFor(this.build?.perf.turbo ?? 0);
    // D01 box at the new size
    if (this.dmgHandle) {
      this.unregisterDamage();
      this.registerDamage();
    }
  }

  /** Size scaling of freshly resolved params (lengths × s, masses / forces × s^2.2, spring rate keeps the sag ∝ s). */
  private scaleParams(P: VehicleParams): void {
    const s = this.sz, m = this.szM;
    P.mass *= m;
    P.wheelRadius *= s;
    P.peakTorque *= m * s; // force = torque / radius → ∝ s^2.2
    P.maxReverseSpeed *= s;
    P.drag *= m;
    P.rolling *= m;
    P.downforce *= m;
    P.engineBraking *= m;
    P.brakeForce *= m;
    P.restLength *= s;
    P.rideOffset *= s;
    P.travel *= s;
    P.stiffness /= s; // Rapier springs are per unit mass: sag = g / (n·k) grows with s
    const dk = 1 / Math.sqrt(s); // same damping ratio
    P.compression *= dk;
    P.relaxation *= dk;
    P.maxSuspForce *= m;
    P.comHeight *= s;
    P.comForward *= s;
  }

  /** T6 hook (T6-N10): Flattener pancake: chassis boxes keep their floor and shrink to flatK of their height. */
  flatK = 1;
  /** T6 hook (T6-N10): pancake top-speed and suspension-rest factors, the ride drop they cause and its visual lift. */
  private flatSpeed = 1;
  private flatRest = 1;
  private flatDrop = 0;
  private flatVis = 0;
  setFlat(k: number, speedK = 1, restK = 1): void {
    this.flatK = clamp(k, 0.1, 1);
    this.flatSpeed = this.flatK === 1 ? 1 : clamp(speedK, 0.2, 1);
    this.flatRest = this.flatK === 1 ? 1 : clamp(restK, 0.1, 1);
    this.applyColliderScale();
  }

  /** Chassis boxes at the current size, in place (handles kept: contacts, D01, debris filters stay valid). */
  private applyColliderScale(): void {
    const visual = this.visual;
    const col = this.chassisCollider;
    if (!visual || !col || this.splitK !== 1) return; // V05 split: the shrunk front box stays as it is
    const d = visual.dims;
    const boxes = d.colliders?.length ? d.colliders : null;
    const n = boxes ? boxes.length : 1;
    const s = this.sz;
    const B = CONFIG.vehicle.chassis.borderRadius * s;
    for (let k = 0; k < n; k++) {
      const c = k === 0 ? col : this.extraCols[k - 1];
      if (!c) continue;
      const he = boxes ? boxes[k].half : d.halfExtents;
      const off = boxes ? boxes[k].offset : d.colliderOffset;
      const hx = he.x * s, hy = he.y * s * this.flatK, hz = he.z * s; // T6 hook (T6-N10): × flatK
      const br = Math.min(B, hy * 0.45, hx * 0.45, hz * 0.45);
      c.setRoundRadius(br);
      this.rv.x = hx - br;
      this.rv.y = hy - br;
      this.rv.z = hz - br;
      c.setHalfExtents(this.rv);
      this.rv.x = off.x * s;
      this.rv.y = off.y * s - he.y * s * (1 - this.flatK); // T6 hook (T6-N10): the floor stays
      this.rv.z = off.z * s;
      c.setTranslationWrtParent(this.rv);
    }
  }

  private spawnWith(build: CarBuild, pose: Pose, visual: CarVisual): void {
    const { physics, engine } = this.ctx;
    const V = CONFIG.vehicle;
    this.build = build;
    this.visual = visual;
    engine.scene.add(visual.root);
    this.object = visual.root;
    const d = visual.dims;
    const P = this.resolve(d);
    this.halfLength = d.halfExtents.z;
    this.updateWheelbase();

    const body = physics.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(pose.position.x, pose.position.y + 1, pose.position.z)
        .setCanSleep(false)
        .setCcdEnabled(true)
        .setAngularDamping(V.chassis.angularDamping),
    );
    this.chassis = body;
    this.frame.body = body;
    // one round box over the whole body, or (V03 trucks) one per dims.colliders box: the cab + low chassis rails, so
    // a hitched trailer's nose swings over the fifth wheel with clearance (contacts between the two stay on)
    const boxes = d.colliders?.length ? d.colliders : null;
    const nBox = boxes ? boxes.length : 1;
    this.extraCols.length = 0;
    for (let k = 0; k < nBox; k++) {
      const he = boxes ? boxes[k].half : d.halfExtents;
      const off = boxes ? boxes[k].offset : d.colliderOffset;
      const col = this.makeChassisCollider(body, he, off, !!boxes);
      if (k === 0) this.chassisCollider = col;
      else this.extraCols.push(col);
    }
    this.massSig = '';
    this.applyMassProps(true);

    this.setupWheels(d);
    const c = physics.world.createVehicleController(body);
    c.indexUpAxis = 1;
    c.setIndexForwardAxis = 2;
    for (let i = 0; i < this.nW; i++) {
      const wp = d.wheelPositions[i];
      c.addWheel({ x: wp.x, y: wp.y + P.restLength, z: wp.z }, { x: 0, y: -1, z: 0 }, { x: -1, y: 0, z: 0 }, P.restLength, P.wheelRadius * this.radiusK[i]);
    }
    this.controller = c;
    this.active = true;
    this.hardY.fill(0);
    this.syncSetup();
    this.drivetrain.reset(P);
    this.damage.reset();
    this.dentLog.repaired();
    this.wheelClone.fill(null);
    this.tyres.reset();
    this.turbo.reset();
    this.stunts.reset();
    this.engineStall.clear();
    this.panels.attach(visual);
    this.clearWreckState();
    this.turboTop = predictTopSpeed(P) * this.turbo.topFactorFor(build.perf.turbo ?? 0);
    this.headlights?.setColor(build.extras.headlightColor);
    this.state.exploded = false;
    // V03: generated vehicles report their size (the chase camera can't measure their proxy visual); trucks add trailers
    // (V04: multi-box defs measure the whole body, not their first box: a mining truck's first box is its front deck)
    const gb = this.gen?.def.body;
    this.state.rigLength = this.gen ? Math.max(d.halfExtents.z * 2, (gb?.length ?? 0) * this.gen.scale) : undefined;
    this.state.rigHeight = this.gen ? Math.max(d.colliderOffset.y + d.halfExtents.y, (gb?.height ?? 0) * this.gen.scale) : undefined;
    this.charT = 1;
    this.placeAt(pose);
    this.lightsDirty = true;
    this.registerDamage();
    this.ctx.events.emit('carSpawned', { build });
  }

  /** One round chassis box (V03 multi-box: rounder corners on all axes). */
  private makeChassisCollider(body: RAPIER.RigidBody, he: THREE.Vector3, off: THREE.Vector3, multi: boolean): RAPIER.Collider {
    const { physics } = this.ctx;
    const V = CONFIG.vehicle;
    const br = multi ? Math.min(V.chassis.borderRadius, he.y * 0.45, he.x * 0.45, he.z * 0.45) : Math.min(V.chassis.borderRadius, he.y * 0.45, he.x * 0.45, he.z * 0.45);
    const colDesc = RAPIER.ColliderDesc.roundCuboid(he.x - br, he.y - br, he.z - br, br)
      .setTranslation(off.x, off.y, off.z)
      .setDensity(0)
      .setFriction(V.chassis.friction)
      .setRestitution(V.chassis.restitution)
      .setCollisionGroups(groups(G.PLAYER, G.WORLD | G.PROP | G.PARKED | G.DEBRIS))
      .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS);
    const col = physics.world.createCollider(colDesc, body);
    physics.tag(col, { kind: 'player', material: 'metal' });
    if (this.eventThreshold > 0) col.setContactForceEventThreshold(this.eventThreshold);
    return col;
  }

  despawn(): void {
    if (!this.active) return;
    const { physics, engine } = this.ctx;
    this.flipAnim = null;
    this.frozen = null;
    this.unregisterDamage();
    this.panels.attach(null);
    this.wreckage.reset();
    this.unsplit(false);
    this.dropSplitHalf();
    this.turbo.cut();
    this.engineStall.clear();
    const parts = this.debris.clear();
    this.fire?.stop();
    this.fire = null;
    if (this.controller) physics.world.removeVehicleController(this.controller);
    physics.removeBody(this.chassis);
    const orphans = parts.filter((o) => !o.parent);
    const used = orphans.length && this.visual ? collectResources(this.visual.root) : null;
    if (this.visual) {
      engine.scene.remove(this.visual.root);
      this.visual.dispose();
    }
    for (const obj of orphans) disposeUnused(obj, used);
    this.pristine.clear();
    this.setPrompt(false);
    this.headlights?.update(null, 0, false, false);
    this.shield.hide();
    this.controller = null;
    this.chassis = null;
    this.chassisCollider = null;
    this.extraCols.length = 0;
    this.loadK.fill(1);
    this.visual = null;
    this.object = null;
    this.active = false;
    this.gen = null;
    this.defId = null;
    this.playable = null;
    const jh = this.junk; // T6-N15
    this.junk = null;
    jh?.despawn();
    this.sz = this.szM = 1; // T2-N10: a new body starts at stock size
  }

  applyBuild(build: CarBuild): void {
    if (!this.active || !this.visual || !this.chassis) {
      this.build = build;
      return;
    }
    if (this.gen) {
      // a generated car keeps its def: only the paint follows the build
      this.build = build;
      this.visual.applyBuild(build);
      this.lightsDirty = true;
      return;
    }
    if (this.build && (build.model !== this.build.model || (this.build.body === 'cube') !== (build.body === 'cube'))) {
      // (T6-N01: a garage build over the cube car, or a cube build over a car: a new body)
      const t = this.chassis.translation();
      this.spawn(build, { position: { x: t.x, y: t.y - this.params.rideOffset, z: t.z }, yaw: this.currentYaw() });
      return;
    }
    this.build = build;
    this.visual.applyBuild(build);
    if (!this.panels.openMask && !this.panels.goneMask) this.panels.attach(this.visual); // V05: kit parts moved
    this.halfLength = this.visual.dims.halfExtents.z * this.sz;
    this.updateWheelbase();
    this.headlights?.setColor(build.extras.headlightColor);
    this.turboTop = predictTopSpeed(resolveParams(build, this.visual.dims, this.params)) * this.turbo.topFactorFor(build.perf.turbo ?? 0);
    this.lightsDirty = true;
  }

  // T8 hook (FR-0004): the character on foot opens a door and gets in (src/features/boarding)
  boardDoor(side: 1 | -1, out: THREE.Box3): PanelName | null {
    const name = this.active && !this.state.exploded ? this.panels.doorAt(side, 9) : null; // the front one
    return name && this.panels.boundsOf(name, out) ? name : null;
  }
  poseDoor(name: PanelName, k: number): boolean {
    return this.active && this.panels.pose(name, k);
  }

  private updateWheelbase(): void {
    const wp = this.visual?.dims.wheelPositions;
    if (wp && wp.length > 4) {
      // V03: front (steered) axles to the middle of the fixed ones (a tandem's virtual axle)
      let zf = 0, nf = 0, zr = 0, nr = 0;
      for (let i = 0; i < Math.min(MAX_WHEELS, wp.length); i++) {
        if (this.frontW[i]) (zf += wp[i].z), nf++;
        else (zr += wp[i].z), nr++;
      }
      this.wheelbase = nf && nr ? Math.max(1.5, zf / nf - zr / nr) : CONFIG.vehicle.assist.wheelbaseFallback;
      return;
    }
    this.wheelbase = wp && wp.length >= 4 ? Math.max(1.5, (wp[0].z + wp[1].z - wp[2].z - wp[3].z) * 0.5) : CONFIG.vehicle.assist.wheelbaseFallback;
  }

  /**
   * V03 · wheel roles of what is driven now: hero cars (and any 4-wheel visual without a def) FL FR steer + front grip,
   * RL RR handbrake; generated defs take steer share / handbrake / radius per axle (2 wheels per axle, left first),
   * and > 2 axles split the drive by the axles' `drive` shares.
   */
  private setupWheels(d: { wheelPositions: THREE.Vector3[] }): void {
    const n = Math.min(MAX_WHEELS, d.wheelPositions.length);
    this.nW = n;
    const axles = this.gen?.def.axles;
    const roles = this.gen?.def.wheels; // T6-N15: Junkworks: one role per wheel
    const fromDef = !roles && !!axles && axles.length >= 2 && n === axles.length * 2;
    let total = 0;
    if (fromDef) for (const a of axles!) total += a.drive;
    this.axleDrive = fromDef && axles!.length > 2 ? [] : null;
    const r0 = fromDef ? Math.max(0.05, axles![0].radius) : roles ? Math.max(0.05, axles?.[0]?.radius ?? 0.35) : 1;
    let roleDrive = 0;
    if (roles) for (let i = 0; i < n; i++) roleDrive += roles[i]?.drive ?? 0;
    if (roles) this.axleDrive = [];
    for (let i = 0; i < MAX_WHEELS; i++) {
      this.loadK[i] = 1;
      if (i >= n) {
        this.steerK[i] = 0;
        this.frontW[i] = this.hbW[i] = false;
        this.radiusK[i] = 1;
        continue;
      }
      if (roles) {
        // T6-N15: per-wheel steer / handbrake / radius; drive shares sum to 2 (driveShare × 0.5 per wheel)
        const wr = roles[i];
        this.steerK[i] = wr?.steer ?? 0;
        this.frontW[i] = this.steerK[i] > 0;
        this.hbW[i] = wr?.handbrake ?? !this.frontW[i];
        this.radiusK[i] = (wr?.radius ?? r0) / r0;
        this.axleDrive!.push(roleDrive > 0 ? (2 * (wr?.drive ?? 0)) / roleDrive : 0);
      } else if (fromDef) {
        const a = axles![i >> 1];
        const steer = a.steer ?? (i < 2 ? 1 : 0);
        this.steerK[i] = steer;
        this.frontW[i] = i < 2 || steer > 0;
        this.hbW[i] = a.handbrake ?? !this.frontW[i];
        this.radiusK[i] = a.radius / r0;
        this.axleDrive?.push(total > 0 ? a.drive / total : i >= n - 2 ? 1 : 0);
      } else {
        const front = i < 2;
        this.steerK[i] = front ? 1 : 0;
        this.frontW[i] = front;
        this.hbW[i] = !front;
        this.radiusK[i] = 1;
      }
    }
    const st = this.state.wheels;
    while (st.length < n) st.push({ position: new THREE.Vector3(), normal: new THREE.Vector3(0, 1, 0), contact: false, slip: 0, surface: 'asphalt', rpm: 0 });
    st.length = n;
    this.updateWheelbase();
  }

  /** Drive share of wheel i (× driveForce × 0.5): the front / rear split, or (> 2 axles) its axle's share. */
  private driveShare(i: number, P: { driveFront: number }): number {
    const ad = this.axleDrive;
    return ad ? ad[i] : this.frontW[i] ? P.driveFront : 1 - P.driveFront;
  }

  /**
   * V03 · a trailer's kingpin rests on this vehicle: `kg` of static load at local z (0 = remove). The axles around it
   * get stiffer springs (same sag) so the rig sits level and the drive axles get the traction a real hitch load gives.
   */
  setHitchLoad(kg: number, z: number): void {
    const visual = this.visual;
    this.loadK.fill(1);
    if (!visual || !(kg > 0)) return;
    const wp = visual.dims.wheelPositions;
    const n = this.nW;
    let zf = 0, nf = 0, zr = 0, nr = 0;
    for (let i = 0; i < n; i++) {
      if (this.frontW[i]) (zf += wp[i].z), nf++;
      else (zr += wp[i].z), nr++;
    }
    if (!nf || !nr) return;
    zf /= nf;
    zr /= nr;
    const span = Math.max(0.5, zf - zr);
    const rearShare = clamp((zf - z) / span, 0, 1.2);
    const own = Math.max(1, this.params.mass) / n;
    for (let i = 0; i < n; i++) {
      const extra = this.frontW[i] ? (kg * (1 - rearShare)) / nf : (kg * rearShare) / nr;
      this.loadK[i] = Math.max(0.4, 1 + extra / own);
    }
  }

  /** Mass, centre of mass and inertia on the body (collider has zero density). Re-applied when tuning changes. */
  private applyMassProps(force = false): void {
    const body = this.chassis;
    const visual = this.visual;
    if (!body || !visual) return;
    const C = CONFIG.vehicle.chassis;
    const P = this.params;
    const h = this.hs.copy(visual.dims.halfExtents).multiplyScalar(this.sz);
    const sig = `${P.mass}|${this.armour.mass}|${P.comHeight}|${P.comForward}|${C.inertiaPitch}|${C.inertiaYaw}|${C.inertiaRoll}|${h.x}|${h.y}|${h.z}`;
    if (!force && sig === this.massSig) return;
    this.massSig = sig;
    const m = P.mass + this.armour.mass;
    const w = 2 * h.x, hh = 2 * h.y, l = 2 * h.z;
    this.inertia.set(
      (m / 12) * (hh * hh + l * l) * C.inertiaPitch,
      (m / 12) * (w * w + l * l) * C.inertiaYaw,
      (m / 12) * (w * w + hh * hh) * C.inertiaRoll,
    );
    body.setAdditionalMassProperties(m, { x: 0, y: P.comHeight, z: P.comForward }, { x: this.inertia.x, y: this.inertia.y, z: this.inertia.z }, { x: 0, y: 0, z: 0, w: 1 }, true);
    body.setAngularDamping(C.angularDamping);
    this.eventThreshold = (CONFIG.vehicle.impact.eventDv * m) / this.ctx.physics.dt;
    this.chassisCollider?.setContactForceEventThreshold(this.eventThreshold);
  }

  /** Push the resolved params into the Rapier wheels (cheap; done every step so live tuning works). */
  private syncSetup(): void {
    const c = this.controller;
    const visual = this.visual;
    if (!c || !visual) return;
    const P = this.params;
    const g = Math.abs(CONFIG.physics.gravity);
    const sag = Math.min(P.travel * 0.9, g / (this.nW * Math.max(1 / this.sz, P.stiffness)));
    const sz = this.sz;
    const szNew = sz !== this.hardSz;
    this.hardSz = sz;
    for (let i = 0; i < this.nW; i++) {
      const wp = visual.dims.wheelPositions[i];
      // Hard point chosen so the wheel sits exactly at the modelled position at static sag (stock ride height).
      const hy = wp.y * sz + (P.restLength + this.flatDrop - P.rideOffset) - sag; // T6 hook (T6-N10): + flatDrop
      if (szNew || Math.abs(hy - this.hardY[i]) > 1e-5) {
        this.hardY[i] = hy;
        this.rv.x = wp.x * sz;
        this.rv.y = hy;
        this.rv.z = wp.z * sz;
        c.setWheelChassisConnectionPointCs(i, this.rv);
      }
      c.setWheelSuspensionRestLength(i, P.restLength);
      c.setWheelMaxSuspensionTravel(i, P.travel);
      // V05: a torn-off wheel = a stub that never supports nor grips (the corner rides on the chassis box)
      const gone = this.wheelGone[i];
      c.setWheelRadius(i, gone ? 0.05 : P.wheelRadius * this.radiusK[i] * this.tyres.radius[i]);
      c.setWheelSuspensionStiffness(i, gone ? 0 : P.stiffness * this.loadK[i]);
      // Rapier's spring / damper forces scale with the chassis mass: a hitch load (loadK) keeps the damping ratio
      const dk = this.loadK[i] === 1 ? 1 : Math.sqrt(this.loadK[i]);
      c.setWheelSuspensionCompression(i, gone ? 0 : P.compression * dk);
      c.setWheelSuspensionRelaxation(i, gone ? 0 : P.relaxation * dk);
      c.setWheelMaxSuspensionForce(i, gone ? 0 : P.maxSuspForce * this.loadK[i]);
    }
    this.applyMassProps();
  }

  // ─────────────────────────────── simulation ───────────────────────────────
  fixedUpdate(dt: number): void {
    // G02-b: invincibility runs on game time, car or not (it covers the next car when set before a spawn)
    if (this.shield.left > 0) {
      this.shield.step(dt);
      this.state.invincible = this.shield.left;
    }
    const body = this.chassis;
    const c = this.controller;
    if (!this.active || !body || !c || !this.build || !this.visual) return;
    this.time += dt;
    this.stepCount++;
    this.debris.fixedUpdate(dt);
    this.damage.tick(dt);
    this.tyres.tick(dt);
    this.wreckage.step(dt);
    // engine stall timeline (runs through flips / freezes); when it catches, the revs blip
    if (this.engineStall.step(dt) === 'run') {
      const P0 = this.params;
      this.drivetrain.rpm = P0.idleRpm + CONFIG.vehicle.stall.catchRpm * (P0.redlineRpm - P0.idleRpm);
    }
    const lv = body.linvel(this.rv);
    this.preVelocity.set(lv.x, lv.y, lv.z);
    const input = this.ctx.input;
    const carMode = (this.ctx.game.mode ?? 'car') === 'car';
    // one-shot stunt triggers: always consume so a press on the ground doesn't fire later in the air
    let barrel = input.consume('barrelLeft') ? -1 : input.consume('barrelRight') ? 1 : 0;
    if (barrel && this.flipperOwner?.()) barrel = 0; // T6-N06: the pinball flippers own Q / E there
    if (this.frozen) {
      this.stepFrozen(dt, carMode);
      return;
    }
    if (this.flipAnim) {
      this.stepFlip(dt);
      return;
    }
    if (this.lock && !this.state.exploded) {
      // T6 hook (T6-N02): payload lock (see lockTo)
      const l = this.lock;
      if (barrel) l.cycle = barrel;
      body.setTranslation(l.p, true);
      body.setRotation(l.q, true);
      body.setLinvel(l.v, true);
      body.setAngvel(this.lockW0, true);
      const w = l.v.length() / Math.max(0.1, this.params.wheelRadius);
      // wheels drawn at static sag (tyres on the deck at lockLift)
      const Pl = this.params;
      const eq = Pl.restLength - Math.min(Pl.travel * 0.9, Math.abs(CONFIG.physics.gravity) / (this.nW * Math.max(1, Pl.stiffness)));
      for (let i = 0; i < this.nW; i++) {
        this.spinVel[i] = w;
        this.suspPrev[i] = this.suspCurr[i] = eq;
      }
      return;
    }
    if (this.state.exploded) return;

    const V = CONFIG.vehicle;
    const P = this.resolve(this.visual.dims);
    if (this.splitK !== 1) {
      // V05: the front half you kept
      P.mass *= this.splitK;
      P.comForward += this.splitCom;
    }
    this.syncSetup();
    const g = Math.abs(CONFIG.physics.gravity);
    if (this.stepCount % 60 === 0) this.turboTop = predictTopSpeed(P) * this.turbo.topFactorFor(this.build.perf.turbo ?? 0);

    // ── pose & velocities
    const t0 = body.translation(this.rv);
    const pos = this.pos.set(t0.x, t0.y, t0.z);
    const r = body.rotation(this.rq);
    this.q.set(r.x, r.y, r.z, r.w);
    const fwd = this.fwd.set(0, 0, 1).applyQuaternion(this.q);
    const left = this.left.set(1, 0, 0).applyQuaternion(this.q);
    const up = this.up.set(0, 1, 0).applyQuaternion(this.q);
    const vel = this.vel.copy(this.preVelocity);
    const av = body.angvel(this.rv);
    const w = this.w.set(av.x, av.y, av.z);
    const vF = vel.dot(fwd);
    const vL = vel.dot(left);
    const absV = Math.abs(vF);
    const speed = vel.length();
    // V05: sprung panels swing in the felt field (gravity − the chassis acceleration, car space)
    if (this.panels.openMask) {
      const fe = this.panelFrame.field.set(0, -g, 0);
      if (this.accInit) {
        const k = 1 / Math.max(1e-3, dt);
        fe.x -= (vel.x - this.accPrev.x) * k;
        fe.y -= (vel.y - this.accPrev.y) * k;
        fe.z -= (vel.z - this.accPrev.z) * k;
      }
      fe.applyQuaternion(this.qb.copy(this.q).invert());
      this.panelFrame.vF = vF;
      this.panels.step(dt, this.panelFrame);
    }
    this.accPrev.copy(vel);
    this.accInit = true;

    // ── contacts from the previous controller update
    let nContact = 0;
    this.groundN.set(0, 0, 0);
    const nW = this.nW;
    for (let i = 0; i < nW; i++) {
      if (this.contact[i]) {
        nContact++;
        this.groundN.add(this.wheelNormal[i]);
      }
    }
    if (nContact > 0) this.groundN.normalize();
    else this.groundN.copy(this.landingN);
    const grounded = nContact >= 2 && up.dot(this.groundN) > 0.5;

    // ── environment (throttled queries)
    if (this.stepCount % 15 === 0) this.queryEnvironment(pos);
    const weather = this.ctx.env?.weather;
    const weatherGrip = clamp(weather?.grip ?? 1, 0.2, 1.2);
    let surfAvg = 0;
    for (let i = 0; i < nW; i++) surfAvg += this.surfaceGrip[i];
    surfAvg *= 1 / nW;
    this.wild = 1 + V.turbo.lowGripWild * Math.max(0, 1 - weatherGrip * surfAvg);

    // ── inputs (smoothed for keys / near-digital touch); in plane mode the car is parked
    const inp = input.state;
    const S = V.steer;
    const parked = !carMode;
    const inThrottle = parked ? 0 : inp.throttle;
    const inBrake = parked ? 0 : inp.brake;
    const inSteer = parked ? 0 : inp.steer;
    const hb = parked ? false : inp.handbrake;
    const dead = this.engineStall.dead; // stalled engine: no drive, no turbo (brakes + steering still work)

    // ── turbo meter / envelope
    const perfTurbo = this.build.perf.turbo ?? 0;
    const rechargeMul = this.onHighway && speed * KMH > V.turbo.highwayRechargeKmh ? V.turbo.highwayRecharge : 1;
    this.turbo.step(dt, !parked && !this.reverse && !dead && inp.turbo, nContact === 0, perfTurbo, rechargeMul, this.restStop);
    const tl = this.turbo.level;
    const T = V.tyres;
    const A = V.assist;

    const B = V.brakes;
    // pedal smoothing: the gas ramps in (no wheelspin spikes); whichever pedal brakes bites fast
    this.throttleS = approach(this.throttleS, inThrottle, (inThrottle > this.throttleS ? (this.reverse ? B.pedalRate : 6) : 10) * dt);
    this.brakeS = approach(this.brakeS, inBrake, (inBrake > this.brakeS ? (this.reverse ? 6 : B.pedalRate) : 12) * dt);
    const steerReturning = Math.abs(inSteer) < Math.abs(this.steerS) || inSteer * this.steerS < 0;
    const steerRate = (steerReturning ? S.returnRate : lerp(S.rate, S.rateHighSpeed, clamp(absV / S.rateSpeed, 0, 1))) * (1 + V.turbo.steerGain * tl);
    this.steerS = approach(this.steerS, inSteer, steerRate * dt);

    // ── brake pedal = brake when rolling forward, reverse when (nearly) stopped (and gas brakes while rolling back)
    // FR-0022: a scripted brake stops the car and holds it there (it never selects reverse, and takes it out)
    const brakeHold = !parked && inp.brakeHold;
    if (brakeHold && this.reverse) (this.reverse = false), (this.dirTimer = 0);
    let drive: number;
    let brake: number;
    if (!this.reverse) {
      drive = this.throttleS;
      brake = this.brakeS;
      if (!brakeHold && inBrake > 0.1 && inThrottle < 0.1 && vF < 0.4 && nContact > 0) {
        this.dirTimer += dt;
        if (this.dirTimer > 0.12) (this.reverse = true), (this.dirTimer = 0);
      } else this.dirTimer = 0;
    } else {
      drive = this.brakeS;
      brake = this.throttleS;
      if (inThrottle > 0.1 && inBrake < 0.1 && vF > -0.4 && nContact > 0) {
        this.dirTimer += dt;
        if (this.dirTimer > 0.12) (this.reverse = false), (this.dirTimer = 0);
      } else this.dirTimer = 0;
    }
    // rolling against the selected direction: the drive pedal brakes hard first
    if (drive > 0.05 && (this.reverse ? vF > B.oppositeBrake : vF < -B.oppositeBrake)) {
      brake = Math.max(brake, drive);
      drive = 0;
    }
    if (dead) drive = 0; // the gas does nothing while the engine is dead
    this.drivePedal = drive;
    this.brakePedal = brake;

    // ── drivetrain
    const clutchIn = hb && P.driveFront < 0.01;
    // V05: a smoking engine is down on power, a burning one misfires
    const driveForce = this.drivetrain.step(dt, P, drive, this.reverse, vF, nContact > 0, clutchIn) * this.wreckage.powerK;
    if (dead) this.drivetrain.rpm = this.engineStall.rpm; // spun down / chugging on the starter

    // ── grip states: handbrake / power slide / lift-off kick / ESC
    const beta = absV > 2.5 && grounded ? Math.atan2(vL, absV) : 0;
    this.slipAngle = beta;
    const slipDeg = Math.abs(beta) * 57.2958;
    const lockBase = Math.max(S.minAngle, P.steerMax / (1 + Math.pow(absV / S.falloffSpeed, S.falloffPow)));
    const lock = lockBase * (1 + V.turbo.steerGain * tl);
    const playerAngle = -this.steerS * lock;
    const steeringInto = playerAngle * w.dot(up) > 0 && Math.abs(this.steerS) > 0.3;
    const powerSlide = !hb && !this.reverse && drive > 0.3 && slipDeg > T.driftSlipDeg && grounded && steeringInto;
    if (this.turbo.justReleased && grounded && absV > 20 && Math.abs(this.yawRate) > V.turbo.liftOffMinYawRate) {
      this.turbo.liftOffT = V.turbo.liftOffTime;
      body.applyTorqueImpulse(this.v1.copy(up).multiplyScalar(Math.sign(this.yawRate) * V.turbo.liftOffYaw * this.wild * this.inertia.y), true);
    }
    // drift assist: while power-sliding, rear grip follows the slip error so the drift holds ~driftTargetDeg instead of spinning
    const driftGrip = clamp(T.driftRearSide + T.driftGripGain * (slipDeg - T.driftTargetDeg), T.handbrakeRearSide, 1);
    let rearTarget = hb ? T.handbrakeRearSide : powerSlide ? driftGrip : 1;
    if (this.turbo.liftOffT > 0) rearTarget = Math.min(rearTarget, 1 - (1 - V.turbo.liftOffRearSide) * Math.min(1.6, this.wild));
    this.rearSide = rearTarget < this.rearSide ? approach(this.rearSide, rearTarget, T.gripDropRate * dt) : approach(this.rearSide, rearTarget, T.gripRecoverRate * dt);
    const hbBlend = clamp((1 - this.rearSide) / Math.max(0.01, 1 - T.handbrakeRearSide), 0, 1);
    const rearGripMul = lerp(1, T.handbrakeRearGrip, hb ? 1 : hbBlend * 0.5);
    const escTarget = hb ? A.handbrakeEsc : powerSlide ? A.driftEsc : 1;
    this.esc = escTarget < this.esc ? escTarget : approach(this.esc, escTarget, A.escRecover * dt);
    const escNow = this.esc * lerp(1, V.turbo.escScale, tl);

    // ── steering: lock shrinks with speed, auto-countersteer on the slip angle
    let cs = 0;
    if (vF > 3 && grounded) {
      cs = clamp(beta * S.countersteer, -S.countersteerMax, S.countersteerMax) * smoothstep(3, 8, vF);
      const into = playerAngle * beta < 0 ? Math.min(1, Math.abs(this.steerS)) : 0;
      cs *= (1 - 0.7 * into) * (hb ? 0.4 : 1);
    }
    const angle = clamp(playerAngle + cs, -P.steerMax, P.steerMax);
    this.steerAngle = angle;

    // ── aquaplaning (puddles at speed → light steering for a moment)
    if (this.aquaT > 0) this.aquaT -= dt;
    else if (this.stepCount % 3 === 0 && (weather?.wetness ?? 0) > 0.05 && absV * KMH > V.weather.aquaMinKmh && this.ctx.env?.puddleAt) {
      for (let i = 0; i < 2; i++) {
        if (!this.contact[i]) continue;
        const p = this.contactPoint[i];
        let d = 0;
        try {
          d = this.ctx.env.puddleAt(p.x, p.z);
        } catch {
          /* env not ready */
        }
        if (d > V.weather.aquaThreshold) {
          this.aquaT = V.weather.aquaTime;
          break;
        }
      }
    }
    const aqua = this.aquaT > 0;

    // ── per-wheel forces
    const brakeTotal = brake * P.brakeForce;
    // coasting (no pedal): engine braking + rolling drag, total decel (aero included) ≈ coastBase + coastPerSpeed·v
    let engineBrake = 0;
    if (drive < 0.05 && brake < 0.05 && !hb && !parked && nContact > 0 && absV > 1 && tl <= 0) {
      const target = Math.min(B.coastMax, B.coastBase + B.coastPerSpeed * absV) * P.mass * (dead ? V.stall.coastMul : 1);
      engineBrake = Math.max(0, target - P.drag * absV * absV - P.rolling) * smoothstep(1, 4, absV);
    }
    const absMod = 1 - B.absPulse * (0.5 + 0.5 * Math.sin(this.time * B.absHz * Math.PI * 2));
    const hold = parked || (drive < 0.05 && brake < 0.05 && absV < B.parkHold && nContact >= 3 && !hb);
    let nDriven = 0;
    for (let i = 0; i < nW; i++) if (this.driveShare(i, P) > 0) nDriven++;
    const speedSide = lerp(1, T.highSpeedSide, clamp(absV / 55, 0, 1));
    const turboSide = Math.max(0.5, 1 - (1 - V.turbo.sideGrip) * tl * Math.min(2, this.wild));
    const staticN = (P.mass * g) / nW;
    for (let i = 0; i < nW; i++) {
      if (this.wheelGone[i]) {
        // V05: no wheel here any more
        c.setWheelBrake(i, 0);
        c.setWheelEngineForce(i, 0);
        c.setWheelFrictionSlip(i, 0);
        c.setWheelSideFrictionStiffness(i, 0);
        this.absActive[i] = false;
        continue;
      }
      const front = this.frontW[i];
      const N = this.contact[i] ? Math.max(this.suspForce[i], staticN * 0.25) : staticN;
      const surf = this.surfaceGrip[i] * weatherGrip;
      let mu = (front ? P.gripFront : P.gripRear * rearGripMul) * surf;
      let side = (front ? P.sideFront : P.sideRear * this.rearSide) * speedSide * Math.sqrt(surf) * turboSide;
      if (front && aqua) {
        mu *= V.weather.aquaGrip;
        side *= V.weather.aquaSide;
      }
      const tg = this.tyres.grip[i]; // a burst tyre (V05 tyres): the rim barely grips
      mu *= tg;
      side *= tg;
      const limit = 2 * mu * N * dt; // forward impulse at which the tyre saturates (Rapier fwd factor 0.5)
      // ABS: each wheel may use up to absLimit of its real grip (μ·load), pulsing gently at the limit — no lock-up
      // > 2 axles: the brake force spreads evenly over the wheels (ABS caps each by its own load)
      const want = brakeTotal * (this.axleDrive ? 2 / nW : front ? B.frontBias : 1 - B.frontBias) * 0.5 * dt;
      const absCap = B.absLimit * mu * N * dt;
      let bImp = want > absCap ? absCap * absMod : want;
      this.absActive[i] = want > absCap && absV > 3;
      const share = this.driveShare(i, P);
      if (share > 0 && engineBrake > 0) bImp += (engineBrake * dt) / nDriven;
      if (this.hbW[i] && hb) bImp = Math.max(bImp, B.handbrake * limit);
      if (hold) bImp = Math.max(bImp, P.mass * g * 0.3 * dt);
      c.setWheelBrake(i, bImp);
      c.setWheelEngineForce(i, parked || (hb && this.hbW[i]) ? 0 : driveForce * share * 0.5);
      c.setWheelSteering(i, this.steerK[i] !== 0 ? angle * this.steerK[i] : 0);
      c.setWheelFrictionSlip(i, mu);
      c.setWheelSideFrictionStiffness(i, side);
    }

    c.updateVehicle(dt, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, this.wheelGroups, this.wheelPredicate);

    // ── read wheel results
    nContact = 0;
    let dragSurf = 0;
    for (let i = 0; i < nW; i++) {
      const inContact = c.wheelIsInContact(i) && !this.wheelGone[i];
      this.contact[i] = inContact;
      this.suspForce[i] = c.wheelSuspensionForce(i) ?? 0;
      this.suspPrev[i] = this.suspCurr[i];
      this.suspCurr[i] = c.wheelSuspensionLength(i) ?? P.restLength;
      if (inContact) {
        nContact++;
        const n = c.wheelContactNormal(i, this.rv);
        if (n) this.wheelNormal[i].set(n.x, n.y, n.z);
        const p = c.wheelContactPoint(i, this.rv);
        if (p) this.contactPoint[i].set(p.x, p.y, p.z);
        dragSurf += this.surfaceDrag[i];
        if ((this.stepCount + i) % 4 === 0) this.updateSurface(i);
      } else this.wheelNormal[i].copy(up);
    }
    this.nContact = nContact;
    this.airTime = nContact === 0 ? this.airTime + dt : 0;
    const airborne = nContact === 0;
    if (this.tyres.count > 0 && nContact > 0) this.stepFlats(dt, fwd, up, vF, P.mass, P.wheelRadius);
    if (this.wheelsOffMask) this.stepCorners(pos, up);

    // ── extra forces (impulses): drag, rolling resistance, surface drag, downforce, crosswind, turbo, glide
    const imp = this.imp.copy(vel).multiplyScalar(-P.drag * speed * dt);
    if (nContact > 0 && absV > 0.2) {
      imp.addScaledVector(fwd, -Math.sign(vF) * Math.min(P.rolling * dt, absV * P.mass * 0.25));
      if (dragSurf > 0 && speed > 0.3) imp.addScaledVector(vel, (-Math.min(dragSurf * 0.25 * P.mass * dt, speed * P.mass * 0.5)) / speed);
    }
    if (grounded) imp.addScaledVector(up, -P.downforce * vF * vF * dt);
    // drift flow: a power slide keeps some push along the direction of travel (the rear tyres would be spinning)
    if (powerSlide && speed > 3) {
      const push = P.mass * T.driftThrust * drive * smoothstep(T.driftSlipDeg, T.driftTargetDeg, slipDeg) * dt;
      this.v2.copy(vel).addScaledVector(this.groundN, -vel.dot(this.groundN));
      const hs = this.v2.length();
      if (hs > 0.1) imp.addScaledVector(this.v2, push / hs);
    }
    const wind = this.ctx.env?.wind;
    if (wind && speed * KMH > V.weather.crosswindMinKmh) {
      const lat = wind.dot(left);
      const k = V.weather.crosswind * smoothstep(V.weather.crosswindMinKmh, V.weather.crosswindFullKmh, speed * KMH) * (this.onBridge ? V.weather.bridgeWind : 1);
      imp.addScaledVector(left, lat * Math.abs(lat) * k * dt);
    }
    // turbo push: cancels resistances and adds `accel`, fading out just below the turbo top speed
    if (tl > 0) {
      const dir = this.v1.copy(fwd);
      if (grounded) dir.addScaledVector(this.groundN, -dir.dot(this.groundN)).normalize();
      const vAlong = vel.dot(dir);
      const resist = P.drag * vAlong * Math.abs(vAlong) + (grounded ? P.rolling : 0);
      const fade = clamp((this.turboTop - vAlong) / Math.max(0.5, V.turbo.fadeSpeed), 0, 1);
      const push = (Math.max(0, resist) + P.mass * this.turbo.accelFor(perfTurbo)) * fade * tl;
      imp.addScaledVector(dir, push * dt);
    }
    // glide: turbo held in the air → lift ∝ v² along the car's up axis + a little drag
    let gliding = false;
    this.liftAccel = 0;
    if (airborne && this.airTime > 0.1 && this.turbo.active) {
      const Gl = V.glide;
      const vf = Math.max(0, vel.dot(fwd));
      const ref = Gl.refKmh / KMH;
      const liftG = Math.min(Gl.maxLift, Gl.liftAtRef * (vf / ref) * (vf / ref));
      this.liftAccel = liftG * g;
      imp.addScaledVector(up, P.mass * this.liftAccel * dt);
      imp.addScaledVector(vel, -Gl.drag * (P.mass / 1000) * speed * dt);
      gliding = true;
    }
    body.applyImpulse(imp, true);

    // ── torques (as impulses): anti-roll, body roll, ESC, slip limiter, turbo wobble / air control
    const tq = this.torque.set(0, 0, 0);
    const I = this.inertia;
    const yawRate = w.dot(up);
    this.yawRate = yawRate;
    if (nContact >= 1 && up.dot(this.groundN) > 0.3) {
      // anti-roll relative to the ground (banked roads included)
      const rollErr = Math.asin(clamp(left.dot(this.groundN), -1, 1));
      const rollRate = w.dot(fwd);
      const k = A.rollStiffness * P.rollAssist * (Math.abs(rollErr) > A.rollLimitDeg / 57.2958 ? 3 : 1);
      tq.addScaledVector(fwd, (-k * rollErr - A.rollDamping * P.rollAssist * rollRate) * I.z);
    }
    // visible body roll: the cornering roll moment Rapier's raycast wheels don't produce (springs resist it naturally)
    this.latAcc = damp(this.latAcc, grounded ? clamp(yawRate * vF, -30, 30) : 0, 12, dt);
    if (grounded) tq.addScaledVector(fwd, (P.mass * this.latAcc * A.bodyRoll) / P.rollAssist);
    if (grounded && absV > 4) {
      // ESC: damp yaw rate beyond what the steering asks for (oversteer only)
      const muG = (P.gripFront + P.gripRear) * 0.5 * g * weatherGrip;
      const maxYaw = (muG / Math.max(absV, 4)) * 1.1;
      const want = clamp((vF * Math.tan(playerAngle)) / this.wheelbase, -maxYaw, maxYaw);
      const err = yawRate - want;
      let acc = 0;
      if (err * yawRate > 0) acc -= A.yawDamping * escNow * (1 + (A.escHighSpeed * absV) / 50) * err;
      // slip-angle limiter: no spin-outs at speed (rotate the nose back toward the velocity); tighter the faster we go
      const maxSlip = lerp(A.maxSlipDeg, A.maxSlipHighDeg, smoothstep(60, A.maxSlipHighKmh, absV * KMH)) / 57.2958;
      if (absV > 7 && Math.abs(beta) > maxSlip) {
        acc += Math.sign(beta) * (Math.abs(beta) - maxSlip) * A.slipLimiter;
        if (yawRate * beta < 0) acc -= yawRate * 2.5;
      }
      // turbo: low-frequency yaw wobble + high-frequency body shake, growing with speed (stronger on low grip)
      if (tl > 0) {
        const Tb = V.turbo;
        const sf = smoothstep(Tb.wobbleStartKmh, Tb.wobbleFullKmh, absV * KMH) * tl;
        acc += Tb.wobbleYaw * this.turbo.noise(Tb.wobbleFreq) * sf * (1 + (this.wild - 1) * 0.5);
        const sh = Tb.shake * sf;
        tq.addScaledVector(fwd, sh * this.turbo.noise(Tb.shakeFreq, 1) * I.z);
        tq.addScaledVector(left, sh * 0.6 * this.turbo.noise(Tb.shakeFreq * 1.3, 2) * I.x);
      }
      tq.addScaledVector(up, acc * I.y);
    }
    // ramp lip: front wheels already off, rear still pushing → damp the nose-down pitch so jumps keep their angle
    const frontOff = !this.contact[0] && !this.contact[1];
    if (absV > 10 && ((frontOff && nContact > 0) || (airborne && this.airTime < V.air.takeoffTime))) {
      const pr = w.dot(left);
      if (pr > 0) tq.addScaledVector(left, -pr * V.air.takeoffPitchDamp * I.x);
    }
    if (this.airTime > V.air.delay) this.airControl(inThrottle - inBrake, inSteer, hb, tq, this.stunts.rolling);
    // turbo kick: slight nose lift on activation
    if (this.turbo.justStarted && grounded) tq.addScaledVector(left, (-V.turbo.noseLift * I.x) / dt);
    if (tq.lengthSq() > 0) body.applyTorqueImpulse(tq.multiplyScalar(dt), true);

    // ── bump stops: fully compressed wheels push harder (hard landings don't slam the chassis)
    if (nContact > 0) {
      const minLen = P.restLength - P.travel + 0.01;
      for (let i = 0; i < nW; i++) {
        if (!this.contact[i] || this.suspCurr[i] > minLen) continue;
        const wp = this.visual.dims.wheelPositions[i];
        const hp = this.v1.set(wp.x * this.sz, this.hardY[i], wp.z * this.sz).applyQuaternion(this.q).add(pos);
        // T6-N11: closing speed along the surface normal (walls / ceilings with Clingtread; = −v.y on flat ground)
        const vp = body.velocityAtPoint(hp, this.rv);
        const gn = this.groundN;
        const vUp = Math.max(0, -(vp.x * gn.x + vp.y * gn.y + vp.z * gn.z));
        const mag = P.mass * (1 / nW) * this.loadK[i] * (V.suspension.bumpStop * g + vUp * 6) * dt;
        body.applyImpulseAtPoint(this.v2.copy(up).multiplyScalar(mag), hp, true);
      }
    }

    // ── airborne mode / barrel roll / landing verdict
    const f = this.frame;
    f.nContact = nContact;
    f.gravity = g;
    f.liftAccel = this.liftAccel;
    f.barrel = carMode ? barrel : 0;
    if (airborne) this.groundN.copy(this.landingN);
    this.stunts.step(dt, f);
    this.stunts.setGliding(gliding);
  }

  private queryEnvironment(pos: THREE.Vector3): void {
    const { world, highways, terrain } = this.ctx;
    try {
      this.onHighway = world.isOnHighway ? world.isOnHighway(pos.x, pos.z) : (highways?.isOnHighway(pos.x, pos.z) ?? false);
    } catch {
      this.onHighway = false;
    }
    try {
      this.restStop = highways?.restStopAt(pos.x, pos.z) ?? false;
    } catch {
      this.restStop = false;
    }
    try {
      const road = this.onHighway ? highways?.roadHeightAt(pos.x, pos.z, pos.y) : null;
      this.onBridge = road != null && terrain != null && road - terrain.heightAt(pos.x, pos.z) > CONFIG.vehicle.weather.bridgeHeight;
    } catch {
      this.onBridge = false;
    }
    try {
      this.inTunnel = highways?.inTunnel(pos) ?? false;
    } catch {
      this.inTunnel = false;
    }
  }

  private airControl(pitchIn: number, steerIn: number, hb: boolean, tq: THREE.Vector3, rolling: boolean): void {
    const body = this.chassis!;
    const Ai = CONFIG.vehicle.air;
    const left = this.left;
    const up = this.up;
    const fwd = this.fwd;
    const w = this.w;
    // landing surface normal (ray down every few steps)
    if (this.stepCount % 3 === 0) {
      const t = body.translation(this.rt);
      const U = this.upOv ?? UP; // T2 hook (T2-N14): "down" = toward the planet's centre
      this.ray.origin.x = t.x + U.x * 0.5;
      this.ray.origin.y = t.y + U.y * 0.5;
      this.ray.origin.z = t.z + U.z * 0.5;
      this.ray.dir.x = -U.x;
      this.ray.dir.y = -U.y;
      this.ray.dir.z = -U.z;
      const hit = this.ctx.physics.world.castRayAndGetNormal(this.ray, 40, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.WORLD), undefined, body);
      if (hit && hit.normal.x * U.x + hit.normal.y * U.y + hit.normal.z * U.z > 0.5) this.landingN.set(hit.normal.x, hit.normal.y, hit.normal.z);
      else this.landingN.copy(U);
    }
    const yawIn = hb ? 0 : -steerIn;
    const rollIn = hb && !rolling ? steerIn : 0;
    const activity = Math.min(1, Math.abs(pitchIn) + Math.abs(steerIn));
    const aW = this.aW.set(0, 0, 0);
    aW.addScaledVector(left, pitchIn * Ai.pitch);
    aW.addScaledVector(up, yawIn * Ai.yaw);
    aW.addScaledVector(fwd, rollIn * Ai.roll);
    // auto-level toward the landing normal (pitch/roll only) + damping of pitch/roll spin
    const axis = this.v1.crossVectors(up, this.landingN);
    aW.addScaledVector(axis, Ai.autoLevel * (1 - 0.6 * activity));
    const wPR = this.v2.copy(w).addScaledVector(up, -w.dot(up));
    aW.addScaledVector(wPR, -Ai.damping * (1 - 0.5 * activity));
    if (rolling) aW.addScaledVector(fwd, -aW.dot(fwd)); // the barrel roll owns the roll axis
    const I = this.inertia;
    tq.addScaledVector(left, aW.dot(left) * I.x);
    tq.addScaledVector(up, aW.dot(up) * I.y);
    tq.addScaledVector(fwd, aW.dot(fwd) * I.z);
  }

  private updateSurface(i: number): void {
    const p = this.contactPoint[i];
    let s: SurfaceMaterial = 'asphalt';
    try {
      s = this.ctx.world.surfaceAt(p.x, p.z);
    } catch {
      /* world not ready */
    }
    this.state.wheels[i].surface = s;
    const T = CONFIG.vehicle.tyres;
    this.surfaceGrip[i] = (T.surface as Record<string, number>)[s] ?? 1;
    this.surfaceDrag[i] = (T.surfaceDrag as Record<string, number>)[s] ?? 0;
    // T6-N05 thin ice: a frozen sheet under this wheel = slippery (studded trucks a bit less)
    const ice = iceGripAt(p.x, p.y, p.z, this.params.mass); // T1 hook (HEALTH-996): thin ice + grip layers
    if (ice > 0) {
      this.state.wheels[i].surface = 'snow';
      this.surfaceGrip[i] = ice;
      this.surfaceDrag[i] = 0;
    }
  }

  postStep(dt: number): void {
    const body = this.chassis;
    if (!this.active || !body) return;
    this.interp.capture(body);
    this.debris.postStep();
    this.damage.flushScrape();
    const s = this.state;
    const P = this.params;
    const carMode = (this.ctx.game.mode ?? 'car') === 'car';
    s.turboCharge = this.turbo.charge;
    s.turboActive = this.turbo.active && this.turbo.level > 0;
    s.aquaplaning = this.aquaT > 0;
    s.stalled = this.engineStall.left;
    s.flatTyres = this.tyres.mask;
    if (this.frozen) return;
    const lv = body.linvel(this.rv);
    s.velocity.set(lv.x, lv.y, lv.z);
    const r = body.rotation(this.rq);
    this.q.set(r.x, r.y, r.z, r.w);
    const fwd = this.fwd.set(0, 0, 1).applyQuaternion(this.q);
    const upV = this.up.set(0, 1, 0).applyQuaternion(this.q);
    const upY = this.upOv ? upV.dot(this.upOv) : upV.y; // T2 hook (T2-N14)
    s.speed = s.velocity.dot(fwd);
    s.speedKmh = len2(s.velocity.x, s.velocity.z) * KMH;
    const t = body.translation(this.rt);

    // Out of the world / deep water → reset (not while the player flies a plane)
    if (!this.resetRequested && carMode) {
      // T3 hook (O01): the water feature floats the car 4 s, sinks it 8 s (bubbles), then resets it itself
      const deep = !WATER_HOOK.carFloat && this.stepCount % 6 === 0 && t.y < CONFIG.world.waterLevel + 0.6 && this.safeDeepWater(t.x, t.z);
      if (t.y < this.killFloor(t.x, t.y, t.z) || deep) {
        this.resetRequested = true;
        this.ctx.game.requestReset({ keepScene: true }); // T4 hook (FR-0019)
      }
    }
    this.wallGuard(body, t.x, t.z, s.velocity);

    if (s.exploded || this.flipAnim) {
      s.throttle = s.brake = 0;
      s.airborne = false;
      return;
    }

    s.rpm = this.drivetrain.rpm;
    s.rpmNorm = this.drivetrain.normRpm(P);
    s.gear = this.drivetrain.gear;
    s.boost = Math.max(this.drivetrain.boost, this.turbo.level);
    s.throttle = this.drivePedal;
    s.brake = this.brakePedal;
    s.steer = this.steerS;
    s.handbrake = carMode && this.ctx.input.state.handbrake;
    s.airborne = this.airTime > 0.1;
    s.upsideDown = upY < CONFIG.vehicle.recovery.upDot;

    // Wheel slip (skids/smoke/squeal) and visual wheel spin
    const T = CONFIG.vehicle.tyres;
    const left = this.left.set(1, 0, 0).applyQuaternion(this.q);
    const hb = s.handbrake;
    const vF = s.speed;
    for (let i = 0; i < this.nW; i++) {
      const front = this.frontW[i];
      const ws = s.wheels[i];
      ws.contact = this.contact[i];
      const r0 = P.wheelRadius * this.radiusK[i] * this.tyres.radius[i];
      const driven = this.driveShare(i, P) > 0;
      let slip = 0;
      if (this.contact[i]) {
        const a = this.steerK[i] !== 0 ? this.steerAngle * this.steerK[i] : 0;
        const ca = Math.cos(a), sa = Math.sin(a);
        const vp = body.velocityAtPoint(this.contactPoint[i], this.rv);
        const wfx = fwd.x * ca + left.x * sa, wfy = fwd.y * ca + left.y * sa, wfz = fwd.z * ca + left.z * sa;
        const axx = left.x * ca - fwd.x * sa, axy = left.y * ca - fwd.y * sa, axz = left.z * ca - fwd.z * sa;
        const lon = vp.x * wfx + vp.y * wfy + vp.z * wfz;
        const lat = vp.x * axx + vp.y * axy + vp.z * axz;
        slip = smoothstep(T.slipLatStart, T.slipLatFull, Math.abs(lat));
        if (this.absActive[i]) slip = Math.max(slip, 0.3); // ABS chatter at the grip limit
        let spin = lon / r0;
        if (this.hbW[i] && hb && Math.abs(lon) > 1.2) {
          slip = Math.max(slip, 0.85 * smoothstep(1.2, 7, Math.abs(lon)));
          spin = 0;
        } else if (driven && this.drivetrain.gear === 1 && this.drivePedal > 0.7 && vF >= -0.5 && vF < T.launchSlipSpeed) {
          const ls = (1 - Math.max(0, vF) / T.launchSlipSpeed) * this.drivePedal * T.launchSlip;
          slip = Math.max(slip, ls);
          spin = Math.max(spin, (T.launchSlipSpeed * 1.6) / r0);
        }
        this.spinVel[i] = spin;
      } else {
        const target = driven && this.drivePedal > 0.1 && !(hb && this.hbW[i]) ? ((this.drivetrain.rpm / 60) * 2 * Math.PI) / Math.max(1, this.drivetrain.ratio(P) * P.finalDrive) * (this.reverse ? -1 : 1) : this.spinVel[i] * 0.985;
        this.spinVel[i] = damp(this.spinVel[i], target, 4, dt);
      }
      ws.slip = damp(ws.slip, slip, 20, dt);
      ws.rpm = (this.spinVel[i] * 60) / (2 * Math.PI);
    }

    // Recovery: upside down / stuck for a while → "Flip car" prompt (car mode only)
    const R = CONFIG.vehicle.recovery;
    const pressing = this.ctx.input.state.throttle > 0.3 || this.ctx.input.state.brake > 0.3;
    const slow = s.velocity.length() < R.stuckSpeed;
    const candidate = carMode && slow && (upY < R.upDot || (this.nContact <= 1 && this.airTime > 0.3) || (pressing && this.nContact < Math.min(4, this.nW) && upY < 0.75));
    this.stuckT = candidate ? this.stuckT + dt : Math.max(0, this.stuckT - dt * 3);
    if (!this.promptShown && this.stuckT >= R.stuckTime) this.setPrompt(true);
    else if (this.promptShown && (this.stuckT <= 0 || !carMode)) this.setPrompt(false);

    // Plane mode: once the parked car is still, freeze it (terrain may stream away under it while flying)
    if (!carMode) {
      this.parkStill = s.velocity.length() < 0.5 && this.nContact >= 3 ? this.parkStill + dt : 0;
      if (this.parkStill > CONFIG.vehicle.freeze.parkSettle) this.freezeHere(true);
    } else this.parkStill = 0;
  }

  // W06 (ask from T3): the kill floor follows the ground. Canyon floors / B15 + B24 abysses sit far below 0, so the
  // absolute killY would reset a car still falling into them; mountains sit far above it, so a car that tunnelled
  // under a 6 km wall would fall for minutes. Floor = ground (the surface near the car: a highway tunnel's road, not
  // the mountain over it) − 60, hard stop at −3000. Flat worlds (terrain suspended) keep the old absolute killY.
  private floorY = NaN;
  private floorX = 0;
  private floorZ = 0;
  private floorRefY = 0;
  private killFloor(x: number, y: number, z: number): number {
    const K = CONFIG.vehicle.killFloor;
    const terrain = this.ctx.terrain as (GameContext['terrain'] & { readonly isSuspended?: boolean }) | undefined;
    if (!terrain || terrain.isSuspended) return CONFIG.world.killY;
    if (this.groundlessOn && VOID_HOOK.falling.size > 0) return K.hardStop; // T2 hook (T2-N16): a void's 600 m fall is a show, not a reset
    const stale = this.floorY !== this.floorY || this.stepCount % 6 === 0 || Math.abs(x - this.floorX) + Math.abs(z - this.floorZ) > 30 || Math.abs(y - this.floorRefY) > 40;
    if (stale) {
      let g = NaN;
      try {
        const w = this.ctx.world;
        g = w.groundHeightNear ? w.groundHeightNear(x, y, z) : w.groundHeightAt(x, z);
        // under a bridge the "near" surface can be the deck ABOVE the car: the canyon floor below wins (in a tunnel
        // the mountain over the road is higher, so the road still wins)
        const th = terrain.heightAt(x, z);
        if (th < g) g = th;
      } catch {
        g = NaN;
      }
      // unknown ground (or a NaN from a half-ready module): never reset on a guess, only the hard stop
      this.floorY = g === g ? Math.max(g - K.below, K.hardStop) : K.hardStop;
      this.floorX = x;
      this.floorZ = z;
      this.floorRefY = y;
    }
    return this.floorY;
  }

  // W06 (ask from T3): the chassis always has hard CCD (spawnWith); next to walls steeper than 60° at speed it also
  // gets soft-CCD prediction (contacts predicted a few metres ahead), so a 300 km/h car can't slip through a 6 km
  // mountain face or a 1 km canyon wall between two heightfield tiles. steepNear is memoized per frame by terrain.
  private wallSoft = 0;
  private wallGuard(body: RAPIER.RigidBody, x: number, z: number, v: THREE.Vector3): void {
    if (this.stepCount % 4 !== 0) return;
    const K = CONFIG.vehicle.killFloor;
    const terrain = this.ctx.terrain as (GameContext['terrain'] & { readonly isSuspended?: boolean }) | undefined;
    let soft = 0;
    const sp2 = v.x * v.x + v.y * v.y + v.z * v.z;
    if (terrain?.steepNear && !terrain.isSuspended && sp2 > K.ccdMinSpeed * K.ccdMinSpeed) {
      let steep = 0;
      try {
        steep = terrain.steepNear(x, z, 12);
      } catch {
        steep = 0;
      }
      if (steep > K.steepDeg) soft = clamp(Math.sqrt(sp2) * (1 / 60) * 2, 1, K.softMax);
    }
    if (soft > 0 && !body.isCcdEnabled()) body.enableCcd(true);
    if (Math.abs(soft - this.wallSoft) > 0.5 || (soft === 0) !== (this.wallSoft === 0)) {
      this.wallSoft = soft;
      body.setSoftCcdPrediction(soft);
    }
  }

  private safeDeepWater(x: number, z: number): boolean {
    try {
      return this.ctx.world.isDeepWater(x, z);
    } catch {
      return false;
    }
  }

  update(dt: number, alpha: number): void {
    this.fuel.update(dt); // V05: trails burn on without a car
    const visual = this.visual;
    const obj = this.object;
    if (!this.active || !visual || !obj || !this.build) return;
    this.interp.apply(obj, alpha);
    const s = this.state;
    s.position.copy(obj.position);
    s.quaternion.copy(obj.quaternion);
    s.forward.set(0, 0, 1).applyQuaternion(obj.quaternion);

    // Wheels: suspension travel, steering, spin, camber; world contact points for fx
    const P = this.params;
    const camber = (clamp(this.build.stance?.camber ?? 0, 0, 1) * CONFIG.vehicle.wheelVisual.camberMaxDeg * Math.PI) / 180;
    for (let i = 0; i < this.nW; i++) {
      const wv = visual.wheels[i];
      const ws = s.wheels[i];
      const len = lerp(this.suspPrev[i], this.suspCurr[i], alpha);
      const wp = visual.dims.wheelPositions[i];
      if (wv) {
        wv.pivot.position.y = (this.hardY[i] - len) / this.sz; // visual units (the root carries the size)
        wv.pivot.rotation.y = this.steerK[i] !== 0 ? this.steerAngle * this.steerK[i] : 0;
        wv.pivot.rotation.z = wp.x > 0 ? camber : -camber; // left (+X) wheels: + tilts the top inward
        this.spinAngle[i] = (this.spinAngle[i] + this.spinVel[i] * dt) % (Math.PI * 2);
        wv.spin.rotation.x = this.spinAngle[i];
        // a flat tyre is drawn squashed onto its rim (the sidewall bulges)
        const sq = this.tyres.flat[i] ? CONFIG.vehicle.tyreBurst.squash : 1;
        if (wv.pivot.scale.y !== sq) wv.pivot.scale.set(sq === 1 ? 1 : CONFIG.vehicle.tyreBurst.widen, sq, 1);
      }
      ws.position.set(wp.x * this.sz, this.hardY[i] - len - P.wheelRadius * this.radiusK[i] * this.tyres.radius[i], wp.z * this.sz).applyQuaternion(obj.quaternion).add(obj.position);
      if (this.contact[i]) ws.normal.copy(this.wheelNormal[i]);
      else ws.normal.set(0, 1, 0).applyQuaternion(obj.quaternion);
    }
    // T6 hook (T6-N10): the pancake rides flatDrop lower on short springs: its squashed body is drawn back up
    this.flatVis += (this.flatDrop - this.flatVis) * Math.min(1, dt * 10);
    if (this.flatVis > 1e-4) obj.position.addScaledVector(this.v1.set(0, 1, 0).applyQuaternion(obj.quaternion), this.flatVis);
    this.debris.update(alpha);
    // V05: sprung panels + the D01 handle follow the car (registered lazily once ctx.damage exists)
    this.panels.update();
    s.hoodOpen = this.panels.hoodOpen;
    this.wreckage.frame(dt, !!s.turboActive);
    if (this.splitHalf) this.splitHalf.update(dt);
    if (this.splitSlowT > 0) {
      this.splitSlowT -= this.ctx.engine.realDt;
      if (this.splitSlowT <= 0) this.ctx.game.holdTimeScale('vehicle.split', null);
    }
    s.engine = this.wreckage.engine;
    s.leaking = Math.max(0, this.wreckage.leakT);
    if (this.dmgHandle) this.dmgHandle.setPose(this.damageCenter(), Math.atan2(s.forward.x, s.forward.z));
    else if (this.ctx.damage) this.registerDamage();

    if (s.exploded && this.charT < 1) {
      this.charT = Math.min(1, this.charT + dt / Math.max(0.05, CONFIG.vehicle.explosion.charTime));
      visual.setCharred(this.charT);
    }

    // Headlights: automatic at night / in fog / tunnels; 'lights' cycles low → high → auto
    const H = CONFIG.vehicle.headlights;
    const autoOn = (this.ctx.env?.nightFactor ?? 0) > H.autoNight || (this.ctx.env?.weather?.fog ?? 0) > H.autoFog || this.inTunnel;
    if (this.ctx.input.consume('lights')) this.headlights?.cycle(autoOn);
    // engine stall: the electrics flicker (lamps, spots, the HUD dash reads lampLevel) + arcs / cough fx
    const lamp = this.engineStall.frame(dt, obj, visual, s);
    s.lampLevel = lamp;
    s.headlights = this.headlights ? this.headlights.update(obj, this.halfLength, autoOn, !s.exploded, lamp) : 'off';
    visual.setLampLevel?.(lamp);
    this.updateLights();
    visual.update(dt);
    this.shield.frame(dt, obj, visual, !s.exploded);
  }

  private updateLights(): void {
    const visual = this.visual;
    if (!visual || !this.build) return;
    const s = this.state;
    const L = this.lastLights;
    const brake = !s.exploded && this.brakePedal > 0.05;
    const reverse = !s.exploded && this.reverse;
    const headlights = !s.exploded && s.headlights !== 'off';
    const underglow = !s.exploded && !!this.build.extras.underglow;
    if (this.lightsDirty || brake !== L.brake || reverse !== L.reverse || headlights !== L.headlights || underglow !== L.underglow) {
      L.brake = brake;
      L.reverse = reverse;
      L.headlights = headlights;
      L.underglow = underglow;
      this.lightsDirty = false;
      visual.setLights(L);
    }
  }

  private setPrompt(show: boolean): void {
    if (show === this.promptShown) return;
    this.promptShown = show;
    this.ctx.events.emit('prompt', show ? { id: 'flip', show: true, text: 'Flip car' } : { id: 'flip', show: false });
  }

  private currentYaw(): number {
    const body = this.chassis;
    if (!body) return Math.atan2(this.state.forward.x, this.state.forward.z);
    const r = body.rotation(this.rq);
    this.q.set(r.x, r.y, r.z, r.w);
    const f = this.v1.set(0, 0, 1).applyQuaternion(this.q);
    if (len2(f.x, f.z) > 0.25) return Math.atan2(f.x, f.z);
    const u = this.v2.set(0, 1, 0).applyQuaternion(this.q);
    const sg = f.y < 0 ? 1 : -1;
    return Math.atan2(u.x * sg, u.z * sg);
  }

  // ─────────────────────────────── damage / stunt hooks ───────────────────────────────
  onChassisHit(belly: boolean): void {
    if (!belly) this.stunts.chassisContact();
  }

  /**
   * T8 hook (F01): a big blast's pressure wave reached the car (fx.blast queues it): glass bursts, roof dents.
   * T6 (V05 tyres, ask from T8): and the tyres facing the blast pop: 2 for a nuke or a close huge blast, else 1.
   */
  blastWave(strength: number): void {
    if (this.state.exploded || !this.chassis) return;
    const k = Math.min(1, Math.max(0, strength));
    if (this.shield.left > 0) {
      // G02-b invincible: the wave breaks on the shield, on the side facing the blast (no glass, dents or tyres)
      const src = this.waveSource();
      let dir: THREE.Vector3 | null = null;
      if (src) {
        const o = this.ctx.origin.offset;
        const p = this.state.position;
        dir = this.v2.set(src.x - o.x - p.x, src.y - p.y, src.z - o.z - p.z).applyQuaternion(this.qb.copy(this.state.quaternion).invert());
      }
      this.shield.absorb('blast', k, dir, this.object, this.visual);
      return;
    }
    this.damage.crash(k);
    const src = this.waveSource();
    const near = (k - 0.85) / 0.15; // fx.blast: strength = 0.85 + 0.15 × (1 − d / range)
    this.burstFacing(src, src?.nuke || near > CONFIG.vehicle.tyreBurst.blastNear ? 2 : 1);
  }

  /** The recorded big blast whose pressure wave is due now (|age − d / 343| smallest), else null. */
  private waveSource(): BlastSource | null {
    const now = performance.now() / 1000;
    const o = this.ctx.origin.offset;
    const p = this.state.position;
    let best: BlastSource | null = null;
    let bestErr = 3; // s (pauses / slow frames stretch the queue)
    for (const b of this.blastSrc) {
      const age = now - b.t;
      if (age < 0 || age > 12) continue;
      const err = Math.abs(age - len3(b.x - (p.x + o.x), b.y - p.y, b.z - (p.z + o.z)) / 343);
      if (err < bestErr) {
        bestErr = err;
        best = b;
      }
    }
    return best;
  }

  /** Burst the `n` intact tyres facing the blast at `src` (ABSOLUTE; null = random ones), a beat apart. */
  private burstFacing(src: BlastSource | null, n: number): void {
    const visual = this.visual;
    if (!visual) return;
    const s = this.state;
    let dx = 0;
    let dz = 0;
    if (src) {
      const o = this.ctx.origin.offset;
      const d = this.v1.set(src.x - o.x - s.position.x, 0, src.z - o.z - s.position.z).applyQuaternion(this.qb.copy(s.quaternion).invert());
      const l = len2(d.x, d.z);
      if (l > 1) (dx = d.x / l), (dz = d.z / l);
    }
    const score = this.wheelScore;
    const nW = this.nW;
    for (let i = 0; i < nW; i++) {
      const wp = visual.dims.wheelPositions[i];
      const l = len2(wp.x, wp.z) || 1;
      score[i] = this.tyres.flat[i] ? -9 : dx || dz ? (wp.x * dx + wp.z * dz) / l + Math.random() * 0.15 : Math.random();
    }
    for (let k = 0; k < n; k++) {
      let bi = -1;
      for (let i = 0; i < nW; i++) if (score[i] > -9 && (bi < 0 || score[i] > score[bi])) bi = i;
      if (bi < 0) return;
      score[bi] = -9;
      this.burstTyre(bi, 'blast', k * 0.07);
    }
  }

  /** V05 tyres: blow tyre `wheel` (0..3 = FL FR RL RR). See IPlayerVehicle.burstTyre. */
  burstTyre(wheel: number, cause = 'command', delay = 0): boolean {
    const visual = this.visual;
    const body = this.chassis;
    const i = wheel | 0;
    if (!this.active || !visual || !body || this.state.exploded || i < 0 || i >= this.nW || this.tyres.flat[i]) return false;
    const s = this.state;
    const wp = visual.dims.wheelPositions[i];
    if (this.shield.left > 0 && cause !== 'command') {
      // G02-b invincible: only explicit commands (`wreck tyre`, the god button) still pop a tyre
      this.shield.absorb('tyre', 0.5, this.v1.copy(wp).sub(visual.dims.colliderOffset), this.object, visual);
      return false;
    }
    const up = this.v2.set(0, 1, 0).applyQuaternion(s.quaternion);
    const hub = this.hub.copy(s.wheels[i].position).addScaledVector(up, this.params.wheelRadius * this.radiusK[i] * this.tyres.radius[i]);
    const lr = wp.x >= 0 ? 1 : -1; // +X = the car's left
    const out = this.side.set(lr, 0, 0).applyQuaternion(s.quaternion);
    if (!this.tyres.burst(i, hub, s.velocity, out, cause, delay)) return false;
    s.flatTyres = this.tyres.mask;
    // at speed the car snaps toward the dragging rim (+yaw turns toward +X = left)
    const vF = s.velocity.dot(s.forward);
    const tw = CONFIG.vehicle.tyreBurst.twitch * smoothstep(4, 25, Math.abs(vF));
    if (tw > 0 && !this.frozen && !this.flipAnim) body.applyTorqueImpulse(this.v1.copy(up).multiplyScalar(lr * Math.sign(vF) * tw * this.inertia.y), true);
    return true;
  }

  /** V05 tyres: re-inflate every tyre (no reset). */
  repairTyres(): void {
    this.tyres.reset();
    this.state.flatTyres = 0;
  }

  /**
   * Flat tyres (V05 tyres), each fixed step after the wheels: the rim drags its corner (the car pulls to that side),
   * the carcass thumps once per wheel turn, the bare rim sparks on hard ground (scrape events: fx sparks + audio).
   */
  private stepFlats(dt: number, fwd: THREE.Vector3, up: THREE.Vector3, vF: number, mass: number, wheelRadius: number): void {
    const body = this.chassis!;
    const C = CONFIG.vehicle.tyreBurst;
    const ty = this.tyres;
    const absV = Math.abs(vF);
    const thump = C.thump * smoothstep(1.5, 8, absV) * (1 - 0.6 * smoothstep(18, 40, absV)) * mass * (1 / this.nW);
    for (let i = 0; i < this.nW; i++) {
      if (!ty.flat[i] || !this.contact[i]) continue;
      const cp = this.contactPoint[i];
      if (absV > 0.4) {
        const mag = Math.min(C.drag * Math.max(0, this.suspForce[i]) * dt, absV * mass * 0.02);
        body.applyImpulseAtPoint(this.v1.copy(fwd).multiplyScalar(-Math.sign(vF) * mag), cp, true);
      }
      ty.phase[i] += (absV / Math.max(0.05, wheelRadius * this.radiusK[i] * ty.radius[i])) * dt;
      if (ty.phase[i] >= Math.PI * 2) {
        ty.phase[i] %= Math.PI * 2;
        if (thump > 0) body.applyImpulseAtPoint(this.v1.copy(up).multiplyScalar(thump), cp, true);
      }
      if (absV > C.sparkSpeed && HARD_GROUND.has(this.state.wheels[i].surface)) {
        const k = C.sparkMax * smoothstep(C.sparkSpeed, C.sparkFull, absV) * (0.45 + 0.55 * Math.min(1, ty.age[i] / 2));
        this.damage.addScrape(cp, Math.max(0.08, k));
      }
    }
  }

  crashLanding(impactSpeed: number): void {
    if (this.state.exploded) return;
    const S = CONFIG.vehicle.stunts;
    if (this.shield.left > 0) {
      // G02-b invincible: no dent, no explosion: the landing ripples the shield from below
      this.ctx.events.emit('vibrate', { pattern: [40, 30, 60] });
      this.shield.absorb('landing', Math.min(1, impactSpeed / Math.max(1, S.crashExplodeSpeed)), null, this.object, this.visual);
      return;
    }
    this.damage.crash(Math.min(1, Math.max(0.3, impactSpeed / S.crashExplodeSpeed)) * S.crashDamage);
    this.ctx.events.emit('vibrate', { pattern: [60, 30, 90] });
    if (impactSpeed > S.crashExplodeSpeed) {
      if (this.ctx.game.state === 'driving') this.ctx.game.explodeOrReset();
      else this.explode();
    }
  }

  hangBumper(end: 'F' | 'R', silent = false): void {
    const part = this.findPart(end === 'F' ? /bumper.?f|front.?bumper|bumperfront/i : /bumper.?r|rear.?bumper|bumperrear/i, end === 'F' ? 'bumperF' : 'bumperR');
    if (!part || !part.obj.parent) return;
    const obj = part.obj;
    this.rememberPristine(obj);
    // droop: drop one side and tilt, around the part's own bounds centre
    const box = new THREE.Box3().setFromObject(obj);
    const centerW = box.getCenter(new THREE.Vector3());
    const center = obj.parent!.worldToLocal(centerW.clone());
    const side = Math.random() < 0.5 ? -1 : 1;
    const rot = new THREE.Quaternion().setFromEuler(new THREE.Euler(end === 'F' ? 0.12 : -0.12, 0, 0.1 * side));
    obj.position.sub(center).applyQuaternion(rot).add(center);
    obj.position.y -= 0.05;
    obj.quaternion.premultiply(rot);
    if (!silent) this.ctx.events.emit('partDetached', { part: part.name + ':hang', position: centerW });
  }

  detachBumper(end: 'F' | 'R'): void {
    const part = this.findPart(end === 'F' ? /bumper.?f|front.?bumper|bumperfront/i : /bumper.?r|rear.?bumper|bumperrear/i, end === 'F' ? 'bumperF' : 'bumperR');
    if (!part || !this.chassis) return;
    const v = this.chassis.linvel(this.rv);
    const dir = this.state.forward;
    const sgn = end === 'F' ? 1 : -1;
    this.detachAsDebris(part.name, this.v1.set(v.x - dir.x * sgn * 1.5, v.y + 1.2, v.z - dir.z * sgn * 1.5), this.v2.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(4));
  }

  private findPart(re: RegExp, preferred: string): { name: string; obj: THREE.Object3D } | null {
    const parts = this.visual?.parts;
    if (!parts) return null;
    if (parts[preferred]) return { name: preferred, obj: parts[preferred] };
    for (const name of Object.keys(parts)) if (re.test(name)) return { name, obj: parts[name] };
    return null;
  }

  private rememberPristine(obj: THREE.Object3D): void {
    if (!this.pristine.has(obj)) this.pristine.set(obj, { p: obj.position.clone(), q: obj.quaternion.clone(), s: obj.scale.clone() });
  }

  /** Detach a named visual part into a physics debris piece. */
  private detachAsDebris(name: string, linvel: THREE.Vector3, angvel: THREE.Vector3): boolean {
    const visual = this.visual;
    if (!visual) return false;
    const part = visual.parts[name];
    if (!part || !part.parent) return false;
    this.rememberPristine(part);
    visual.root.updateMatrixWorld(true);
    this.m4.copy(part.matrixWorld);
    const obj = visual.detachPart(name);
    if (!obj) return false;
    this.m4.decompose(obj.position, obj.quaternion, obj.scale);
    this.ctx.engine.scene.add(obj);
    this.debris.spawn(obj, 'part', /bumper|spoiler|wing/i.test(name) ? 'plastic' : 'metal', linvel, angvel);
    this.ctx.events.emit('partDetached', { part: name, position: obj.position });
    return true;
  }

  // ─────────────────────────────── Damage 2.0 (V05) ───────────────────────────────
  /** Damage points per zone (agent state / HUD). */
  damageZones(): Record<string, number> {
    const z: Record<string, number> = {};
    ZONE_NAMES.forEach((n, i) => (z[n] = Math.round(this.damage.zones[i])));
    return z;
  }

  /** Wheels back on, V05 state fields cleared (spawn / repair). */
  private clearWreckState(): void {
    this.wheelGone.fill(false);
    this.wheelsOffMask = 0;
    this.splitWheels = 0;
    const s = this.state;
    s.hoodOpen = 0;
    s.wheelsOff = 0;
  }

  /** DamageHost (V05): a face zone took dp → its panel (front: hood · rear: trunk · sides: the door nearest the hit). */
  zonePanels(zone: number, dp: number, lp: THREE.Vector3, kick: number): string {
    // the tank (rear / sides) and the engine (front, or the whole car worn out)
    const z = this.damage.zones;
    const D2 = CONFIG.vehicle.damage2;
    if ((zone === Z_REAR || zone === Z_LEFT || zone === Z_RIGHT) && z[zone] >= D2.leakDp * this.zoneScale && !this.wreckage.leaking) this.wreckage.startLeak();
    this.wreckage.updateEngine(z[Z_FRONT], this.damage.total);
    let name: PanelName | null = null;
    if (zone === Z_FRONT) name = 'hood';
    else if (zone === Z_REAR) name = 'trunk';
    else if (zone === Z_LEFT || zone === Z_RIGHT) name = this.panels.doorAt(zone === Z_LEFT ? 1 : -1, lp.z);
    const st = name ? this.panels.stateOf(name) : -1;
    if (!name || (st !== 0 && st !== 1)) return '';
    const obj = this.visual?.parts[name];
    if (obj) this.rememberPristine(obj);
    const r = this.panels.addDp(name, dp, this.zoneScale, kick);
    if (r === 'open') {
      sfxClunk(this.ctx, Math.min(1, dp / 80));
      this.ctx.events.emit('partDetached', { part: `${name}:open`, position: this.state.position });
    }
    return r ? `${name}:${r}` : '';
  }

  /** PanelHost (V05): tear a panel off its hinges as flying debris (from its current swing pose). */
  tearPanel(name: PanelName, _swing: number, cause: 'damage' | 'wind'): void {
    const body = this.chassis;
    const visual = this.visual;
    const part = visual?.parts[name];
    if (!body || !visual || !part || part.parent !== visual.root) return;
    const s = this.state;
    visual.root.updateMatrixWorld(true);
    const wp = part.getWorldPosition(this.v1);
    const vp = body.velocityAtPoint(wp, this.rv);
    // outward from the car's middle, up, and (wind) peeled back by the airflow
    const lo = this.v2.copy(part.position).sub(visual.dims.colliderOffset);
    lo.y = Math.max(0.25, lo.y);
    lo.normalize().applyQuaternion(s.quaternion);
    const lin = this.hitIn.set(vp.x, vp.y, vp.z).addScaledVector(lo, cause === 'wind' ? 1.5 : 3 + Math.random() * 3);
    lin.y += cause === 'wind' ? 2.5 : 1.5 + Math.random() * 2;
    if (cause === 'wind') lin.addScaledVector(s.forward, -Math.min(12, Math.abs(s.speed) * 0.3));
    const ang = this.panels.swingAxis(name, this.hitOut).applyQuaternion(s.quaternion);
    ang.x += (Math.random() - 0.5) * 6;
    ang.y += (Math.random() - 0.5) * 6;
    ang.z += (Math.random() - 0.5) * 6;
    if (!this.detachAsDebris(name, lin, ang)) return;
    try {
      this.ctx.fx.sparks(wp, lo, 0.7);
    } catch {
      /* fx not ready */
    }
    sfxTear(this.ctx, cause === 'wind' ? 0.6 : 1);
    this.ctx.events.emit('vibrate', { pattern: [30, 20, 50] });
  }

  /** PanelHost (V05): a sprung panel banged its frame / stop. */
  panelSlam(_name: PanelName, k: number): void {
    sfxClunk(this.ctx, k);
  }

  /**
   * DamageHost (V05): tear wheel `i` off (a hard hit on its corner, a blast, `wreck wheel`). The wheel flies as debris,
   * its raycast wheel stops supporting and gripping, the corner drops onto the chassis and scrapes. false = gone already.
   */
  wheelOff(i: number, _out: THREE.Vector3 | null = null, _speed = 0): boolean {
    const visual = this.visual;
    const body = this.chassis;
    if (!this.active || !visual || !body || this.state.exploded || i < 0 || i >= this.nW || this.wheelGone[i]) return false;
    const wv = visual.wheels[i];
    if (!wv || !wv.pivot.visible) return false;
    const s = this.state;
    if (this.junk) {
      // T6-N15: the Junkworks part flies (its own body); the raycast wheel becomes a stub like below
      wv.pivot.visible = false;
      this.wheelGone[i] = true;
      this.wheelsOffMask |= 1 << i;
      s.wheelsOff = this.wheelsOffMask;
      this.contact[i] = false;
      s.wheels[i].contact = false;
      this.junk.wheelOff(i, null);
      return true;
    }
    visual.root.updateMatrixWorld(true);
    wv.spin.updateWorldMatrix(true, false);
    const clone = wv.spin.clone(true);
    wv.spin.matrixWorld.decompose(clone.position, clone.quaternion, clone.scale);
    this.ctx.engine.scene.add(clone);
    wv.pivot.visible = false;
    const wp = visual.dims.wheelPositions[i];
    const out = this.side.set(wp.x >= 0 ? 1 : -1, 0, 0).applyQuaternion(s.quaternion);
    const vp = body.velocityAtPoint(clone.position, this.rv);
    const lin = this.hitIn.set(vp.x, vp.y, vp.z).addScaledVector(out, 4 + Math.random() * 4);
    lin.y += 3 + Math.random() * 3;
    // it keeps spinning about its axle, plus a wobble
    const ang = this.hitOut.set(1, 0, 0).applyQuaternion(s.quaternion).multiplyScalar(this.spinVel[i] || 0);
    ang.x += (Math.random() - 0.5) * 8;
    ang.y += (Math.random() - 0.5) * 8;
    ang.z += (Math.random() - 0.5) * 8;
    this.debris.spawn(clone, 'clone', 'plastic', lin, ang, 18);
    this.wheelClone[i] = clone;
    this.wheelGone[i] = true;
    this.wheelsOffMask |= 1 << i;
    s.wheelsOff = this.wheelsOffMask;
    this.contact[i] = false;
    s.wheels[i].contact = false;
    try {
      this.ctx.fx.sparks(clone.position, out, 1);
      this.ctx.fx.debrisBurst?.({ position: clone.position, velocity: lin, count: 6, size: 0.12, kind: 'metal' });
    } catch {
      /* fx not ready */
    }
    sfxTear(this.ctx, 1);
    this.ctx.events.emit('partDetached', { part: 'wheel' + (WHEEL_NAMES[i] ?? `W${i}`), position: clone.position });
    this.ctx.events.emit('vibrate', { pattern: [60, 30, 90] });
    this.ctx.cameraRig.shake(0.22, 0.3);
    return true;
  }

  /** V05: the bare corners of torn-off wheels: sparks + scrape events and a drag that pulls toward them. */
  private stepCorners(pos: THREE.Vector3, up: THREE.Vector3): void {
    const body = this.chassis!;
    const d = this.visual!.dims;
    const D2 = CONFIG.vehicle.damage2;
    const yb = d.colliderOffset.y - d.halfExtents.y;
    const nLoad = (this.params.mass * Math.abs(CONFIG.physics.gravity)) / Math.max(3, this.nW);
    for (let i = 0; i < this.nW; i++) {
      if (!this.wheelGone[i]) continue;
      const wp = d.wheelPositions[i];
      // a split car's rear wheels left with the rear half: its torn edge drags instead
      const p = this.v1.set(wp.x, yb, this.splitWheels & (1 << i) ? this.splitZ + 0.12 : wp.z).applyQuaternion(this.q).add(pos);
      this.ray.origin.x = p.x + up.x * 0.3;
      this.ray.origin.y = p.y + up.y * 0.3;
      this.ray.origin.z = p.z + up.z * 0.3;
      this.ray.dir.x = 0;
      this.ray.dir.y = -1;
      this.ray.dir.z = 0;
      const hit = this.ctx.physics.world.castRay(this.ray, 0.6 + D2.cornerSpark, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, this.wheelGroups, undefined, body);
      if (!hit) continue;
      const gap = hit.timeOfImpact - 0.3 * up.y;
      if (gap > D2.cornerSpark) continue;
      const vp = body.velocityAtPoint(p, this.rv);
      const sp = Math.sqrt(vp.x * vp.x + vp.z * vp.z);
      if (sp < 1.5) continue;
      // drag of the bare corner (μ · its share of the weight), opposite to its sliding
      const k = D2.cornerGrip * nLoad * (1 - Math.max(0, gap) / Math.max(0.01, D2.cornerSpark)) * this.ctx.physics.dt;
      body.applyImpulseAtPoint(this.v2.set((-vp.x / sp) * k, 0, (-vp.z / sp) * k), p, true);
      p.y -= Math.max(0, gap);
      this.damage.addScrape(p, Math.min(1, 0.3 + sp / 25));
    }
  }

  /** DamageHost (V05): fold the body in at a car-space point (the hero visual's crumple, else deep dents). */
  crumpleAt(lp: THREE.Vector3, dirIn: THREE.Vector3, depth: number, radius: number): void {
    const visual = this.visual;
    if (!visual || this.state.exploded) return;
    this.dentLog.crumple(visual, lp, dirIn, depth, radius);
    if (depth >= 0.15) this.ctx.cameraRig.shake(Math.min(0.5, depth), 0.35);
  }

  /** DamageHost (V05): split in two already? */
  get isSplit(): boolean {
    return this.splitK !== 1;
  }

  /**
   * DamageHost (V05): tear the car in two at the mid-plane between the axles. You keep the front half (chassis box
   * shrunk to it, 55 % of the mass, the rear wheels gone with the other half: the torn edge drags and sparks); the rear
   * half is a heavy debris body with its own clipped visual (shared geometry) that inherits the velocity and cartwheels
   * at 2–4 rad/s. Slow-mo beat, sparks, metal, glass, a fuel flash, `vehicle.split`. false = can't split now.
   */
  splitCar(speed: number): boolean {
    const visual = this.visual;
    const body = this.chassis;
    const col = this.chassisCollider;
    const obj = this.object;
    if (!this.active || !visual || !body || !col || !obj || this.state.exploded || this.splitK !== 1 || this.extraCols.length || this.nW !== 4) return false;
    if (this.frozen || this.flipAnim || !visual.splitClone || !visual.setSplit || this.shield.left > 0) return false;
    const half = visual.splitClone();
    if (!half) return false;
    const D2 = CONFIG.vehicle.damage2;
    const d = visual.dims;
    const wp = d.wheelPositions;
    const he = d.halfExtents;
    const co = d.colliderOffset;
    const zF = co.z + he.z;
    const zR = co.z - he.z;
    // V05-b: a generated car tears where its rear body slice starts (its visual can only cut there)
    const zCut = Math.min(zF - 0.6, Math.max(zR + 0.6, visual.splitZ ?? (wp[0].z + wp[2].z) * 0.5));
    this.splitZ = zCut;
    // visuals: the car keeps z > zCut, the half keeps z < zCut
    const plane = this.splitPlane.set(0, 0, -1, zCut);
    visual.setSplit(plane, 1);
    half.setSplit?.(plane, -1);
    half.root.position.copy(obj.position);
    half.root.quaternion.copy(obj.quaternion);
    half.root.scale.setScalar(this.sz); // T2-N10
    this.ctx.engine.scene.add(half.root);
    half.root.userData.perfOwner = 'vehicle';
    for (let i = 0; i < 4; i++) {
      const rear = i >= 2;
      if (rear) {
        visual.wheels[i].pivot.visible = false;
        this.wheelGone[i] = true;
        this.splitWheels |= 1 << i;
      } else if (half.wheels[i]) half.wheels[i].pivot.visible = false;
    }
    this.wheelsOffMask |= this.splitWheels;
    // physics: the chassis box shrinks to the front half
    this.ctx.physics.removeCollider(col);
    const fhe = this.v1.set(he.x, he.y, Math.max(0.3, (zF - zCut) * 0.5));
    const foff = this.v2.set(co.x, co.y, (zF + zCut) * 0.5);
    this.chassisCollider = this.makeChassisCollider(body, fhe.multiplyScalar(this.sz), foff.multiplyScalar(this.sz), false);
    this.splitK = 1 - D2.splitRearMass;
    this.splitCom = ((zF + zCut) * 0.5 - co.z) * this.sz;
    // the rear half: a heavy tumbling body
    const t = body.translation(this.rv);
    const lv = body.linvel();
    const av = body.angvel();
    const box = new THREE.Box3(new THREE.Vector3(co.x - he.x, co.y - he.y, zR), new THREE.Vector3(co.x + he.x, co.y + he.y, zCut));
    const s = this.state;
    const spinMag = D2.splitSpin[0] + Math.random() * (D2.splitSpin[1] - D2.splitSpin[0]);
    const roll = this.v1.set(0, 0, 1).applyQuaternion(s.quaternion).multiplyScalar((Math.random() < 0.5 ? -1 : 1) * spinMag);
    const yaw = this.v2.set(0, 1, 0).applyQuaternion(s.quaternion).multiplyScalar((Math.random() - 0.5) * spinMag);
    const ang = this.hitOut.set(av.x, av.y, av.z).add(roll).add(yaw);
    const lin = this.hitIn.set(lv.x, lv.y + 1.5, lv.z);
    half.root.position.set(t.x, t.y, t.z);
    this.debris.spawn(half.root, 'clone', 'metal', lin, ang, this.params.mass * D2.splitRearMass, box);
    this.splitHalf = half;
    // the front half spins on with you in it
    const up = this.v1.set(0, 1, 0).applyQuaternion(s.quaternion);
    body.applyTorqueImpulse(up.multiplyScalar((Math.random() < 0.5 ? -1 : 1) * D2.splitFrontSpin * this.inertia.y * this.splitK), true);
    s.split = true;
    s.wheelsOff = this.wheelsOffMask;
    // the D01 handle: the new chassis collider
    this.unregisterDamage();
    this.registerDamage();
    // the moment
    const cut = this.hitLp.set(0, co.y, zCut).applyQuaternion(s.quaternion).add(s.position);
    const fx = this.ctx.fx;
    try {
      fx.sparks(cut, this.side.set(0, 1, 0), 1);
      fx.debrisBurst?.({ position: cut, velocity: lin, count: 14, size: 0.16, kind: 'metal' });
      fx.glassShards(cut, 18);
      fx.fuelFire?.({ position: cut, velocity: lin, size: 1.8, duration: 4, onWater: false });
      fx.flash?.(cut.x, cut.y + 0.5, cut.z, 3, 6, 18);
    } catch {
      /* fx not ready */
    }
    this.damage.breakGlass(2, cut);
    sfxTear(this.ctx, 1);
    this.ctx.cameraRig.shake(0.6, 0.5);
    this.ctx.events.emit('vibrate', { pattern: [80, 40, 160] });
    this.ctx.events.emit('partDetached', { part: 'rearHalf', position: cut });
    this.ctx.events.emit('vehicle.split', { position: cut, speed });
    this.ctx.events.emit('bigMoment', { position: cut, score: 0.9, kind: 'split', radius: 8 });
    if (this.ctx.game.state === 'driving') {
      this.ctx.game.holdTimeScale('vehicle.split', D2.splitSlowMo);
      this.splitSlowT = D2.splitSlowTime;
    }
    this.wreckage.startLeak();
    return true;
  }

  /**
   * V05 (for V04 monster trucks, `wreck crush`): something huge rolled over the car: six roof dents fold the cabin
   * down, the glass bursts, the roof zone takes it.
   */
  crushRoof(): void {
    const visual = this.visual;
    const s = this.state;
    if (!this.active || !visual || s.exploded) return;
    const d = visual.dims;
    const top = d.colliderOffset.y + d.halfExtents.y + 0.35;
    const down = this.hitIn.set(0, -1, 0);
    for (let k = 0; k < 6; k++) {
      const lp = this.hitLp.set((k % 2 ? 1 : -1) * d.halfExtents.x * 0.45, top, d.colliderOffset.z + ((k >> 1) - 1) * d.halfExtents.z * 0.4);
      if (visual.crumple) this.dentLog.crumple(visual, lp, down, 0.32, 0.8);
      else this.dentLog.dent(visual, lp, down, 1.6);
    }
    const world = this.v2.set(0, top, 0).applyQuaternion(s.quaternion).add(s.position);
    this.damage.applyDp(Z_ROOF, 150, this.hitLp.set(0, top, 0), this.hitOut.set(0, 1, 0), world, 0);
    this.damage.breakGlass(2, world);
    this.ctx.cameraRig.shake(0.45, 0.4);
    this.ctx.events.emit('vibrate', { pattern: [90, 40, 120] });
    sfxTear(this.ctx, 0.8);
  }

  /**
   * V05: whole again (reset / repair): the full chassis box back, the clip off (`rebuild` false = the body is about to
   * go anyway: despawn). The half is dropped separately.
   */
  private unsplit(rebuild = true): void {
    if (this.splitK === 1) return;
    const visual = this.visual;
    const body = this.chassis;
    this.splitK = 1;
    this.splitCom = 0;
    this.splitWheels = 0;
    this.state.split = false;
    if (this.splitSlowT > 0) {
      this.splitSlowT = 0;
      this.ctx.game.holdTimeScale('vehicle.split', null);
    }
    if (!visual || !body || !rebuild) return;
    visual.setSplit?.(this.splitPlane, 0);
    this.ctx.physics.removeCollider(this.chassisCollider);
    this.chassisCollider = this.makeChassisCollider(body, visual.dims.halfExtents, visual.dims.colliderOffset, false);
    if (this.sz !== 1) this.applyColliderScale(); // T2-N10: the whole box at the current size
    this.massSig = '';
    this.unregisterDamage();
    this.registerDamage();
  }

  /** V05: the rear half's materials go (its debris body is removed by debris.clear()). */
  private dropSplitHalf(): void {
    const h = this.splitHalf;
    this.splitHalf = null;
    if (!h) return;
    h.root.removeFromParent();
    h.dispose();
  }

  /** WreckageHost (V05): the engine cooked off / the fuel fire reached the tank. */
  cookOff(_cause: 'engine' | 'fuel'): void {
    if (!this.active || this.state.exploded) return;
    if (this.ctx.game.state === 'driving' && (this.ctx.game.mode ?? 'car') === 'car') this.ctx.game.explodeOrReset();
    else this.explode();
  }

  /** WreckageHost (V05): LOCAL tank point (under the rear seats, low). */
  tankPoint(out: THREE.Vector3): boolean {
    const visual = this.visual;
    const obj = this.object;
    if (!visual || !obj) return false;
    const d = visual.dims;
    out.set(0, d.colliderOffset.y - d.halfExtents.y * 0.55, d.colliderOffset.z - d.halfExtents.z * 0.62).applyMatrix4(obj.matrixWorld);
    return true;
  }

  /** WreckageHost (V05): ground height under the tank = the rear wheels' contacts (NaN airborne). */
  tankGround(): number {
    const w = this.state.wheels;
    let y = 0;
    let n = 0;
    for (let i = Math.max(0, this.nW - 2); i < this.nW; i++) if (w[i]?.contact) (y += w[i].position.y), n++;
    if (!n) for (let i = 0; i < this.nW; i++) if (w[i]?.contact) (y += w[i].position.y), n++;
    return n ? y / n : NaN;
  }

  /** V05: D01 handle centre (LOCAL): the chassis box centre. */
  private damageCenter(): THREE.Vector3 {
    const s = this.state;
    const d = this.visual?.dims;
    return d ? this.dmgCenter.copy(d.colliderOffset).multiplyScalar(this.sz).applyQuaternion(s.quaternion).add(s.position) : this.dmgCenter.copy(s.position);
  }

  /** V05: register the car with D01 (explosions, bullets, beams, falling mass reach it; hp ∞: V05 decides its death). */
  private registerDamage(): void {
    const dmg = this.ctx.damage;
    const col = this.chassisCollider;
    const visual = this.visual;
    if (this.dmgHandle || !dmg || !col || !visual || !this.active) return;
    const cols = [col.handle];
    for (const c of this.extraCols) cols.push(c.handle);
    // no pushBody: X01 already pushes the player car in its blasts (a second D01 push would double it)
    this.dmgHandle = dmg.register({
      kind: 'vehicle',
      material: 'metal',
      center: this.damageCenter(),
      half: visual.dims.halfExtents.clone().multiplyScalar(this.sz),
      yaw: Math.atan2(this.state.forward.x, this.state.forward.z),
      hp: Infinity,
      owner: this,
      noTarget: true,
      colliders: cols,
      onHit: (_h, hit) => this.onDamageHit(hit),
    });
  }

  private unregisterDamage(): void {
    const h = this.dmgHandle;
    this.dmgHandle = null;
    try {
      h?.unregister();
    } catch {
      /* damage system gone */
    }
  }

  /** V05: a D01 hit (rockets, bullets, beams, fire, falling mass) → zone damage points, dents, glass, tyres, wheels. */
  private onDamageHit(hit: DamageHit): void {
    const visual = this.visual;
    const s = this.state;
    if (!this.active || !visual || !this.chassis || s.exploded || this.selfBlast) return;
    const kind = hit.input.kind;
    const qi = this.qb.copy(s.quaternion).invert();
    const lp = this.hitLp.copy(hit.point).sub(s.position).applyQuaternion(qi);
    const out = this.hitOut.copy(hit.dir).negate().applyQuaternion(qi); // car → source
    if (this.shield.left > 0) {
      if (hit.amount >= 5) this.shield.absorb(kind === 'explosion' ? 'blast' : 'contact', Math.min(1, hit.amount / 100), this.v2.copy(lp).sub(visual.dims.colliderOffset), this.object, visual);
      return;
    }
    // bullets: a tyre within reach of the hit bursts
    if (kind === 'bullet') {
      const R = CONFIG.vehicle.damage2.tyreHitR;
      for (let i = 0; i < this.nW; i++) {
        if (this.tyres.flat[i] || this.wheelGone[i]) continue;
        const wp = visual.dims.wheelPositions[i];
        const dx = lp.x - wp.x, dy = lp.y - wp.y, dz = lp.z - wp.z;
        if (dx * dx + dy * dy + dz * dz <= (R + visual.dims.wheelRadius * 0.5) ** 2) {
          this.burstTyre(i, 'bullet');
          break;
        }
      }
    }
    const dp = hit.amount;
    // water puts an engine fire out; heat sets the bay alight; quakes and shocks don't spring panels
    if (kind === 'flood') {
      this.wreckage.extinguish();
      return;
    }
    if (kind === 'fire' || kind === 'lava' || kind === 'electric' || kind === 'shake') {
      this.damage.total += dp;
      if (kind === 'fire' || kind === 'lava') this.wreckage.heat += dp;
      this.wreckage.updateEngine(this.damage.zones[Z_FRONT], this.damage.total);
      return;
    }
    if (kind === 'explosion' && dp >= CONFIG.vehicle.damage2.leakBlast) this.wreckage.startLeak();
    const zone = kind === 'crush' ? Z_ROOF : this.damage.classify(lp, out);
    // a close blast hits like a fast crash (wheels come off); everything else has no hit speed
    const speed = kind === 'explosion' || kind === 'crush' ? hit.input.impulse * hit.falloff * 1.5 : 0;
    this.damage.applyDp(zone, dp, lp, out, hit.point, speed, kind === 'bullet' ? -1 : this.damage.cornerWheel(lp));
    if (kind === 'bullet' || s.exploded) return;
    if (dp >= CONFIG.vehicle.damage2.splitAny * this.zoneScale && this.splitCar(speed)) return;
    const dirIn = this.hitIn.copy(out).negate();
    if (dp >= 12) this.dentLog.dent(visual, lp, dirIn, Math.min(1.6, dp / 80));
    if (dp >= 160) this.crumpleAt(lp, dirIn, Math.min(CONFIG.vehicle.damage2.crumpleMax, 0.1 + (dp - 160) * 0.002), 1.2);
    if (kind === 'explosion' || kind === 'beam' || kind === 'crush') {
      // V08 armour: the plates take everything below glassMin
      const gm = this.armour.glassMin;
      if (dp >= Math.max(70, gm)) this.damage.breakGlass(2, hit.point);
      else if (dp >= Math.max(25, gm)) this.damage.breakGlass(1, hit.point);
    }
  }

  /**
   * V05 · `wreck …` sub-commands beyond the tyres (Tyres.ts runs the command): zones, wheels, panels, stats, fix.
   * null = not a Damage 2.0 sub-command.
   */
  wreckCommand(sub: string, rest: string[]): string | null {
    const zi = (ZONE_NAMES as readonly string[]).indexOf(sub);
    if (zi >= 0 && zi <= Z_ROOF) {
      if (!this.active || !this.visual) return 'error: no car';
      if (this.state.exploded) return 'error: the car is a wreck (reset first)';
      const dp = Math.max(1, Math.min(2000, Number(rest[0] ?? 100) || 100));
      const d = this.visual.dims;
      const c = d.colliderOffset, h = d.halfExtents;
      const lp = this.hitLp.set(0, c.y, 0);
      const out = this.hitOut.set(0, 0, 0);
      if (zi === Z_FRONT) (lp.z = c.z + h.z), (out.z = 1);
      else if (zi === Z_REAR) (lp.z = c.z - h.z), (out.z = -1);
      else if (zi === Z_LEFT) (lp.x = h.x), (out.x = 1);
      else if (zi === Z_RIGHT) (lp.x = -h.x), (out.x = -1);
      else (lp.y = c.y + h.y), (out.y = 1);
      const world = this.v2.copy(lp).applyQuaternion(this.state.quaternion).add(this.state.position);
      const what = this.damage.applyDp(zi, dp, lp, out, world, 0);
      if (dp >= 12) this.dentLog.dent(this.visual, lp, this.hitIn.copy(out).negate(), Math.min(1.6, dp / 80));
      if (dp >= CONFIG.vehicle.damage2.crumpleMin) this.crumpleAt(lp, this.hitIn.copy(out).negate(), Math.min(CONFIG.vehicle.damage2.crumpleMax, 0.08 + (dp - CONFIG.vehicle.damage2.crumpleMin) * CONFIG.vehicle.damage2.crumplePerDp), 1.1);
      return `${ZONE_NAMES[zi]} +${Math.round(dp)} dp (zone ${Math.round(this.damage.zones[zi])})${what ? ': ' + what : ''}`;
    }
    if (sub === 'wheel' || sub === 'wheels') {
      if (!this.active) return 'error: no car';
      const w = rest[0] ?? 'fl';
      const ids = ['fl', 'fr', 'rl', 'rr'];
      let list: number[] = [];
      if (w === 'all') list = Array.from({ length: this.nW }, (_, i) => i);
      else if (ids.includes(w)) {
        const k = ids.indexOf(w);
        list = [k < 2 ? k : this.nW - 4 + k];
      } else if (Number.isFinite(Number(w))) list = [Number(w) | 0];
      else return 'error: which wheel? fl|fr|rl|rr|all|<index>';
      const n = list.filter((i) => this.wheelOff(i, null, 30)).length;
      return n ? `${n} wheel${n > 1 ? 's' : ''} torn off (off: ${this.wheelsOffMask.toString(2)})` : 'nothing to tear off';
    }
    if (sub === 'door' || sub === 'hood' || sub === 'trunk') {
      if (!this.active || !this.visual) return 'error: no car';
      let name: PanelName | null = sub === 'door' ? null : sub;
      let rest2 = rest;
      if (sub === 'door') {
        const sd = rest[0] ?? 'l';
        name = this.panels.doorAt(sd.startsWith('r') ? -1 : 1, Number(rest[1]) || 0.5);
        rest2 = rest.slice(1);
      }
      if (!name || !this.panels.has(name)) return `error: this car has no ${sub} panel`;
      const obj = this.visual.parts[name];
      if (obj) this.rememberPristine(obj);
      const off = rest2.includes('off');
      const ok = off ? this.panels.tearOff(name) : this.panels.open(name, 1.5);
      if (ok && !off) sfxClunk(this.ctx, 0.6);
      return ok ? `${name} ${off ? 'torn off' : 'sprung open'}` : `${name}: nothing to do (${this.panels.summary()[name] ?? '?'})`;
    }
    if (sub === 'leak') {
      if (!this.active || this.state.exploded) return 'error: no car';
      if (rest[0] === 'off' || rest[0] === 'stop') {
        this.wreckage.stopLeak();
        return 'leak stopped';
      }
      this.wreckage.startLeak(true);
      return `leaking fuel for ${Math.round(this.wreckage.leakT)} s: a trail every ${CONFIG.vehicle.fuel.spacing} m (wreck ignite lights its far end)`;
    }
    if (sub === 'ignite' || sub === 'light') {
      if (this.wreckage.igniteTrail()) return `the far end of your fuel trail is burning: the flame races back at ${CONFIG.vehicle.fuel.speed} m/s (drive faster or blow up)`;
      const s = this.state;
      return this.fuel.igniteNear(s.position, 30) ? 'lit the nearest fuel trail' : 'error: no fuel trail to light (wreck leak first)';
    }
    if (sub === 'fire' || sub === 'smoke') {
      if (!this.active || this.state.exploded) return 'error: no car';
      this.wreckage.setEngine(sub === 'fire' ? 2 : 1);
      return sub === 'fire' ? `engine fire: cooks off in ${CONFIG.vehicle.damage2.cookOff} s unless water reaches it (wreck extinguish)` : 'engine smoking (down on power)';
    }
    if (sub === 'extinguish' || sub === 'water') return this.wreckage.extinguish() ? 'engine fire out' : 'no engine fire';
    if (sub === 'crush') {
      if (!this.active || this.state.exploded) return 'error: no car';
      this.crushRoof();
      return 'roof crushed flat, glass out';
    }
    if (sub === 'split') {
      if (!this.active) return 'error: no car';
      if (this.splitK !== 1) return 'already in two halves (R repairs)';
      return this.splitCar(Math.abs(this.state.speed)) ? 'split in two: you drive the front half, the rear half tumbles away' : 'error: this vehicle can not split (trucks, 3+ axles, karts, exploded, invincible)';
    }
    if (sub === 'stats' || sub === 'status') {
      return JSON.stringify({
        engine: ['ok', 'smoking', 'burning'][this.wreckage.engine],
        cookOffIn: this.wreckage.engine === 2 ? Math.max(0, Math.round((CONFIG.vehicle.damage2.cookOff - this.wreckage.fireT) * 10) / 10) : null,
        leaking: Math.round(this.wreckage.leakT),
        trail: { segments: this.fuel.segments, burning: this.fuel.burning },
        zones: this.damageZones(),
        total: Math.round(this.damage.total),
        panels: this.panels.summary(),
        wheelsOff: this.wheelsOffMask,
        flatTyres: this.state.flatTyres ?? 0,
        glass: this.damage.glassLevel,
        split: this.splitK !== 1,
        exploded: this.state.exploded,
      });
    }
    if (sub === 'fix' || sub === 'repair') {
      if (!this.active) return 'error: no car';
      if (this.state.exploded) return 'error: the car is a wreck: reset (R) repairs it';
      this.restoreCar();
      return 'repaired (zones, panels, wheels, tyres, glass, dents)';
    }
    return null;
  }

  // ─────────────────────────────── invincible (G02-b) ───────────────────────────────
  /**
   * Part 4 (asked by T2 · G02 ☄ meteor arrival): for `seconds` of game time blast waves, crash landings, contact
   * dents / glass / bumpers and tyre bursts (except cause 'command') bounce off a hex shield. explode() still works.
   * Again while up = extends it (the longer one wins); 0 = drop it now. Set without a car = covers the next one.
   */
  invincible(seconds: number): void {
    this.shield.set(seconds);
    this.state.invincible = this.shield.left;
  }

  /** DamageHost (G02-b): a contact hit bounced off the shield (`point` LOCAL world, at the contact). */
  onShielded(point: THREE.Vector3, strength: number): void {
    const body = this.chassis;
    const visual = this.visual;
    if (!body || !visual) return;
    const t = body.translation(this.rv);
    const r = body.rotation(this.rq);
    this.qb.set(r.x, r.y, r.z, r.w).invert();
    const local = this.v2.set(point.x - t.x, point.y - t.y, point.z - t.z).applyQuaternion(this.qb).sub(visual.dims.colliderOffset);
    this.shield.absorb('contact', strength, local, this.object, visual);
  }

  // ─────────────────────────────── engine stall ───────────────────────────────
  /**
   * Part 4 (E03 lightning): engine cut for `seconds` — no drive, no turbo, the rpm dies, lamps + dash flicker, then it
   * cranks and catches (src/vehicle/Stall.ts). A fresh stall jolts the car (hop, bite out of the speed, yaw twitch);
   * again while stalled = extended + re-struck; 0 = crank it back to life now.
   */
  stall(seconds: number): void {
    const body = this.chassis;
    if (!this.active || !body || this.state.exploded) return;
    if (!(seconds > 0)) {
      this.engineStall.restart();
      return;
    }
    if (!this.engineStall.start(seconds, this.drivetrain.rpm)) return;
    this.turbo.cut();
    this.ctx.events.emit('vibrate', { pattern: [40, 30, 40, 30, 90] });
    if (this.frozen || this.flipAnim || this.nContact < 2) return;
    const C = CONFIG.vehicle.stall;
    const m = this.params.mass;
    const lv = body.linvel(this.rv);
    this.imp.set(-lv.x * m * C.speedCut, m * C.hop, -lv.z * m * C.speedCut);
    body.applyImpulse(this.imp, true);
    const r = body.rotation(this.rq);
    this.q.set(r.x, r.y, r.z, r.w);
    this.v1.set(0, 1, 0).applyQuaternion(this.q).multiplyScalar((Math.random() * 2 - 1) * C.twitch * this.inertia.y);
    body.applyTorqueImpulse(this.v1, true);
  }

  // ─────────────────────────────── explode / reset / flip ───────────────────────────────
  explode(): void {
    const body = this.chassis;
    const visual = this.visual;
    if (!this.active || !body || !visual || this.state.exploded) return;
    if (this.junk?.explode()) return; // T6-N15: the exploded view runs first (it calls explode() again at its end)
    if (this.flipAnim) this.endFlip();
    if (this.frozen) this.unfreeze();
    const X = CONFIG.vehicle.explosion;
    const s = this.state;
    this.wreckage.onExplode();
    s.exploded = true;
    this.turbo.cut();
    this.engineStall.clear();
    this.stunts.reset();
    this.setPrompt(false);
    this.stuckT = 0;
    const com = body.worldCom(this.rv);
    const center = new THREE.Vector3(com.x, com.y, com.z);

    // Push what's around (props, parked cars, earlier debris) before our own debris exists.
    this.ctx.physics.applyRadialImpulse(center, X.radius, X.radialStrength, G.PROP | G.PARKED | G.DEBRIS, X.radialUpBias);

    // Detach panels and wheels → debris flying outward
    const lv = body.linvel(this.rv);
    const carVel = new THREE.Vector3(lv.x, lv.y, lv.z);
    visual.root.updateMatrixWorld(true);
    const rnd = () => Math.random() * 2 - 1;
    const outward = (p: THREE.Vector3, out: THREE.Vector3) => {
      out.copy(p).sub(center);
      out.y = 0;
      if (out.lengthSq() < 1e-4) out.set(rnd(), 0, rnd());
      out.normalize();
      return out
        .multiplyScalar(X.debrisSpeed * (0.6 + Math.random() * 0.6))
        .add(carVel)
        .add(new THREE.Vector3(0, X.debrisUp * (0.6 + Math.random() * 0.6), 0));
    };
    for (const name of Object.keys(visual.parts)) {
      if (!DETACH_ON_EXPLODE.test(name)) continue;
      const part = visual.parts[name];
      if (!part?.parent) continue;
      if (this.splitK !== 1 && part.position.z < this.splitZ) continue; // V05: it left with the rear half
      const wp = part.getWorldPosition(new THREE.Vector3());
      this.detachAsDebris(name, outward(wp, new THREE.Vector3()), new THREE.Vector3(rnd(), rnd(), rnd()).multiplyScalar(X.debrisSpin));
    }
    for (let i = 0; i < visual.wheels.length; i++) {
      const wv = visual.wheels[i];
      if (!wv || !wv.pivot.visible) continue;
      if (this.junk) {
        // T6-N15: Junkworks throws its own wheel parts (real meshes, rolling bodies)
        wv.pivot.visible = false;
        this.junk.wheelOff(i, outward(wv.pivot.getWorldPosition(new THREE.Vector3()), new THREE.Vector3()));
        continue;
      }
      wv.spin.updateWorldMatrix(true, false);
      const clone = wv.spin.clone(true);
      wv.spin.matrixWorld.decompose(clone.position, clone.quaternion, clone.scale);
      this.ctx.engine.scene.add(clone);
      wv.pivot.visible = false;
      this.debris.spawn(clone, 'clone', 'plastic', outward(clone.position, new THREE.Vector3()), new THREE.Vector3(rnd(), rnd(), rnd()).multiplyScalar(X.debrisSpin), 18);
      this.ctx.events.emit('partDetached', { part: 'wheel' + (WHEEL_NAMES[i] ?? `W${i}`), position: clone.position });
    }

    // Throw the chassis up, tumbling. The controller is no longer updated: it's just a rigid body now.
    const m = this.params.mass;
    body.applyImpulse({ x: rnd() * X.sideSpeed * m, y: X.upSpeed * m, z: rnd() * X.sideSpeed * m }, true);
    const av = body.angvel(this.rv);
    body.setAngvel({ x: av.x + rnd() * X.spin, y: av.y + rnd() * X.spin * 0.6, z: av.z + rnd() * X.spin }, true);
    for (let i = 0; i < this.nW; i++) {
      this.controller?.setWheelEngineForce(i, 0);
      this.controller?.setWheelBrake(i, 0);
      this.contact[i] = false;
      s.wheels[i].contact = false;
      s.wheels[i].slip = 0;
    }
    this.drivePedal = this.brakePedal = 0;
    this.charT = 0;
    this.fire?.stop();
    this.fire = this.ctx.fx.attachFire(visual.root, new THREE.Vector3(0, visual.dims.colliderOffset.y + visual.dims.halfExtents.y * 0.6, visual.dims.halfExtents.z * 0.35), 1);
    this.lightsDirty = true;
    this.selfBlast = true; // V05: D01 bridges this event: our own handle must not take it again
    try {
      this.ctx.events.emit('explosion', { position: center, radius: X.radius, force: X.force });
    } finally {
      this.selfBlast = false;
    }
    this.ctx.events.emit('vibrate', { pattern: [120, 50, 220] });
  }

  // T4 hook (F13): sinkholes: the car stops touching G.WORLD (chassis + wheel rays) and drops below the street
  private groundlessOn = false;
  groundless(on: boolean): void {
    if (this.groundlessOn === on) return;
    this.groundlessOn = on;
    this.wheelGroups = groups(G.ALL, on ? G.PARKED : G.WORLD | G.PARKED);
    const b = this.chassis;
    if (!b) return;
    for (let i = 0, n = b.numColliders(); i < n; i++) {
      const c = b.collider(i);
      const g = c ? c.collisionGroups() : 0;
      if (c && (g >>> 16) & G.PLAYER) c.setCollisionGroups(on ? g & ~G.WORLD : g | G.WORLD);
    }
  }

  reset(pose?: Pose): void {
    const body = this.chassis;
    if (!this.active || !body || !this.build || !this.visual) return;
    this.groundless(false); // T4 hook (F13)
    if (this.flipAnim) this.endFlip();
    const p = pose ?? this.ctx.world.findRespawn(this.state.position, this.currentYaw());
    if (!pose && this.build.body === 'cube' && this.build.uncube) {
      // T6-N01: R (a reset without a pose; teleports keep the cube) un-cubes the car: the build it was made from
      this.spawn(this.build.uncube, p);
      return;
    }
    this.restoreCar();
    this.placeAt(p);
  }

  /** Remove debris & fire, repair the visual, restore wheels/parts, reset damage and driving state. */
  private restoreCar(): void {
    const visual = this.visual!;
    this.unsplit();
    const parts = this.debris.clear();
    this.dropSplitHalf();
    this.fire?.stop();
    this.fire = null;
    visual.repair();
    visual.setCharred(0);
    for (const wv of visual.wheels) if (wv) wv.pivot.visible = true;
    // Parts we moved (hung) or detached: restore their local transform if the visual took them back.
    for (const [obj, pr] of this.pristine) {
      if (obj.parent && obj.parent !== this.ctx.engine.scene) {
        obj.position.copy(pr.p);
        obj.quaternion.copy(pr.q);
        obj.scale.copy(pr.s);
      }
    }
    this.pristine.clear();
    // Detached parts repair() did not take back are orphans: free what the car no longer uses.
    const orphans = parts.filter((o) => !o.parent);
    if (orphans.length) {
      const used = collectResources(visual.root);
      for (const o of orphans) disposeUnused(o, used);
    }
    this.damage.reset();
    this.dentLog.repaired();
    this.wheelClone.fill(null);
    this.tyres.reset();
    this.panels.reset();
    this.wreckage.reset();
    this.clearWreckState();
    this.stunts.reset();
    this.turbo.cut();
    this.engineStall.clear();
    this.state.exploded = false;
    this.charT = 1;
    this.resetRequested = false;
    this.lightsDirty = true;
    this.junk?.repair(); // T6-N15: bolts back on, colliders back, mass back
  }

  /** Teleport upright and still onto `pose` (ground position), reset the driving state, freeze until terrain is ready. */
  private placeAt(pose: Pose): void {
    const body = this.chassis;
    if (!body) return;
    const P = this.params;
    const C = CONFIG.vehicle.chassis;
    const qy = new THREE.Quaternion().setFromAxisAngle(UP, pose.yaw);
    const y = pose.position.y + P.rideOffset + C.spawnLift;
    body.setTranslation({ x: pose.position.x, y, z: pose.position.z }, true);
    body.setRotation({ x: qy.x, y: qy.y, z: qy.z, w: qy.w }, true);
    body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    body.resetForces(true);
    body.resetTorques(true);
    this.interp.reset(body);
    if (this.object) this.interp.apply(this.object, 1);
    this.accInit = false;
    const s = this.state;
    s.position.set(pose.position.x, y, pose.position.z);
    s.quaternion.copy(qy);
    s.forward.set(Math.sin(pose.yaw), 0, Math.cos(pose.yaw));
    s.velocity.set(0, 0, 0);
    s.speed = s.speedKmh = 0;
    s.exploded = false;
    s.airborne = false;
    s.upsideDown = false;
    this.preVelocity.set(0, 0, 0);
    this.drivetrain.reset(P);
    s.gear = 1;
    s.rpm = P.idleRpm;
    s.rpmNorm = 0;
    s.boost = 0;
    this.throttleS = this.brakeS = this.steerS = this.steerAngle = 0;
    this.reverse = false;
    this.dirTimer = 0;
    this.rearSide = 1;
    this.esc = 1;
    this.airTime = 0;
    this.stuckT = 0;
    this.aquaT = 0;
    this.latAcc = 0;
    this.landingN.copy(UP);
    this.stunts.reset();
    this.setPrompt(false);
    const g = Math.abs(CONFIG.physics.gravity);
    const eq = P.restLength - Math.min(P.travel * 0.9, g / (this.nW * Math.max(1, P.stiffness)));
    for (let i = 0; i < this.nW; i++) {
      this.suspPrev[i] = this.suspCurr[i] = eq;
      this.contact[i] = false;
      this.suspForce[i] = 0;
      this.spinVel[i] = 0;
      s.wheels[i].slip = 0;
      s.wheels[i].contact = false;
    }
    this.frozen = null;
    this.freezeHere(false);
    this.stepFrozen(0, (this.ctx.game.mode ?? 'car') === 'car'); // unfreezes at once when terrain is already there
  }

  // ─────────────────────────────── terrain-ready freeze ───────────────────────────────
  private freezeHere(park: boolean): void {
    const body = this.chassis;
    if (!body || this.frozen) return;
    const t = body.translation();
    this.frozen = { t: 0, x: t.x, y: t.y, z: t.z, park };
    body.setLinvel({ x: 0, y: 0, z: 0 }, false);
    body.setAngvel({ x: 0, y: 0, z: 0 }, false);
    body.setEnabled(false);
  }

  private terrainReady(x: number, z: number): boolean {
    try {
      return this.ctx.terrain?.isReady ? this.ctx.terrain.isReady(x, z, CONFIG.vehicle.freeze.radius) : true;
    } catch {
      return true;
    }
  }

  private stepFrozen(dt: number, carMode: boolean): void {
    const f = this.frozen;
    if (!f) return;
    f.t += dt;
    if (f.park && !carMode) return; // the player is flying: stay parked
    if (this.terrainReady(f.x, f.z) || f.t >= CONFIG.vehicle.freeze.maxTime) this.unfreeze();
  }

  /** Re-enable the chassis, snapped onto the (now loaded) ground under it. */
  private unfreeze(): void {
    const body = this.chassis;
    const f = this.frozen;
    this.frozen = null;
    if (!body || !f) return;
    const P = this.params;
    const lift = P.rideOffset + CONFIG.vehicle.chassis.spawnLift;
    const flt = groups(G.ALL, G.WORLD);
    const cast = (fromY: number, len: number) => {
      this.ray.origin.x = f.x;
      this.ray.origin.y = fromY;
      this.ray.origin.z = f.z;
      this.ray.dir.x = 0;
      this.ray.dir.y = -1;
      this.ray.dir.z = 0;
      const hit = this.ctx.physics.world.castRay(this.ray, len, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, flt, undefined, body);
      return hit ? fromY - hit.timeOfImpact : null;
    };
    // ground near the expected height first (no snapping onto a bridge above), else the first surface from high above
    const base = f.y - lift;
    const g = cast(base + 2.5, 10) ?? cast(base + 600, 1500);
    const y = (g ?? base) + lift;
    body.setEnabled(true);
    this.accInit = false;
    body.setTranslation({ x: f.x, y: f.park ? Math.max(y, f.y) : y, z: f.z }, true);
    body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.interp.reset(body);
    if (this.object) this.interp.apply(this.object, 1);
    this.state.position.set(f.x, y, f.z);
  }

  flip(): void {
    const body = this.chassis;
    if (!this.active || !body || this.state.exploded || this.flipAnim || this.frozen) return;
    const R = CONFIG.vehicle.recovery;
    const t = body.translation();
    const r = body.rotation();
    if (this.upOv) {
      this.flipRadial(body, R);
      return;
    }
    const yaw = this.currentYaw();
    // ground under the car (ignoring the car itself)
    let groundY = t.y - 1;
    try {
      groundY = this.ctx.world.groundHeightAt(t.x, t.z);
    } catch {
      /* world not ready */
    }
    this.ray.origin.x = t.x;
    this.ray.origin.y = t.y + 1.5;
    this.ray.origin.z = t.z;
    this.ray.dir.x = 0;
    this.ray.dir.y = -1;
    this.ray.dir.z = 0;
    const hit = this.ctx.physics.world.castRay(this.ray, 12, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.WORLD), undefined, body);
    if (hit) groundY = t.y + 1.5 - hit.timeOfImpact;
    this.flipAnim = {
      t: 0,
      fromP: new THREE.Vector3(t.x, t.y, t.z),
      fromQ: new THREE.Quaternion(r.x, r.y, r.z, r.w),
      toP: new THREE.Vector3(t.x, Math.max(groundY + R.flipLift + this.params.rideOffset, t.y + 0.3), t.z),
      toQ: new THREE.Quaternion().setFromAxisAngle(UP, yaw),
      up: UP,
    };
    body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    this.stuckT = 0;
    this.setPrompt(false);
  }

  /** T6 (ASK-T2-mxrcnana): Flip car on a pocket planet: land wheels-down on the radial up, keep the heading. */
  private flipRadial(body: RAPIER.RigidBody, R: typeof CONFIG.vehicle.recovery): void {
    const U = this.upOv!;
    const t = body.translation();
    const r = body.rotation();
    const fromQ = new THREE.Quaternion(r.x, r.y, r.z, r.w);
    // ground along -U (ray from 1.5 m "above" the car toward the planet's centre)
    this.ray.origin.x = t.x + U.x * 1.5;
    this.ray.origin.y = t.y + U.y * 1.5;
    this.ray.origin.z = t.z + U.z * 1.5;
    this.ray.dir.x = -U.x;
    this.ray.dir.y = -U.y;
    this.ray.dir.z = -U.z;
    const hit = this.ctx.physics.world.castRay(this.ray, 12, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.WORLD), undefined, body);
    // height of the car above the ground along U (unknown ground: lift it 0.3 m)
    const lift = hit ? Math.max(R.flipLift + this.params.rideOffset - (1.5 - hit.timeOfImpact), 0.3) : 0.3;
    const toP = new THREE.Vector3(t.x + U.x * lift, t.y + U.y * lift, t.z + U.z * lift);
    // heading: the car's forward (or its up when it stands on its nose) projected on the tangent plane
    const f = this.v1.set(0, 0, 1).applyQuaternion(fromQ);
    f.addScaledVector(U, -f.dot(U));
    if (f.lengthSq() < 0.04) {
      f.set(0, 1, 0).applyQuaternion(fromQ);
      f.addScaledVector(U, -f.dot(U));
      if (f.lengthSq() < 0.04) f.set(1, 0, 0).addScaledVector(U, -U.x);
    }
    f.normalize();
    const side = this.v2.crossVectors(U, f).normalize(); // = car +X (left)
    const toQ = new THREE.Quaternion().setFromRotationMatrix(this.m4.makeBasis(side, U, f));
    this.flipAnim = { t: 0, fromP: new THREE.Vector3(t.x, t.y, t.z), fromQ, toP, toQ, up: U.clone() };
    body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    this.stuckT = 0;
    this.setPrompt(false);
  }

  private stepFlip(dt: number): void {
    const a = this.flipAnim!;
    const body = this.chassis!;
    a.t = Math.min(1, a.t + dt / Math.max(0.05, CONFIG.vehicle.recovery.flipDuration));
    const e = a.t * a.t * (3 - 2 * a.t);
    const lift = Math.sin(Math.PI * a.t) * 0.4;
    const p = this.v1.lerpVectors(a.fromP, a.toP, e);
    p.addScaledVector(a.up, lift);
    const q = this.q.slerpQuaternions(a.fromQ, a.toQ, e);
    body.setNextKinematicTranslation(p);
    body.setNextKinematicRotation(q);
    if (a.t >= 1) this.endFlip();
  }

  private endFlip(): void {
    const body = this.chassis;
    this.flipAnim = null;
    if (!body) return;
    body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.accInit = false;
    this.applyMassProps(true);
    this.rearSide = 1;
    this.esc = 1;
  }
}

/** Geometries and materials used under `root`. */
function collectResources(root: THREE.Object3D): Set<unknown> {
  const used = new Set<unknown>();
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (mesh.geometry) used.add(mesh.geometry);
    const mat = (mesh as { material?: THREE.Material | THREE.Material[] }).material;
    if (mat) for (const mm of Array.isArray(mat) ? mat : [mat]) used.add(mm);
  });
  return used;
}

/** Dispose geometries/materials (and their textures) of `root` that aren't in `keep` (shared with the car). */
function disposeUnused(root: THREE.Object3D, keep: Set<unknown> | null): void {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (mesh.geometry && !keep?.has(mesh.geometry)) mesh.geometry.dispose();
    const mat = (mesh as { material?: THREE.Material | THREE.Material[] }).material;
    if (!mat) return;
    for (const mm of Array.isArray(mat) ? mat : [mat]) {
      if (keep?.has(mm)) continue;
      for (const v of Object.values(mm)) if (v instanceof THREE.Texture) v.dispose();
      mm.dispose();
    }
  });
}
