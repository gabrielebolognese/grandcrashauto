import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../config';
import { G as GRP, RAPIER, groups } from '../core/Physics';
import { blastSpeed } from '../features/ragdolls/config';
import type { RagdollReturn, RagdollSource } from '../features/ragdolls/types';
import { approach, clamp, dampAngle, smoothstep, len3, len2 } from '../core/math';
import { GLOBAL_UNIFORMS } from '../core/uniforms';
import type { ControlState } from '../core/Input';
import type { AvatarHandle, GameContext, IWalker } from '../game/contracts';
import { playerStockLook, type Appearance } from '../npc/appearance';
import { Rng } from '../core/rng';
import type { PlaneCabin, PlaneTypeId, PlaneVisual, TrackedPlane } from '../plane/types';
import { FpHand } from './FpHand';
import { AutoWalk } from './AutoWalk';
import { gravityDir, toppleAmount } from '../fx/gravityDir';
import { CabinPeople } from './Cabin';
import { deckHeightAt } from '../terrain/decks'; // T3 hook (B14-b): walkable structure decks
import { VOID_HOOK } from '../features/god-void/hook'; // T2 hook (T2-N16-b): no ground inside a void
import type { IRewindable } from '../replay/rewind/types';
import type { GestureName } from '../npc/gestures';
import type { PoseFn } from '../npc/poser';

/** FR-0002: what a gesture faces: a fixed ABSOLUTE point (y = height, NaN = level / the gesture's default), or something live. */
export type GestureAim = { kind: 'point'; x: number; y: number; z: number } | { kind: 'camera' } | { kind: 'car' } | { kind: 'look' };

/** FR-0004: someone else moves and poses him (climbing into a jet): on the ground modes only, until step() says no. */
export interface WalkerPuppet {
  /** Every frame: the feet (LOCAL, current position in) → where they are now. False = let go of him. */
  step(dt: number, feet: THREE.Vector3): boolean;
  /** Body yaw (world). */
  yaw: number;
  /** The baked clip under the pose / alone, its rate. */
  clip: string;
  rate: number;
  /** The scripted body, null = the clip. */
  pose: PoseFn | null;
}

declare module '../game/contracts' {
  interface IWalker {
    /** FR-0004: hand him to a script / take him back (null). It ends by itself when he is hit, placed or leaves (compare `puppet`). */
    setPuppet?(p: WalkerPuppet | null): void;
    readonly puppet?: WalkerPuppet | null;
    /** FR-0002: why he can't gesture right now (null = he can). */
    readonly gestureBlock?: string | null;
    /** FR-0002: play a gesture once (stretched to `seconds`); standing he turns to the aim, walking only the arm / head do. Seconds, 0 = refused. */
    gesture?(name: GestureName, seconds?: number, aim?: GestureAim | null): number;
    stopGesture?(): void;
    readonly gesturing?: GestureName | null;
    /** FR-0003: he walks somewhere by himself (start / stop / progress), world ground only. */
    readonly auto?: AutoWalk;
    /** FR-0003: why he can't walk off by himself right now (null = he can). */
    readonly walkBlock?: string | null;
  }
  interface AvatarHandle {
    gesture?(name: GestureName, seconds?: number): number;
    stopGesture?(now?: boolean): void;
    aimGesture?(yawDeg: number, pitchDeg: number): void;
    readonly gesturing?: boolean;
    setPose?(fn: PoseFn | null, now?: boolean): void;
  }
}

declare module '../game/contracts' {
  interface IWalker {
    /** ASK-T2 (T2-N05 rewind): the on-foot player's exact state (the core 'foot' playable hands it to the rewind). */
    readonly rewindable?: IRewindable;
  }
  interface AvatarHandle {
    /** ASK-T2 rewind scrub: the current clip shows time t (crossfade dropped). */
    scrubClip?(t: number): void;
  }
}

/** Rewind sample layout (floats): abs pos 0-2, vel 3-5, yaw, pitch, bodyYaw, mode (1 ground / 2 fall), landStage,
 *  landT, onGround, ragdolled, fallTop, inWater, clip time. */
const RW_FLOATS = 17;
const LAND_CLIPS = ['', 'fallBack', 'lieBack', 'getUpBack'];

type Mode = 'off' | 'cabin' | 'fall' | 'ground';
const G = 9.81;
// T2 hook (G09): the walker falls with CONFIG.planes.gravity (9.81 × the gravity slider) × the gravity zone it is in
const gNow = (): number => CONFIG.planes.gravity || G;
const gWalk = (ctx: GameContext, p: THREE.Vector3): number => gNow() * (ctx.physicsSliders?.zoneCount ? ctx.physicsSliders.gravityAt(p.x, p.y, p.z) : 1);
const R = 0.22; // body radius
const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _sc = new THREE.Vector3();
const _hp = { x: 0, y: 0, z: 0 };
const _hr = { x: 0, y: 0, z: 0, w: 1 };
/** C03: what can run the player over (cars, trucks, planes, flying props). */
const HIT_GROUPS = groups(GRP.DEBRIS, GRP.PLAYER | GRP.PARKED | GRP.PLANE | GRP.PROP);
const _pl = new THREE.Vector3();
/** C07: what you can stand / land on besides the ground: roofs, structures, props, parked cars. */
const ROOF_GROUPS = groups(GRP.DEBRIS, GRP.WORLD | GRP.PARKED | GRP.PROP);

/** H06: Kestrel in the cabin: faster, higher jumps, the shoulder dash (double-tap run). */
const HERO_SPEED = 1.3;
const HERO_JUMP = 5;
const DASH_SPEED = 12;
const DASH_TIME = 0.5;
const DASH_TAP = 0.32;

/** `start()` options (H06: the hero boards through a window and tumbles in). */
export interface WalkerStartOpts {
  /** Walk as Kestrel (H06): hero speed / jump / dash, his arm and look; E / Q belong to H06 then. */
  hero?: boolean;
  /** Kestrel's look for the third-person body (kept for later hero starts). */
  look?: Appearance;
  /** Root-space start point (feet) instead of the cockpit door; vel (root space, relative to the cabin) = thrown in. */
  at?: THREE.Vector3;
  vel?: THREE.Vector3;
  /** Look yaw relative to the plane (0 = toward the nose). */
  yaw?: number;
  /** No toast (the caller says it). */
  quiet?: boolean;
}

/** H06 hooks while the hero walks a cabin. */
export interface WalkerHeroHooks {
  /** Q / pad D-pad ← / the WINDOW button in hero mode (H06: burst up through the roof). True = handled. */
  window?(): boolean;
}

/** H06: where the character is in the cabin (a snapshot; vectors owned by the caller). */
export interface CabinPose {
  /** Cabin section index and its part name. */
  sec: number;
  part: string;
  /** Root-space feet position / velocity (relative to the cabin). */
  readonly p: THREE.Vector3;
  readonly v: THREE.Vector3;
  /** Look yaw (0 = toward the nose) / pitch (rad), root space. */
  yaw: number;
  pitch: number;
  seat: number;
  floating: boolean;
  /** World (LOCAL) feet position, the world velocity of the cabin point, the section's world rotation. */
  readonly world: THREE.Vector3;
  readonly frameVel: THREE.Vector3;
  readonly partQ: THREE.Quaternion;
  /** The connected run of sections around him and whether its ends are torn open. */
  front: number;
  back: number;
  zMin: number;
  zMax: number;
  openFront: boolean;
  openRear: boolean;
}

/**
 * C07 · the skydive feature (src/features/skydive) drives falling: the freefall upgrade, the wingsuit, the canopy, the
 * door jump, F = a plane again. Every member optional; null hook = the plain walker fall.
 */
export interface WalkerFallHook {
  /** The walker went into the air: 'thrown' (out of a broken cabin), 'world' (become / teleport / launched / off a roof). */
  started?(kind: 'thrown' | 'world'): void;
  /** fall mode, every frame: true = you integrated worldPosition / worldVelocity yourself (else the plain freefall). */
  fall?(dt: number, inp: ControlState): boolean;
  /** Touch-down at `impact` m/s (downward) on the surface at y: true = on the feet (no fall flat / ragdoll). */
  land?(impact: number, water: boolean, y: number): boolean;
  /** The falling body: write the avatar matrix / clip yourself (true) instead of the tumble. */
  pose?(a: AvatarHandle, dt: number): boolean;
  /** The falling camera: place it and return its fov (0 = the walker's own camera). */
  camera?(cam: THREE.PerspectiveCamera, dt: number, firstPerson: boolean): number;
  /** F while falling: true = handled. */
  interact?(): boolean;
  /** F at the open door of a flying cabin: out into the sky at world (LOCAL) pos / vel. True = handled. */
  doorJump?(pos: THREE.Vector3, vel: THREE.Vector3, yaw: number, aboard: number): boolean;
}

declare module '../game/contracts' {
  interface IWalker {
    /** C07: the skydive feature's hook (null = plain falls). */
    fallHook?: WalkerFallHook | null;
    /** C07: look yaw (world modes: absolute) / pitch (rad), writable (wingsuit camera follow). */
    lookYaw?: number;
    lookPitch?: number;
    /** C07: world (LOCAL) feet position while outside (fall / ground). */
    readonly worldPosition?: THREE.Vector3;
    /** C07: throw the player as a C03 ragdoll (LOCAL m/s); false when ragdolls are off / busy. */
    throwRagdoll?(vx: number, vy: number, vz: number, source: RagdollSource): boolean;
    readonly ragdolled?: boolean;
    /** C07: the walkable surface height at (x, z) (ground, deck or water − chest), no state change. */
    surfaceY?(x: number, z: number): number;
    /** C07: standing at the open door of a flying cabin (F jumps). */
    readonly canDoorJump?: boolean;
    doorJump?(force?: boolean): boolean;
    shake?(k: number, t: number): void;
    /** ASK-T2 · Gulliver: your size on foot (the size ray's ME). */
    readonly sizeScale?: number;
    setScale?(s: number): void;
    /** Gulliver: the last giant landing speed not yet consumed (the stomp feature zeroes it). */
    giantLanded?: number;
    /** T8-N07: something you can stand on that moves (the Human Tide's pile): null = plain ground. */
    carrier?: WalkerCarrier | null;
    /**
     * ASK-T2-mxrcnaro (T2-N14 pocket planets): the radial "up" where the walker stands (unit-ish, LOCAL direction),
     * null = world up. While set: walk along the sphere, jump along up, gravity = -up; the body, the camera and the
     * ragdoll launch follow the frame. Call it every frame (cheap: a copy); look yaw then is relative to the frame.
     * g = the local pull there (m/s², optional: Twin's moon makes you bound like an astronaut).
     */
    setUp?(up: THREE.Vector3 | null, g?: number): void;
  }
}

/** T8-N07: a moving surface under the walker. Fill out (y = surface height, vx / vz = its flow m/s); false = none here. */
export type WalkerCarrier = (x: number, z: number, y: number, out: { y: number; vx: number; vz: number }) => boolean;
const _carry = { y: 0, vx: 0, vz: 0 };

declare module '../game/contracts' {
  interface AvatarHandle {
    /** H06: wear another look (Kestrel in a cabin), null = the player's own (src/npc/Avatar.ts). */
    setLook?(app: Appearance | null): void;
    /** C02: the player's own look becomes `app` (the customizer). */
    setOwnLook?(app: Appearance): void;
    /** C02: cape lift 0..1 (no-op without a cape). */
    setCape?(k: number): void;
  }
}

/**
 * THE PLAYER ON FOOT (user request): get up from the pilot seat and walk the cabin of a flying airliner / jumbo / jet
 * (autopilot holds the plane), look out of the windows, sit down, then blow it up from inside. Invincible.
 *
 *  - cabin: the character lives in ROOT space of the plane at rest (cabin floor, seats, aisles from PlaneVisual.cabin)
 *    and is carried by the part object of the fuselage section it stands in, so after a split it rides that piece.
 *    It feels the piece's apparent gravity (gravity − the piece's acceleration): banking, diving, tumbling pieces
 *    throw you around; after a split you "fall faster than the plane" (only part of the piece's acceleration is
 *    felt) and the open end sucks you out — unless you grab a seat (hold E / GRAB).
 *  - fall: thrown out → free fall (skydive steering), invincible landing (fall flat, lie, get up).
 *  - ground: walk / run / jump on the ground or wade in water; fly again from here or go back to the car.
 *  First / third person in every mode (C / VIEW). The walker drives the camera itself (after the camera rig).
 */
