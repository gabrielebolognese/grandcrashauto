import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import { len2, len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { DestructibleHandle } from '../damage/types';
import type { RagdollRayHit } from '../ragdolls/types';
import { firstPad, rumble } from '../slowmo/pad';
import { missileSystem } from '../weapons/compat';
import type { FleetVehicleHandle } from '../fleet/types';
import { CrushBalls } from './Balls';
import { HandCam, type HandCamMode } from './Cam';
import { CrownTwist, type CrownCand } from './Crown';
import { GH } from './config';
import { HandBody } from './Hand';
import { HandMesh } from './HandMesh';
import { blendPose, NP, PITCH, POSE_TABLE, ROLL, Skeleton, WRIST, type PoseName } from './Poses';
import { HandSound } from './Sound';

export type HandMove = 'idle' | 'grab' | 'hold' | 'flick' | 'slap' | 'press' | 'clap' | 'punch' | 'arrive' | 'leave';

/** ctx.features.godhand */
export interface GodHandApi {
  readonly active: boolean;
  readonly size: number;
  readonly pose: PoseName;
  readonly held: string | null;
  readonly move: HandMove;
  /** Toggle (F3): Become the hand / leave it. Report text. */
  toggle(): string;
  grab(what?: string): string;
  /** Release; with a velocity (LOCAL m/s) = an aimed throw. */
  release(vx?: number, vy?: number, vz?: number): string;
  flick(dir?: THREE.Vector3): string;
  slap(): string;
  press(on: boolean): string;
  clap(): string;
}

/** A thing the hand can take: a body (car, bus, prop, sky plane) or a handful of people. */
interface Cand {
  body: number;
  collider: number;
  mass: number;
  radius: number;
  sky: SkyPlane | null;
  people: boolean;
  readonly point: THREE.Vector3;
  label: string;
}

interface Grip {
  body: number;
  mass: number;
  radius: number;
  sky: SkyPlane | null;
  linDamp: number;
  angDamp: number;
  grav: number;
  ccd: boolean;
  rags: number[];
  t: number;
  label: string;
}

interface Thrown {
  body: number;
  mass: number;
  readonly prev: THREE.Vector3;
  t: number;
  ccd: boolean;
}

interface Dive {
  kind: 'grab' | 'flick' | 'slap' | 'punch';
  t: number;
  readonly target: THREE.Vector3;
  cand: Cand | null;
  /** flick: the hand-local tip offset the target is measured from. */
  readonly tipOff: THREE.Vector3;
}

const UP = new THREE.Vector3(0, 1, 0);
const GRAB_FILTER = groups(G.ALL, G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLAYER | G.PLANE);
const GROUND_FILTER = groups(G.ALL, G.WORLD);
const SOLID_FILTER = groups(G.ALL, G.WORLD | G.PARKED | G.PROP | G.PLANE);
const PUSH_BITS = G.PROP | G.PARKED | G.DEBRIS | G.PLAYER | G.NPC;
const SIZE_STEPS = [30, 60, 120, 240, 400];
const RING = 16;
const TWIST_RUMBLE = 900;

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _t = new THREE.Vector3();
const _a = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _ndc = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _bt = { x: 0, y: 0, z: 0 };
const _bv = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _hits: DestructibleHandle[] = [];

/**
 * T2-N04 · Hand of God (T2). You ARE a 120 m hand of light reaching down from the clouds: point it over anything
 * (mouse / right stick / one finger), and grab + throw, flick, slap, press, clap, punch. A Playable (`god.hand`, mode
 * 'godhand'): F3 / Become / `hand on` swaps you in (1.5 s arrival down a god ray), F3 / R / pad B / ✕ / Become anything
 * else leaves (the hand rises; you are what you were, at the hand's last ground point).
 * Physics: one kinematic body (HandBody) driven by a critically damped spring at 60 Hz (fixedUpdate), the held body
 * by a PD spring to the fist point (no joint), thrown bodies tracked for one D01 impact each.
 */
export class GodHand implements FeatureSystem, GodHandApi {
  readonly name = 'godhand';
  readonly playable: Playable;
  private readonly mesh: HandMesh;
  private readonly hb: HandBody;
  readonly cam: HandCam;
  private readonly sound: HandSound;
  private readonly sk = new Skeleton(1);
  private readonly sk2 = new Skeleton(-1);
  private readonly cur = Float32Array.from(POSE_TABLE.open);
  private readonly cur2 = Float32Array.from(POSE_TABLE.clap);
  private poseName: PoseName = 'open';
  private poseHoldT = 0;
  private on = false;
  private S = GH.size;
  private sizeBase = GH.size;
  private big = false;
  reach = GH.reach;
  // the hand (LOCAL): spring state + the previous fixed step (render interpolation)
  private readonly P = new THREE.Vector3();
  private readonly V = new THREE.Vector3();
  private readonly Pprev = new THREE.Vector3();
  private readonly Q = new THREE.Quaternion();
  private readonly Qprev = new THREE.Quaternion();
  private readonly T = new THREE.Vector3();
  private yaw = 0;
  private pitchAdd = 0;
  // aim: the ground point the hand hovers over
  private readonly aim = new THREE.Vector3();
  private readonly under = new THREE.Vector3();
  private aimSrc: 'mouse' | 'touch' | 'pad' | 'cmd' = 'mouse';
  private mx = -1;
  private my = -1;
  private mouseMoved = false;
  private mouseL = false;
  private mouseR = false;
  private mouseRWas = false;
  private midDrag = false;
  private wheel = 0;
  private touches: { id: number; x: number; y: number }[] = [];
  private pinch = 0;
  private padRB = false;
  private padLB = false;
  private grabHeld = false;
  private upWas = false;
  private readonly offsInput: (() => void)[] = [];
  private readonly offs: (() => void)[] = [];
  // moves
  private dive: Dive | null = null;
  private readonly diveObj: Dive = { kind: 'grab', t: 0, target: new THREE.Vector3(), cand: null, tipOff: new THREE.Vector3() };
  private grip: Grip | null = null;
  private readonly cand: Cand = { body: -1, collider: -1, mass: 0, radius: 1, sky: null, people: false, point: new THREE.Vector3(), label: '' };
  private readonly thrown: Thrown[] = [];
  private contactsOffT = 0;
  private flickCd = 0;
  private flickPend = false;
  private readonly flickDir = new THREE.Vector3();
  private clapCd = 0;
  private clapT = -1;
  private clapHit = false;
  private readonly clapC = new THREE.Vector3();
  private readonly clapR = new THREE.Vector3();
  private clapAir = false;
  private pressing = false;
  private pressT = 0;
  private pressTick = 0;
  private pressId = -1;
  private pressOn = 0;
  private pressGlass = false;
  private arriveT = -1;
  private leaveT = -1;
  private leaveBusy = false;
  /** performance.now() of a `hand on` that came while a G02 teleport was landing (0 = none): it comes down after. */
  private pendingOn = 0;
  private prevId = 'car';
  private lastOther = 'car';
  private sweepT = 0;
  private stats = { grabs: 0, throws: 0, flicks: 0, slaps: 0, presses: 0, claps: 0, punches: 0, impacts: 0 };
  // velocity ring buffer (fixed steps, game time): x, y, z, t
  private readonly ring = new Float64Array(RING * 4);
  private ringN = 0;
  private ringI = 0;
  private clock = 0;
  // queries
  private readonly qCols: number[] = [];
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  private readonly rh: RagdollRayHit = { id: -1, point: new THREE.Vector3(), normal: new THREE.Vector3(), distance: 0, owner: null };
  /** Director subject for big throws. */
  private readonly proxy = new THREE.Object3D();
  private followBody = -1;
  private readonly focusV = new THREE.Vector3();
  private slowT = 0;
  private clapSlowT = 0;
  private glowK = 1;
  private lastMove: HandMove = 'idle';
  // N04-b: the crown twist-off, the clap's crushed balls, the cloud hole over the arm
  private readonly crown: CrownTwist;
  private readonly balls: CrushBalls;
  private readonly crownCand: CrownCand = { set: '', lot: -1, top: new THREE.Vector3(), height: 0 };
  private crownDive = false;
  private yawAdd = 0;
  private holeT = 0;
  private readonly holeAt = new THREE.Vector3();
  private readonly fleetNear: FleetVehicleHandle[] = [];

  constructor(private readonly ctx: GameContext) {
    this.mesh = new HandMesh(ctx);
    this.hb = new HandBody(ctx);
    this.cam = new HandCam(ctx);
    this.sound = new HandSound(ctx);
    this.crown = new CrownTwist(ctx, this.sound);
    this.balls = new CrushBalls(ctx);
    this.playable = this.makePlayable();
    const inp = ctx.input;
    const M = ['godhand'] as const;
    const live = () => this.on;
    inp.registerAction('godhand.toggle', { label: 'Hand of God on / off', keys: ['F3'], modes: 'all' });
    inp.registerAction('godhand.grab', { label: 'Hand: grab (hold) · let go = throw (mouse: hold left · pad RB)', touch: 'r1', modes: M, kind: 'hold', when: live });
    inp.registerAction('godhand.flick', { label: 'Hand: flick (mouse: right · pad LB)', touch: 'r2', modes: M, when: live });
    inp.registerAction('godhand.slap', { label: 'Hand: slap', keys: ['KeyQ'], pad: ['INTERACT'], touch: 'r3', modes: M, when: live });
    inp.registerAction('godhand.press', { label: 'Hand: press down (hold)', keys: ['KeyE'], pad: ['EXPLODE', 'RESET'], touch: 'r4', modes: M, kind: 'hold', when: live });
    inp.registerAction('godhand.clap', { label: 'Hand: clap (keyboard: Space)', pad: ['BOOST'], touch: 'r5', modes: M, when: live });
    inp.registerAction('godhand.leave', { label: 'Hand: leave (also F3 / R)', pad: ['BRAKE'], touch: 'r6', modes: M, when: live });
    inp.registerAction('godhand.size', { label: 'Hand: size 30 · 60 · 120 · 240 · 400 m', keys: ['KeyG'], pad: ['SPECIAL3'], modes: M, when: live });
    inp.registerAction('godhand.turnL', { label: 'Hand camera: turn left', keys: ['KeyV'], pad: ['SPECIAL1'], modes: M, when: live });
    inp.registerAction('godhand.turnR', { label: 'Hand camera: turn right', keys: ['KeyB'], pad: ['SPECIAL2'], modes: M, when: live });
    // the raw triggers raise / lower (analog): claiming them keeps `up` (Space = clap) keyboard-only
    inp.registerAction('godhand.raise', { label: 'Hand: raise (wheel up · pad RT)', pad: ['UP'], modes: M, kind: 'hold', when: live });
    inp.registerAction('godhand.lower', { label: 'Hand: lower (wheel down · Ctrl · pad LT)', pad: ['DOWN'], modes: M, kind: 'hold', when: live });
    const ui = ctx.ui;
    ui.addButton({ id: 'godhand.grab', slot: 'r1', label: 'GRAB', icon: '✊', modes: M, touchOnly: true, action: 'godhand.grab' });
    ui.addButton({ id: 'godhand.flick', slot: 'r2', label: 'FLICK', icon: '👆', modes: M, touchOnly: true, onPress: () => this.flick() });
    ui.addButton({ id: 'godhand.slap', slot: 'r3', label: 'SLAP', icon: '✋', modes: M, touchOnly: true, onPress: () => this.slap() });
    ui.addButton({ id: 'godhand.press', slot: 'r4', label: 'PRESS', icon: '⬇', modes: M, touchOnly: true, action: 'godhand.press' });
    ui.addButton({ id: 'godhand.clap', slot: 'r5', label: 'CLAP', icon: '👏', modes: M, touchOnly: true, onPress: () => this.clap(), progress: () => (this.clapCd > 0 ? 1 - this.clapCd / GH.clapCooldown : -1) });
    ui.addButton({ id: 'godhand.leave', slot: 'r6', label: 'LEAVE', icon: '✕', modes: M, touchOnly: true, onPress: () => this.leave() });
    ui.setMoveStick?.('godhand', false);
  }

  // ───────────────────────────── API ─────────────────────────────
  get active(): boolean {
    return this.on;
  }
  get size(): number {
    return this.S;
  }
  get pose(): PoseName {
    return this.poseName;
  }
  get held(): string | null {
    return this.grip ? this.grip.label : null;
  }
  get move(): HandMove {
    if (this.leaveT >= 0) return 'leave';
    if (this.arriveT >= 0) return 'arrive';
    if (this.clapT >= 0) return 'clap';
    if (this.pressing) return 'press';
    if (this.dive) return this.dive.kind;
    if (this.grip) return 'hold';
    return 'idle';
  }
  get thrownCount(): number {
    return this.thrown.length;
  }

  init(): void {
    const { ctx } = this;
    this.mesh.init();
    this.balls.init();
    this.proxy.name = 'godhand.subject';
    this.proxy.userData.owner = 'godhand';
    ctx.engine.scene.add(this.proxy);
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.onShift(delta.x, delta.z)),
      ctx.events.on('physicsBudget.cleanup', () => {
        this.thrown.length = 0;
        if (this.grip && this.grip.body === this.crown.handle) this.grip = null;
        this.crown.clear();
        this.balls.clear();
      }),
    );
    // F3 is the browser's find: the registered key already prevents it; the canvas gets our pointer listeners
    this.listen();
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    for (const f of this.offsInput) f();
    this.offsInput.length = 0;
    if (this.on) this.exitHand();
    this.crown.clear();
    this.balls.dispose();
    this.mesh.dispose();
    this.hb.dispose();
    this.sound.dispose();
    this.proxy.removeFromParent();
  }

  // ───────────────────────────── playable ─────────────────────────────
  private makePlayable(): Playable {
    const self = this;
    return {
      id: 'god.hand',
      mode: 'godhand',
      enter(h: Handoff) {
        self.enterHand(h);
      },
      exit(): Handoff {
        return self.exitHand();
      },
      place(h: Handoff) {
        self.placeHand(h);
      },
      handoff(out: Handoff): Handoff {
        return self.fillHandoff(out);
      },
      get focus() {
        return self.on ? self.focusV.set(self.P.x, self.under.y, self.P.z) : null;
      },
      explode() {
        self.punch();
      },
      reset() {
        self.leave();
      },
      interact() {
        return false;
      },
      crashed: false,
    };
  }

  private fillHandoff(out: Handoff): Handoff {
    out.position.set(this.P.x, this.groundAt(this.P.x, this.P.z), this.P.z);
    out.velocity.set(0, 0, 0);
    out.yaw = this.yaw;
    out.pitch = 0;
    out.agl = 0;
    out.grounded = true;
    return out;
  }

  private enterHand(h: Handoff): void {
    const { ctx } = this;
    this.prevId = this.lastOther && this.lastOther !== 'god.hand' ? this.lastOther : 'car';
    this.on = true;
    this.S = this.targetSize();
    this.reach = THREE.MathUtils.clamp(this.reach, GH.reachMin, GH.reachMax);
    const gx = h.position.x;
    const gz = h.position.z;
    const gy = this.groundAt(gx, gz);
    this.aim.set(gx, gy, gz);
    this.under.copy(this.aim);
    this.aimSrc = 'cmd';
    this.yaw = Number.isFinite(h.yaw) ? h.yaw : 0;
    this.cam.yaw = this.yaw;
    this.cam.pivot.copy(this.aim);
    this.cam.mode = this.cam.mode ?? 'high';
    this.cam.snap();
    this.P.set(gx, gy + this.reach + GH.arrivalFrom, gz);
    this.Pprev.copy(this.P);
    this.V.set(0, 0, 0);
    this.cur.set(POSE_TABLE.open);
    this.setPose('open');
    this.makeQ(this.Q);
    this.Qprev.copy(this.Q);
    this.hb.build(this.P, this.Q, this.S);
    this.sk.update(this.cur, _v.set(0, 1, 0), 4);
    this.hb.pose(this.sk, this.S);
    this.ringN = 0;
    this.holeT = 0;
    this.arriveT = 0;
    this.leaveT = -1;
    this.leaveBusy = false;
    this.dive = null;
    this.clapT = -1;
    this.pressing = false;
    ctx.cameraRig.setMode('chase');
    ctx.cameraRig.yield?.('godhand', true);
    this.sound.choir();
    ctx.events.emit('toast', { text: '✋ Hand of God · mouse = move · hold left = grab, let go = throw · right flick · Q slap · E press · Space clap · F3 leave', ms: 4200 });
  }

  private exitHand(): Handoff {
    const { ctx } = this;
    const out: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
    this.fillHandoff(out);
    if (this.grip) this.drop();
    this.pressOff();
    this.dive = null;
    this.clapT = -1;
    this.arriveT = -1;
    this.leaveT = -1;
    this.on = false;
    this.hb.dispose();
    this.mesh.hide();
    ctx.cameraRig.yield?.('godhand', false);
    ctx.game.holdTimeScale('godhand', null);
    ctx.game.holdTimeScale('godhand.clap', null);
    this.slowT = this.clapSlowT = 0;
    this.grabHeld = this.mouseL = this.mouseR = false;
    this.touches.length = 0;
    return out;
  }

  private placeHand(h: Handoff): void {
    const gy = this.groundAt(h.position.x, h.position.z);
    const dx = h.position.x - this.P.x;
    const dz = h.position.z - this.P.z;
    this.aim.set(h.position.x, gy, h.position.z);
    this.under.copy(this.aim);
    this.aimSrc = 'cmd';
    this.cam.pivot.copy(this.aim);
    this.cam.snap();
    this.P.set(h.position.x, gy + this.reach, h.position.z);
    this.Pprev.copy(this.P);
    this.V.set(0, 0, 0);
    this.ringN = 0;
    this.hb.place(this.P, this.Q);
    // a held body comes along
    const b = this.grip ? this.bodyOf(this.grip.body) : null;
    if (b) {
      const t = b.translation(_bt);
      b.setTranslation({ x: t.x + dx, y: this.P.y - this.S * 0.12, z: t.z + dz }, true);
    }
  }

  // ───────────────────────────── commands / buttons ─────────────────────────────
  toggle(): string {
    const { ctx } = this;
    if (this.on) return this.leave();
    if (ctx.game.state !== 'driving') return 'error: the hand comes down in play, not in menus';
    if (ctx.features.teleport?.busy) {
      if (this.pendingOn) {
        this.pendingOn = 0;
        return 'the hand stays in the clouds';
      }
      // Become refuses while a warp lands (slow machines: longer than a bookmark waits) → come down right after it
      this.pendingOn = performance.now();
      return '✋ the hand comes down as soon as the teleport lands';
    }
    this.pendingOn = 0;
    const b = ctx.features.become;
    if (b) return b.become('god.hand');
    void ctx.control.become('god.hand');
    return '✋ Hand of God';
  }

  leave(): string {
    if (!this.on) {
      this.pendingOn = 0;
      return 'the hand is not here';
    }
    if (this.leaveT >= 0) return 'the hand is rising';
    if (this.grip) this.drop();
    this.pressOff();
    this.dive = null;
    this.leaveT = 0;
    this.holeT = 0;
    this.sound.whoosh(80);
    return `✋ the hand rises · back to ${this.prevId}`;
  }

  /** Grab under the palm (what = nearest | bus | car | truck | plane | people). Commands move the hand there first. */
  grab(what?: string): string {
    if (!this.on) return 'error: the hand is not here (hand on)';
    if (this.grip) return `already holding ${this.grip.label}`;
    if (this.clapT >= 0 || this.leaveT >= 0) return 'error: busy';
    const w = (what ?? '').toLowerCase();
    if (w === 'crown' || w === 'tower' || w === 'top' || w === 'building' || w === 'skyscraper') {
      if (!this.crown.find(this.P.x, this.P.z, this.P.y, 400, Infinity, this.crownCand)) return 'error: no standing building ≥ 28 m within 400 m of the hand';
      const c = this.crownCand;
      this.aim.set(c.top.x, c.top.y, c.top.z);
      this.aimSrc = 'cmd';
      this.startCrownDive();
      return `✊ reaching for the top of a ${Math.round(c.height)} m building`;
    }
    if (w && w !== 'here') {
      // search around the hand (300 m) for the kind asked, then reach for it
      if (!this.findKind(w, this.cand)) return `error: no ${w} within 400 m of the hand`;
      this.aim.set(this.cand.point.x, this.groundAt(this.cand.point.x, this.cand.point.z), this.cand.point.z);
      this.aimSrc = 'cmd';
      this.startDive('grab', this.cand);
      return `✊ reaching for ${this.cand.label}`;
    }
    this.grabStart();
    return this.dive ? `✊ reaching for ${this.dive.cand?.label ?? 'the ground'}` : 'error: nothing to grab';
  }

  /** The palm (LOCAL, live object: read only). */
  get palm(): THREE.Vector3 {
    return this.P;
  }

  setSize(v: number): string {
    if (!Number.isFinite(v)) return 'error: hand size N (30–400 m)';
    this.sizeBase = THREE.MathUtils.clamp(v, GH.sizeMin, this.maxSize());
    GH.size = this.sizeBase;
    return `✋ ${Math.round(this.sizeBase)} m hand`;
  }

  /** Commands: hover over LOCAL (x, z), optionally at a reach. */
  moveTo(x: number, z: number, reach?: number): string {
    this.aim.set(x, this.groundAt(x, z), z);
    this.aimSrc = 'cmd';
    if (reach !== undefined) this.reach = THREE.MathUtils.clamp(reach, GH.reachMin, GH.reachMax);
    const o = this.ctx.origin.offset;
    return `✋ over ${Math.round(x + o.x)} ${Math.round(z + o.z)} at ${Math.round(this.reach)} m`;
  }

  /** Aimed throw of the held thing at LOCAL (x, y, z) (y null = the ground there); speed m/s (0 = what it takes). */
  throwAt(x: number, y: number | null, z: number, speed: number, name: string): string {
    const g = this.grip;
    if (!g) return 'error: nothing held (hand grab … first)';
    const b = g.body >= 0 ? this.bodyOf(g.body) : null;
    const from = b ? _t.copy(b.translation(_bt) as THREE.Vector3Like) : this.fist(_t);
    const ty = y ?? this.groundAt(x, z);
    const dx = x - from.x;
    const dz = z - from.z;
    const D = Math.max(1, len2(dx, dz));
    const dy = ty - from.y;
    const grav = Math.abs(CONFIG.physics.gravity || -9.81) * (g.grav || 1);
    const vmin2 = grav * (dy + Math.sqrt(dy * dy + D * D));
    let v = speed > 0 ? speed : Math.max(60, Math.sqrt(Math.max(0, vmin2)) * 1.12);
    v = Math.min(v, GH.throwMax * 1.5);
    let ang: number;
    const v2 = v * v;
    const disc = v2 * v2 - grav * (grav * D * D + 2 * dy * v2);
    if (disc >= 0) ang = Math.atan2(v2 - Math.sqrt(disc), grav * D);
    else ang = Math.PI / 4;
    const h = Math.cos(ang) * v;
    _v.set((dx / D) * h, Math.sin(ang) * v, (dz / D) * h);
    // the hand swings through with it
    this.V.addScaledVector(_v, 0.25);
    const r = this.throwHeld(_v, true);
    return `${r} → ${name}`;
  }

  json(): Record<string, unknown> {
    const o = this.ctx.origin.offset;
    return {
      active: this.on,
      size: Math.round(this.S),
      pose: this.poseName,
      move: this.move,
      held: this.held,
      at: [Math.round(this.P.x + o.x), Math.round(this.P.z + o.z), Math.round(this.reach)],
      agl: Math.round(this.P.y - this.under.y),
      thrown: this.thrown.length,
      cam: this.cam.mode,
      stats: this.stats,
      crown: this.crown.twisting ? 'twisting' : this.crown.active ? 'loose' : null,
      balls: this.balls.count,
    };
  }

  release(vx?: number, vy?: number, vz?: number): string {
    if (!this.grip) {
      this.grabHeld = false;
      if (this.dive?.kind === 'grab') this.dive = null;
      return 'nothing held';
    }
    if (vx !== undefined && vy !== undefined && vz !== undefined) {
      _v.set(vx, vy, vz);
      return this.throwHeld(_v, true);
    }
    return this.throwHeld(null, false);
  }

  // ───────────────────────────── frame ─────────────────────────────
  update(dt: number, alpha: number): void {
    const { ctx } = this;
    const inp = ctx.input;
    if (!this.on) {
      const id = ctx.control.active?.id;
      if (id && id !== 'god.hand') this.lastOther = id;
    }
    if (this.pendingOn && !this.on && !ctx.features.teleport?.busy) {
      const late = performance.now() - this.pendingOn > 90000;
      this.pendingOn = 0;
      if (!late) this.toggle();
    }
    if (inp.pressed('godhand.toggle')) {
      const r = this.toggle();
      if (r.startsWith('error')) ctx.events.emit('toast', { text: r.replace(/^error: /, '⚠ '), ms: 1600 });
    }
    if (this.crown.active) this.crown.frame();
    this.balls.update(dt);
    if (!this.on) return;
    const realDt = ctx.engine.realDt;
    this.timeHolds(realDt);
    this.cloudHole(realDt);
    if (ctx.game.state === 'driving' && inp.enabled && this.leaveT < 0) this.readInput(realDt);
    else {
      this.wheel = 0;
      this.mouseMoved = false;
    }
    this.updateAim(realDt);
    this.render(alpha, realDt);
  }

  /** postCamera: write the god camera (the director composes on top afterwards). */
  camera(realDt: number): void {
    if (!this.on) return;
    const ctx = this.ctx;
    // C / pad CAM: the rig cycled its own view underneath; take it as "next god view" and put the rig back
    const rm = ctx.cameraRig.mode;
    if (rm !== 'chase' && rm !== 'cinematic' && rm !== 'showcase') {
      const m = this.cam.cycle();
      ctx.events.emit('toast', { text: `🎥 ${m === 'high' ? 'High' : m === 'low' ? 'Low (over the wrist)' : 'Orbit'}`, ms: 900 });
      ctx.cameraRig.setMode('chase');
    }
    this.cam.update(realDt, this.P, this.under, this.S, this.reach);
  }

  private readInput(realDt: number): void {
    const { ctx } = this;
    const inp = ctx.input;
    const st = inp.state;
    // pad (raw, standard mapping): RB grab, LB flick, triggers raise / lower
    const gp = firstPad();
    const rb = !!gp?.buttons[5]?.pressed;
    const lb = !!gp?.buttons[4]?.pressed;
    const rt = gp?.buttons[7]?.value ?? 0;
    const lt = gp?.buttons[6]?.value ?? 0;
    // size
    this.big = st.boost;
    if (inp.pressed('godhand.size')) {
      const max = this.maxSize();
      const i = SIZE_STEPS.findIndex((s) => s > this.sizeBase + 1);
      this.sizeBase = i < 0 || SIZE_STEPS[i] > max ? SIZE_STEPS[0] : SIZE_STEPS[i];
      ctx.events.emit('toast', { text: `✋ ${this.sizeBase} m hand`, ms: 900 });
    }
    // height: wheel / triggers / Ctrl / pinch
    let dr = 0;
    if (this.wheel) dr += this.wheel * 0.14;
    dr += (rt - lt - st.down) * realDt * 1.3;
    if (this.pinch) dr += this.pinch;
    this.wheel = 0;
    this.pinch = 0;
    if (dr) this.reach = THREE.MathUtils.clamp(this.reach * Math.exp(dr), GH.reachMin, GH.reachMax);
    // pan (WASD / left stick)
    const H = this.cam.height(this.S, this.reach);
    const pan = GH.panSpeed * (H / 100) * realDt;
    if (st.moveX || st.moveY) {
      const px = this.cam.pivot.x;
      const pz = this.cam.pivot.z;
      this.cam.pan(st.moveX * pan, st.moveY * pan);
      // a hand not under the cursor (pad / command aim) rides along with the view
      if (this.aimSrc === 'pad' || this.aimSrc === 'cmd') {
        this.aim.x += this.cam.pivot.x - px;
        this.aim.z += this.cam.pivot.z - pz;
        this.aim.y = this.groundAt(this.aim.x, this.aim.z);
      }
    }
    if (inp.pressed('godhand.turnL')) this.cam.yaw += Math.PI / 4;
    if (inp.pressed('godhand.turnR')) this.cam.yaw -= Math.PI / 4;
    // aim by pad right stick (px-equivalent look deltas)
    if (st.lookX || st.lookY) {
      const k = (H / Math.max(200, innerHeight)) * 1.6;
      const s = Math.sin(this.cam.yaw);
      const c = Math.cos(this.cam.yaw);
      const r = st.lookX * k;
      const f = -st.lookY * k;
      if (this.aimSrc !== 'pad') this.aim.copy(this.under);
      this.aim.x += s * f - c * r;
      this.aim.z += c * f + s * r;
      this.aimSrc = 'pad';
    }
    if (this.mouseMoved) this.aimSrc = this.touches.length ? 'touch' : 'mouse';
    // mouse at the screen edge: scroll the view that way (RTS style)
    if (this.aimSrc === 'mouse' && this.mx >= 0 && !this.midDrag && document.hasFocus()) {
      const nx = (this.mx / Math.max(1, innerWidth)) * 2 - 1;
      const ny = (this.my / Math.max(1, innerHeight)) * 2 - 1;
      const ex = Math.abs(nx) > 0.92 ? Math.sign(nx) * (Math.abs(nx) - 0.92) / 0.08 : 0;
      const ey = Math.abs(ny) > 0.9 ? -Math.sign(ny) * (Math.abs(ny) - 0.9) / 0.1 : 0;
      if (ex || ey) this.cam.pan(ex * pan, ey * pan);
    }
    this.mouseMoved = false;
    // grab: hold left / RB / ✊ ; release = throw
    const g = this.mouseL || rb || inp.held('godhand.grab');
    if (g && !this.grabHeld) this.grabStart();
    else if (!g && this.grabHeld) {
      this.grabHeld = false;
      if (this.grip) this.throwHeld(null, false);
      else if (this.dive?.kind === 'grab') this.dive = null;
    }
    this.grabHeld = g;
    // flick: right click / LB / 👆
    const fl = (this.mouseR && !this.mouseRWas) || (lb && !this.padLB) || inp.pressed('godhand.flick');
    this.mouseRWas = this.mouseR;
    this.padLB = lb;
    this.padRB = rb;
    if (fl) this.flick();
    if (inp.pressed('godhand.slap')) this.slap();
    const pr = inp.held('godhand.press');
    if (pr && !this.pressing) this.press(true);
    else if (!pr && this.pressing && !this.pressCmd) this.press(false);
    // clap: Space (core `up`, keyboard only: the pad triggers are claimed) / pad A / 👏
    const up = st.up > 0.5;
    if ((up && !this.upWas) || inp.pressed('godhand.clap')) this.clap();
    this.upWas = up;
    if (inp.pressed('godhand.leave')) this.leave();
  }

  private pressCmd = false;
  private pressCmdT = 0;

  private updateAim(realDt: number): void {
    const { ctx } = this;
    // the camera's yaw drives the hand's (fingers away from the viewer)
    let dy = this.cam.yaw - this.yaw;
    while (dy > Math.PI) dy -= Math.PI * 2;
    while (dy < -Math.PI) dy += Math.PI * 2;
    this.yaw += dy * Math.min(1, realDt * 4);
    if (this.aimSrc === 'mouse' || this.aimSrc === 'touch') {
      const t = this.touches.length === 1 ? this.touches[0] : null;
      if (this.aimSrc === 'touch' && !t) {
        this.under.set(this.P.x, this.groundAt(this.P.x, this.P.z), this.P.z);
        return;
      }
      const x = this.aimSrc === 'touch' && t ? t.x : this.mx;
      const y = this.aimSrc === 'touch' && t ? t.y - 76 : this.my;
      if (x >= 0 && y >= 0) this.pick(x, y, this.aim);
    } else if (this.aimSrc === 'pad') {
      this.aim.y = this.groundAt(this.aim.x, this.aim.z);
    }
    // the ground straight under the palm (marker, focus, contact heights): 4 Hz is plenty off-move
    this.under.set(this.P.x, this.groundAt(this.P.x, this.P.z), this.P.z);
    void ctx;
  }

  /** Screen point (CSS px in the canvas) → the world point under it (LOCAL) into out. */
  private pick(px: number, py: number, out: THREE.Vector3): boolean {
    const { ctx } = this;
    const el = ctx.engine.renderer.domElement;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const cam = ctx.engine.camera;
    _ndc.set(((px - rect.left) / rect.width) * 2 - 1, -((py - rect.top) / rect.height) * 2 + 1, 0.5);
    _w.copy(_ndc).unproject(cam);
    cam.getWorldPosition(_v);
    _w.sub(_v).normalize();
    // physics first (buildings, terrain near the hand), then march the ground function
    const ray = this.ray;
    ray.origin.x = _v.x;
    ray.origin.y = _v.y;
    ray.origin.z = _v.z;
    ray.dir.x = _w.x;
    ray.dir.y = _w.y;
    ray.dir.z = _w.z;
    const hit = ctx.physics.world.castRay(ray, 6000, true, undefined, GROUND_FILTER, undefined, this.hb.body ?? undefined);
    if (hit) {
      out.copy(_v).addScaledVector(_w, hit.timeOfImpact);
      return true;
    }
    if (_w.y > -0.02) {
      // over the horizon: 3 km out on the ground
      out.copy(_v).addScaledVector(_w, 3000);
      out.y = this.groundAt(out.x, out.z);
      return true;
    }
    let lo = 0;
    let hi = 0;
    const step = 150;
    for (let d = step; d <= 9000; d += step) {
      const x = _v.x + _w.x * d;
      const y = _v.y + _w.y * d;
      const z = _v.z + _w.z * d;
      if (y <= this.groundAt(x, z)) {
        hi = d;
        lo = d - step;
        break;
      }
    }
    if (!hi) return false;
    for (let i = 0; i < 8; i++) {
      const m = (lo + hi) * 0.5;
      const y = _v.y + _w.y * m;
      if (y <= this.groundAt(_v.x + _w.x * m, _v.z + _w.z * m)) hi = m;
      else lo = m;
    }
    out.copy(_v).addScaledVector(_w, hi);
    return true;
  }

  // ───────────────────────────── fixed step ─────────────────────────────
  fixedUpdate(dt: number): void {
    if (this.crown.active) this.crown.fixed(dt);
    if (!this.on || !this.hb.body) return;
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return;
    this.clock += dt;
    this.Pprev.copy(this.P);
    this.Qprev.copy(this.Q);
    this.flickCd = Math.max(0, this.flickCd - dt);
    this.clapCd = Math.max(0, this.clapCd - dt);
    // size (Shift = ×2), smooth
    const want = this.targetSize();
    this.S += (want - this.S) * Math.min(1, dt * 5);
    const S = this.S;
    // pose
    if (this.poseHoldT > 0 && (this.poseHoldT -= dt) <= 0) this.setPose(this.restPose());
    blendPose(this.cur, POSE_TABLE[this.poseName], dt, GH.poseBlend);
    // the target
    let omega = GH.omega;
    const aimY = this.aim.y + this.reach;
    this.T.set(this.aim.x, aimY, this.aim.z);
    if (this.arriveT >= 0) {
      this.arriveT += dt;
      const k = Math.min(1, this.arriveT / GH.arrivalS);
      const e = 1 - (1 - k) * (1 - k) * (1 - k);
      this.T.y = aimY + GH.arrivalFrom * (1 - e);
      omega = 6;
      if (k >= 1) {
        this.arriveT = -1;
        this.cam.shake(0.25);
        ctx.fx.dust(_v.set(this.P.x, this.under.y + 1, this.P.z), Math.min(3, S / 60));
      }
    } else if (this.leaveT >= 0) {
      this.leaveT += dt;
      this.T.set(this.P.x, this.P.y + 400, this.P.z);
      omega = 5;
      if (this.leaveT > 0.75 && !this.leaveBusy) this.finishLeave();
      // the swap was refused (a menu, a failed Become): plain core control back to the car
      if (this.leaveT > 3 && this.leaveBusy) {
        this.leaveT = 0.76;
        void ctx.control.become('car');
      }
    } else if (this.clapT >= 0) {
      this.stepClap(dt);
    } else if (this.pressing) {
      omega = this.stepPress(dt);
    } else if (this.grip && this.crown.twisting && this.grip.body === this.crown.handle) {
      // the twist: the hand sits on the crown and turns with it
      const r = this.crown.rest;
      this.T.set(r.x, r.y + this.crown.half.y + S * 0.08, r.z);
      omega = GH.omegaDive;
    } else if (this.dive) {
      omega = this.stepDive(dt);
    }
    if (this.clapT < 0) {
      // critically damped spring (semi-implicit)
      _a.subVectors(this.T, this.P).multiplyScalar(omega * omega).addScaledVector(this.V, -2 * omega);
      this.V.addScaledVector(_a, dt);
      if (this.dive?.kind === 'slap' && this.V.y > -GH.slapSpeed && this.P.y > this.dive.target.y + 0.5) this.V.y = -GH.slapSpeed;
      const sp = this.V.length();
      if (sp > 700) this.V.multiplyScalar(700 / sp);
      this.P.addScaledVector(this.V, dt);
    }
    // never through the ground (the palm's underside)
    const gy = this.groundAt(this.P.x, this.P.z);
    const minY = gy + S * 0.05;
    if (this.P.y < minY) {
      this.P.y = minY;
      if (this.V.y < 0) this.V.y = 0;
    }
    // orientation: yaw + pose pitch / roll + a lean with the motion
    this.pitchAdd += (THREE.MathUtils.clamp(this.V.y * -0.004, -0.25, 0.35) - this.pitchAdd) * Math.min(1, dt * 6);
    const ya = this.crown.twisting ? this.crown.yawTurned() * 0.8 : 0;
    this.yawAdd += (ya - this.yawAdd) * Math.min(1, dt * 10);
    this.makeQ(this.Q);
    // skeleton + colliders
    this.armDir(this.Q, _w);
    this.sk.update(this.cur, _w, this.armLen(_w));
    this.hb.pose(this.sk, S);
    this.hb.drive(this.P, this.Q);
    if (this.contactsOffT > 0) this.contactsOffT -= dt;
    this.hb.setContacts(!this.grip && this.contactsOffT <= 0 && this.leaveT < 0 && this.arriveT < 0);
    // velocity ring
    const o = this.ringI * 4;
    this.ring[o] = this.P.x;
    this.ring[o + 1] = this.P.y;
    this.ring[o + 2] = this.P.z;
    this.ring[o + 3] = this.clock;
    this.ringI = (this.ringI + 1) % RING;
    this.ringN = Math.min(RING, this.ringN + 1);
    // the held thing, thrown things, sweeps
    if (this.grip) this.hold(dt);
    if (this.thrown.length) this.stepThrown(dt);
    if (this.flickPend) this.flickPend = false;
    this.sweep(dt);
    if (this.pressCmd && (this.pressCmdT -= dt) <= 0) {
      this.pressCmd = false;
      this.press(false);
    }
  }

  private targetSize(): number {
    return Math.min(this.maxSize(), Math.max(GH.sizeMin, this.sizeBase * (this.big ? 2 : 1)));
  }

  private maxSize(): number {
    return this.ctx.quality.isMobile ? GH.sizeMaxPhone : GH.sizeMax;
  }

  private restPose(): PoseName {
    return this.grip ? 'fist' : this.pressing ? 'flat' : 'open';
  }

  private setPose(p: PoseName, hold = 0): void {
    this.poseName = p;
    this.poseHoldT = hold;
  }

  private makeQ(out: THREE.Quaternion): THREE.Quaternion {
    _e.set(this.cur[PITCH] + this.pitchAdd, this.yaw + this.yawAdd, this.cur[ROLL], 'YXZ');
    return out.setFromEuler(_e);
  }

  /** Forearm direction (hand-local unit) for a hand rotation: up and back toward the viewer, into the clouds. */
  private armDir(q: THREE.Quaternion, out: THREE.Vector3): THREE.Vector3 {
    const s = Math.sin(this.yaw);
    const c = Math.cos(this.yaw);
    out.set(-s * 0.5, 1, -c * 0.5).normalize();
    _qi.copy(q).invert();
    return out.applyQuaternion(_qi);
  }

  private armLen(dirLocal: THREE.Vector3): number {
    // world up component of the arm: to the cloud layer, at least 2 hand lengths
    _v.copy(dirLocal).applyQuaternion(this.Q);
    const top = Math.max(this.P.y + 400, this.under.y + GH.cloudY);
    const wristY = this.P.y + WRIST.y * this.S;
    const len = (top - wristY) / Math.max(0.3, _v.y) / this.S;
    return THREE.MathUtils.clamp(len, 2, 30);
  }

  // ───────────────────────────── moves ─────────────────────────────
  private grabStart(): void {
    if (this.grip || this.clapT >= 0 || this.leaveT >= 0) return;
    this.pressOff();
    const S = this.S;
    const r = Math.max(6, GH.grabRadius * S);
    const top = this.P.y + S * 0.3;
    const bot = this.under.y - 2;
    // a building's top under the palm: close the fist on its crown and twist it off (D02 + D03's block)
    if (this.crown.find(this.P.x, this.P.z, this.P.y, Math.max(8, S * 0.3), Math.max(200, this.reach + S), this.crownCand)) {
      this.startCrownDive();
      return;
    }
    const found = this.findIn(this.P.x, this.P.z, top, bot, r, 'heavy', this.cand);
    this.startDive('grab', found ? this.cand : null);
    this.setPose('cup');
  }

  private startCrownDive(): void {
    this.startDive('grab', null);
    const c = this.crownCand;
    this.diveObj.target.set(c.top.x, c.top.y + this.S * 0.1, c.top.z);
    this.crownDive = true;
    this.setPose('cup');
  }

  /** The fist closed on a crown: the top 15 % comes away in it (Crown.ts drives D02's block from a proxy body). */
  private takeCrown(): void {
    const { ctx } = this;
    const body = this.crown.take(this.crownCand);
    if (!body) {
      this.grabGround();
      return;
    }
    for (let i = this.thrown.length - 1; i >= 0; i--) if (this.thrown[i].body === body.handle) this.thrown.splice(i, 1);
    const h = this.crown.half;
    this.grip = {
      body: body.handle, mass: Math.max(1, body.mass()), radius: Math.max(h.x, h.z), sky: null, linDamp: body.linearDamping(),
      angDamp: body.angularDamping(), grav: 1, ccd: true, rags: [], t: 0, label: `the top of ${this.crown.name}`,
    };
    body.setGravityScale(0, true);
    body.setAngularDamping(GH.holdAngDamping);
    this.stats.grabs++;
    this.setPose('fist');
    this.sound.grab(1);
    this.cam.shake(0.5);
    ctx.events.emit('vibrate', { pattern: [30, 20, 30] });
    rumble(TWIST_RUMBLE, 0.7, 0.9);
  }

  private startDive(kind: Dive['kind'], cand: Cand | null): void {
    const d = this.diveObj;
    d.kind = kind;
    d.t = 0;
    d.cand = cand;
    this.crownDive = false;
    const S = this.S;
    if (cand) d.target.set(cand.point.x, cand.point.y + cand.radius * 0.5 + S * 0.1, cand.point.z);
    else d.target.set(this.P.x, this.under.y + S * 0.12, this.P.z);
    this.dive = d;
  }

  /** One dive step; returns the spring omega. */
  private stepDive(dt: number): number {
    const d = this.dive!;
    const S = this.S;
    d.t += dt;
    const c = d.cand;
    // a moving target (sky plane, a car driving): follow it
    if (c && c.body >= 0) {
      const b = this.bodyOf(c.body);
      if (b) {
        const t = b.translation(_bt);
        c.point.set(t.x, t.y, t.z);
        d.target.set(t.x, t.y + c.radius * 0.5 + S * 0.1, t.z);
      }
    }
    if (d.kind === 'slap' || d.kind === 'punch') {
      const cy = this.contactBelow(this.P);
      d.target.set(this.P.x, cy + S * 0.05, this.P.z);
      if (this.P.y - cy <= S * 0.09 + 0.6 || d.t > 1.2) {
        if (d.kind === 'slap') this.slapHit(_t.set(this.P.x, cy, this.P.z));
        else this.punchHit(_t.set(this.P.x, cy, this.P.z));
        this.dive = null;
        this.V.y = Math.abs(this.V.y) * 0.25 + 10;
      }
      this.T.copy(d.target);
      return GH.omegaDive * 1.3;
    }
    if (d.kind === 'flick') {
      // bring the index tip onto the target
      this.T.copy(d.target).sub(d.tipOff);
      const tip = this.mesh.tip(this.sk, 1, this.P, this.Q, S, _t);
      if (tip.distanceTo(d.target) < Math.max(3, S * 0.08) || d.t > 0.5) {
        if (c) this.applyFlick(c);
        this.dive = null;
      }
      return GH.omegaDive * 1.4;
    }
    // grab
    this.T.copy(d.target);
    const reached = this.P.distanceTo(d.target) < Math.max(3, S * 0.12) || d.t > (this.crownDive ? 2.5 : 0.9);
    if (reached) {
      this.dive = null;
      if (this.crownDive) {
        this.crownDive = false;
        this.takeCrown();
      } else if (c) this.takeHold(c);
      else this.grabGround();
    }
    return GH.omegaDive;
  }

  /** The fist point (LOCAL) into out. */
  private fist(out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, -0.1, 0.12).multiplyScalar(this.S).applyQuaternion(this.Q).add(this.P);
  }

  private takeHold(c: Cand): void {
    const { ctx } = this;
    if (c.people) {
      this.grabPeople(c);
      return;
    }
    let b = this.bodyOf(c.body);
    if (!b) return;
    const traffic = missileSystem(ctx)?.traffic ?? null;
    if (c.sky && traffic) {
      if (!c.sky.hit) traffic.markHit(c.sky);
      traffic.held.add(c.sky.id);
      b = traffic.body(c.sky) ?? b;
      ctx.events.emit('toast', { text: `✊ you caught ${c.sky.name || 'an airliner'} out of the sky`, ms: 2000 });
    }
    if (b.isKinematic()) {
      try {
        ctx.features.traffic?.wake(c.collider);
      } catch {
        /* no traffic */
      }
    }
    if (!b.isDynamic()) {
      ctx.events.emit('toast', { text: '✊ anchored to the world', ms: 1000 });
      this.setPose('open');
      return;
    }
    for (let i = this.thrown.length - 1; i >= 0; i--) if (this.thrown[i].body === b.handle) this.thrown.splice(i, 1);
    const mass = Math.max(1, b.mass() || c.mass || 1000);
    this.grip = {
      body: b.handle, mass, radius: c.radius, sky: c.sky, linDamp: b.linearDamping(), angDamp: b.angularDamping(), grav: b.gravityScale(),
      ccd: b.isCcdEnabled(), rags: [], t: 0, label: c.label,
    };
    b.setGravityScale(0, true);
    b.setAngularDamping(GH.holdAngDamping);
    b.enableCcd(true);
    b.wakeUp();
    this.afterGrab(c, Math.min(1, Math.log10(mass) / 6.5));
    // a squeeze: the fist dents what it closes on
    ctx.damage?.apply({ position: c.point, radius: Math.max(2, c.radius), impulse: 0, damage: 25, kind: 'crush', source: 'godhand.grab', push: false });
  }

  private grabPeople(c: Cand): void {
    const { ctx } = this;
    const R = ctx.ragdolls;
    if (!R?.pin) {
      ctx.events.emit('toast', { text: '✊ people slip through the fingers (ragdolls off)', ms: 1200 });
      return;
    }
    const S = this.S;
    const r = Math.max(6, S * GH.grabRadius);
    ctx.npcs.ragdollPull?.(c.point, r, 8, 14, 10);
    this.grip = { body: -1, mass: 70, radius: 1, sky: null, linDamp: 0, angDamp: 0, grav: 1, ccd: false, rags: [], t: 0, label: 'a handful of people' };
    this.afterGrab(c, 0);
  }

  private afterGrab(c: Cand, heavy: number): void {
    const { ctx } = this;
    this.stats.grabs++;
    this.setPose('fist');
    this.sound.grab(heavy);
    this.cam.shake(0.15 + heavy * 0.4);
    ctx.fx.dust(_v.set(c.point.x, this.groundAt(c.point.x, c.point.z) + 0.5, c.point.z), Math.min(3, 0.6 + heavy * 2));
    ctx.events.emit('vibrate', { pattern: [20] });
    if (this.padRB) rumble(120, 0.4 + heavy * 0.5, 0.3);
  }

  /** Nothing under the palm: a fistful of earth (dust + clods). */
  private grabGround(): void {
    const { ctx } = this;
    const S = this.S;
    _v.set(this.P.x, this.under.y + 0.5, this.P.z);
    ctx.fx.dust(_v, Math.min(4, S / 40));
    ctx.damage?.debris.burst(_v, { count: Math.round(6 + S / 20), size: Math.max(0.6, S * 0.012), look: 'dirt', speed: 8 });
    this.setPose('fist', 0.5);
    this.cam.shake(0.2);
    this.sound.thump(0.2);
  }

  private hold(dt: number): void {
    const g = this.grip!;
    const { ctx } = this;
    g.t += dt;
    this.fist(_t);
    // the hand's own velocity (feed-forward)
    const hv = this.V;
    if (g.body < 0) {
      // people: pin what we found, keep pulling the crowd under the fist for a moment
      const R = ctx.ragdolls;
      if (!R?.pin) return this.drop();
      if (g.t < 1.2 && Math.floor((g.t - dt) / 0.15) !== Math.floor(g.t / 0.15)) this.discoverPeople(g, _t);
      for (let i = g.rags.length - 1; i >= 0; i--) {
        const k = i * 2.39996;
        const off = this.S * 0.05;
        if (!R.pin(g.rags[i], _t.x + Math.cos(k) * off, _t.y + (i % 3) * off * 0.4, _t.z + Math.sin(k) * off, 7, 140)) g.rags.splice(i, 1);
      }
      if (g.t > 1.2 && !g.rags.length) {
        ctx.events.emit('toast', { text: '✊ they slipped away', ms: 900 });
        this.grip = null;
        this.setPose('open');
      }
      return;
    }
    const b = this.bodyOf(g.body);
    if (!b || !b.isDynamic()) {
      this.grip = null;
      this.setPose('open');
      return;
    }
    if (g.body === this.crown.handle && this.crown.twisting && this.crown.twist(dt)) return;
    if (g.sky) {
      g.sky.hitT = 0;
      if (g.sky.gone) g.sky = null;
    }
    const t = b.translation(_bt);
    const v = b.linvel(_bv);
    const w = GH.holdOmega;
    const z = GH.holdZeta;
    _a.set(
      w * w * (_t.x - t.x) - 2 * z * w * (v.x - hv.x),
      w * w * (_t.y - t.y) - 2 * z * w * (v.y - hv.y),
      w * w * (_t.z - t.z) - 2 * z * w * (v.z - hv.z),
    );
    const al = _a.length();
    if (al > GH.holdAccelMax) _a.multiplyScalar(GH.holdAccelMax / al);
    const J = g.mass * dt;
    _imp.x = _a.x * J;
    _imp.y = _a.y * J;
    _imp.z = _a.z * J;
    b.applyImpulse(_imp, true);
    // way off (snagged under a bridge): teleport it into the fist
    if (len3(_t.x - t.x, _t.y - t.y, _t.z - t.z) > Math.max(60, this.S)) {
      b.setTranslation(_t, true);
      _rv.x = hv.x;
      _rv.y = hv.y;
      _rv.z = hv.z;
      b.setLinvel(_rv, true);
    }
  }

  private discoverPeople(g: Grip, fist: THREE.Vector3): void {
    const R = this.ctx.ragdolls;
    if (!R || g.rags.length >= 8) return;
    const S = this.S;
    const gy = this.groundAt(fist.x, fist.z);
    for (let k = 0; k < 7 && g.rags.length < 8; k++) {
      const a = k * 0.8976;
      const rr = k === 0 ? 0 : S * GH.grabRadius * 0.6;
      const x = fist.x + Math.cos(a) * rr;
      const z = fist.z + Math.sin(a) * rr;
      for (const y of [gy + 1, fist.y]) {
        const id = R.nearest(x, y, z, S * 0.2, this.rh);
        if (id >= 0 && !g.rags.includes(id)) g.rags.push(id);
      }
    }
    if (g.t < 0.5) this.ctx.npcs.ragdollPull?.(_v.set(fist.x, gy, fist.z), S * GH.grabRadius, 8, 12, 6);
  }

  /** Let go without a throw (leaving, regrabs). */
  private drop(): void {
    this.throwHeld(_v.copy(this.V), true);
  }

  /** Release the held thing: v = explicit velocity, else the hand's recent velocity × throwGain. */
  private throwHeld(vIn: THREE.Vector3 | null, exact: boolean): string {
    const g = this.grip;
    if (!g) return 'nothing held';
    const { ctx } = this;
    this.grip = null;
    const vel = _w;
    if (vIn) vel.copy(vIn);
    else this.handVelocity(vel).multiplyScalar(GH.throwGain);
    if (!exact || vIn === null) {
      const sp = vel.length();
      if (sp > GH.throwMax) vel.multiplyScalar(GH.throwMax / sp);
    }
    const speed = vel.length();
    this.contactsOffT = 0.4;
    this.setPose('open', 0);
    this.poseName = speed > 20 ? 'flat' : 'open';
    this.poseHoldT = 0.3;
    if (g.body < 0) {
      const R = ctx.ragdolls;
      for (const id of g.rags) R?.fling?.(id, vel.x, vel.y + 2, vel.z, 6);
      if (speed > 15) this.sound.whoosh(speed);
      this.stats.throws++;
      return `🤾 ${g.rags.length} people thrown at ${Math.round(speed * 3.6)} km/h`;
    }
    const b = this.bodyOf(g.body);
    if (g.body === this.crown.handle) this.crown.release();
    if (g.sky) missileSystem(ctx)?.traffic.held.delete(g.sky.id);
    if (!b) return 'it is gone';
    b.setGravityScale(g.grav, true);
    b.setAngularDamping(g.angDamp);
    _rv.x = vel.x;
    _rv.y = vel.y;
    _rv.z = vel.z;
    b.setLinvel(_rv, true);
    if (speed > 15) {
      const k = Math.min(1.5, speed / 80);
      _rv.x = (Math.random() - 0.5) * 2 * k;
      _rv.y = (Math.random() - 0.5) * 2 * k;
      _rv.z = (Math.random() - 0.5) * 2 * k;
      b.setAngvel(_rv, true);
    }
    this.track(b, g.mass, g.ccd);
    this.stats.throws++;
    if (speed > 15) {
      this.sound.whoosh(speed);
      this.cam.shake(Math.min(0.5, speed / 300));
    }
    // the moment: a breath of slow-mo on a big release, the director rides it in
    if (speed > 60 && g.mass > 800) {
      this.slowT = 0.45;
      ctx.game.holdTimeScale('godhand', 0.35);
    }
    if (speed > 50 && (g.mass > 3000 || g.sky)) this.follow(b, g);
    ctx.events.emit('vibrate', { pattern: [12, 30, 12] });
    return `🫳 ${g.label} thrown at ${Math.round(speed * 3.6)} km/h`;
  }

  private track(b: RAPIER_T.RigidBody, mass: number, ccd: boolean): void {
    if (this.thrown.length >= GH.thrownMax) {
      const old = this.thrown.shift()!;
      const ob = this.bodyOf(old.body);
      if (ob && !old.ccd) ob.enableCcd(false);
    }
    b.enableCcd(true);
    const v = b.linvel(_bv);
    this.thrown.push({ body: b.handle, mass, prev: new THREE.Vector3(v.x, v.y, v.z), t: 0, ccd });
  }

  private follow(b: RAPIER_T.RigidBody, g: Grip): void {
    const d = this.ctx.director;
    if (!d?.follow) return;
    this.followBody = b.handle;
    const t = b.translation(_bt);
    this.proxy.position.set(t.x, t.y, t.z);
    const self = this;
    d.follow({
      subject: this.proxy,
      size: Math.max(8, Math.min(80, g.radius * 2)),
      kind: 'godhand.throw',
      maxSeconds: 12,
      alive: () => self.followBody >= 0 && self.thrown.some((r) => r.body === self.followBody),
      velocity: (out) => {
        const bb = self.bodyOf(self.followBody);
        if (!bb) return null;
        const v = bb.linvel(_bv);
        return out.set(v.x, v.y, v.z);
      },
      predict: (out) => {
        const bb = self.bodyOf(self.followBody);
        if (!bb) return -1;
        const p = bb.translation(_bt);
        const v = bb.linvel(_bv);
        const gAcc = 9.81;
        const h = p.y - self.groundAt(p.x, p.z);
        const tt = (v.y + Math.sqrt(Math.max(0, v.y * v.y + 2 * gAcc * Math.max(0, h)))) / gAcc;
        out.set(p.x + v.x * tt, self.groundAt(p.x + v.x * tt, p.z + v.z * tt), p.z + v.z * tt);
        return tt;
      },
    });
  }

  private stepThrown(dt: number): void {
    const { ctx } = this;
    for (let i = this.thrown.length - 1; i >= 0; i--) {
      const r = this.thrown[i];
      const b = this.bodyOf(r.body);
      r.t += dt;
      if (!b) {
        this.thrown.splice(i, 1);
        continue;
      }
      const v = b.linvel(_bv);
      const pre = r.prev.length();
      const dv = len3(v.x - r.prev.x, v.y - r.prev.y, v.z - r.prev.z);
      if (r.t > 0.08 && dv > Math.max(10, pre * 0.3)) {
        const p = b.translation(_bt);
        this.impact(r, _t.set(p.x, p.y, p.z), pre);
        if (!r.ccd) b.enableCcd(false);
        this.thrown.splice(i, 1);
        continue;
      }
      if (r.t > 12 || (r.t > 1 && pre < 1.5)) {
        if (!r.ccd) b.enableCcd(false);
        this.thrown.splice(i, 1);
        continue;
      }
      r.prev.set(v.x, v.y, v.z);
    }
    void ctx;
  }

  private impact(r: Thrown, at: THREE.Vector3, speed: number): void {
    const { ctx } = this;
    this.stats.impacts++;
    const radius = THREE.MathUtils.clamp(2.5 + Math.cbrt(r.mass) * 0.3, 3, 45);
    const impulse = THREE.MathUtils.clamp(speed * 0.35, 6, 60);
    ctx.damage?.apply({ position: at, radius, impulse, kind: 'impact', source: 'godhand', velocity: r.prev, legacyEvent: r.mass > 20000 });
    ctx.physics.applyRadialImpulse(at, radius * 1.3, Math.min(20, speed * 0.15), PUSH_BITS, 0.4);
    ctx.npcs.ragdollBlast?.(at, radius * 1.2, Math.min(18, speed * 0.2));
    ctx.fx.dust(at, Math.min(4, 0.8 + radius * 0.1));
    if (r.mass > GH.hitStopMass) ctx.features.slowmo?.hitStop(0.12);
    const cam = ctx.engine.camera.position;
    const d = Math.sqrt((cam.x - at.x) ** 2 + (cam.z - at.z) ** 2);
    this.cam.shake(Math.max(0, Math.min(0.8, radius / 20) * (1 - d / 2500)));
  }

  flick(dirIn?: THREE.Vector3): string {
    if (!this.on) return 'error: the hand is not here (hand on)';
    if (this.flickCd > 0 || this.clapT >= 0 || this.leaveT >= 0) return 'error: cooling down';
    if (this.grip) return this.throwHeld(null, false);
    this.flickCd = GH.flickCooldown;
    this.stats.flicks++;
    const S = this.S;
    // the drift: where the hand is moving, else where the camera looks
    if (dirIn) this.flickDir.copy(dirIn).setY(0);
    else {
      this.handVelocity(this.flickDir).setY(0);
      if (this.flickDir.lengthSq() < 9) this.flickDir.set(Math.sin(this.cam.yaw), 0, Math.cos(this.cam.yaw));
    }
    if (this.flickDir.lengthSq() < 1e-6) this.flickDir.set(0, 0, 1);
    this.flickDir.normalize();
    this.setPose('flick', 0.09);
    const tip = this.mesh.tip(this.sk, 1, this.P, this.Q, S, _t);
    const found = this.findIn(tip.x, tip.z, tip.y + S * 0.1, this.groundAt(tip.x, tip.z) - 2, Math.max(4, S * 0.14), 'near', this.cand);
    if (!found) {
      this.sound.flick();
      const gy = this.groundAt(tip.x, tip.z);
      if (tip.y - gy < S * 0.3) {
        _v.set(tip.x, gy + 0.5, tip.z);
        this.ctx.fx.dust(_v, Math.min(2, S / 80));
        this.ctx.physics.applyRadialImpulse(_v, S * 0.15, 10, PUSH_BITS, 0.3);
      }
      return '👆 flick (nothing under the finger)';
    }
    const c = this.cand;
    if (tip.y - c.point.y > Math.max(4, S * 0.25)) {
      this.startDive('flick', c);
      const d = this.dive!;
      d.target.copy(c.point);
      d.tipOff.copy(tip).sub(this.P);
      this.setPose('flick', 0.6);
      return `👆 flicking ${c.label}`;
    }
    this.applyFlick(c);
    return `👆 flicked ${c.label}`;
  }

  private applyFlick(c: Cand): void {
    const { ctx } = this;
    const S = this.S;
    const sp = GH.flickSpeed * (S / 120);
    _v.copy(this.flickDir).multiplyScalar(sp);
    _v.y = sp * 0.35;
    this.setPose('point', 0.25);
    this.sound.flick();
    this.cam.shake(0.2);
    if (c.people) {
      ctx.npcs.ragdollBlast?.(c.point, Math.max(3, S * 0.08), sp * 0.6);
      return;
    }
    const traffic = missileSystem(ctx)?.traffic ?? null;
    if (c.sky && traffic && !c.sky.hit) traffic.markHit(c.sky);
    let b = this.bodyOf(c.body);
    if (b?.isKinematic()) {
      try {
        ctx.features.traffic?.wake(c.collider);
      } catch {
        /* no traffic */
      }
      b = this.bodyOf(c.body);
    }
    if (!b || !b.isDynamic()) return;
    const m = Math.max(1, b.mass());
    _imp.x = _v.x * m;
    _imp.y = _v.y * m;
    _imp.z = _v.z * m;
    b.applyImpulse(_imp, true);
    const spin = GH.flickSpin;
    _rv.x = -this.flickDir.z * spin;
    _rv.y = (Math.random() - 0.5) * spin * 0.4;
    _rv.z = this.flickDir.x * spin;
    b.setAngvel(_rv, true);
    this.track(b, m, b.isCcdEnabled());
    ctx.damage?.apply({ position: c.point, radius: Math.max(2, c.radius), impulse: 6, damage: 30, kind: 'impact', source: 'godhand.flick', push: false });
  }

  slap(): string {
    if (!this.on) return 'error: the hand is not here (hand on)';
    if (this.grip || this.clapT >= 0 || this.leaveT >= 0 || this.dive?.kind === 'slap') return 'error: busy';
    this.pressOff();
    this.startDive('slap', null);
    this.setPose('flat', 1.2);
    this.stats.slaps++;
    return '✋ slap';
  }

  private slapHit(p: THREE.Vector3): void {
    const { ctx } = this;
    const S = this.S;
    const k = S / 120;
    ctx.damage?.apply({ position: p, radius: GH.slapRadius * S, impulse: GH.slapImpulse, kind: 'impact', source: 'godhand.slap', push: true, legacyEvent: true });
    ctx.physics.applyRadialImpulse(p, S * 0.6, 12, PUSH_BITS, 0.3);
    ctx.npcs.ragdollBlast?.(p, S * 0.6, 14);
    ctx.features.shockwave?.spawn({ position: p, tier: S >= 120 ? 'medium' : 'small', reach: S * 1.3, source: 'godhand.slap', damage: false });
    ctx.glass?.shatterAt(p, S * 0.35);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const x = p.x + Math.cos(a) * S * 0.4;
      const z = p.z + Math.sin(a) * S * 0.4;
      ctx.fx.dust(_v.set(x, this.groundAt(x, z) + 0.5, z), Math.min(4, 1 + k * 1.2));
    }
    this.cam.shake(0.5 + Math.min(0.5, k * 0.3));
    this.sound.thump(Math.min(1, k * 0.5));
    ctx.events.emit('vibrate', { pattern: [40] });
    rumble(200, 0.9, 0.6);
  }

  press(on: boolean): string {
    if (!this.on) return 'error: the hand is not here (hand on)';
    if (on) {
      if (this.grip || this.clapT >= 0 || this.leaveT >= 0) return 'error: busy';
      if (this.pressing) return 'pressing';
      this.dive = null;
      this.pressing = true;
      this.pressT = 0;
      this.pressTick = 0;
      this.pressId = -1;
      this.pressOn = 0;
      this.pressGlass = false;
      this.setPose('flat');
      this.sound.press(true);
      this.stats.presses++;
      return '⬇ pressing down';
    }
    this.pressOff();
    return '⬆ released';
  }

  /** `hand press [seconds]`: press for a while (commands have no key to hold). */
  pressFor(seconds: number): string {
    const r = this.press(true);
    if (r.startsWith('error')) return r;
    this.pressCmd = true;
    this.pressCmdT = Math.max(0.3, seconds);
    return `⬇ pressing for ${this.pressCmdT.toFixed(1)} s`;
  }

  private pressOff(): void {
    if (!this.pressing) return;
    this.pressing = false;
    this.pressCmd = false;
    this.sound.press(false);
    if (!this.grip) this.setPose('open');
  }

  private stepPress(dt: number): number {
    const { ctx } = this;
    const S = this.S;
    this.pressT += dt;
    const cy = this.contactBelow(this.P);
    const touching = this.P.y - cy < S * 0.09 + 1.5;
    // descend to the contact, then lean into it
    this.T.set(this.aim.x, cy + S * 0.06 - (touching ? S * 0.03 : 0), this.aim.z);
    if (!touching) return GH.omega;
    this.pressOn += dt;
    _t.set(this.P.x, cy, this.P.z);
    if (!this.pressGlass) {
      this.pressGlass = true;
      ctx.glass?.shatterAt(_t, S * 0.3);
      this.cam.shake(0.35);
      this.sound.thump(0.4);
    }
    this.cam.shake(0.12);
    if ((this.pressTick -= dt) > 0) return GH.omega * 0.7;
    this.pressTick = GH.pressTick;
    const k = (S / 120) * (S / 120);
    // what lies under the palm goes down
    const n = this.queryColumn(this.P.x, this.P.z, this.P.y, cy - 2, S * 0.3);
    const world = ctx.physics.world;
    for (let i = 0; i < n; i++) {
      const col = world.getCollider(this.qCols[i]);
      const b = col?.parent();
      if (!b || !b.isDynamic() || b.handle === this.hb.handle) continue;
      const m = Math.max(1, b.mass());
      _imp.x = 0;
      _imp.y = -Math.min(GH.pressForce * k * GH.pressTick, m * 25);
      _imp.z = 0;
      b.applyImpulse(_imp, true);
    }
    ctx.damage?.apply({ position: _t, radius: S * 0.35, impulse: 3, damage: GH.pressDamage, kind: 'crush', source: 'godhand.press', push: false });
    ctx.fx.dust(_v.set(_t.x, this.groundAt(_t.x, _t.z) + 0.5, _t.z), Math.min(3, 0.8 + S / 100));
    // a building under the palm: held long enough, it telescopes down
    const D = ctx.damage;
    if (D) {
      const nn = D.query(_t, S * 0.32, _hits, ['building', 'structure', 'wonder']);
      let best: DestructibleHandle | null = null;
      for (let i = 0; i < nn; i++) if (!_hits[i].dead && (!best || (_hits[i].spec.height ?? 0) > (best.spec.height ?? 0))) best = _hits[i];
      if (best) {
        if (best.id !== this.pressId) {
          this.pressId = best.id;
          this.pressOn = 0;
        } else if (this.pressOn >= GH.pressCollapseS) {
          const hp = Number.isFinite(best.hp) ? best.hp : 1e6;
          D.apply({ position: _t, radius: S * 0.4, impulse: 10, damage: hp + 1e4, kind: 'crush', target: best, source: 'godhand.press', push: false });
          ctx.collapse && ctx.events.emit('toast', { text: '⬇ the tower telescopes down into its own dust', ms: 1600 });
          this.cam.shake(0.8);
          this.sound.thump(1);
          this.pressOn = -99;
        }
      }
      _hits.length = 0;
    }
    return GH.omega * 0.7;
  }

  clap(): string {
    if (!this.on) return 'error: the hand is not here (hand on)';
    if (this.clapCd > 0) return 'error: the hands are still ringing';
    if (this.grip || this.leaveT >= 0 || this.clapT >= 0) return 'error: busy';
    this.pressOff();
    this.dive = null;
    const S = this.S;
    const gy = this.under.y;
    this.clapAir = this.P.y - gy > S * 1.5;
    this.clapC.set(this.P.x, this.clapAir ? this.P.y : gy + S * 0.34, this.P.z);
    this.clapR.set(-Math.cos(this.yaw), 0, Math.sin(this.yaw));
    this.clapT = 0;
    this.clapHit = false;
    this.clapCd = GH.clapCooldown;
    this.cur2.set(POSE_TABLE.clap);
    this.setPose('clap', 0.8);
    this.stats.claps++;
    return '👏 clap';
  }

  private clapD(t: number): number {
    const S = this.S;
    const d0 = S * 0.8;
    const d1 = S * 0.07;
    if (t < 0.25) {
      const k = t / 0.25;
      return d1 + (d0 - d1) * (1 - k * k * k);
    }
    if (t < 0.45) return d1;
    const k = Math.min(1, (t - 0.45) / 0.4);
    return d1 + k * k * S * 0.5;
  }

  private stepClap(dt: number): void {
    this.clapT += dt;
    const d = this.clapD(this.clapT);
    _t.copy(this.clapC).addScaledVector(this.clapR, d);
    if (this.clapT > 0.45) _t.y += ((this.clapT - 0.45) / 0.4) * this.S * 0.2;
    this.V.subVectors(_t, this.P).divideScalar(Math.max(1e-3, dt));
    this.P.copy(_t);
    if (!this.clapHit && this.clapT >= 0.25) {
      this.clapHit = true;
      this.clapImpact();
    }
    if (this.clapT > 0.85) {
      this.clapT = -1;
      this.V.multiplyScalar(0.2);
      this.setPose(this.restPose());
    }
  }

  private clapImpact(): void {
    const { ctx } = this;
    const S = this.S;
    const k = S / 120;
    const c = this.clapC;
    const phone = ctx.quality.isMobile;
    const reach = GH.clapReach * k * (phone ? 0.6 : 1);
    ctx.features.shockwave?.spawn({ position: c, tier: S >= 200 ? 'huge' : 'medium', reach, source: 'godhand.clap', airOnly: this.clapAir, pure: true, strength: Math.min(2, k) });
    ctx.damage?.apply({ position: c, radius: S * 0.4, impulse: 40, kind: 'explosion', source: 'godhand.clap', legacyEvent: true });
    ctx.damage?.apply({ position: c, radius: S * 0.22, impulse: 20, damage: GH.clapCrush, kind: 'impact', source: 'godhand.clap', push: false });
    ctx.glass?.shatterSphere(c, phone ? GH.glassRadiusPhone : GH.glassRadius, { source: 'godhand.clap' });
    ctx.npcs.ragdollBlast?.(c, S * 0.9, 18);
    // whatever was caught between the palms: crushed (stopped dead, squeezed)
    const n = this.queryColumn(c.x, c.z, c.y + S * 0.25, c.y - S * 0.3, S * 0.22);
    const world = ctx.physics.world;
    for (let i = 0; i < n; i++) {
      const b = world.getCollider(this.qCols[i])?.parent();
      if (!b || !b.isDynamic() || b.handle === this.hb.handle) continue;
      _rv.x = 0;
      _rv.y = -2;
      _rv.z = 0;
      b.setLinvel(_rv, true);
    }
    this.crushCaught(c);
    this.cam.shake(1.0);
    this.sound.clap();
    this.clapSlowT = GH.clapSlowS;
    ctx.game.holdTimeScale('godhand.clap', GH.clapSlow);
    this.glowK = 2.4;
    ctx.events.emit('vibrate', { pattern: [60, 40, 30] });
    rumble(450, 1, 1);
  }

  /** N04-b: every vehicle caught between the palms comes out as a crumpled ball of its paint. */
  private crushCaught(c: THREE.Vector3): void {
    const F = this.ctx.fleet;
    if (!F) return;
    const S = this.S;
    const near = this.fleetNear;
    // between the palms: on the ground under a low clap, round the centre of an air clap (fleet.near is 3D)
    _a.set(c.x, this.clapAir ? c.y : c.y - S * 0.3, c.z);
    const n = F.near(_a, S * 0.34, near);
    let k = 0;
    for (let i = 0; i < n && k < 6; i++) {
      const h = near[i];
      const b = h.body;
      if (!h.alive || !b) continue;
      const t = b.translation(_bt);
      const mass = Math.max(300, b.mass() || 1500);
      // squeezed toward the palms' meeting line
      _v.set(c.x + (t.x - c.x) * 0.35, Math.max(t.y + 1, c.y - S * 0.05), c.z + (t.z - c.z) * 0.35);
      try {
        h.despawn();
      } catch {
        continue;
      }
      _w.copy(this.clapR).multiplyScalar(k % 2 ? 1 : -1);
      this.balls.spawn(_v, mass, _w);
      this.ctx.damage?.debris.burst(_v, { count: 5, size: 0.5, look: 'metal', speed: 9 });
      k++;
    }
    near.length = 0;
    if (!k) return;
    this.sound.crunch(k);
    this.ctx.events.emit('toast', { text: k === 1 ? '👏 crushed into a ball' : `👏 ${k} cars crushed into balls`, ms: 1600 });
  }

  /** N04-b: the clouds part over the arm (env cloud hole, follows the hand; closes after it leaves). */
  private cloudHole(realDt: number): void {
    const env = this.ctx.env;
    if (!env.cloudHole) return;
    this.holeT -= realDt;
    const moved = this.holeAt.distanceToSquared(this.P) > 60 * 60;
    // refresh every 1.2 s (it never gets to close while the hand is here), at most 4× / s while the hand moves
    if (this.holeT > 0.95 || (this.holeT > 0 && !moved)) return;
    this.holeT = 1.2;
    this.holeAt.copy(this.P);
    const o = this.ctx.origin.offset;
    env.cloudHole(this.P.x + o.x, this.P.z + o.z, Math.max(320, this.S * 2.6), this.leaveT >= 0 ? 9 : 5);
  }

  punch(): string {
    if (!this.on) return 'error: the hand is not here (hand on)';
    if (this.grip || this.clapT >= 0 || this.leaveT >= 0 || this.dive) return 'error: busy';
    this.pressOff();
    this.startDive('punch', null);
    this.setPose('fist', 1.2);
    this.stats.punches++;
    return '👊 punch';
  }

  private punchHit(p: THREE.Vector3): void {
    const { ctx } = this;
    const S = this.S;
    const r = S * 0.5;
    const tier = S >= 200 ? 'huge' : S >= 90 ? 'medium' : 'small';
    if (ctx.fx.blast) ctx.fx.blast({ position: p, radius: r, tier });
    else {
      ctx.damage?.apply({ position: p, radius: r, impulse: 40, kind: 'explosion', source: 'godhand.punch', legacyEvent: true });
      ctx.fx.explosion(p, Math.max(1, S / 60));
    }
    this.cam.shake(1);
    this.sound.thump(1);
    rumble(300, 1, 0.8);
  }

  // ───────────────────────────── helpers ─────────────────────────────
  private sweep(dt: number): void {
    if ((this.sweepT -= dt) > 0) return;
    this.sweepT = 0.1;
    const S = this.S;
    const h = this.P.y - this.under.y;
    const hs = Math.sqrt(this.V.x * this.V.x + this.V.z * this.V.z);
    if (h > S * 0.35 || hs < 12 || this.arriveT >= 0) return;
    // the back of the hand sweeps crowds off their feet
    this.ctx.npcs.ragdollHit?.(this.P.x, this.under.y + 1, this.P.z, S * 0.45, this.V.x, Math.max(4, hs * 0.25), this.V.z);
    if (Math.random() < 0.4) this.ctx.fx.dust(_v.set(this.P.x, this.under.y + 0.5, this.P.z), Math.min(3, S / 80));
  }

  private timeHolds(realDt: number): void {
    const { ctx } = this;
    if (this.slowT > 0 && (this.slowT -= realDt) <= 0) ctx.game.holdTimeScale('godhand', null);
    if (this.clapSlowT > 0) {
      this.clapSlowT -= realDt;
      if (this.clapSlowT <= 0) ctx.game.holdTimeScale('godhand.clap', null);
      else ctx.game.holdTimeScale('godhand.clap', GH.clapSlow + (1 - GH.clapSlow) * Math.max(0, 1 - this.clapSlowT / GH.clapSlowS) ** 2);
    }
    this.glowK += (1 - this.glowK) * Math.min(1, realDt * 3);
  }

  private finishLeave(): void {
    const { ctx } = this;
    this.leaveBusy = true;
    const to = this.prevId || 'car';
    const b = ctx.features.become;
    if (b) {
      const r = b.become(to);
      if (r.startsWith('error')) b.become('car');
    } else void ctx.control.become(to);
  }

  /** Hand velocity over the last throwWindow seconds (game time) into out. */
  private handVelocity(out: THREE.Vector3): THREE.Vector3 {
    out.copy(this.V);
    if (this.ringN < 3) return out;
    const last = (this.ringI - 1 + RING) % RING;
    const tl = this.ring[last * 4 + 3];
    let j = last;
    for (let n = 1; n < this.ringN; n++) {
      const k = (last - n + RING) % RING;
      j = k;
      if (tl - this.ring[k * 4 + 3] >= GH.throwWindow) break;
    }
    const dtt = tl - this.ring[j * 4 + 3];
    if (dtt < 1e-3) return out;
    return out.set((this.ring[last * 4] - this.ring[j * 4]) / dtt, (this.ring[last * 4 + 1] - this.ring[j * 4 + 1]) / dtt, (this.ring[last * 4 + 2] - this.ring[j * 4 + 2]) / dtt);
  }

  /** Top of whatever solid is under p (buildings, cars, props, terrain). */
  private contactBelow(p: THREE.Vector3): number {
    const g = this.groundAt(p.x, p.z);
    const ray = this.ray;
    ray.origin.x = p.x;
    ray.origin.y = p.y;
    ray.origin.z = p.z;
    ray.dir.x = 0;
    ray.dir.y = -1;
    ray.dir.z = 0;
    const max = Math.max(1, p.y - g + 2);
    const hit = this.ctx.physics.world.castRay(ray, max, true, undefined, SOLID_FILTER, undefined, this.hb.body ?? undefined);
    return hit ? Math.max(g, p.y - hit.timeOfImpact) : g;
  }

  /** Colliders in a vertical capsule column (handles into qCols). */
  private queryColumn(x: number, z: number, top: number, bot: number, r: number): number {
    const { ctx } = this;
    this.qCols.length = 0;
    const hh = Math.max(0.5, (top - bot) * 0.5);
    const cy = (top + bot) * 0.5;
    ctx.physicsBudget.thawNear(x, cy, z, r + hh);
    const shape = new RAPIER.Capsule(hh, r);
    _rv.x = x;
    _rv.y = cy;
    _rv.z = z;
    const cols = this.qCols;
    ctx.physics.world.intersectionsWithShape(_rv, _rot, shape, (c) => {
      cols.push(c.handle);
      return cols.length < 96;
    }, undefined, GRAB_FILTER, undefined, this.hb.body ?? undefined);
    return cols.length;
  }

  /** Best thing in a column: heaviest (grab) or nearest to the top (flick). */
  private findIn(x: number, z: number, top: number, bot: number, r: number, prefer: 'heavy' | 'near', out: Cand): boolean {
    const { ctx } = this;
    const n = this.queryColumn(x, z, top, bot, r);
    const world = ctx.physics.world;
    const traffic = missileSystem(ctx)?.traffic ?? null;
    let best = -1e18;
    let found = false;
    let people = false;
    let peopleY = 0;
    for (let i = 0; i < n; i++) {
      const h = this.qCols[i];
      const col = world.getCollider(h);
      if (!col) continue;
      const tag = ctx.physics.tagOf(h);
      if (tag?.kind === 'npc') {
        people = true;
        peopleY = col.translation().y;
        continue;
      }
      const b = col.parent();
      if (!b || b.handle === this.hb.handle) continue;
      const sky = traffic?.byCollider(h) ?? null;
      if (!b.isDynamic() && !(b.isKinematic() && (sky || tag?.kind === 'parkedCar' || tag?.kind === 'prop' || ctx.features.traffic))) continue;
      const mass = b.isDynamic() ? Math.max(1, b.mass()) : sky ? 80000 : 1500;
      if (mass > GH.grabMaxMass) continue;
      const t = b.translation(_bt);
      const score = prefer === 'heavy' ? mass : -Math.abs(top - t.y) - len3(t.x - x, 0, t.z - z);
      if (score <= best) continue;
      best = score;
      found = true;
      this.fill(out, b, h, mass, sky, tag?.kind);
    }
    // sky planes near the column (their colliders may be far from its axis: wingspans)
    if (traffic && (!found || prefer === 'heavy')) {
      for (const p of traffic.planes) {
        if (p.gone || p.down) continue;
        const dx = p.pos.x - x;
        const dz = p.pos.z - z;
        if (dx * dx + dz * dz > (r + 40) * (r + 40) || p.pos.y > top + this.S * 0.5 || p.pos.y < bot) continue;
        const b = traffic.body(p);
        if (!b) continue;
        const mass = Math.max(1, b.mass() || 80000);
        const score = prefer === 'heavy' ? mass : -Math.abs(top - p.pos.y);
        if (score <= best) continue;
        best = score;
        found = true;
        this.fill(out, b, b.numColliders() ? b.collider(0).handle : -1, mass, p, 'plane');
      }
    }
    if (!found && people) {
      out.body = -1;
      out.collider = -1;
      out.mass = 70;
      out.radius = 1;
      out.sky = null;
      out.people = true;
      out.point.set(x, peopleY, z);
      out.label = 'a handful of people';
      return true;
    }
    return found;
  }

  private fill(out: Cand, b: RAPIER_T.RigidBody, collider: number, mass: number, sky: SkyPlane | null, kind?: string): void {
    const t = b.translation(_bt);
    out.body = b.handle;
    out.collider = collider;
    out.mass = mass;
    out.radius = sky ? 25 : THREE.MathUtils.clamp(Math.cbrt(mass / 400), 0.5, 12);
    out.sky = sky;
    out.people = false;
    out.point.set(t.x, t.y, t.z);
    out.label = sky ? sky.name || 'an airliner' : mass > 9000 ? (mass > 30000 ? 'a giant' : 'a bus') : mass > 600 ? (kind === 'player' ? 'your car' : 'a car') : 'a thing';
  }

  /** Commands: the nearest thing of a kind within 400 m of the hand. */
  private findKind(w: string, out: Cand): boolean {
    const { ctx } = this;
    const traffic = missileSystem(ctx)?.traffic ?? null;
    if (w === 'plane' || w === 'jet' || w === 'airliner') {
      let bd = Infinity;
      let bp: SkyPlane | null = null;
      for (const p of traffic?.planes ?? []) {
        if (p.gone || p.down) continue;
        const d = len3(p.pos.x - this.P.x, p.pos.y - this.P.y, p.pos.z - this.P.z);
        if (d < bd) {
          bd = d;
          bp = p;
        }
      }
      const b = bp && traffic ? traffic.body(bp) : null;
      if (!bp || !b) return false;
      this.fill(out, b, b.numColliders() ? b.collider(0).handle : -1, Math.max(1, b.mass() || 80000), bp, 'plane');
      return true;
    }
    if (w === 'people' || w === 'crowd' || w === 'person') {
      const n = ctx.npcs.nearestPerson?.(this.P.x, this.under.y, this.P.z, 400, 0, 1, -2, _v) ?? -1;
      if (n < 0) return false;
      out.body = out.collider = -1;
      out.mass = 70;
      out.radius = 1;
      out.sky = null;
      out.people = true;
      out.point.copy(_v);
      out.label = 'a handful of people';
      return true;
    }
    const lo = w === 'bus' ? 7000 : w === 'truck' ? 6000 : w === 'car' ? 600 : w === 'prop' ? 5 : 1;
    const hi = w === 'bus' ? 40000 : w === 'truck' ? 60000 : w === 'car' ? 4500 : w === 'prop' ? 600 : GH.grabMaxMass;
    const n = this.queryColumn(this.P.x, this.P.z, this.under.y + 60, this.under.y - 5, 400);
    const world = ctx.physics.world;
    let bd = Infinity;
    let ok = false;
    for (let i = 0; i < n; i++) {
      const h = this.qCols[i];
      const b = world.getCollider(h)?.parent();
      if (!b || b.handle === this.hb.handle) continue;
      const tag = ctx.physics.tagOf(h);
      if (tag?.kind === 'npc') continue;
      const dyn = b.isDynamic();
      if (!dyn && !b.isKinematic()) continue;
      const mass = dyn ? Math.max(1, b.mass()) : w === 'bus' ? 12000 : 1500;
      if (mass < lo || mass > hi) continue;
      const t = b.translation(_bt);
      const d = len3(t.x - this.P.x, 0, t.z - this.P.z);
      if (d >= bd) continue;
      bd = d;
      ok = true;
      this.fill(out, b, h, mass, null, tag?.kind);
    }
    return ok;
  }

  bodyOf(h: number): RAPIER_T.RigidBody | null {
    if (!(h >= 0) && h !== 0) return null;
    try {
      return this.ctx.physics.world.getRigidBody(h) ?? null;
    } catch {
      return null;
    }
  }

  groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  // ───────────────────────────── render ─────────────────────────────
  private render(alpha: number, realDt: number): void {
    const S = this.S;
    const m = this.mesh;
    _v.lerpVectors(this.Pprev, this.P, alpha);
    _q.slerpQuaternions(this.Qprev, this.Q, alpha);
    m.writeHand(0, this.sk, _v, _q, S);
    let n = 1;
    if (this.clapT >= 0) {
      // the mirrored left hand: comes in from the other side, palm facing ours
      blendPose(this.cur2, POSE_TABLE.clap, realDt, GH.poseBlend);
      const d = this.clapD(this.clapT);
      _t.copy(this.clapC).addScaledVector(this.clapR, -d);
      if (this.clapT > 0.45) _t.y += ((this.clapT - 0.45) / 0.4) * S * 0.6;
      _e.set(this.cur2[PITCH], this.yaw, -this.cur2[ROLL], 'YXZ');
      _qi.setFromEuler(_e);
      _w.set(Math.sin(this.yaw) * -0.5, 1, Math.cos(this.yaw) * -0.5).normalize();
      _a.copy(this.clapR).multiplyScalar(-0.6);
      _w.add(_a).normalize().applyQuaternion(_q2.copy(_qi).invert());
      this.sk2.update(this.cur2, _w, 20);
      m.writeHand(1, this.sk2, _t, _qi, S);
      n = 2;
    }
    // arm fade band: from the wrist up to the clouds
    const top = Math.max(this.P.y + 400, this.under.y + GH.cloudY);
    m.show(n, _v.y + S * 0.4, top - _v.y, this.glowK);
    // god ray: strong at arrival / leaving, a faint column while here
    let beam = GH.beam;
    let hole = 0.25;
    if (this.arriveT >= 0) {
      const k = this.arriveT / GH.arrivalS;
      beam = GH.beamArrival * (k < 0.2 ? k / 0.2 : 1 - (k - 0.2) * 0.6);
      hole = 1;
    } else if (this.leaveT >= 0) {
      beam = GH.beamArrival * Math.min(1, this.leaveT * 3);
      hole = 1;
    }
    beam *= this.glowK > 1.2 ? 1.6 : 1;
    m.setBeam(_v.x, this.under.y, _v.z, top + 200, S * 0.55, beam, hole);
    // ground marker: soft shadow + a ring when something is in grab reach
    const h = _v.y - this.under.y;
    const shadow = 0.38 * Math.max(0.15, 1 - h / (S * 4));
    const ring = this.grip ? 0.2 : this.dive ? 1 : this.grabHeld ? 0.6 : 0.35;
    m.setMark(true, _v.x, this.under.y, _v.z, S * (0.42 + h / 900), shadow, ring);
    // the director's subject rides the followed body
    if (this.followBody >= 0) {
      const b = this.bodyOf(this.followBody);
      if (b && this.thrown.some((r) => r.body === this.followBody)) {
        const t = b.translation(_bt);
        this.proxy.position.set(t.x, t.y, t.z);
        this.proxy.updateMatrixWorld();
      } else this.followBody = -1;
    }
    const mv = this.move;
    if (mv !== this.lastMove) this.lastMove = mv;
  }

  private onShift(dx: number, dz: number): void {
    for (const v of [this.P, this.Pprev, this.T, this.aim, this.under, this.diveObj.target, this.clapC, this.cand.point]) {
      v.x -= dx;
      v.z -= dz;
    }
    for (let i = 0; i < RING; i++) {
      this.ring[i * 4] -= dx;
      this.ring[i * 4 + 2] -= dz;
    }
    this.cam.shift(dx, dz);
    this.crown.onShift(dx, dz);
    this.holeAt.x -= dx;
    this.holeAt.z -= dz;
  }

  // ───────────────────────────── pointer ─────────────────────────────
  private listen(): void {
    const el = this.ctx.engine.renderer.domElement;
    const mine = () => this.on && this.ctx.game.state === 'driving' && this.ctx.input.enabled && this.ctx.game.mode === 'godhand';
    const add = <K extends keyof HTMLElementEventMap>(t: K, fn: (e: HTMLElementEventMap[K]) => void, opts: AddEventListenerOptions, target: HTMLElement | Window = el) => {
      target.addEventListener(t, fn as EventListener, opts);
      this.offsInput.push(() => target.removeEventListener(t, fn as EventListener, opts));
    };
    add('pointerdown', (e) => {
      if (!mine()) return;
      e.stopImmediatePropagation();
      if (e.pointerType === 'mouse') {
        this.mx = e.clientX;
        this.my = e.clientY;
        this.mouseMoved = true;
        if (e.button === 0) this.mouseL = true;
        else if (e.button === 2) this.mouseR = true;
        else if (e.button === 1) {
          this.midDrag = true;
          e.preventDefault();
        }
        return;
      }
      if (this.touches.length >= 2) return;
      this.touches.push({ id: e.pointerId, x: e.clientX, y: e.clientY });
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      if (this.touches.length === 1) this.mouseMoved = true;
      this.pinch = 0;
    }, { capture: true });
    add('pointermove', (e) => {
      if (!mine()) return;
      if (e.pointerType === 'mouse') {
        if (this.midDrag) {
          this.cam.yaw -= (e.clientX - this.mx) * 0.005;
          this.cam.pitchAdd = THREE.MathUtils.clamp(this.cam.pitchAdd + (e.clientY - this.my) * 0.003, -0.5, 0.6);
        } else this.mouseMoved = true;
        this.mx = e.clientX;
        this.my = e.clientY;
        return;
      }
      const T = this.touches;
      const i = T.findIndex((t) => t.id === e.pointerId);
      if (i < 0) return;
      e.stopImmediatePropagation();
      if (T.length === 1) {
        T[0].x = e.clientX;
        T[0].y = e.clientY;
        this.mouseMoved = true;
        return;
      }
      // two fingers: pan by the midpoint, pinch = height
      const o = T[1 - i];
      const pmx = (T[i].x + o.x) * 0.5;
      const pmy = (T[i].y + o.y) * 0.5;
      const pd = len2(T[i].x - o.x, T[i].y - o.y);
      T[i].x = e.clientX;
      T[i].y = e.clientY;
      const nmx = (T[i].x + o.x) * 0.5;
      const nmy = (T[i].y + o.y) * 0.5;
      const nd = len2(T[i].x - o.x, T[i].y - o.y);
      const H = this.cam.height(this.S, this.reach);
      const k = (H * 1.4) / Math.max(200, innerHeight);
      this.cam.pan(-(nmx - pmx) * k, (nmy - pmy) * k);
      if (pd > 20 && nd > 20) this.pinch += Math.log(pd / nd);
    }, { capture: true });
    const up = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') {
        if (e.button === 0) this.mouseL = false;
        else if (e.button === 2) this.mouseR = false;
        else if (e.button === 1) this.midDrag = false;
        return;
      }
      const i = this.touches.findIndex((t) => t.id === e.pointerId);
      if (i >= 0) this.touches.splice(i, 1);
    };
    add('pointerup', up, { capture: true }, window);
    add('pointercancel', up, { capture: true }, window);
    add('wheel', (e) => {
      if (!mine()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.wheel += e.deltaY < 0 ? 1 : e.deltaY > 0 ? -1 : 0;
    }, { capture: true, passive: false });
    add('pointerleave', (e) => {
      if (e.pointerType === 'mouse') this.mx = this.my = -1;
    }, {});
    add('contextmenu', (e) => {
      if (mine()) e.preventDefault();
    }, { capture: true });
  }
}