export class Walker implements IWalker {
  readonly name = 'walker';
  mode: Mode = 'off';
  firstPerson = true;
  /** Public for the crash replay (records / poses the character). */
  avatar: AvatarHandle | null = null;
  private yaw = Math.PI; // cabin: relative to the plane (0 = toward the nose); world modes: absolute
  private pitch = 0;
  // cabin
  private visual: PlaneVisual | null = null;
  private cabin: PlaneCabin | null = null;
  private tracked: TrackedPlane | null = null;
  private type: PlaneTypeId | null = null;
  private p = new THREE.Vector3(); // root space
  private v = new THREE.Vector3(); // root space, relative to the cabin
  private sec = 0;
  private seat = -1;
  private windowSeat = false;
  private grabHeld = false;
  private jumpHeld = false;
  private floating = false;
  private stumbling = false;
  private bodyYaw = Math.PI;
  private chain = { front: 0, back: 0, zMax: 0, zMin: 0, openFront: false, openRear: false };
  private M0 = new THREE.Matrix4();
  private M1 = new THREE.Matrix4();
  private M2 = new THREE.Matrix4();
  private hist = 0;
  private histKey = '';
  private dt1 = 0;
  private gApp = new THREE.Vector3(0, -G, 0); // apparent gravity, section-local
  private frameVel = new THREE.Vector3(); // world velocity of the cabin point you stand on
  private partQ = new THREE.Quaternion();
  // world modes
  private wp = new THREE.Vector3();
  private wv = new THREE.Vector3();
  private onGround = false;
  private inWater = false;
  private landStage = 0;
  private landT = 0;
  private fallTop = 0;
  // camera
  private camSaved: { fov: number; near: number } | null = null;
  private shakeT = 0;
  private shakeK = 0;
  private focusV = new THREE.Vector3();
  // first person: head bob + the hand (user request)
  private hand: FpHand | null = null;
  /** Passengers + flight attendants (user request). */
  private people: CabinPeople;
  // H06: Kestrel walks the cabin
  private heroOn = false;
  private heroLookApp: Appearance | null = null;
  /** planeSpawned count: the flight the hero boarded (F in the air gets him up as the hero again). */
  private flightSerial = 0;
  private heroSerial = -1;
  heroHooks: WalkerHeroHooks | null = null;
  /** C07: the skydive feature drives falls (null = the plain walker fall). */
  fallHook: WalkerFallHook | null = null;
  /** T8-N07: the tide carries you (crowd-surf). */
  carrier: WalkerCarrier | null = null;
  /** T8-N07: carried this frame; the "on the hands" camera blend. */
  carried = false;
  private surfK = 0;
  private roofRay: RAPIER_T.Ray | null = null;
  /** H06: the phone's JUMP slot button (the walk layer's own JUMP is hidden in hero mode). */
  touchJump = false;
  /** H06: +1 at every start() (torn seats are re-applied by H06 after a restart). */
  startSerial = 0;
  private clock = 0;
  private runPrev = false;
  private lastRunT = -9;
  private dashT = 0;
  private readonly dashDir = new THREE.Vector3();
  private readonly pullAt = new THREE.Vector3();
  private pullT = 0;
  private pullK = 0;
  private strikeT = 0;
  /** Seats torn out of their rows (H06 bowling): no collision there any more. */
  private seatGone: Uint8Array | null = null;
  private bob = 0;
  private bobK = 0;
  private floatK = 0;
  // C03: the player as a ragdoll (run over, blown up, landing > 25 m/s); the ragdoll draws the body meanwhile
  private ragId = -1;
  private ragT = 0;
  /** ASK-T2 (world tilt): seconds before a hard tilt throws the player off their feet again (after getting up). */
  private tiltGrace = 0;
  private ragShift = 0;
  private ragBall: RAPIER_T.Ball | null = null;
  private ragHit = false;
  private ragHitV = new THREE.Vector3();
  /** Rapier getter targets (no object per call). */
  private readonly rbLv = { x: 0, y: 0, z: 0 };
  private readonly rbAv = { x: 0, y: 0, z: 0 };
  private readonly rbT = { x: 0, y: 0, z: 0 };
  private readonly rbHv = { x: 0, y: 0, z: 0 };
  // ASK-T2-mxrcnaro: radial up (pocket planets). upOn = walk the sphere; the frame (fxV, upV, fzV) is parallel
  // transported every frame, yaw / bodyYaw are relative to it, wv stays a LOCAL world vector.
  private upOn = false;
  private readonly upV = new THREE.Vector3(0, 1, 0);
  private readonly fzV = new THREE.Vector3(0, 0, 1);
  private readonly fxV = new THREE.Vector3(1, 0, 0);
  /** Planet mode: radial speed (+ = up) and the tangent velocity in frame coordinates (this frame). */
  private vUp = 0;
  private tvx = 0;
  private tvz = 0;
  private gRay: RAPIER_T.Ray | null = null;
  /** The sphere's local pull (m/s²), 0 = the walker's own gravity. */
  private upG = 0;
  private readonly onHitCollider = (c: RAPIER_T.Collider): boolean => {
    const rb = c.parent();
    if (!rb || !rb.isDynamic()) return true;
    const v = rb.linvel(this.rbHv);
    const rel = len3(v.x - this.wv.x, v.y - this.wv.y, v.z - this.wv.z);
    if (rel < 6.5) return true;
    this.ragHitV.set(v.x, v.y, v.z);
    this.ragHit = true;
    return false; // first fast thing is enough
  };

  /** FR-0003: `walk to …` (src/features/walkto): a heading + speed instead of the keys. */
  readonly auto: AutoWalk;
  get walkBlock(): string | null {
    if (this.mode === 'off') return 'only on foot (become foot first)';
    if (this.mode === 'cabin') return 'only outside: in the cabin use hold moveY';
    if (this.upOn) return 'not on a pocket planet: use hold moveY';
    if (this.pup) return 'he is climbing into something';
    if (this.ragId >= 0 || this.landStage > 0) return 'he is on the ground, wait until he is up';
    if (this.mode === 'fall') return 'he is in the air, wait until he has landed';
    return null;
  }

  // ── FR-0004: a script moves him (src/features/boarding) ──
  private pup: WalkerPuppet | null = null;
  private pupFp = false;
  get puppet(): WalkerPuppet | null {
    return this.pup;
  }
  setPuppet(p: WalkerPuppet | null): void {
    if (p === this.pup || (p && this.mode !== 'ground')) return;
    if (p && !this.pup) {
      this.auto.stop('moved');
      this.pupFp = this.firstPerson;
      this.firstPerson = false;
    } else if (!p) {
      // free cam / a tracking shot films him in third person: leave it to them
      if (this.pupFp && (this.mode === 'off' || (this.ctx.features.photomode?.mode ?? 'off') === 'off')) this.firstPerson = true;
      this.pupFp = false;
      this.avatar?.setPose?.(null, this.mode === 'off' || this.ragId >= 0);
    }
    this.pup = p;
  }

  constructor(private ctx: GameContext) {
    this.people = new CabinPeople(ctx);
    this.auto = new AutoWalk(ctx);
  }

  // ───────────────────────────── ASK-T2: rewind (T2-N05) ─────────────────────────────
  /** performance.now() of the last scrub pose (the walker's own physics / hits / landings pause while it is recent). */
  private rwAt = -1;
  private get scrubbing(): boolean {
    return this.rwAt > 0 && performance.now() - this.rwAt < 250;
  }
  readonly rewindable: IRewindable = {
    rewindFloats: RW_FLOATS,
    rewindWrite: (b, o) => {
      const off = this.ctx.origin.offset;
      const wp = this.wp, wv = this.wv;
      b[o] = wp.x + off.x; // ABSOLUTE: the rewind's ring only shifts its own blocks
      b[o + 1] = wp.y;
      b[o + 2] = wp.z + off.z;
      b[o + 3] = wv.x;
      b[o + 4] = wv.y;
      b[o + 5] = wv.z;
      b[o + 6] = this.yaw;
      b[o + 7] = this.pitch;
      b[o + 8] = this.bodyYaw;
      b[o + 9] = this.mode === 'ground' ? 1 : this.mode === 'fall' ? 2 : 0;
      b[o + 10] = this.landStage;
      b[o + 11] = this.landT;
      b[o + 12] = this.onGround ? 1 : 0;
      b[o + 13] = this.ragId >= 0 ? 1 : 0;
      b[o + 14] = this.fallTop;
      b[o + 15] = this.inWater ? 1 : 0;
      b[o + 16] = this.avatar?.clipTime ?? 0;
    },
    rewindRead: (b, o, final) => this.rewindRead(b, o, final),
  };

  private rewindRead(b: Float64Array, o: number, final: boolean): void {
    const m = b[o + 9];
    this.rwAt = final ? -1 : performance.now();
    if ((m !== 1 && m !== 2) || (this.mode !== 'ground' && this.mode !== 'fall')) return;
    const off = this.ctx.origin.offset;
    const x = b[o] - off.x, y = b[o + 1], z = b[o + 2] - off.z;
    if (!Number.isFinite(x + y + z)) return;
    const rag = b[o + 13] > 0;
    // ragdolled then and now: the rewind poses its bodies itself (the focus rides the pelvis)
    if (rag && this.ragId >= 0) return;
    this.endRagdoll();
    this.wp.set(x, y, z);
    this.wv.set(b[o + 3], b[o + 4], b[o + 5]);
    this.yaw = b[o + 6];
    this.pitch = b[o + 7];
    this.bodyYaw = b[o + 8];
    this.mode = m === 2 ? 'fall' : 'ground';
    this.onGround = b[o + 12] > 0;
    this.fallTop = b[o + 14];
    this.inWater = b[o + 15] > 0;
    // a ragdoll moment we can't rebuild: lying where it lay (it gets up after the release)
    this.landStage = rag ? 2 : b[o + 10] | 0;
    this.landT = rag ? 0 : b[o + 11];
    if (rag) this.wv.set(0, 0, 0);
    this.ragShift = 0;
    this.focusV.copy(this.wp);
    const a = this.avatar;
    if (a) {
      if (this.landStage > 0) a.play(LAND_CLIPS[this.landStage] ?? 'idle', 0);
      a.scrubClip?.(rag ? 0 : b[o + 16]);
    }
    if (final) {
      this.hist = 0;
      this.jumpHeld = true; // a held jump does not fire on the first live frame
      this.dashT = 0;
    }
  }

  init(): void {
    const { ctx } = this;
    try {
      this.avatar = ctx.npcs.createAvatar?.() ?? null;
      if (this.avatar) ctx.engine.scene.add(this.avatar.object);
    } catch {
      this.avatar = null;
    }
    // C02: the customizer changed the player's look (null = the stock coral-topped walker)
    ctx.events.on('characters.look', ({ kind }) => {
      if (kind !== 'player' || !this.avatar) return;
      const look = ctx.characters?.defaultLook?.('player') ?? playerStockLook(Rng.from(CONFIG.game.seed, 0x504c4159));
      this.avatar.setOwnLook?.(look);
    });
    this.hand = new FpHand();
    ctx.engine.scene.add(this.hand.root);
    this.people.init();
    ctx.events.on('planeSpawned', () => {
      this.flightSerial++;
      if (this.active) this.stop(false);
    });
    ctx.events.on('modeChanged', ({ mode }) => mode !== 'plane' && this.active && this.stop(false));
    ctx.events.on('originShift', ({ delta }) => {
      this.wp.sub(delta);
      this.focusV.sub(delta);
      this.hist = 0;
    });
    // C03: a blast near the player on foot throws them as a ragdoll (their own self-destruct keeps its skydive)
    ctx.events.on('explosion', ({ position, radius }) => this.onBlast(position, radius));
    ctx.events.on('planeExplosion', ({ position, radius, replay }) => {
      if (!this.active || replay) return;
      const d = position.distanceTo(this.ctx.engine.camera.position);
      const k = clamp(1.4 - d / (radius * 4 + 60), 0, 1.2);
      if (k > 0.05) {
        this.shakeT = Math.max(this.shakeT, 0.5 + k);
        this.shakeK = Math.max(this.shakeK, k);
        this.ctx.events.emit('vibrate', { pattern: [60, 40, 90] });
      }
    });
  }

  // ───────────────────────────── state / contract ─────────────────────────────
  get active(): boolean {
    return this.mode !== 'off';
  }
  get focus(): THREE.Vector3 | null {
    return this.active ? this.focusV : null;
  }
  get seated(): boolean {
    return this.seat >= 0;
  }
  /** H06: Kestrel walks the cabin (hero mode). */
  get hero(): boolean {
    return this.heroOn && this.mode !== 'off';
  }
  /** H06: the hero boarded the flight flown now (F in the air gets him up as the hero, not the passenger). */
  get heroFlight(): boolean {
    return this.heroSerial >= 0 && this.heroSerial === this.flightSerial;
  }
  /** H06: seconds of shoulder dash left (0 = none). */
  get dashing(): number {
    return this.dashT;
  }
  get canTakeControls(): boolean {
    const planes = this.ctx.planes;
    return this.mode === 'cabin' && !!this.cabin && !!this.tracked?.body && !planes.crashed && this.chain.front === 0 && this.p.z > this.cabin.frontZ - 2.8;
  }
  get canStepOut(): boolean {
    if (this.mode !== 'cabin') return false;
    const st = this.ctx.planes.state;
    if (this.tracked?.body) return !!st?.onGround && (st.groundSpeedKmh ?? 99) < 6;
    const w = this.toWorld(this.p, _v3);
    return this.frameVel.length() < 2.5 && w.y - this.surfaceAt(w.x, w.z) < 9;
  }

  canStart(): boolean {
    const { ctx } = this;
    const planes = ctx.planes;
    return ctx.game.state === 'driving' && ctx.game.mode === 'plane' && planes.active && !planes.crashed && !planes.inCockpitSequence &&
      !!planes.visual?.cabin && !!planes.currentTracked?.body && !this.active;
  }

  start(opts?: WalkerStartOpts): boolean {
    const { ctx } = this;
    const planes = ctx.planes;
    if (!this.canStart()) {
      if (planes.active && planes.visual && !planes.visual.cabin) ctx.events.emit('toast', { text: 'This little plane has no cabin to walk in', ms: 1800 });
      return false;
    }
    const visual = planes.visual!;
    const cab = visual.cabin!;
    this.visual = visual;
    this.cabin = cab;
    this.tracked = planes.currentTracked ?? null;
    this.type = planes.currentType ?? null;
    // H06: the hero (asked, or he flew this flight: F in the air gets him up again as Kestrel)
    if (opts?.look) this.heroLookApp = opts.look;
    const hero = opts?.hero ?? this.heroFlight;
    this.setHero(hero);
    if (hero) this.heroSerial = this.flightSerial;
    this.seatGone = cab.seats.length ? new Uint8Array(cab.seats.length) : null;
    this.startSerial++;
    const aisle = cab.aisles.reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a), cab.aisles[0] ?? 0);
    if (opts?.at) this.p.copy(opts.at);
    else this.p.set(aisle, cab.floorY, cab.frontZ - 1.1);
    this.p.z = clamp(this.p.z, cab.rearZ + R + 0.1, cab.frontZ - R - 0.1);
    this.p.y = Math.max(this.p.y, cab.floorY);
    if (opts?.vel) this.v.copy(opts.vel);
    else this.v.set(0, 0, 0);
    this.yaw = opts?.yaw ?? Math.PI;
    this.pitch = -0.04;
    this.bodyYaw = this.yaw;
    this.seat = -1;
    this.windowSeat = false;
    this.floating = !!opts?.vel;
    this.hist = 0;
    this.gApp.set(0, -G, 0);
    this.dashT = this.pullT = this.strikeT = 0;
    this.runPrev = false;
    this.sec = this.secAt(this.p.z);
    this.mode = 'cabin';
    visual.setInteriorVisible?.(true);
    planes.walking = true;
    this.avatar?.play(opts?.vel ? 'tumble' : 'idle', 0);
    if (!opts?.quiet) ctx.events.emit('toast', { text: hero ? '⚡ Kestrel walks the cabin: F at the cockpit takes the controls' : '🚶 Walking the cabin — autopilot on', ms: 1800 });
    return true;
  }

  /** H06: the hero's arm, look and powers on / off. */
  private setHero(on: boolean): void {
    this.heroOn = on;
    this.hand?.setHero(on);
    this.avatar?.setLook?.(on ? this.heroLookApp : null);
  }

  /** H06: forget that the hero flies this flight (he left it). */
  forgetHero(): void {
    this.heroSerial = -1;
  }

  /** H06: the shoulder dash (double-tap run, the phone's DASH): 0.5 s at 12 m/s along the look. */
  heroDash(): boolean {
    if (this.mode !== 'cabin' || !this.heroOn || this.seat >= 0) return false;
    this.dashT = DASH_TIME;
    this.dashDir.set(Math.sin(this.yaw), 0, Math.cos(this.yaw));
    this.shakeT = Math.max(this.shakeT, 0.3);
    this.shakeK = Math.max(this.shakeK, 0.35);
    this.ctx.events.emit('vibrate', { pattern: 30 });
    return true;
  }

  /** H06: a dash that hits seats keeps going (bowling momentum): + s seconds, at most 3 s left. */
  extendDash(s: number): void {
    if (this.dashT > 0) this.dashT = Math.min(3, this.dashT + s);
  }

  /** H06: decompression toward a root-space point (a punched-out hole): k m/s² for `seconds`. */
  pull(rootPoint: THREE.Vector3, k: number, seconds: number): void {
    if (this.mode !== 'cabin') return;
    this.pullAt.copy(rootPoint);
    this.pullK = k;
    this.pullT = seconds;
    if (this.seat >= 0) this.standUp();
  }

  /** H06: put him at a root-space point of the cabin (standing, still), looking along yaw (0 = toward the nose). */
  placeAt(rootPoint: THREE.Vector3, yaw: number): void {
    if (this.mode !== 'cabin' || !this.cabin) return;
    if (this.seat >= 0) this.standUp();
    const cab = this.cabin;
    this.p.copy(rootPoint);
    this.p.z = clamp(this.p.z, cab.rearZ + R + 0.1, cab.frontZ - R - 0.1);
    this.p.y = Math.max(cab.floorY, this.p.y);
    this.v.set(0, 0, 0);
    this.yaw = this.bodyYaw = yaw;
    this.pitch = -0.04;
    this.floating = false;
    this.dashT = this.pullT = 0;
    this.sec = this.secAt(this.p.z);
    this.toWorld(this.p, this.focusV);
  }

  /** H06: a velocity kick (root space, relative to the cabin). */
  kick(rootVel: THREE.Vector3): void {
    if (this.mode !== 'cabin') return;
    if (this.seat >= 0) this.standUp();
    this.v.add(rootVel);
    if (rootVel.y > 0.05) this.floating = true;
  }

  /** H06: the punch swing (first-person fist, third-person jab / hook). */
  punchSwing(k = 1): void {
    this.hand?.punch(k);
    this.strikeT = 0.3;
    this.avatar?.play(k > 1.2 ? 'hook' : 'jabR', 0.05, 1.25, true);
  }

  // ── FR-0002 · gestures (src/npc/gestures.ts; keys and the `gesture` command in src/features/gestures) ──
  private gest: GestureName | null = null;
  private gestAim: GestureAim | null = null;
  /** It started in first person: he is shown in third person until it ends. */
  private gestFp = false;
  /** The camera that drew him last frame (free cam and director included), LOCAL. */
  private readonly seenFrom = new THREE.Vector3();
  private seen = false;

  get gesturing(): GestureName | null {
    return this.gest;
  }

  get gestureBlock(): string | null {
    if (this.mode === 'off') return 'only on foot (become foot first)';
    if (!this.avatar?.gesture || !this.ctx.characters) return 'the characters feature is off';
    if (this.ragId >= 0 || this.landStage > 0) return 'he is on the ground, wait until he is up';
    if (this.mode === 'fall' || (this.mode === 'cabin' && this.floating)) return 'he is in the air, wait until he has landed';
    return null;
  }

  gesture(name: GestureName, seconds = 0, aim: GestureAim | null = null): number {
    const a = this.avatar;
    if (this.gestureBlock || !a?.gesture) return 0;
    if (!this.seen) {
      this.seen = true;
      const main = this.ctx.engine.camera;
      a.object.onBeforeRender = (_r, _s, cam) => {
        if (cam === main) this.seenFrom.setFromMatrixPosition(cam.matrixWorld);
      };
      this.seenFrom.copy(main.position);
    }
    const s = a.gesture(name, seconds);
    this.gest = name;
    this.gestAim = aim;
    if (this.firstPerson) {
      this.firstPerson = false;
      this.gestFp = true;
    }
    return s;
  }

  stopGesture(): void {
    this.avatar?.stopGesture?.();
  }

  /** Every frame a gesture plays: end it when he falls / is hit, else turn him (standing) and aim the arm and head. */
  private updateGesture(a: AvatarHandle, sp: number, dt: number): void {
    if (this.gestureBlock) a.stopGesture?.(true);
    if (!a.gesturing) {
      this.gest = null;
      this.gestAim = null;
      // free cam / a tracking shot films him in third person: leave it to them
      if (this.gestFp && (this.ctx.features.photomode?.mode ?? 'off') === 'off') this.firstPerson = true;
      this.gestFp = false;
      return;
    }
    const aim = this.gestAim;
    if (!aim || (this.mode === 'cabin' && aim.kind !== 'look' && aim.kind !== 'camera')) return;
    let yaw: number, pitch = NaN;
    if (aim.kind === 'look' || this.mode === 'cabin') {
      yaw = aim.kind === 'camera' ? this.yaw + Math.PI : this.yaw;
      if (this.gest === 'point') pitch = this.pitch > 0.12 || this.pitch < -0.35 ? this.pitch : 0;
    } else {
      const o = this.ctx.origin.offset;
      const t = aim.kind === 'camera' ? _v.copy(this.seenFrom) : aim.kind === 'car' ? _v.copy(this.ctx.vehicle.state.position) : _v.set(aim.x - o.x, aim.y, aim.z - o.z);
      const eye = 1.5 * this.sz;
      t.sub(this.wp);
      yaw = Math.atan2(t.x, t.z);
      if (this.upOn) yaw = this.worldToFrameYaw(yaw);
      if (!Number.isNaN(t.y)) pitch = Math.atan2(t.y - eye, Math.max(0.5, len2(t.x, t.z)));
    }
    if (sp <= 0.3 && this.seat < 0) this.bodyYaw = dampAngle(this.bodyYaw, yaw, 9, dt);
    let rel = Math.atan2(Math.sin(yaw - this.bodyYaw), Math.cos(yaw - this.bodyYaw));
    // behind him (he walks away from it): the right arm points back over the right side, the head stays ahead (no ±180° flips)
    if (this.gest === 'point') rel = rel > 1.7 ? rel - 2 * Math.PI : rel;
    else if (Math.abs(rel) > 2.1) rel = 0;
    a.aimGesture?.(rel * (180 / Math.PI), pitch * (180 / Math.PI));
  }

  // ── ASK-T2 · Gulliver: the size ray's ME on foot (world modes; the cabin stays ×1) ──
  private sz = 1;
  /** Gulliver: the last giant landing speed (m/s) not yet consumed by the stomp feature (0 = none). */
  giantLanded = 0;
  /** Your size on foot (1 = normal). */
  get sizeScale(): number {
    return this.sz;
  }

  /** Grow / shrink the player on foot: body, stride, jump, step height, camera (src/features/gulliver stomps). */
  setScale(s: number): void {
    if (!(s > 0)) return;
    this.sz = Math.max(0.05, Math.min(64, s));
    if (this.ragId >= 0) this.ctx.ragdolls?.rescale?.(this.ragId, (this.avatar?.appearance?.scale ?? 1) * this.sz);
  }

  /** H06: camera shake (k 0..1.2 for t s). */
  shake(k: number, t: number): void {
    this.shakeT = Math.max(this.shakeT, t);
    this.shakeK = Math.max(this.shakeK, k);
  }

  /** H06: a seat torn out of its row (bowling): the walker passes where it stood. */
  tearSeat(i: number): void {
    if (this.seatGone && i >= 0 && i < this.seatGone.length) this.seatGone[i] = 1;
  }

  seatTorn(i: number): boolean {
    return !!this.seatGone && this.seatGone[i] === 1;
  }

  /** H06: where the character is in the cabin; null when not in a cabin. */
  cabinPose(out: CabinPose): CabinPose | null {
    if (this.mode !== 'cabin' || !this.cabin) return null;
    out.sec = this.sec;
    out.part = this.cabin.sections[this.sec]?.part ?? '';
    out.p.copy(this.p);
    out.v.copy(this.v);
    out.yaw = this.yaw;
    out.pitch = this.pitch;
    out.seat = this.seat;
    out.floating = this.floating;
    this.toWorld(this.p, out.world);
    out.frameVel.copy(this.frameVel);
    out.partQ.copy(this.partQ);
    const c = this.chain;
    out.front = c.front;
    out.back = c.back;
    out.zMin = c.zMin;
    out.zMax = c.zMax;
    out.openFront = c.openFront;
    out.openRear = c.openRear;
    return out;
  }

  /** H06: a root-space cabin point → world (LOCAL) through the current section. */
  rootToWorld(pr: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return this.toWorld(pr, out);
  }

  /** H06: the world (LOCAL) feet position while out of the cabin (fall / ground). */
  get worldPosition(): THREE.Vector3 {
    return this.wp;
  }

  // ── C07 skydive helpers ──
  get lookYaw(): number {
    return this.yaw;
  }
  set lookYaw(v: number) {
    if (Number.isFinite(v)) this.yaw = v;
  }
  get lookPitch(): number {
    return this.pitch;
  }
  set lookPitch(v: number) {
    if (Number.isFinite(v)) this.pitch = clamp(v, -1.45, 1.45);
  }
  get ragdolled(): boolean {
    return this.ragId >= 0;
  }
  throwRagdoll(vx: number, vy: number, vz: number, source: RagdollSource): boolean {
    if (this.mode === 'fall') this.mode = 'ground';
    return this.toRagdoll(vx, vy, vz, source);
  }
  surfaceY(x: number, z: number): number {
    const w = this.inWater;
    const y = this.surfaceAt(x, z);
    this.inWater = w;
    return y;
  }
  /** C07: standing against the side wall by the door of an intact plane flying ≥ 25 m up (not the hero: H06 exits). */
  get canDoorJump(): boolean {
    if (this.mode !== 'cabin' || !this.cabin || !this.visual || this.heroOn || this.seat >= 0 || !this.fallHook?.doorJump) return false;
    const st = this.ctx.planes.state;
    if (!this.tracked?.body || this.ctx.planes.crashed || st?.onGround || (st?.altitudeAgl ?? 0) < 25) return false;
    const cab = this.cabin;
    const dz = clamp(this.visual.boardPoint.z, cab.rearZ + 1, cab.frontZ - 1);
    if (Math.abs(this.p.z - dz) > 2) return false;
    return Math.abs(this.p.x) > this.sample(cab.halfW, this.p.z) - 0.75;
  }
  /** C07: out through the door into the sky (the skydive feature takes it from there). force = from anywhere in
   * the cabin (the `jump` command): walked to the door first. */
  doorJump(force = false): boolean {
    if (!this.fallHook?.doorJump || this.mode !== 'cabin' || !this.cabin || !this.visual) return false;
    if (!force && !this.canDoorJump) return false;
    const st = this.ctx.planes.state;
    if (!this.tracked?.body || this.ctx.planes.crashed || st?.onGround) return false;
    const cab = this.cabin;
    if (force) {
      if (this.seat >= 0) this.standUp();
      this.p.z = clamp(this.visual.boardPoint.z, cab.rearZ + 1, cab.frontZ - 1);
      this.sec = clamp(this.secAt(this.p.z), this.chain.front, this.chain.back);
    }
    const po = this.partOf(this.sec);
    if (!po) return false;
    po.obj.updateWorldMatrix(true, false);
    po.obj.matrixWorld.decompose(_s, this.partQ, _v3);
    const side = this.p.x >= 0 ? 1 : -1;
    const hw = this.sample(cab.halfW, this.p.z);
    const pos = this.toWorld(_v.set(side * (hw + 1.1), cab.floorY + 0.3, this.p.z), new THREE.Vector3());
    const fv = this.hist > 1 ? this.frameVel : _pl.copy(st.velocity);
    const vel = new THREE.Vector3(side * 3.5, 0.8, 0).applyQuaternion(this.partQ).add(fv);
    const d = _v2.set(Math.sin(this.yaw), 0, Math.cos(this.yaw)).applyQuaternion(this.partQ);
    const yaw = Math.atan2(d.x, d.z);
    return !!this.fallHook?.doorJump?.(pos, vel, yaw, this.people.aboard);
  }
  private roofX = 0;
  private roofZ = 0;
  private readonly roofKeep = (c: RAPIER_T.Collider): boolean => !VOID_HOOK.erased(c, this.roofX, this.roofZ);
  /** C07: the top of a roof / structure / prop / parked car between y0 and y1 (y0 > y1) under (x, z), or -Infinity. */
  private roofBetween(x: number, z: number, y0: number, y1: number): number {
    if (!(y0 > y1)) return -Infinity;
    const r = (this.roofRay ??= new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 }));
    r.origin.x = x;
    r.origin.y = y0;
    r.origin.z = z;
    let hit: RAPIER_T.RayColliderHit | null = null;
    try {
      // T2 hook (T2-N16-b): the ground / roads a void erased are no roof (their colliders stay for other bodies)
      this.roofX = x;
      this.roofZ = z;
      hit = this.ctx.physics.world.castRay(r, y0 - y1, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, ROOF_GROUPS, undefined, undefined, VOID_HOOK.n > 0 ? this.roofKeep : undefined);
    } catch {
      return -Infinity;
    }
    // a ray born inside a collider (toi 0) is no floor: never climb walls / car sides that way
    return hit && hit.timeOfImpact > 1e-3 ? y0 - hit.timeOfImpact : -Infinity;
  }

  stop(snapCam = true): void {
    const { ctx } = this;
    if (!this.active) return;
    this.endRagdoll();
    this.auto.stop('moved');
    if (this.gest) {
      this.avatar?.stopGesture?.(true);
      this.gest = this.gestAim = null;
      if (this.gestFp) this.firstPerson = true;
      this.gestFp = false;
    }
    this.mode = 'off';
    this.setPuppet(null);
    this.setHandVisible(false);
    this.visual?.setInteriorVisible?.(false);
    ctx.planes.walking = false;
    if (this.avatar) this.avatar.visible = false;
    this.avatar?.setPose?.(null, true);
    this.seat = -1;
    this.windowSeat = false;
    const cam = ctx.engine.camera;
    if (this.camSaved) {
      cam.fov = this.camSaved.fov;
      cam.near = this.camSaved.near;
      cam.updateProjectionMatrix();
      this.camSaved = null;
    }
    try {
      if (document.pointerLockElement) document.exitPointerLock();
    } catch {
      /* ignore */
    }
    if (snapCam) {
      try {
        ctx.cameraRig.snap();
      } catch {
        /* camera not ready */
      }
    }
    this.visual = null;
    this.cabin = null;
    this.tracked = null;
  }

  interact(): void {
    // C07: F while skydiving (a plane again) / F at the open door of a flying plane (jump)
    if (this.mode === 'fall' && this.ragId < 0 && this.fallHook?.interact?.()) return;
    if (this.canDoorJump && this.doorJump()) return;
    if (this.canTakeControls) {
      const hero = this.heroOn;
      this.stop();
      this.ctx.events.emit('toast', { text: hero ? '⚡ Kestrel has the controls · Q shoves the yoke · F gets up' : '✈ You have the controls', ms: 1800 });
    } else if (this.canStepOut) this.stepOut();
  }

  /** H06: the people of the cabin (startle / throw / carry). */
  get cabinPeople(): CabinPeople {
    return this.people;
  }

  toggleView(): void {
    this.gestFp = false; // the player's choice stays after the gesture
    this.firstPerson = !this.firstPerson;
  }

  /** The crash replay hides the first-person hand (the walker is not updated while it plays). */
  setHandVisible(on: boolean): void {
    if (this.hand) this.hand.root.visible = on;
    this.people.setHidden(!on);
  }

  lookOutWindow(): void {
    if (this.mode !== 'cabin' || !this.cabin) return;
    // H06: Q in hero mode = burst up through the roof (the hero has no use for a window seat)
    if (this.heroOn && this.heroHooks?.window?.()) return;
    if (this.seat >= 0 && this.windowSeat) {
      this.standUp();
      return;
    }
    if (this.seat >= 0) this.standUp();
    this.trySit(true);
  }

  flyAgain(): void {
    const planes = this.ctx.planes;
    const t = this.type ?? 'airliner';
    if (this.mode === 'fall' || this.mode === 'ground') {
      const d = _v.set(Math.sin(this.yaw), 0, Math.cos(this.yaw));
      const x = this.wp.x, z = this.wp.z;
      planes.quickFly?.(t, { x, z, dirX: d.x, dirZ: d.z });
    } else planes.quickFly?.(t);
  }

  // ───────────────────────────── ASK-T2-mxrcnaro: radial up (pocket planets) ─────────────────────────────
  setUp(up: THREE.Vector3 | null, g?: number): void {
    this.upG = up && g !== undefined && g > 0.05 && Number.isFinite(g) ? g : 0;
    if (!up) {
      if (!this.upOn) return;
      // back to world up: the look / body headings become world yaws again (the cabin keeps its plane-relative yaw)
      if (this.mode === 'ground' || this.mode === 'fall') {
        this.yaw = this.frameToWorldYaw(this.yaw, this.yaw);
        this.bodyYaw = this.frameToWorldYaw(this.bodyYaw, this.bodyYaw);
      }
      this.upOn = false;
      this.upV.set(0, 1, 0);
      return;
    }
    const l = up.length();
    if (!(l > 1e-6)) return;
    if (!this.upOn) {
      // the frame starts as world axes projected on the tangent plane: headings carry over near the pole
      this.upOn = true;
      this.upV.copy(up).divideScalar(l);
      this.fzV.set(0, 0, 1);
      this.transport();
      if (this.mode === 'ground' || this.mode === 'fall') {
        this.yaw = this.worldToFrameYaw(this.yaw);
        this.bodyYaw = this.worldToFrameYaw(this.bodyYaw);
      }
      return;
    }
    this.upV.copy(up).divideScalar(l);
  }

  /** Keep fzV tangent (parallel transport by projection) and fxV = up × fz. */
  private transport(): void {
    const u = this.upV, f = this.fzV;
    f.addScaledVector(u, -f.dot(u));
    if (f.lengthSq() < 1e-8) {
      f.set(0, 0, 1).addScaledVector(u, -u.z);
      if (f.lengthSq() < 1e-8) f.set(1, 0, 0).addScaledVector(u, -u.x);
    }
    f.normalize();
    this.fxV.crossVectors(u, f);
  }

  /** A world yaw → the frame yaw of its horizontal direction projected on the tangent plane. */
  private worldToFrameYaw(yaw: number): number {
    const dx = Math.sin(yaw), dz = Math.cos(yaw);
    const a = dx * this.fxV.x + dz * this.fxV.z, b = dx * this.fzV.x + dz * this.fzV.z;
    return a * a + b * b > 1e-8 ? Math.atan2(a, b) : yaw;
  }

  /** A frame yaw → the world yaw of that tangent direction (fallback when it points straight up / down). */
  private frameToWorldYaw(yaw: number, fallback: number): number {
    const s = Math.sin(yaw), c = Math.cos(yaw);
    const x = this.fxV.x * s + this.fzV.x * c, z = this.fxV.z * s + this.fzV.z * c;
    return x * x + z * z > 1e-6 ? Math.atan2(x, z) : fallback;
  }

  /** The body matrix (feet at wp, facing bodyYaw, scale sz) in the current up frame. */
  private bodyMatrix(out: THREE.Matrix4, scale: number): THREE.Matrix4 {
    out.makeRotationY(this.bodyYaw);
    if (this.upOn) out.premultiply(_m2.makeBasis(this.fxV, this.upV, this.fzV));
    if (scale !== 1) out.scale(_sc.set(scale, scale, scale));
    return out.setPosition(this.wp);
  }

  /** A point h m above the feet (along up). */
  private aboveFeet(h: number, out: THREE.Vector3): THREE.Vector3 {
    return this.upOn ? out.copy(this.wp).addScaledVector(this.upV, h) : out.set(this.wp.x, this.wp.y + h, this.wp.z);
  }

  /** Planet: metres from the feet down to the surface along -up (negative = feet below it), Infinity = nothing within reach. */
  private planetGround(lift: number, reach: number): number {
    const r = (this.gRay ??= new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 }));
    const u = this.upV;
    r.origin.x = this.wp.x + u.x * lift;
    r.origin.y = this.wp.y + u.y * lift;
    r.origin.z = this.wp.z + u.z * lift;
    r.dir.x = -u.x;
    r.dir.y = -u.y;
    r.dir.z = -u.z;
    let hit: RAPIER_T.RayColliderHit | null = null;
    try {
      hit = this.ctx.physics.world.castRay(r, lift + reach, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, ROOF_GROUPS);
    } catch {
      return Infinity;
    }
    return hit ? hit.timeOfImpact - lift : Infinity;
  }

  /** ASK-T2-mxrcnaro: one frame on a sphere (ground mode only: no skydive hooks, no water, no tilt topple). */
  private updatePlanet(dt: number, inp: ControlState): void {
    const W = CONFIG.walk;
    const wp = this.wp, wv = this.wv, u = this.upV;
    if (this.mode === 'fall') {
      this.mode = 'ground';
      this.onGround = false;
    }
    this.inWater = false;
    this.carried = false;
    this.transport();
    const sz = this.sz;
    const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
    let mx = -fz * inp.moveX + fx * inp.moveY;
    let mz = fx * inp.moveX + fz * inp.moveY;
    const ml = len2(mx, mz);
    if (ml > 1) {
      mx /= ml;
      mz /= ml;
    }
    let vn = wv.dot(u);
    let tx = wv.dot(this.fxV), tz = wv.dot(this.fzV);
    if (this.landStage > 0) {
      this.landT += dt;
      tx = approach(tx, 0, 8 * dt);
      tz = approach(tz, 0, 8 * dt);
      mx = mz = 0;
    }
    const gunK = this.ctx.weapons?.moveK ?? 1;
    const speed = (inp.run ? W.run : W.walk) * W.outsideMul * gunK * Math.pow(sz, 0.75);
    if (this.landStage === 0) {
      const a = W.accel * Math.max(1, Math.sqrt(sz)) * dt;
      tx = approach(tx, mx * speed, a);
      tz = approach(tz, mz * speed, a);
    }
    // walls / buildings in the way (knee-high ray along the tangent motion)
    const hs = len2(tx, tz);
    if (hs > 0.05) {
      const o = this.aboveFeet(0.5 * sz, _v);
      const d = _v2.copy(this.fxV).multiplyScalar(tx / hs).addScaledVector(this.fzV, tz / hs);
      if (this.ctx.physics.raycast(o, d, hs * dt + R * sz + 0.05)) tx = tz = 0;
    }
    // the surface under the feet (before the move); feet up to 0.6 m under it climb back on
    const lift = 0.6 * Math.max(1, sz);
    let h = this.planetGround(lift, 1.5 * Math.max(1, sz) + Math.max(0, -vn) * dt);
    const wasOn = this.onGround;
    const airborne = h > 0.02 || vn > 0;
    if (airborne) vn -= (this.upG > 0 ? this.upG : gWalk(this.ctx, wp)) * dt;
    else {
      vn = 0;
      if (inp.jump && !this.jumpHeld && this.landStage === 0) vn = W.jump * Math.sqrt(sz);
    }
    wv.copy(this.fxV).multiplyScalar(tx).addScaledVector(this.fzV, tz).addScaledVector(u, vn);
    wp.addScaledVector(wv, dt);
    h += vn * dt;
    if (h <= 0) {
      if (vn < -(sz >= 2.5 ? 4 : W.hardLanding)) {
        if (this.planetLand(-vn)) return;
      }
      wp.addScaledVector(u, -h);
      if (vn < 0) vn = 0;
      this.onGround = true;
    } else if (wasOn && vn <= 0 && h < 0.45 * Math.max(1, sz)) {
      wp.addScaledVector(u, -h); // glued down a slope / the curve
      vn = 0;
      this.onGround = true;
    } else this.onGround = false;
    wv.copy(this.fxV).multiplyScalar(tx).addScaledVector(this.fzV, tz).addScaledVector(u, vn);
    this.vUp = vn;
    this.tvx = tx;
    this.tvz = tz;
    this.landSequence();
    this.jumpHeld = inp.jump;
    this.focusV.copy(wp);
    this.checkHits();
  }

  /** Planet touch-down at `impact` m/s. True = became a ragdoll (stop the frame). */
  private planetLand(impact: number): boolean {
    const { ctx } = this;
    if (this.sz >= 2.5) {
      this.giantLanded = impact;
      return false;
    }
    if (impact > 25) {
      const v = this.wv;
      if (this.toRagdoll(v.x, v.y, v.z, 'fall')) {
        ctx.fx.dust(this.wp, Math.min(3, 0.8 + impact / 20), 0xcbb89a);
        this.shakeT = 0.6;
        this.shakeK = Math.min(1.2, impact / 40);
        this.focusV.copy(this.wp);
        return true;
      }
    }
    ctx.fx.dust(this.wp, Math.min(3, 0.8 + impact / 20), 0xcbb89a);
    this.shakeT = 0.6;
    this.shakeK = Math.min(1.2, impact / 40);
    ctx.events.emit('vibrate', { pattern: [90, 30, 60] });
    this.landStage = 1;
    this.landT = 0;
    this.avatar?.play('fallBack', 0.05, 1, true);
    return false;
  }

  // T1 hook (Z00): the core 'foot' playable (become foot, src/game/control/footPlayable.ts) puts the character straight
  // into the world with the walker's own fall / land / walk code: falling when above the ground, else standing.
  enterWorld(pos: THREE.Vector3, vel: THREE.Vector3, yaw: number): void {
    if (this.mode === 'cabin') this.stop(false);
    this.endRagdoll();
    this.auto.stop('moved');
    this.setPuppet(null);
    this.visual = this.cabin = this.tracked = null;
    this.yaw = this.bodyYaw = yaw;
    this.pitch = -0.12;
    if (this.upOn) {
      // ASK-T2-mxrcnaro: on a planet: drop in where we are, the planet step settles the feet along up
      this.transport();
      this.yaw = this.bodyYaw = this.worldToFrameYaw(yaw);
      this.wp.copy(pos);
      this.wv.copy(vel);
      this.mode = 'ground';
      this.onGround = false;
      this.landStage = 0;
      this.focusV.copy(pos);
      this.avatar?.play('idle', 0);
      return;
    }
    const gy = this.surfaceAt(pos.x, pos.z);
    if (pos.y > gy + 1.5 || vel.y > 1) this.ejectToWorld(pos, vel, 'world');
    else {
      this.wp.set(pos.x, gy, pos.z);
      this.wv.set(vel.x, 0, vel.z);
      this.mode = 'ground';
      this.onGround = true;
      this.landStage = 0;
      this.focusV.copy(this.wp);
    }
    this.avatar?.play('idle', 0);
  }
  /** T1 hook (Z00): world velocity / facing while outside (control hand-offs). */
  get worldVelocity(): THREE.Vector3 {
    return this.wv;
  }
  get worldYaw(): number {
    return this.upOn && (this.mode === 'ground' || this.mode === 'fall') ? this.frameToWorldYaw(this.yaw, 0) : this.yaw;
  }

  // ───────────────────────────── helpers ─────────────────────────────
  private partOf(i: number): { obj: THREE.Object3D; rest: THREE.Vector3 } | null {
    const s = this.cabin?.sections[i];
    const info = s ? this.visual?.partByName[s.part] : null;
    return info ? { obj: info.object, rest: info.com } : null;
  }

  private inScene(o: THREE.Object3D): boolean {
    let p: THREE.Object3D | null = o;
    while (p) {
      if (p === this.ctx.engine.scene) return true;
      p = p.parent;
    }
    return false;
  }

  /** Root-space cabin point → world (through the current section's part object). */
  private toWorld(pr: THREE.Vector3, out: THREE.Vector3, sec = this.sec): THREE.Vector3 {
    const po = this.partOf(sec);
    if (!po) return out.copy(this.focusV);
    return out.copy(pr).sub(po.rest).applyMatrix4(po.obj.matrixWorld);
  }

  private secAt(z: number): number {
    const S = this.cabin?.sections ?? [];
    for (let i = 0; i < S.length; i++) if (z >= S[i].z0 && z <= S[i].z1) return i;
    if (!S.length) return 0;
    return z > S[0].z1 ? 0 : S.length - 1;
  }

  private sample(arr: Float32Array, z: number): number {
    const c = this.cabin!;
    const f = clamp((z - c.rearZ) / c.step, 0, arr.length - 1);
    const i = Math.floor(f);
    const j = Math.min(arr.length - 1, i + 1);
    return arr[i] + (arr[j] - arr[i]) * (f - i);
  }

  private broken(a: string, b: string): boolean {
    const s = this.tracked?.brokenJoints;
    return !!s && (s.has(`${a}|${b}`) || s.has(`${b}|${a}`));
  }

  /** The run of connected sections around the current one, and whether its ends are torn open. */
  private computeChain(): void {
    const S = this.cabin!.sections;
    let f = this.sec, b = this.sec;
    while (f > 0 && !this.broken(S[f - 1].part, S[f].part)) f--;
    while (b < S.length - 1 && !this.broken(S[b].part, S[b + 1].part)) b++;
    const c = this.chain;
    c.front = f;
    c.back = b;
    c.zMax = f === 0 ? this.cabin!.frontZ : S[f].z1;
    c.zMin = b === S.length - 1 ? this.cabin!.rearZ : S[b].z0;
    c.openFront = f > 0 || this.broken('cockpit', S[0].part);
    c.openRear = b < S.length - 1 || this.broken(S[S.length - 1].part, 'tailCone');
  }

  private surfaceAt(x: number, z: number): number {
    const { ctx } = this;
    // T2 hook (T2-N16-b): inside a void there is no ground, water or deck: you fall in
    if (VOID_HOOK.n > 0 && VOID_HOOK.insideLocal(x, z)) {
      this.inWater = false;
      return -1e4;
    }
    let g = 0;
    try {
      g = ctx.world.groundHeightAt(x, z);
      if (!Number.isFinite(g)) g = 0;
    } catch {
      g = 0;
    }
    let w: number | null = null;
    try {
      w = ctx.terrain?.waterAt?.(x, z) ?? null;
    } catch {
      w = null;
    }
    if (w === null) {
      try {
        if (ctx.world.isDeepWater(x, z)) w = 0;
      } catch {
        /* ignore */
      }
    }
    // T3 hook (B14-b): tree-top walkways, ramps, rope bridges, lodge decks (src/terrain/decks.ts): the highest deck
    // under the feet (≤ 0.7 m above them) wins over the ground and the water
    const dk = deckHeightAt(x, z, this.wp.y + 0.7);
    if (dk > g && (w === null || dk > w - 0.2)) {
      this.inWater = false;
      return dk;
    }
    this.inWater = w !== null && w > g + 0.3;
    return this.inWater ? (w as number) - 1.15 : g; // wading / swimming: chest deep
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dtIn: number): void {
    if (this.ctx.game.state === 'driving') this.people.update(Math.min(0.05, Math.max(0, dtIn)));
    if (this.mode === 'off' || this.ctx.game.state !== 'driving') return;
    const dt = Math.min(0.05, Math.max(0, dtIn));
    this.clock += dt;
    const inp = this.ctx.input.state;
    const W = CONFIG.walk;
    this.yaw -= inp.lookX * W.lookSens;
    this.pitch = clamp(this.pitch - inp.lookY * W.lookSens, -1.45, 1.45);
    if (this.auto.active) this.yaw = this.auto.look(this.yaw, inp, dt, this.firstPerson);
    if (this.mode === 'cabin') this.updateCabin(dt, inp);
    if (this.mode === 'fall' || this.mode === 'ground') this.updateWorld(dt, inp);
    if ((this.mode as Mode) === 'off') return;
    this.updateAvatar(dt);
    this.updateBob(dt);
    this.updateCamera(dt);
  }

  private updateCabin(dt: number, inp: ControlState): void {
    const cab = this.cabin;
    const W = CONFIG.walk;
    if (!cab || !this.visual) {
      this.stop();
      return;
    }
    let po = this.partOf(this.sec);
    if (!po || !this.inScene(po.obj)) {
      // the piece was cleaned up / sank: out into the world
      this.ejectToWorld(this.focusV.clone(), this.frameVel.clone(), 'thrown');
      return;
    }
    po.obj.updateWorldMatrix(true, false);
    this.computeChain();
    this.sampleFrame(po.obj, po.rest, dt);
    const g = this.gApp;
    const floorY = cab.floorY;
    const ceil = this.sample(cab.ceil, this.p.z);
    const headroom = Math.min(1.75, ceil - floorY - 0.02);

    // grab = hold a seat (sit down in the nearest one); window seats stay until you move. H06: the hero's E is H06's
    // (rip a wing / carry a passenger): he never sits on it
    const grab = inp.grab && !this.heroOn;
    if (grab && !this.grabHeld && this.seat < 0) this.trySit(false);
    if (!grab && this.grabHeld && this.seat >= 0 && !this.windowSeat) this.standUp();
    this.grabHeld = grab;
    if (this.seat >= 0 && (this.windowSeat || this.heroOn) && (Math.abs(inp.moveX) > 0.5 || Math.abs(inp.moveY) > 0.5)) this.standUp();
    // H06: double-tap run = the shoulder dash
    if (this.heroOn) {
      if (inp.run && !this.runPrev) {
        if (this.clock - this.lastRunT < DASH_TAP) this.heroDash();
        this.lastRunT = this.clock;
      }
      this.runPrev = inp.run;
    }
    if (this.strikeT > 0) this.strikeT -= dt;

    const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
    let mx = -fz * inp.moveX + fx * inp.moveY;
    let mz = fx * inp.moveX + fz * inp.moveY;
    const ml = len2(mx, mz);
    if (ml > 1) {
      mx /= ml;
      mz /= ml;
    }
    this.stumbling = false;
    if (this.seat >= 0) {
      this.sitPos(this.seat, this.p);
      this.v.set(0, 0, 0);
      this.floating = false;
    } else {
      const support = -g.y;
      const onFloor = this.p.y <= floorY + 0.03 && this.v.y <= 0.05;
      // H06: a decompression pull (a punched-out hole) takes him off his feet
      const pulled = this.pullT > 0;
      if (onFloor && support > W.minSupport && !pulled) {
        this.floating = false;
        const hk = this.heroOn ? HERO_SPEED : 1;
        const speed = (inp.run ? W.run : W.walk) * hk;
        const lat = len2(g.x, g.z);
        const slide = Math.max(0, lat - W.friction * support);
        const k = slide > 0.5 ? 0.35 : 1;
        this.v.x = approach(this.v.x, mx * speed * k, W.accel * hk * dt);
        this.v.z = approach(this.v.z, mz * speed * k, W.accel * hk * dt);
        if (slide > 0 && lat > 1e-3) {
          this.v.x += (g.x / lat) * slide * dt * 2;
          this.v.z += (g.z / lat) * slide * dt * 2;
        }
        this.v.y = 0;
        if ((inp.jump || this.touchJump) && !this.jumpHeld) this.v.y = this.heroOn ? HERO_JUMP : W.jump;
        this.stumbling = slide > 2.2;
      } else {
        this.floating = true;
        this.v.addScaledVector(g, dt);
        this.v.x += mx * 1.2 * dt;
        this.v.z += mz * 1.2 * dt;
      }
      // H06: the shoulder dash drives him along its line whatever his feet do
      if (this.dashT > 0) {
        this.dashT = Math.max(0, this.dashT - dt);
        this.v.x = this.dashDir.x * DASH_SPEED;
        this.v.z = this.dashDir.z * DASH_SPEED;
      }
      if (pulled) {
        this.pullT -= dt;
        _pl.subVectors(this.pullAt, this.p);
        const l = _pl.length();
        if (l > 0.05) this.v.addScaledVector(_pl, (this.pullK * dt) / l);
      }
      // decompression: an open end at speed pulls you toward it
      const air = this.frameVel.length();
      if (air > 25) {
        const pull = W.suction * clamp((air - 25) / 60, 0, 1);
        const c = this.chain;
        if (c.openFront) {
          const d = c.zMax - this.p.z;
          if (d < W.suctionRange) this.v.z += pull * (1 - Math.max(0, d) / W.suctionRange) * dt;
        }
        if (c.openRear) {
          const d = this.p.z - c.zMin;
          if (d < W.suctionRange) this.v.z -= pull * (1 - Math.max(0, d) / W.suctionRange) * dt;
        }
      }
      if (this.v.length() > W.maxSpeed) this.v.setLength(W.maxSpeed);
      // anti-noclip: small sub-steps, colliding after each one (no tunnelling through seats, walls or the ends)
      const n = Math.min(12, Math.max(1, Math.ceil((this.v.length() * dt) / 0.08)));
      for (let i = 0; i < n; i++) {
        this.p.addScaledVector(this.v, dt / n);
        if (this.collide(floorY, headroom)) return;
      }
    }
    this.jumpHeld = inp.jump || this.touchJump;
    this.sec = clamp(this.secAt(this.p.z), this.chain.front, this.chain.back);
    po = this.partOf(this.sec);
    if (po) this.toWorld(this.p, this.focusV);
  }

  /** Cabin collisions; returns true when you went out of an open end (now falling). */
  private collide(floorY: number, headroom: number): boolean {
    const p = this.p, v = this.v, c = this.chain;
    const ceil = this.sample(this.cabin!.ceil, p.z);
    const beyond = (c.openFront && p.z > c.zMax) || (c.openRear && p.z < c.zMin);
    if (!beyond) {
      if (p.y < floorY) {
        p.y = floorY;
        v.y = v.y < -4 ? -v.y * 0.2 : Math.max(0, v.y);
      }
      const top = this.floating ? 0.9 : headroom;
      if (p.y + top > ceil) {
        p.y = Math.max(floorY, ceil - top);
        if (v.y > 0) v.y *= -0.2;
      }
      // the whole body (feet, waist, head) stays inside the curved walls and under the overhead bins
      const lim = this.wallLimit(p.z, p.y, top);
      if (Math.abs(p.x) > lim) {
        p.x = Math.sign(p.x) * lim;
        v.x *= -0.25;
      }
      if (p.y < floorY + 1.1) this.pushOutOfSeats(floorY);
    }
    if (!c.openFront && p.z > c.zMax - R - 0.05) {
      p.z = c.zMax - R - 0.05;
      if (v.z > 0) v.z *= -0.2;
    }
    if (!c.openRear && p.z < c.zMin + R + 0.05) {
      p.z = c.zMin + R + 0.05;
      if (v.z < 0) v.z *= -0.2;
    }
    if ((c.openFront && p.z > c.zMax + 0.5) || (c.openRear && p.z < c.zMin - 0.5)) {
      this.fallOut();
      return true;
    }
    return false;
  }

  /** Max |x| of the body centre at (z, feet y) for a body `top` m tall: inside the hull and the bins at every height. */
  private wallLimit(z: number, y: number, top: number): number {
    const cab = this.cabin!;
    const f = cab.halfWidthAt;
    if (!f) return Math.max(0.05, this.sample(cab.halfW, z) - R);
    const w = Math.min(f(z, y + 0.1), f(z, y + top * 0.5), f(z, y + Math.max(0.2, top - 0.05)));
    return Math.max(0.05, w - R);
  }

  private pushOutOfSeats(floorY: number): void {
    const seats = this.cabin!.seats;
    const p = this.p;
    const hx = 0.23;
    // below the seat pans the whole seat blocks; up to the top of the backs only the (tilted) back rest
    const low = p.y < floorY + 0.5;
    const gone = this.seatGone;
    for (let si = 0; si < seats.length; si++) {
      const s = seats[si];
      if (Math.abs(s.z - p.z) > 0.9 || Math.abs(s.x - p.x) > 0.8) continue;
      if (gone && gone[si] === 1) continue; // H06: torn out of its row
      const x0 = s.x - hx, x1 = s.x + hx, z0 = low ? s.z - 0.24 : s.z - 0.33, z1 = low ? s.z + 0.3 : s.z - 0.1;
      const cx = clamp(p.x, x0, x1), cz = clamp(p.z, z0, z1);
      const dx = p.x - cx, dz = p.z - cz;
      const d2 = dx * dx + dz * dz;
      if (d2 >= R * R) continue;
      if (d2 > 1e-8) {
        const d = Math.sqrt(d2);
        p.x += (dx / d) * (R - d);
        p.z += (dz / d) * (R - d);
      } else {
        const pen = [p.x - x0 + R, x1 - p.x + R, p.z - z0 + R, z1 - p.z + R];
        const i = pen.indexOf(Math.min(...pen));
        if (i === 0) p.x = x0 - R;
        else if (i === 1) p.x = x1 + R;
        else if (i === 2) p.z = z0 - R;
        else p.z = z1 + R;
      }
    }
  }

  /** Apparent gravity in the section frame from the part's world motion (3 frames), with the cinematic rules. */
  /** The rigid body carrying the current section: the intact plane, or the wreck piece holding that part. */
  private currentBody(): import('@dimforge/rapier3d-compat').RigidBody | null {
    const t = this.tracked;
    let body = t?.body ?? null;
    if (!body) {
      const part = this.cabin?.sections[this.sec]?.part;
      const pc = part ? this.ctx.breakup.pieces.find((q) => q.parts.includes(part)) : null;
      body = pc?.body ?? null;
    }
    try {
      if (body && !this.ctx.physics.world.bodies.contains(body.handle)) body = null;
    } catch {
      body = null;
    }
    return body;
  }

  /**
   * Per physics step: the carrying body's velocity at the character's point (lin + ω × r) → its acceleration. From the
   * rigid body itself (not the interpolated visuals), so slow / irregular frames don't fake jolts.
   */
  fixedUpdate(dt: number): void {
    if (this.ctx.game.state === 'driving') this.people.fixedUpdate(dt);
    if (this.mode !== 'cabin' || dt <= 0) return;
    const body = this.currentBody();
    if (!body) {
      this.hist = 0;
      return;
    }
    const lv = body.linvel(this.rbLv), av = body.angvel(this.rbAv), t = body.translation(this.rbT);
    const w = this.toWorld(this.p, _v3);
    const rx = w.x - t.x, ry = w.y - t.y, rz = w.z - t.z;
    const vx = lv.x + av.y * rz - av.z * ry, vy = lv.y + av.z * rx - av.x * rz, vz = lv.z + av.x * ry - av.y * rx;
    if (this.hist > 0 && this.bodyRef === body) {
      this.accRaw.set((vx - this.vPrev.x) / dt, (vy - this.vPrev.y) / dt, (vz - this.vPrev.z) / dt);
      if (this.accRaw.length() > CONFIG.walk.maxFrameAccel) this.accRaw.setLength(CONFIG.walk.maxFrameAccel);
      this.acc.lerp(this.accRaw, 1 - Math.exp(-dt / 0.05));
    } else this.acc.set(0, 0, 0);
    this.vPrev.set(vx, vy, vz);
    this.frameVel.set(vx, vy, vz);
    this.bodyRef = body;
    this.hist++;
  }
  private acc = new THREE.Vector3();
  private accRaw = new THREE.Vector3();
  private vPrev = new THREE.Vector3();
  private bodyRef: unknown = null;

  /** Apparent gravity in the section frame (gravity − the carrying body's acceleration) with the cinematic rules. */
  private sampleFrame(obj: THREE.Object3D, _rest: THREE.Vector3, dt: number): void {
    const W = CONFIG.walk;
    const intact = !!this.tracked?.body;
    const k = intact ? 1 : W.splitCoupling;
    const a = this.acc;
    const gw = _s.set(-a.x * k, -gNow() - a.y * k, -a.z * k);
    // you fall faster than a split / diving plane: it never lets you float up (cinematic, user request)
    if (!intact || a.y < -0.7 * gNow()) gw.y = Math.min(gw.y, -W.minFallG * gNow());
    obj.matrixWorld.decompose(_v2, this.partQ, _v3);
    const gl = gw.applyQuaternion(_q.copy(this.partQ).invert());
    this.gApp.lerp(gl, 1 - Math.exp(-dt / 0.06));
  }

  private sitPos(i: number, out: THREE.Vector3): THREE.Vector3 {
    const s = this.cabin!.seats[i];
    // seat pan top at floor + 0.48 (interior.ts), clips authored for a 0.46 m seat, butt 3 cm behind the centre
    return out.set(s.x, s.y + 0.02, s.z + 0.02);
  }

  private trySit(window: boolean): void {
    const cab = this.cabin!;
    const c = this.chain;
    let best = -1, bestD = Infinity;
    let side = 0;
    if (window) {
      const dx = Math.sin(this.yaw);
      side = Math.abs(dx) > 0.3 ? Math.sign(dx) : this.p.x >= 0 ? 1 : -1;
    }
    let maxX = 0;
    if (window) for (const s of cab.seats) if (Math.sign(s.x) === side) maxX = Math.max(maxX, Math.abs(s.x));
    cab.seats.forEach((s, i) => {
      if (s.z > c.zMax || s.z < c.zMin) return;
      let d: number;
      if (window) {
        if (Math.sign(s.x) !== side) return;
        d = Math.abs(s.z - this.p.z) + (maxX - Math.abs(s.x)) * 4;
      } else d = len2(s.x - this.p.x, s.z - this.p.z);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    if (best < 0 || (!window && bestD > 1.9) || (window && bestD > 6)) {
      this.ctx.events.emit('toast', { text: 'No seat within reach', ms: 1000 });
      return;
    }
    this.seat = best;
    this.windowSeat = window;
    this.sitPos(best, this.p);
    this.v.set(0, 0, 0);
    this.floating = false;
    this.avatar?.play('sit', 0.25);
    if (window) {
      this.yaw = side > 0 ? Math.PI / 2 : -Math.PI / 2;
      this.pitch = -0.06;
      this.firstPerson = true;
    }
    this.ctx.events.emit('vibrate', { pattern: 15 });
  }

  private standUp(): void {
    const cab = this.cabin;
    if (!cab || this.seat < 0) return;
    const s = cab.seats[this.seat];
    const aisle = cab.aisles.reduce((a, b) => (Math.abs(b - s.x) < Math.abs(a - s.x) ? b : a), cab.aisles[0] ?? 0);
    this.p.set(aisle, cab.floorY, s.z + 0.03);
    this.seat = -1;
    this.windowSeat = false;
  }

  private fallOut(): void {
    const po = this.partOf(this.sec);
    if (!po) return;
    const w = this.toWorld(this.p, new THREE.Vector3());
    const vel = this.v.clone().applyQuaternion(this.partQ).add(this.frameVel);
    // the look / body directions carry over into world yaw
    const d = _v.set(Math.sin(this.yaw), 0, Math.cos(this.yaw)).applyQuaternion(this.partQ);
    this.yaw = Math.atan2(d.x, d.z);
    const b = _v2.set(Math.sin(this.bodyYaw), 0, Math.cos(this.bodyYaw)).applyQuaternion(this.partQ);
    this.bodyYaw = Math.atan2(b.x, b.z);
    this.ejectToWorld(w, vel, 'thrown');
    this.ctx.events.emit('vibrate', { pattern: [80, 40, 80] });
  }

  private ejectToWorld(pos: THREE.Vector3, vel: THREE.Vector3, kind: 'thrown' | 'world'): void {
    this.wp.copy(pos);
    this.wv.copy(vel);
    this.seat = -1;
    this.windowSeat = false;
    this.mode = 'fall';
    this.fallTop = pos.y;
    this.landStage = 0;
    this.hist = 0;
    this.focusV.copy(pos);
    this.fallHook?.started?.(kind);
  }

  private stepOut(): void {
    const po = this.partOf(this.sec);
    if (!po || !this.cabin) return;
    const side = this.p.x >= 0 ? 1 : -1;
    const out = _v.set(side * (this.sample(this.cabin.halfW, this.p.z) + 2.5), this.cabin.floorY, this.p.z);
    const w = this.toWorld(out, new THREE.Vector3());
    const d = _v2.set(Math.sin(this.yaw), 0, Math.cos(this.yaw)).applyQuaternion(this.partQ);
    this.yaw = Math.atan2(d.x, d.z);
    w.y = this.surfaceAt(w.x, w.z);
    this.wp.copy(w);
    this.wv.set(0, 0, 0);
    this.mode = 'ground';
    this.onGround = true;
    this.landStage = 0;
    this.focusV.copy(w);
  }

  private updateWorld(dt: number, inp: ControlState): void {
    if (this.ragId >= 0) {
      this.updateRagdolled(dt, inp);
      return;
    }
    // ASK-T2: the rewind poses the walker while it scrubs (no steps, landings, hits)
    if (this.scrubbing) {
      this.focusV.copy(this.wp);
      return;
    }
    if (this.upOn) {
      this.auto.stop('moved');
      this.updatePlanet(dt, inp);
      return;
    }
    if (this.pup) {
      if (this.mode === 'ground' && this.pup.step(dt, this.wp)) {
        this.wv.set(0, 0, 0);
        this.onGround = true;
        this.inWater = false;
        this.jumpHeld = inp.jump;
        this.focusV.copy(this.wp);
        return;
      }
      this.setPuppet(null);
    }
    const W = CONFIG.walk;
    const wp = this.wp, wv = this.wv;
    let gy = this.surfaceAt(wp.x, wp.z);
    const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
    let mx = -fz * inp.moveX + fx * inp.moveY;
    let mz = fx * inp.moveX + fz * inp.moveY;
    const ml = len2(mx, mz);
    if (ml > 1) {
      mx /= ml;
      mz /= ml;
    }
    if (this.mode === 'fall') {
      const y0 = wp.y;
      if (!this.fallHook?.fall?.(dt, inp)) {
        // ASK-T2 (world tilt): fall along CONFIG.physics.gravityDir (straight down by default)
        const gw = gWalk(this.ctx, wp) * dt, gd = gravityDir();
        wv.x += gd.x * gw;
        wv.y += gd.y * gw;
        wv.z += gd.z * gw;
        const sp = wv.length();
        wv.multiplyScalar(1 / (1 + W.airDrag * sp * dt));
        wv.x += mx * W.skydiveSteer * dt;
        wv.z += mz * W.skydiveSteer * dt;
        wp.addScaledVector(wv, dt);
      }
      // C07: the surface under the new position, roofs / props / parked cars included (land on a rooftop)
      let sy = this.surfaceAt(wp.x, wp.z);
      if (wp.y < y0 + 0.01) {
        const roof = this.roofBetween(wp.x, wp.z, y0 + 0.4, Math.min(wp.y, sy) - 0.05);
        if (roof > sy) {
          sy = roof;
          this.inWater = false;
        }
      }
      if ((this.mode as Mode) === 'fall' && wp.y <= sy) this.land(sy);
    } else {
      if (this.landStage > 0) {
        this.landT += dt;
        wv.x = approach(wv.x, 0, 8 * dt);
        wv.z = approach(wv.z, 0, 8 * dt);
        mx = mz = 0;
      }
      // T7 hook (X03): a heavy gun firing on foot (the minigun) slows the walker (ctx.weapons.moveK, 1 = none)
      const gunK = this.ctx.weapons?.moveK ?? 1;
      const sz = this.sz;
      const slow = (this.inWater ? 0.5 : 1) * gunK * Math.pow(sz, 0.75);
      let speed = (inp.run ? W.run : W.walk) * W.outsideMul * slow;
      let acc = W.accel * Math.max(1, Math.sqrt(sz)) * dt;
      // FR-0003: he walks by himself
      if (this.landStage === 0 && this.auto.step(dt, wp.x, wp.y, wp.z, sz, slow, inp)) {
        mx = Math.sin(this.auto.yaw);
        mz = Math.cos(this.auto.yaw);
        speed = this.auto.speed;
        acc = this.auto.accel * dt;
      }
      if (this.landStage === 0) {
        wv.x = approach(wv.x, mx * speed, acc);
        wv.z = approach(wv.z, mz * speed, acc);
      }
      // buildings / props in the way (knee-high ray)
      const hs = len2(wv.x, wv.z);
      if (hs > 0.05) {
        const o = _v.set(wp.x, wp.y + 0.5 * sz, wp.z);
        const d = _v2.set(wv.x / hs, 0, wv.z / hs);
        const hit = this.ctx.physics.raycast(o, d, hs * dt + R * sz + 0.05);
        if (hit) {
          wv.x = 0;
          wv.z = 0;
        }
      }
      // C07: stand on roofs / props / parked cars (rooftop landings, walking a roof); falling off one = a base jump
      const roof = this.roofBetween(wp.x, wp.z, wp.y + 0.6 * sz, wp.y - 1.2 * Math.max(1, sz));
      if (roof > gy) {
        gy = roof;
        this.inWater = false;
      }
      // T8-N07: the tide's pile under you carries you along (crowd-surf); jump / walk off its edge
      this.carried = false;
      if (this.carrier && this.landStage === 0 && this.carrier(wp.x, wp.z, wp.y, _carry) && _carry.y > gy - 0.05 && wp.y < _carry.y + 1.2) {
        gy = _carry.y;
        this.inWater = false;
        this.carried = true;
        wp.x += _carry.vx * dt;
        wp.z += _carry.vz * dt;
      }
      const airborne = wp.y > gy + 0.02 || wv.y > 0;
      if (airborne && wv.y < -6 && wp.y - gy > 12 * Math.max(1, sz) && this.landStage === 0 && this.fallHook) {
        this.mode = 'fall';
        this.fallTop = wp.y;
        this.fallHook.started?.('world');
        this.jumpHeld = inp.jump;
        this.focusV.copy(wp);
        return;
      }
      // ASK-T2 (world tilt): a hard tilt (≥ ~25°, sideways or upside down) throws you off your feet: the ragdoll then
      // falls along the tilted gravity (T2's ragdoll hook); get up and it takes you again after a short grace
      const gd = gravityDir();
      if (this.tiltGrace > 0) this.tiltGrace -= dt;
      if (this.landStage === 0 && this.tiltGrace <= 0 && toppleAmount() >= 1 && !this.inWater) {
        const gk = gWalk(this.ctx, wp) * 0.35;
        if (this.toRagdoll(wv.x + gd.x * gk, Math.max(1.2, wv.y + gd.y * gk), wv.z + gd.z * gk, 'other')) {
          this.focusV.copy(wp);
          return;
        }
      }
      if (airborne || gd.y > -0.2) {
        const gw = gWalk(this.ctx, wp) * dt;
        wv.x += gd.x * gw;
        wv.y += gd.y * gw;
        wv.z += gd.z * gw;
      } else {
        wv.y = 0;
        if (inp.jump && !this.jumpHeld && this.landStage === 0 && !this.inWater) wv.y = W.jump * Math.sqrt(sz);
      }
      wp.addScaledVector(wv, dt);
      if (wp.y < gy) {
        if (wv.y < -(sz >= 2.5 ? 4 : W.hardLanding)) this.land(gy); // Gulliver: a giant's every landing thuds
        wp.y = gy;
        if (wv.y < 0) wv.y = 0;
      }
      this.onGround = wp.y <= gy + 0.02;
      this.landSequence();
    }
    this.jumpHeld = inp.jump;
    this.focusV.copy(wp);
    this.checkHits();
  }

  /** Landing sequence: fall flat → lie a moment → get up. */
  private landSequence(): void {
    if (this.landStage === 1 && (this.avatar?.clipDone ?? true) && this.landT > 0.6) {
      this.landStage = 2;
      this.landT = 0;
      this.avatar?.play('lieBack', 0.15);
    } else if (this.landStage === 2 && this.landT > 0.9) {
      this.landStage = 3;
      this.landT = 0;
      this.avatar?.play('getUpBack', 0.15, 1, true);
    } else if (this.landStage === 3 && ((this.avatar?.clipDone ?? true) || this.landT > 2.6)) {
      this.landStage = 0;
      if (this.ragShift !== 0) {
        // the get-up clip ends standing a little away from its origin: move the origin there (no pop)
        const s = Math.sin(this.bodyYaw) * this.ragShift, c = Math.cos(this.bodyYaw) * this.ragShift;
        if (this.upOn) this.wp.addScaledVector(this.fxV, s).addScaledVector(this.fzV, c);
        else {
          this.wp.x += s;
          this.wp.z += c;
        }
        this.ragShift = 0;
        this.avatar?.play('idle', 0, 1, true);
      }
    }
  }

  // ───────────────────────────── C03: player ragdoll ─────────────────────────────
  /** Throw the player as a ragdoll (velocity m/s LOCAL). False when ragdolls are off / busy. */
  private toRagdoll(vx: number, vy: number, vz: number, source: RagdollSource, hitY = -1): boolean {
    const rd = this.ctx.ragdolls;
    const a = this.avatar;
    if (!rd || this.ragId >= 0 || this.mode === 'cabin' || this.mode === 'off' || !a?.appearance) return false;
    this.bodyMatrix(_m, 1);
    const ref = { id: -1 };
    const id = rd.launch({
      look: a.appearance,
      scale: (a.appearance.scale ?? 1) * this.sz,
      from: { matrix: _m, clip: a.clipId ?? 0, t: a.clipTime ?? 0 },
      velocity: { x: vx, y: vy, z: vz },
      spin: { x: (Math.random() - 0.5) * 6, y: (Math.random() - 0.5) * 4, z: (Math.random() - 0.5) * 6 },
      hit: hitY >= 0 ? { point: this.aboveFeet(hitY, _pl) } : undefined,
      source,
      owner: {
        kind: 'player',
        lieTime: 1.5,
        onReturn: (r) => this.ragReturn(ref.id, r),
        onLost: () => this.ragReturn(ref.id, null),
      },
    });
    if (id < 0) return false;
    ref.id = id;
    this.ragId = id;
    this.auto.stop('knocked');
    this.setPuppet(null);
    this.ragT = 0;
    this.landStage = 0;
    this.ragShift = 0;
    this.wv.set(0, 0, 0);
    this.mode = 'ground';
    a.visible = false;
    this.ctx.events.emit('vibrate', { pattern: [120, 40, 80] });
    return true;
  }

  /** The ragdoll hands the player back: get up from its lie pose (or stand, after a reset / when lost). */
  private ragReturn(id: number, r: RagdollReturn | null): void {
    if (this.ragId !== id) return;
    this.ragId = -1;
    this.wv.set(0, 0, 0);
    this.tiltGrace = 1.6;
    if (this.mode === 'off') return;
    this.mode = 'ground';
    if (!r) {
      this.landStage = 0;
      if (!this.upOn) this.wp.y = this.surfaceAt(this.wp.x, this.wp.z);
      return;
    }
    if (this.upOn) {
      // ASK-T2-mxrcnaro: on a planet the ragdoll lies on the sphere: its world yaw → the frame
      this.wp.set(r.x, r.y, r.z);
      this.transport();
      const f = r.fwd;
      const a = f ? f.x * this.fxV.x + f.y * this.fxV.y + f.z * this.fxV.z : 0, c = f ? f.x * this.fzV.x + f.y * this.fzV.y + f.z * this.fzV.z : 0;
      this.bodyYaw = a * a + c * c > 1e-6 ? Math.atan2(a, c) : this.worldToFrameYaw(r.yaw);
    } else {
      this.wp.set(r.x, Math.max(r.y, this.surfaceAt(r.x, r.z) - 0.05), r.z);
      this.bodyYaw = r.yaw;
    }
    if (r.standing) {
      this.landStage = 0;
      this.avatar?.play('idle', 0, 1, true);
      return;
    }
    this.landStage = 3;
    this.landT = 0;
    this.ragShift = (r.front ? -0.3 : 0.42) * (this.avatar?.appearance?.scale ?? 1) * this.sz;
    this.avatar?.play(r.front ? 'getUpFront' : 'getUpBack', 0, 1, true);
  }

  /** Drop the ragdoll without a return (new placement, leaving the world modes). */
  private endRagdoll(): void {
    if (this.ragId < 0) return;
    this.ctx.ragdolls?.release(this.ragId);
    this.ragId = -1;
    this.landStage = 0;
    this.ragShift = 0;
  }

  /** While ragdolled: the focus (camera, streaming) rides the pelvis; any key gets you up after a moment. */
  private updateRagdolled(dt: number, inp: ControlState): void {
    const rd = this.ctx.ragdolls;
    if (!rd || !rd.pelvisOf(this.ragId, _v)) {
      this.ragId = -1;
      this.landStage = 0;
      return;
    }
    this.ragT += dt;
    this.focusV.copy(_v);
    if (this.upOn) this.wp.copy(_v);
    else this.wp.set(_v.x, this.surfaceAt(_v.x, _v.z), _v.z);
    const anyKey = Math.abs(inp.moveX) + Math.abs(inp.moveY) > 0.3 || inp.jump;
    if (this.ragT > 1.5 && anyKey) rd.standUp(this.ragId);
    this.jumpHeld = inp.jump;
  }

  /** Run over: anything fast (car, truck, plane, flying prop) overlapping the body → ragdoll with its velocity. */
  private checkHits(): void {
    if (this.ragId >= 0 || !this.ctx.ragdolls || this.landStage > 0 || this.sz >= 2.5 || this.sz < 0.6) return; // giants: cars hit the shin capsule; tiny: under everything
    this.ragBall ??= new RAPIER.Ball(0.5);
    this.aboveFeet(0.9, _v3);
    _hp.x = _v3.x;
    _hp.y = _v3.y;
    _hp.z = _v3.z;
    this.ragHit = false;
    try {
      this.ctx.physics.world.intersectionsWithShape(_hp, _hr, this.ragBall, this.onHitCollider, undefined, HIT_GROUPS);
    } catch {
      return;
    }
    if (!this.ragHit) return;
    const v = this.ragHitV;
    if (this.upOn) {
      // ASK-T2-mxrcnaro: thrown up along the planet's up
      const u = this.upV;
      const vn = v.dot(u);
      const sp = Math.sqrt(Math.max(0, v.lengthSq() - vn * vn));
      const k = Math.max(vn, 0) - vn * 0.95 + Math.min(9, 2.5 + sp * 0.17);
      this.toRagdoll(v.x * 0.95 + u.x * k, v.y * 0.95 + u.y * k, v.z * 0.95 + u.z * k, 'car', 0.5);
      this.ctx.events.emit('npcHit', { position: this.aboveFeet(0.9, _v), speed: sp });
      return;
    }
    const sp = len2(v.x, v.z);
    this.toRagdoll(v.x * 0.95, Math.max(v.y, 0) + Math.min(9, 2.5 + sp * 0.17), v.z * 0.95, 'car', 0.5);
    this.ctx.events.emit('npcHit', { position: _v.set(this.wp.x, this.wp.y + 0.9, this.wp.z), speed: sp });
  }

  /** A blast near the player on foot (not their own self-destruct, which has its own skydive throw). */
  private onBlast(pos: THREE.Vector3, radius: number): void {
    if ((this.mode !== 'ground' && this.mode !== 'fall') || this.ragId >= 0 || !this.ctx.ragdolls || this.scrubbing) return;
    const dx = this.wp.x - pos.x, dy = this.wp.y + 0.9 - pos.y, dz = this.wp.z - pos.z;
    const d = len3(dx, dy, dz);
    if (d < 1.5 || d > radius * 1.1) return;
    if (this.sz >= 2.5 && radius < 5 * this.sz) return; // Gulliver: small blasts don't move a giant
    const f = Math.pow(Math.max(0, 1 - d / (radius * 1.1)), 0.7);
    const sp = blastSpeed(radius) * f + 3;
    if (this.upOn) {
      // ASK-T2-mxrcnaro: away from the blast + a lift along the planet's up
      const u = this.upV, k = Math.max(0, (dx * u.x + dy * u.y + dz * u.z) / d) * sp + sp * 0.5;
      this.toRagdoll(this.wv.x + (dx / d) * sp + u.x * k, this.wv.y + (dy / d) * sp + u.y * k, this.wv.z + (dz / d) * sp + u.z * k, 'blast');
      return;
    }
    this.toRagdoll(this.wv.x + (dx / d) * sp, this.wv.y + Math.max(0, dy / d) * sp + sp * 0.5, this.wv.z + (dz / d) * sp, 'blast');
  }

  private land(gy: number): void {
    const { ctx } = this;
    const impact = -this.wv.y;
    const fell = Math.max(0, this.fallTop - gy);
    // C07: a flared canopy / a soft touch-down: on the feet
    if (this.mode === 'fall' && this.fallHook?.land?.(impact, this.inWater, gy)) {
      this.wp.y = gy;
      this.mode = 'ground';
      this.wv.y = 0;
      this.landStage = 0;
      this.onGround = true;
      return;
    }
    this.wp.y = gy;
    this.mode = 'ground';
    // C03: a landing above 25 m/s is a ragdoll slam (bounce, crumple, get up)
    if (this.sz >= 2.5) {
      // Gulliver: a giant lands on its feet and keeps striding (src/features/gulliver hears the thud: `giantLanded`)
      this.wv.y = 0;
      this.landStage = 0;
      this.giantLanded = impact;
      return;
    }
    if (!this.inWater && impact > 25 && this.toRagdoll(this.wv.x, this.wv.y, this.wv.z, 'fall')) {
      ctx.fx.dust(this.wp, Math.min(3, 0.8 + impact / 20), 0xcbb89a);
      this.shakeT = 0.6;
      this.shakeK = Math.min(1.2, impact / 40);
      if (fell > 30) ctx.events.emit('toast', { text: `💥 Fell ${Math.round(fell)} m — still invincible`, ms: 2200 });
      return;
    }
    if (this.inWater) {
      ctx.fx.splash?.({ position: this.wp.clone().setY(gy + 1.15), velocity: this.wv.clone(), size: Math.min(3, 0.8 + impact / 15) });
      this.wv.set(0, 0, 0);
      this.landStage = 0;
    } else if (impact > CONFIG.walk.hardLanding) {
      ctx.fx.dust(this.wp, Math.min(3, 0.8 + impact / 20), 0xcbb89a);
      this.shakeT = 0.6;
      this.shakeK = Math.min(1.2, impact / 40);
      ctx.events.emit('vibrate', { pattern: [90, 30, 60] });
      this.wv.set(0, 0, 0);
      this.landStage = 1;
      this.landT = 0;
      this.avatar?.play('fallBack', 0.05, 1, true);
    } else this.wv.y = 0;
    if (fell > 30) ctx.events.emit('toast', { text: `💥 Fell ${Math.round(fell)} m — still invincible`, ms: 2200 });
  }

  // ───────────────────────────── avatar + camera ─────────────────────────────
  private updateAvatar(dt: number): void {
    const a = this.avatar;
    if (!a) return;
    if (this.ragId >= 0) {
      a.visible = false; // the ragdoll draws the player
      if (this.gest) this.updateGesture(a, 0, dt);
      return;
    }
    a.visible = !this.firstPerson;
    // lit by the cabin lights inside (match the cabin shader), a faint fill outdoors at night
    const night = GLOBAL_UNIFORMS.uNight.value;
    a.setFill?.(this.mode === 'cabin' ? (0.1 + 0.6 * smoothstep(0.12, 0.6, night)) : 0.22 * night);
    const pup = this.pup;
    if (pup) {
      a.setCape?.(0);
      a.play(pup.clip, 0.2, pup.rate);
      a.setPose?.(pup.pose);
      this.bodyYaw = pup.yaw;
      this.bodyMatrix(_m, this.sz);
      a.setMatrix(_m);
      a.update(dt);
      return;
    }
    let vx: number, vz: number;
    if (this.mode === 'cabin') {
      vx = this.v.x;
      vz = this.v.z;
    } else if (this.upOn) {
      vx = this.tvx;
      vz = this.tvz;
    } else {
      vx = this.wv.x;
      vz = this.wv.z;
    }
    const sp = len2(vx, vz);
    // Gulliver: strides ∝ size (feet planted), thresholds on the scaled gait
    const szA = this.mode === 'cabin' ? 1 : this.sz;
    const szG = Math.pow(szA, 0.75);
    // C02 cape: hangs still standing, streams behind from a run on (√ curve: 6 m/s ≈ 0.55), falling = full
    a.setCape?.(Math.min(1, Math.sqrt((this.mode === 'fall' ? Math.max(sp, 20) : len3(vx, this.mode === 'cabin' ? 0 : this.wv.y, vz)) / 20)));
    if (this.gest && this.gestureBlock) this.updateGesture(a, sp, dt); // fell / knocked down: over at once
    // C07: the skydive feature poses the falling body (box position, dive, wingsuit, under the canopy)
    if (this.mode === 'fall' && this.fallHook?.pose?.(a, dt)) {
      a.update(dt);
      return;
    }
    if (this.strikeT > 0 && this.mode === 'cabin' && this.seat < 0) {
      // H06: the punch plays out (jab / hook), the body turns to the look
      this.bodyYaw = dampAngle(this.bodyYaw, this.yaw, 14, dt);
    } else if (this.mode === 'cabin' && this.seat >= 0) {
      this.bodyYaw = 0;
      a.play('sit', 0.25);
    } else if (this.mode === 'fall' || (this.mode === 'cabin' && (this.floating || this.stumbling))) {
      a.play('tumble', 0.2);
    } else if (this.mode === 'ground' && this.landStage > 0) {
      /* sequence clips set in updateWorld */
    } else if (this.mode === 'ground' && !this.onGround && (this.upOn ? this.vUp : this.wv.y) < -4) {
      a.play('tumble', 0.2);
    } else if (sp > 2.4 * szG) a.play('run', 0.2, (0.66 * sp) / (2.7 * szA));
    else if (sp > 0.15 * szG) a.play('walk', 0.2, (this.inWater ? 0.7 : 1) * Math.max(0.5, sp / (1.36 * szA)));
    else a.play('idle', 0.3);
    if (this.gest) this.updateGesture(a, sp, dt);
    if (sp > 0.3 && this.seat < 0 && this.landStage === 0) this.bodyYaw = dampAngle(this.bodyYaw, Math.atan2(vx, vz), 10, dt);
    _m.makeRotationY(this.bodyYaw);
    if (this.mode === 'cabin') {
      const po = this.partOf(this.sec);
      if (po) {
        _m.setPosition(_v.copy(this.p).sub(po.rest));
        _m2.multiplyMatrices(po.obj.matrixWorld, _m);
        a.setMatrix(_m2);
      }
    } else {
      this.bodyMatrix(_m, this.sz);
      a.setMatrix(_m);
    }
    a.update(dt);
  }

  private updateCamera(dt: number): void {
    const { ctx } = this;
    const W = CONFIG.walk;
    const cam = ctx.engine.camera;
    if (!this.camSaved) this.camSaved = { fov: cam.fov, near: cam.near };
    const cp = Math.cos(this.pitch);
    const dir = _v.set(Math.sin(this.yaw) * cp, Math.sin(this.pitch), Math.cos(this.yaw) * cp);
    const eye = _v2;
    let hookFov = 0; // C07: the skydive camera (freefall / wingsuit / canopy) places itself
    if (this.mode === 'cabin' && this.cabin) {
      const po = this.partOf(this.sec);
      if (!po) return;
      const cab = this.cabin;
      const ceil = this.sample(cab.ceil, this.p.z);
      const headroom = Math.min(1.75, ceil - cab.floorY - 0.02);
      if (this.firstPerson) {
        const ey = this.seat >= 0 ? W.sitEye : this.floating ? 0.9 : Math.min(W.eye, headroom - 0.1);
        eye.copy(this.p).setY(this.p.y + ey).addScaledVector(dir, this.seat >= 0 ? 0.02 : 0.1);
        this.applyBob(eye);
        // anti-noclip: the eye never leaves the cabin (walls, bins, ceiling, floor, closed ends)
        const c = this.chain;
        if (!c.openFront) eye.z = Math.min(eye.z, c.zMax - 0.12);
        if (!c.openRear) eye.z = Math.max(eye.z, c.zMin + 0.12);
        const inside = (c.openFront || eye.z < c.zMax) && (c.openRear || eye.z > c.zMin) && eye.z <= cab.frontZ && eye.z >= cab.rearZ;
        if (inside) {
          eye.y = Math.min(eye.y, this.sample(cab.ceil, eye.z) - 0.1);
          eye.y = Math.max(eye.y, cab.floorY + 0.25);
          const lim = (cab.halfWidthAt ? cab.halfWidthAt(eye.z, eye.y) : this.sample(cab.halfW, eye.z)) - 0.04;
          if (Math.abs(eye.x) > lim) eye.x = Math.sign(eye.x) * Math.max(0, lim);
        }
      } else {
        const tgt = _v3.copy(this.p).setY(this.p.y + (this.seat >= 0 ? 1.0 : 1.35));
        const c = this.chain;
        for (let t = 1; t >= 0.15; t -= 0.085) {
          eye.copy(tgt).addScaledVector(dir, -W.tpDist * t);
          eye.y += 0.3 * t;
          const zc = clamp(eye.z, cab.rearZ, cab.frontZ);
          const hw = this.sample(cab.halfW, zc);
          const top = this.sample(cab.ceil, zc) - 0.12;
          // overhead bins hang over the seats: high up, stay toward the aisle
          const lim = cab.halfWidthAt ? cab.halfWidthAt(zc, eye.y) - 0.15 : eye.y > cab.floorY + 1.4 ? hw * 0.55 : hw - 0.2;
          const insideZ = (c.openFront || eye.z < c.zMax - 0.2) && (c.openRear || eye.z > c.zMin + 0.2);
          if (Math.abs(eye.x) < lim && eye.y < top && eye.y > cab.floorY + 0.3 && insideZ) break;
        }
      }
      // local look rotation, then into the section's world frame
      _m.lookAt(eye, _v3.copy(eye).add(dir), UP);
      _q.setFromRotationMatrix(_m);
      po.obj.matrixWorld.decompose(_s, _q2, _v3);
      cam.quaternion.multiplyQuaternions(_q2, _q);
      cam.position.copy(eye).sub(po.rest).applyMatrix4(po.obj.matrixWorld);
    } else if (this.upOn) {
      this.planetCamera(cam);
    } else if (!(hookFov = this.mode === 'fall' && this.ragId < 0 ? (this.fallHook?.camera?.(cam, dt, this.firstPerson) ?? 0) : 0)) {
      const lying = this.landStage === 1 || this.landStage === 2;
      const rag = this.ragId >= 0;
      if (rag) {
        // C03: ragdolled: a wider third-person view around the tumbling pelvis
        const tgt = _v3.copy(this.focusV).setY(this.focusV.y + 0.35);
        eye.copy(tgt).addScaledVector(dir, -W.tpDistWorld * 1.45 * this.sz);
        eye.y += 1.1 * this.sz;
        const gy = this.surfaceAt(eye.x, eye.z) + 0.5;
        if (eye.y < gy) eye.y = gy;
      } else if (this.firstPerson) {
        const ey = (lying ? 0.35 : this.mode === 'fall' ? 0.9 : this.inWater ? 1.4 : W.eye) * this.sz;
        eye.copy(this.wp).setY(this.wp.y + ey).addScaledVector(dir, 0.1);
        this.applyBob(eye);
      } else {
        // T8-N07: crowd-surfing: a lower, closer camera riding on the hands
        const sk = this.surfK;
        const tgt = _v3.copy(this.wp).setY(this.wp.y + (1.2 - 0.55 * sk) * this.sz);
        eye.copy(tgt).addScaledVector(dir, -W.tpDistWorld * (1 - 0.25 * sk) * this.sz);
        eye.y += (0.5 - 0.35 * sk) * this.sz;
        const gy = this.surfaceAt(eye.x, eye.z) + (this.inWater ? 1.6 : 0.4);
        if (eye.y < gy) eye.y = gy;
      }
      _m.lookAt(eye, _v3.copy(eye).add(dir), UP);
      cam.quaternion.setFromRotationMatrix(_m);
      cam.position.copy(eye);
      // T8-N07: the hands roll you gently while you ride the tide
      this.surfK += ((this.carried ? 1 : 0) - this.surfK) * Math.min(1, dt * 2);
      if (this.surfK > 0.01) {
        const tt = this.clock;
        cam.rotateZ((Math.sin(tt * 1.3) * 0.07 + Math.sin(tt * 2.9 + 1) * 0.03) * this.surfK);
        cam.position.y += Math.sin(tt * 3.7) * 0.12 * this.surfK;
      }
    }
    if (this.shakeT > 0) {
      this.shakeT -= dt;
      const k = this.shakeK * Math.min(1, this.shakeT) * 0.12;
      cam.position.x += (Math.random() - 0.5) * k;
      cam.position.y += (Math.random() - 0.5) * k;
      cam.position.z += (Math.random() - 0.5) * k;
      if (this.shakeT <= 0) this.shakeK = 0;
    }
    const fov = hookFov > 0 ? hookFov : this.firstPerson && this.ragId < 0 ? W.fovFP : W.fovTP;
    const near = this.mode === 'cabin' ? 0.05 : 0.05 * Math.min(4, Math.max(0.25, this.sz)); // Gulliver
    if (Math.abs(cam.fov - fov) > 0.01 || Math.abs(cam.near - near) > 1e-4) {
      cam.fov = fov;
      cam.near = near;
      cam.updateProjectionMatrix();
    }
    cam.updateMatrixWorld();
    // the first-person hand
    const hand = this.hand;
    if (hand) {
      const show = this.firstPerson && this.seat < 0 && this.ragId < 0 && !(this.mode === 'ground' && this.landStage > 0);
      hand.root.visible = show;
      if (show) {
        const sp = this.mode === 'cabin' ? len2(this.v.x, this.v.z) : this.upOn ? len2(this.tvx, this.tvz) : len2(this.wv.x, this.wv.z);
        const runK = clamp((sp - W.walk * 1.05) / (W.walk * 0.5), 0, 1);
        const night = GLOBAL_UNIFORMS.uNight.value;
        const fill = this.mode === 'cabin' ? 0.1 + 0.6 * smoothstep(0.12, 0.6, night) : 0.22 * night;
        hand.update(cam, dt, this.bob, this.bobK, runK, this.floatK, fill);
      }
    }
  }

  /** ASK-T2-mxrcnaro: the outside camera on a planet (look yaw / pitch in the up frame, the frame's up on screen). */
  private planetCamera(cam: THREE.PerspectiveCamera): void {
    const W = CONFIG.walk;
    const u = this.upV;
    this.transport();
    const cp = Math.cos(this.pitch);
    const dir = _v.copy(this.fxV).multiplyScalar(Math.sin(this.yaw) * cp).addScaledVector(this.fzV, Math.cos(this.yaw) * cp).addScaledVector(u, Math.sin(this.pitch));
    const eye = _v2;
    const sz = this.sz;
    if (this.ragId >= 0) {
      const tgt = _v3.copy(this.focusV).addScaledVector(u, 0.35);
      eye.copy(tgt).addScaledVector(dir, -W.tpDistWorld * 1.45 * sz).addScaledVector(u, 1.1 * sz);
    } else if (this.firstPerson) {
      const lying = this.landStage === 1 || this.landStage === 2;
      eye.copy(this.wp).addScaledVector(u, (lying ? 0.35 : W.eye) * sz).addScaledVector(dir, 0.1);
      if (this.bobK >= 0.01) {
        const k = this.bobK;
        const s = Math.sin(this.bob) * 0.025 * k, c = Math.cos(this.yaw), sn = Math.sin(this.yaw);
        eye.addScaledVector(u, Math.sin(this.bob * 2) * 0.035 * k).addScaledVector(this.fxV, -c * s).addScaledVector(this.fzV, sn * s);
      }
    } else {
      const tgt = _v3.copy(this.wp).addScaledVector(u, 1.2 * sz);
      eye.copy(tgt).addScaledVector(dir, -W.tpDistWorld * sz).addScaledVector(u, 0.5 * sz);
    }
    // never under the feet plane (the sphere curves away from it: safe)
    const base = this.ragId >= 0 ? this.focusV : this.wp;
    const e = (eye.x - base.x) * u.x + (eye.y - base.y) * u.y + (eye.z - base.z) * u.z;
    if (e < 0.4 * sz) eye.addScaledVector(u, 0.4 * sz - e);
    _m.lookAt(eye, _v3.copy(eye).add(dir), u);
    cam.quaternion.setFromRotationMatrix(_m);
    cam.position.copy(eye);
  }

  /** Head bob while walking (user request): one up-down per step, a gentle side sway per stride. */
  private applyBob(eye: THREE.Vector3): void {
    if (this.bobK < 0.01) return;
    const k = this.bobK;
    const r = _v3.set(-Math.cos(this.yaw), 0, Math.sin(this.yaw));
    eye.y += Math.sin(this.bob * 2) * 0.035 * k;
    eye.addScaledVector(r, Math.sin(this.bob) * 0.025 * k);
  }

  /** Walk cycle for the bob and the hand: steps of ~0.9 m, at most ~5.5 steps a second. */
  private updateBob(dt: number): void {
    const cabin = this.mode === 'cabin';
    const sp = cabin ? len2(this.v.x, this.v.z) : this.upOn ? len2(this.tvx, this.tvz) : len2(this.wv.x, this.wv.z);
    const grounded = cabin ? this.seat < 0 && !this.floating && !this.stumbling : this.mode === 'ground' && this.onGround && this.landStage === 0;
    const want = grounded ? clamp(sp / 2.2, 0, 1) : 0;
    this.bobK += (want - this.bobK) * Math.min(1, dt * 6);
    this.bob += dt * Math.PI * Math.min(sp / 0.9, 5.5);
    const fl = cabin ? (this.floating || this.stumbling ? 1 : 0) : this.mode === 'fall' ? 1 : 0;
    this.floatK += (fl - this.floatK) * Math.min(1, dt * 4);
  }

  dispose(): void {
    this.avatar?.dispose();
    this.hand?.dispose();
    this.people.dispose();
  }
}
