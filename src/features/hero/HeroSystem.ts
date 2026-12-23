import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import type { WeaponDef, WeaponHost, WeaponMount } from '../weapons/types';
import { flushHeroPending, lookAtPoint, lookAtWords, runHeroCommand } from './agent';
import { HERO } from './config';
import { HIP, HeroController, type HeroIntent } from './Controller';
import { HeroBody } from './HeroBody';
import { HeroCamera } from './HeroCamera';
import { HeroFx, KI } from './HeroFx';
import { HeroHud } from './HeroHud';
import { HeroHelm } from './Helm';
import { Melee, type MeleeHost } from './Melee';
import { Targeting } from './Targeting';
import type { HeroActionId, HeroCameraFn, HeroFormSource, HeroPower, HeroState, HeroTarget, IHero } from './types';
import type { IRewindable } from '../../replay/rewind/types';

const UP = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Vector3();
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _h = (): Handoff => ({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });

/** Forms (H01 basic: a speed multiplier + the ki colour; H04 adds auras, cinematics, hair). */
export const FORMS = ['base', 'gold', 'blue', 'violet'] as const;
export type Form = (typeof FORMS)[number];
const FORM_SCALE: Record<Form, number> = { base: 1, gold: 1.6, blue: 2.4, violet: 3.6 };
/** H04's damage / effect-size tables (docs/part4/H04.md): H03 combos read them now through damageScale / effectScale. */
const FORM_DAMAGE: Record<Form, number> = { base: 1, gold: 1.6, blue: 2.5, violet: 4 };
const FORM_EFFECT: Record<Form, number> = { base: 1, gold: 1.3, blue: 1.7, violet: 2.2 };
/** blinkTo only (its `to` may be a caller's temp). */
const _bf = new THREE.Vector3();
/** ASK-T2 rewind sample (floats): abs pos 0-2, vel 3-5, yaw, pitch, bodyYaw, mode (0 ground / 1 air / 2 knocked),
 *  grounded, support, dash, tumble, landT, form index, charging, agl, boosting. */
const RW_FLOATS = 19;
const RW_MODES = ['ground', 'air', 'knocked'] as const;
const _rp = new THREE.Vector3();
const _rv = new THREE.Vector3();
const _bt = new THREE.Vector3();

/**
 * X01 weapon: Kestrel's fists (FIRE = punch / lunge / ki blast, 8 per second held). Custom fire: the hero decides what
 * it means. ALT 'charge' = the phone's ⚡ CHARGE button; the hero reads ALT itself (H02 Nova Beam) and X01's own
 * charge release lands in fire() while the beam owns FIRE (swallowed there).
 */
function kiFists(sys: HeroSystem): WeaponDef {
  return {
    id: 'ki', name: 'Ki fists', icon: '👊', hosts: ['hero'], category: 'weird',
    fire: { mode: 'auto', rate: 8, spreadRad: 0 },
    alt: 'charge', mag: 99999, reloadS: 0,
    projectile: { kind: 'hitscan', speed: 900, life: 0.5, range: 600 },
    hit: { kind: 'impact', radius: 3, impulse: 3000, fx: 'none' },
    color: 0x8ff5ea, sound: 'none',
    blurb: 'Punch what is close (jab, jab, kick), lunge to what is near, ki blasts at what is far. Hold ALT: Nova Beam.',
    custom: () => sys.fire(),
  };
}

/**
 * H01 · KESTREL, the ki hero: feature system + IHero + the Playable (Become). Kinematic flight and footwork
 * (HeroController), his own camera (HeroCamera), a C01 body (HeroBody), crosshair targeting, melee, the sonic boom,
 * superhero landings, smash-through, and the plug-in point for H02–H10 (`addPower`). Feature slot postCamera, order −2:
 * the camera is written after the rig and BEFORE the C01 pool uploads the body's matrix (no one-frame lag at Mach 1).
 */
export class HeroSystem implements FeatureSystem, IHero {
  readonly name = 'hero';
  readonly ctl: HeroController;
  readonly cam: HeroCamera;
  readonly body: HeroBody;
  readonly fxs: HeroFx;
  readonly melee: Melee;
  readonly aim: Targeting;
  readonly hud: HeroHud;
  /** T7 SH02: F takes a ship's helm (in reach, or a swoop to the ship in the crosshair); leaving it = a leap off her bridge. */
  readonly helm: HeroHelm;
  readonly playable: Playable;
  active = false;
  /** the player mode before the current one (enter: from a ship's helm = the leap) */
  private modeBefore = '';
  private modeNow = '';
  private powers: HeroPower[] = [];
  private scaleHolds = new Map<string, number>();
  private locks = new Set<string>();
  /** hold(): movement off, look free (H02 beam stance). */
  private stances = new Set<string>();
  /** shield(): knocks / blast kicks ignored (H04 transformation). */
  private shields = new Set<string>();
  /** H04's tables (null = the basic ones below). */
  private formSrc: HeroFormSource | null = null;
  private form: Form = 'base';
  private readonly intent: HeroIntent = { moveX: 0, moveY: 0, up: 0, down: 0, boost: false, jumpPress: false, jumpHeld: false };
  private jumpLatch = false;
  private upPrev = false;
  private boostPrev = false;
  private lastBoostT = -9;
  private rigMode = '';
  private hitStopT = 0;
  private weaponPending = false;
  private wasSupersonic = false;
  private fireHeld = false;
  /** FIRE held since (engine time): a fresh press may lunge, a held FIRE only punches what is in reach. */
  private fireDownT = -9;
  private lastPunchT = -9;
  private altHeld = false;
  private orbHeld = false;
  /** H01's own cosmetic orb gather is on (no power claimed the press). */
  private orbDefault = false;
  private wasActive = false;
  private lastBlastT = -9;
  private readonly lastBlastAt = new THREE.Vector3();
  /** The landing shot's camera point (LOCAL, shifted with the origin). */
  private readonly landCamAt = new THREE.Vector3();
  private kiT = 0;
  private hoH = _h();
  private exitH = _h();
  private offs: (() => void)[] = [];
  private btns: HudButtonHandle[] = [];
  private host: WeaponHost | null = null;
  private readonly proxy = new THREE.Object3D();
  private readonly center = new THREE.Vector3();
  private readonly flip = new THREE.Quaternion().setFromAxisAngle(UP, Math.PI);
  /** Session counters (status). */
  stats = { booms: 0, landings: 0, smashes: 0, maxSpeed: 0 };
  /** The last superhero landing (status / video maker). */
  lastLand = { speed: 0, at: new THREE.Vector3() };
  private readonly mh: MeleeHost;
  /** T8-N01: hero touch slots another power shows its own button in right now (the hero's button hides). */
  readonly hideTouch = new Set<string>();

  constructor(readonly ctx: GameContext) {
    this.ctl = new HeroController(ctx);
    this.cam = new HeroCamera(ctx);
    this.body = new HeroBody(ctx);
    this.fxs = new HeroFx(ctx);
    this.melee = new Melee(ctx);
    this.aim = new Targeting(ctx);
    this.hud = new HeroHud(ctx);
    this.helm = new HeroHelm(ctx, this);
    const sys = this;
    this.mh = {
      ctx,
      get center() {
        return sys.center;
      },
      get yaw() {
        return sys.ctl.state.yaw;
      },
      get pitch() {
        return sys.ctl.state.pitch;
      },
      strikeFx: (kind, at, dir, power, faceYaw) => this.strikeFx(kind, at, dir, power, faceYaw),
      lungeTo: (p, then) => this.lungeTo(p, then),
    };
    this.playable = {
      id: 'hero',
      mode: 'hero',
      enter: (h) => this.enter(h),
      exit: () => this.exit(),
      place: (h) => this.place(h),
      handoff: (out) => this.handoffOut(out),
      get focus() {
        return sys.focusPoint();
      },
      rewindable: this.rewind,
      explode: () => this.burst(),
      reset: () => this.reset(),
      interact: () => this.interact(),
    };
    this.registerInput();
    ctx.hero = this;
  }

  // ───────────────────────────── ASK-T2: rewind (T2-N05) ─────────────────────────────
  /** The rewind poses Kestrel exactly: pose, velocity, flying / grounded, dash, tumble, landing crouch, form, charge. */
  readonly rewind: IRewindable = {
    rewindFloats: RW_FLOATS,
    rewindWrite: (b, o) => {
      const s = this.ctl.state;
      const off = this.ctx.origin.offset;
      b[o] = s.position.x + off.x; // ABSOLUTE: the ring only shifts its own blocks
      b[o + 1] = s.position.y;
      b[o + 2] = s.position.z + off.z;
      b[o + 3] = s.velocity.x;
      b[o + 4] = s.velocity.y;
      b[o + 5] = s.velocity.z;
      b[o + 6] = s.yaw;
      b[o + 7] = s.pitch;
      b[o + 8] = this.ctl.bodyYaw;
      b[o + 9] = s.mode === 'air' ? 1 : s.mode === 'knocked' ? 2 : 0;
      b[o + 10] = this.ctl.grounded ? 1 : 0;
      b[o + 11] = this.ctl.support;
      b[o + 12] = s.dash;
      b[o + 13] = this.ctl.tumble;
      b[o + 14] = s.landT;
      b[o + 15] = Math.max(0, FORMS.indexOf(this.form));
      b[o + 16] = s.charging ? 1 : 0;
      b[o + 17] = s.agl;
      b[o + 18] = s.boosting ? 1 : 0;
    },
    rewindRead: (b, o, final) => this.rewindRead(b, o, final),
  };

  private rewindRead(b: Float64Array, o: number, final: boolean): void {
    if (!this.active) return;
    const off = this.ctx.origin.offset;
    _rp.set(b[o] - off.x, b[o + 1], b[o + 2] - off.z);
    _rv.set(b[o + 3], b[o + 4], b[o + 5]);
    if (!Number.isFinite(_rp.x + _rp.y + _rp.z + _rv.x + _rv.y + _rv.z)) return;
    const ctl = this.ctl;
    const s = ctl.state;
    const mode = RW_MODES[b[o + 9] | 0] ?? 'air';
    ctl.ap.on = false;
    if (final) {
      // physics resumes from here: place() clears the controller's own latches (jump charge, smash-through list)
      ctl.place(_rp, _rv, mode !== 'ground');
      ctl.support = b[o + 11];
      // the release frame: fresh presses only (a held boost / jump does not re-fire)
      this.jumpLatch = false;
      this.boostPrev = true;
      this.upPrev = true;
      const f = FORMS[b[o + 15] | 0] ?? 'base';
      if (f !== this.form) {
        // H04 owns the form when loaded (its quiet path: no transformation, aura lit); else H01's, without the flare
        const r = this.ctx.features.heroForms ? this.command(['form', f, 'quiet'], `form ${f} quiet`) : '';
        if (!r || r.startsWith('error')) this.setForm(f, false);
      }
    } else {
      s.position.copy(_rp);
      s.velocity.copy(_rv);
      ctl.prev.copy(_rp);
      ctl.curr.copy(_rp);
      ctl.grounded = b[o + 10] > 0;
      ctl.support = b[o + 11];
      // the aura glows as it did (the beam / orb powers own the flag again live)
      s.charging = b[o + 16] > 0;
    }
    s.mode = mode;
    s.yaw = b[o + 6];
    s.pitch = b[o + 7];
    ctl.bodyYaw = b[o + 8];
    s.dash = b[o + 12];
    ctl.tumble = b[o + 13];
    s.landT = b[o + 14];
    s.agl = b[o + 17];
    s.boosting = b[o + 18] > 0;
    s.speed = s.velocity.length();
    s.supersonic = s.speed > 343;
    this.center.copy(s.position);
  }

  // ───────────────────────────── IHero ─────────────────────────────
  get state(): Readonly<HeroState> {
    return this.ctl.state;
  }
  get character() {
    return this.body.handle;
  }
  get target(): HeroTarget | null {
    return this.aim.has ? this.aim.target : null;
  }
  addPower(p: HeroPower): () => void {
    this.powers.push(p);
    // higher priority first (stable: equal priorities keep their registration order)
    const pr = (x: HeroPower) => x.priority ?? 0;
    this.powers.sort((a, b) => pr(b) - pr(a));
    return () => {
      const i = this.powers.indexOf(p);
      if (i >= 0) this.powers.splice(i, 1);
      try {
        p.dispose?.();
      } catch (err) {
        reportError(`[hero] power ${p.id} dispose threw`, err);
      }
    };
  }
  powerScale(): number {
    let k = this.formSrc ? this.formSrc.speed(this.form) : FORM_SCALE[this.form];
    for (const v of this.scaleHolds.values()) k = Math.max(k, v);
    return k;
  }
  setPowerScale(owner: string, k: number | null): void {
    if (k === null || !(k > 0)) this.scaleHolds.delete(owner);
    else this.scaleHolds.set(owner, k);
  }
  damageScale(): number {
    return this.formSrc ? this.formSrc.damage(this.form) : FORM_DAMAGE[this.form];
  }
  effectScale(): number {
    return this.formSrc ? this.formSrc.effect(this.form) : FORM_EFFECT[this.form];
  }
  formSource(src: HeroFormSource | null): void {
    this.formSrc = src;
  }
  shield(owner: string, on: boolean): void {
    if (on) this.shields.add(owner);
    else this.shields.delete(owner);
  }
  knock(v: THREE.Vector3): void {
    if (!this.active || this.shields.size > 0) return;
    const s = this.ctl.state;
    s.velocity.add(v);
    if (s.mode === 'ground') this.ctl.toAir();
    this.ctl.tumble = 0.4;
    this.ctl.ap.on = false;
    this.cam.shake(Math.min(0.8, v.length() / 40));
  }
  /** ASK-T2-mxrcnaro (T2-N14 pocket planets): radial up (null = world up); every frame while on a sphere. */
  setUp(up: THREE.Vector3 | null, g?: number): void {
    this.ctl.setUp(up, g);
  }
  teleport(pos: THREE.Vector3, vel?: THREE.Vector3): void {
    const g = this.ctl.floorAt(pos.x, pos.z);
    const air = !this.ctl.upOn && pos.y - HIP - g > 0.6;
    this.ctl.place(pos, vel ?? null, air);
    this.cam.snap();
  }
  cameraOverride(fn: HeroCameraFn | null): void {
    this.cam.override = fn;
    if (!fn) this.cam.snap();
  }
  lockInput(owner: string, on: boolean): void {
    if (on) this.locks.add(owner);
    else this.locks.delete(owner);
  }
  charge(k: number): void {
    if (!this.active) return;
    this.fxs.flare(this.center, Math.min(1, Math.max(0.2, k)), KI[this.form === 'base' ? 'blue' : this.form]);
    this.cam.shake(0.3);
    this.hud.surge(0.5 + 0.5 * Math.min(1, k));
    this.emitAction('aura', this.center, k);
  }
  shake(k: number): void {
    if (this.active && k > 0) this.cam.shake(Math.min(1, k));
  }
  /** T8-N01 Atlas: the body's uniform scale (1 = Kestrel, 45 = 80 m); the Atlas controller moves him meanwhile. */
  setScale(k: number): void {
    this.body.scaleK = k > 0 ? k : 1;
  }
  scale(): number {
    return this.body.scaleK;
  }
  /** T8-N01: the camera override slot is taken (another power's shot runs). */
  get cameraBusy(): boolean {
    return !!this.cam.override;
  }
  handPosition(out: THREE.Vector3, left = false): THREE.Vector3 {
    return this.body.hand(this.center, out, left);
  }
  command(args: string[], raw: string): string {
    return runHeroCommand(this, args, raw);
  }
  pose(clip: string | null, faceAim = false): void {
    this.body.holdClip = clip;
    this.body.faceAim = !!clip && faceAim;
    // the aura flares while ki gathers (H01 trail reads `charging`)
    this.ctl.state.charging = clip === 'charge' || clip === 'raiseOrb' || clip === 'fireBeam';
  }
  strike(kind: 'jabL' | 'jabR' | 'kick' | 'hook' | 'uppercut' | 'hammer', faceYaw?: number, at?: THREE.Vector3): void {
    if (this.active) this.body.hit(kind, faceYaw ?? this.ctl.state.yaw, at);
  }
  strikeAim(at: THREE.Vector3): void {
    this.body.aimStrike(at);
  }
  settle(within = 1.6): void {
    const s = this.ctl.state;
    if (!this.active || this.ctl.external) return;
    if (this.ctl.upOn) {
      // ASK-T2-mxrcnaro: on a planet the next ground step finds the sphere along up
      if (s.agl < within) this.ctl.place(s.position, null, false);
      else if (s.mode === 'ground') this.ctl.toAir();
      return;
    }
    const feet = s.position.y - HIP;
    const g = this.ctl.supportAt(s.position.x, feet, s.position.z);
    if (feet - g < within && feet - g > -1.5) {
      // no place(): it resets the interpolation (prev = curr) only, the camera keeps its smoothing (no snap)
      this.ctl.place(s.position, null, false);
    } else if (s.mode === 'ground') this.ctl.toAir();
  }
  /** T8-N07-b: the tide's pile under him on foot (see IHero.carrier). */
  get carrier(): IHero['carrier'] {
    return this.ctl.carrier;
  }
  set carrier(fn: IHero['carrier']) {
    this.ctl.carrier = fn ?? null;
  }
  get carried(): boolean {
    return this.ctl.carried;
  }
  floorAt(x: number, z: number, nearY?: number): number {
    const g = this.ctl.floorAt(x, z, nearY);
    const w = this.ctl.waterAt(x, z);
    return w === w && w > g ? w : g;
  }
  hold(owner: string, on: boolean): void {
    if (on) this.stances.add(owner);
    else this.stances.delete(owner);
  }
  // ── H05 helpers ──
  private limits = new Map<string, { speed: number; turn: number }>();
  private externals = new Set<string>();
  private cycleHook: (() => boolean) | null = null;
  /** T8-N01 Atlas: asked before H05's hook when C cycles the camera (its own chase ⇄ worm's-eye). */
  camCycleFirst: (() => boolean) | null = null;
  private grabBtn: HudButtonHandle | null = null;
  private grabText = '';
  limit(owner: string, speed: number | null, turnDeg = Infinity): void {
    if (speed === null) this.limits.delete(owner);
    else this.limits.set(owner, { speed, turn: turnDeg });
    let sp = Infinity;
    let tr = Infinity;
    for (const l of this.limits.values()) {
      sp = Math.min(sp, l.speed);
      tr = Math.min(tr, l.turn);
    }
    this.ctl.limitSpeed = sp;
    this.ctl.limitTurn = tr;
  }
  external(owner: string, on: boolean): void {
    if (on) this.externals.add(owner);
    else this.externals.delete(owner);
    const was = this.ctl.external;
    this.ctl.external = this.externals.size > 0;
    if (was && !this.ctl.external) {
      // back to flying where the ride left him (no tumble, no landing)
      const s = this.ctl.state;
      if (s.mode === 'ground') this.ctl.toAir();
      this.ctl.ap.on = false;
    }
  }
  setPose(pos: THREE.Vector3, vel: THREE.Vector3, agl: number): void {
    const s = this.ctl.state;
    s.position.copy(pos);
    s.velocity.copy(vel);
    s.agl = agl;
    s.speed = vel.length();
    if (s.mode === 'ground') this.ctl.toAir();
    this.ctl.curr.copy(pos);
  }
  bodyFrame(q: THREE.Quaternion | null, yaw = 0, lean = 0): void {
    const b = this.body;
    if (q) {
      b.frame.copy(q);
      b.frameOn = true;
      b.frameYaw = yaw;
      b.frameLean = lean;
    } else b.frameOn = false;
  }
  ignoreSky(id: number): void {
    this.ctl.ignoreSky = id;
  }
  ignoreShip(id: string): void {
    this.ctl.ignoreShip = id;
  }
  grabLabel(label: string | null, icon?: string): void {
    const text = `${label ?? 'SLAM'}|${icon ?? '✊'}`;
    if (text === this.grabText) return;
    this.grabText = text;
    this.grabBtn?.setLabel(label ?? 'SLAM');
    this.grabBtn?.setIcon(icon ?? '✊');
  }
  camCycleHook(fn: (() => boolean) | null): void {
    this.cycleHook = fn;
  }
  flyTo(p: THREE.Vector3 | null, speed = HERO.boost, arriveR = 6, onArrive: (() => void) | null = null): void {
    const ap = this.ctl.ap;
    if (!p) {
      if (ap.on && !ap.land && ap.brake === false) ap.on = false;
      ap.brake = true;
      return;
    }
    if (this.ctl.state.mode === 'ground') this.ctl.takeOff(HERO.takeoffSpeed);
    ap.on = true;
    ap.land = false;
    ap.hasTarget = true;
    ap.target.copy(p);
    ap.agl = -1;
    ap.speed = speed;
    ap.arriveR = arriveR;
    ap.onArrive = onArrive;
    ap.brake = false;
  }
  centerOf(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.center);
  }
  aimArms(p: THREE.Vector3 | null): void {
    if (p) this.body.armsAt.copy(p);
    this.body.armsOn = !!p;
  }
  fovPunch(deg: number): void {
    if (this.active) this.cam.punch(deg);
  }
  drift(v: THREE.Vector3 | null): void {
    if (v) this.ctl.drift.copy(v);
    else this.ctl.drift.set(0, 0, 0);
  }
  dive(): boolean {
    const s = this.ctl.state;
    if (!this.active || s.mode === 'ground' || s.agl <= 3) return false;
    const ap = this.ctl.ap;
    ap.on = true;
    ap.land = true;
    ap.hasTarget = false;
    ap.onArrive = null;
    ap.speed = Math.max(HERO.boost * 1.5, Math.min(HERO.dash * this.powerScale(), s.speed + s.agl * 0.6));
    s.velocity.set(s.velocity.x * 0.2, -Math.max(30, s.speed * 0.5), s.velocity.z * 0.2);
    return true;
  }
  look(p: THREE.Vector3): void {
    lookAtPoint(this, p);
  }
  lookWords(words: string[], out?: THREE.Vector3): string | null {
    return lookAtWords(this, words, out ?? _b);
  }
  aimNow(): HeroTarget | null {
    if (!this.active) return null;
    this.aim.update(0, this.center, true);
    return this.aim.has ? this.aim.target : null;
  }
  /** Status keys of the powers (H02 charge / beam / lastHit…). */
  powerStatus(out: Record<string, unknown>): void {
    for (const p of this.powers) {
      try {
        p.status?.(out);
      } catch (err) {
        reportError(`[hero] power ${p.id} status threw`, err);
      }
    }
  }
  /** H06: `hero <sub>` words a power owns BEFORE the hero becomes the controllable (cabin sub-commands). */
  powerPreCommand(args: string[], raw: string): string | null {
    for (const p of this.powers) {
      if (!p.preCommand) continue;
      try {
        const r = p.preCommand(args, raw);
        if (r !== null && r !== undefined) return r;
      } catch (err) {
        reportError(`[hero] power ${p.id} preCommand threw`, err);
        return `error: ${(err as Error)?.message ?? 'power command failed'}`;
      }
    }
    return null;
  }
  /** H06: the next reset() within 0.5 s real time is handled already. */
  private resetClaimT = -9;
  claimReset(): void {
    this.resetClaimT = performance.now();
  }
  /** `hero <sub>` words a power owns (asked before H01's own). */
  powerCommand(args: string[], raw: string): string | null {
    for (const p of this.powers) {
      if (!p.command) continue;
      try {
        const r = p.command(args, raw);
        if (r !== null && r !== undefined) return r;
      } catch (err) {
        reportError(`[hero] power ${p.id} command threw`, err);
        return `error: ${(err as Error)?.message ?? 'power command failed'}`;
      }
    }
    return null;
  }
  get kiColor(): readonly number[] {
    if (this.form === 'base' && this.auraKi) return this.auraKi; // C02: the custom look's base aura
    return this.formSrc ? this.formSrc.ki(this.form) : KI[this.form];
  }
  /** C02: the base-form ki colour of the custom hero look (null = his own teal-white). */
  private auraKi: number[] | null = null;
  /** C02: the customizer changed the hero's look: wear it, take its aura as the base ki colour. */
  private applyCustomLook(): void {
    this.body.refreshLook();
    const hex = this.ctx.characters?.defaultLook?.('hero')?.aura;
    if (hex === undefined) {
      this.auraKi = null;
      return;
    }
    const c = new THREE.Color().setHex(hex);
    this.auraKi = [Math.min(1, c.r * 1.15 + 0.05), Math.min(1, c.g * 1.15 + 0.05), Math.min(1, c.b * 1.15 + 0.05)];
  }
  get formName(): string {
    return this.form;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const ctx = this.ctx;
    this.fxs.init();
    const ev = ctx.events;
    this.applyCustomLook();
    this.modeNow = ctx.game.mode; // T1 hook (Z12): he may join while you already drive or fly
    this.offs.push(
      ev.on('characters.look', ({ kind }) => kind === 'hero' && this.applyCustomLook()),
      ev.on('originShift', ({ delta }) => {
        this.ctl.shift(delta.x, delta.z);
        this.cam.shift(delta.x, delta.z);
        this.aim.shift(delta.x, delta.z);
        this.center.x -= delta.x;
        this.center.z -= delta.z;
        this.lastLand.at.x -= delta.x;
        this.lastLand.at.z -= delta.z;
        this.landCamAt.x -= delta.x;
        this.landCamAt.z -= delta.z;
      }),
      ev.on('blast', (e) => {
        if (!this.active) return;
        this.lastBlastT = ctx.engine.time;
        this.lastBlastAt.copy(e.position);
        if (!e.source.startsWith('hero')) this.blastKick(e.position, e.radius);
      }),
      // the legacy event right after a blast is the same explosion (F01 emits both): one kick
      ev.on('explosion', (e) => {
        if (!this.active) return;
        if (ctx.engine.time - this.lastBlastT < 0.1 && e.position.distanceToSquared(this.lastBlastAt) < 4) return;
        this.blastKick(e.position, e.radius);
      }),
      ev.on('stateChanged', ({ to }) => {
        if (to !== 'driving') this.releaseHolds();
      }),
      ev.on('modeChanged', ({ mode }) => {
        if (mode !== this.modeNow) {
          this.modeBefore = this.modeNow;
          this.modeNow = mode;
        }
        if (mode !== 'hero' && this.active) this.deactivate();
      }),
    );
    // X01: the hero is a weapon host; FIRE / ALT / the wheel work as everywhere, and his first weapon is his fists
    const w = ctx.weapons;
    if (w) {
      try {
        w.registerWeapon(kiFists(this));
        const mount = (name: string, x: number, y: number, z: number): WeaponMount => ({ name, local: new THREE.Vector3(x, y, z), dir: new THREE.Vector3(0, 0, 1) });
        const host: WeaponHost = {
          id: 'player.hero', kind: 'hero', team: 'player', object: this.proxy, aim: 'camera',
          mounts: [mount('gun', -0.38, 0.32, 0.55), mount('pod', -0.32, 0.5, 0.3), mount('belly', 0, -0.9, 0)],
          velocity: (out) => out.copy(this.ctl.state.velocity),
          excludeBody: null,
        };
        this.host = host;
        w.registerHostProvider('hero', () => {
          if (!this.active || (ctx.game.mode as string) !== 'hero') return null;
          this.proxy.position.copy(this.center);
          this.proxy.quaternion.copy(ctx.engine.camera.quaternion).multiply(this.flip);
          this.proxy.updateMatrixWorld(true);
          return host;
        });
      } catch (err) {
        reportError('[hero] weapon host failed', err);
      }
    }
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    for (const b of this.btns) b.remove();
    this.btns = [];
    for (const p of this.powers) {
      try {
        p.dispose?.();
      } catch {
        /* power */
      }
    }
    this.powers = [];
    this.releaseHolds();
    this.helm.dispose();
    this.fxs.dispose();
    this.hud.dispose();
    this.body.dispose();
    if (this.ctx.hero === this) this.ctx.hero = undefined;
  }

  // ───────────────────────────── input ─────────────────────────────
  private registerInput(): void {
    const { input, ui } = this.ctx;
    const H = ['hero'] as const;
    input.registerAction('hero.grab', { label: 'Grab / throw (nothing to grab: slam)', keys: ['KeyE'], pad: ['BRAKE'], touch: 'r3', modes: H });
    input.registerAction('hero.slam', { label: 'Ground slam (in the air: meteor dive)', keys: ['KeyQ'], pad: ['SPECIAL1'], modes: H });
    input.registerAction('hero.blink', { label: 'Blink to the crosshair', keys: ['KeyV'], pad: ['SPECIAL2'], touch: 'r4', modes: H });
    input.registerAction('hero.form1', { label: 'Form: gold', keys: ['Digit1', 'Numpad1'], modes: H });
    input.registerAction('hero.form2', { label: 'Form: blue', keys: ['Digit2', 'Numpad2'], modes: H });
    input.registerAction('hero.form3', { label: 'Form: violet', keys: ['Digit3', 'Numpad3'], modes: H });
    input.registerAction('hero.formNext', { label: 'Next form (hold: Sky Orb)', pad: ['SPECIAL3'], touch: 'r6', modes: H });
    input.registerAction('hero.orb', { label: 'Sky Orb (hold)', keys: ['Digit4', 'Numpad4'], modes: H, kind: 'hold' });
    input.registerAction('hero.puppet', { label: 'Puppet a plane (pick it on the map)', keys: ['KeyG'], pad: ['HORN'], modes: H });
    const t = input.touch;
    const add = (b: HudButtonHandle | null | undefined) => b && this.btns.push(b);
    add(ui.addButton({ id: 'hero.up', slot: 'r1', label: 'UP', icon: '▲', modes: H, touchOnly: true, onHold: (d) => (t.up = d ? 1 : 0) }));
    add(ui.addButton({
      id: 'hero.boost', slot: 'r2', label: 'BOOST', icon: '⚡', modes: H, touchOnly: true, onHold: (d) => (t.boost = d),
      active: () => this.ctl.state.dash > 0,
    }));
    this.grabBtn = ui.addButton({ id: 'hero.grab', slot: 'r3', label: 'SLAM', icon: '✊', modes: H, action: 'hero.grab', touchOnly: true });
    add(this.grabBtn);
    add(ui.addButton({ id: 'hero.blink', slot: 'r4', label: 'BLINK', icon: '✦', modes: H, action: 'hero.blink', touchOnly: true }));
    // T8-N01: Atlas form takes r5 for GALE (hideTouch), so DOWN has a visible()
    add(ui.addButton({ id: 'hero.down', slot: 'r5', label: 'DOWN', icon: '▼', modes: H, touchOnly: true, onHold: (d) => (t.down = d ? 1 : 0), visible: () => !this.hideTouch.has('r5') }));
    add(ui.addButton({
      id: 'hero.power', slot: 'r6', label: 'POWER', icon: '✴', modes: H, touchOnly: true, longPressMs: 450,
      onPress: () => this.action('formNext'),
      // H04: the forms radial (gold / blue / violet + puppet); without H04 the long-press is puppet
      onLongPress: () => this.action('powerMenu'),
      active: () => this.form !== 'base',
    }));
    // T7 SH02: ⚓ TAKE THE HELM / FLY TO HER HELM (context slot, F badge on desktop); Helm.ts owns and removes it
    this.helm.register();
  }

  /** Per frame: edges the fixed steps consume, registered actions, the double-tap dash, look. */
  private readInput(realDt: number): void {
    const { input } = this.ctx;
    const st = input.state;
    const s = this.ctl.state;
    const locked = this.locks.size > 0;
    // look (mouse: pointer lock; pad: right stick; touch: drag) — keyboard players without a lock turn with A / D
    const k = HERO.lookK;
    const keyTurn = !document.pointerLockElement && input.lastDevice === 'keyboard';
    const lim = s.mode === 'ground' ? 1.25 : 1.53;
    const ctl = this.ctl;
    if (ctl.upOn) {
      // ASK-T2-mxrcnaro: on a pocket planet the look turns in the sphere's frame (state.yaw / pitch = its world angles)
      ctl.syncAim();
      ctl.fyaw -= st.lookX * k;
      ctl.fpitch -= st.lookY * k;
      if (keyTurn && !locked) ctl.fyaw -= st.moveX * HERO.keyTurn * realDt;
      if (ctl.fyaw > Math.PI) ctl.fyaw -= Math.PI * 2;
      else if (ctl.fyaw < -Math.PI) ctl.fyaw += Math.PI * 2;
      ctl.fpitch = Math.max(-lim, Math.min(lim, ctl.fpitch));
      ctl.writeAim();
    } else {
      s.yaw -= st.lookX * k;
      s.pitch -= st.lookY * k;
      if (keyTurn && !locked) s.yaw -= st.moveX * HERO.keyTurn * realDt;
      if (s.yaw > Math.PI) s.yaw -= Math.PI * 2;
      else if (s.yaw < -Math.PI) s.yaw += Math.PI * 2;
      s.pitch = Math.max(-lim, Math.min(lim, s.pitch));
    }
    const it = this.intent;
    const still = locked || this.stances.size > 0;
    it.moveX = still || keyTurn ? 0 : st.moveX;
    it.moveY = still ? 0 : st.moveY;
    it.up = still ? 0 : st.up;
    it.down = still ? 0 : st.down;
    it.boost = !still && st.boost;
    // the player takes over from a command flight (not a lunge) as soon as they steer
    const ap = this.ctl.ap;
    if (ap.on && !ap.onArrive && (Math.abs(it.moveX) > 0.2 || Math.abs(it.moveY) > 0.2 || it.up > 0.2 || it.down > 0.2)) ap.on = false;
    const up = it.up > 0.5;
    if (up && !this.upPrev) this.jumpLatch = true;
    this.upPrev = up;
    it.jumpHeld = up;
    // BOOST double-tap = dash (keyboard Shift, pad A, phone BOOST)
    if (st.boost && !this.boostPrev && !still) {
      const now = this.ctx.engine.time;
      if (now - this.lastBoostT < 0.32) {
        this.dash(HERO.dashS);
        this.lastBoostT = -9;
      } else this.lastBoostT = now;
    }
    this.boostPrev = st.boost;
    // registered actions
    if (input.pressed('hero.grab')) this.action('grab');
    if (input.pressed('hero.slam')) this.action('slam');
    if (input.pressed('hero.blink')) this.action('blink');
    if (input.pressed('hero.form1')) this.action('form1');
    if (input.pressed('hero.form2')) this.action('form2');
    if (input.pressed('hero.form3')) this.action('form3');
    if (input.pressed('hero.puppet')) this.action('puppet');
    // pad SPECIAL3: tap = next form, held 0.45 s = Sky Orb
    if (input.released('hero.formNext')) {
      if (this.orbHeld) this.powerAction('orb', 'release');
      else this.action('formNext');
      this.orbHeld = false;
    } else if (input.held('hero.formNext') && input.heldFor('hero.formNext') > 0.45 && !this.orbHeld) {
      this.orbHeld = true;
      this.action('orb');
    }
    input.pressed('hero.formNext');
    if (input.pressed('hero.orb')) this.action('orb');
    if (input.released('hero.orb')) this.powerAction('orb', 'release');
    // FIRE release edge (X01 consumes the press: the hero sees it in fire())
    const fh = input.held('weapon.fire');
    if (fh && !this.fireHeld) this.fireDownT = this.ctx.engine.time;
    if (!fh && this.fireHeld) this.powerAction('fire', 'release');
    this.fireHeld = fh;
    // ALT (right mouse / I / pad ALT / phone ⚡ CHARGE) while the ki fists are in hand: H02's Nova Beam charge. Held
    // edges, not pressed(): X01 consumes those for its own charge latch.
    const kiInHand = this.ctx.weapons?.current?.id === 'ki';
    const ah = kiInHand && input.held('weapon.alt');
    if (ah && !this.altHeld) this.powerAction('alt', 'press');
    else if (!ah && this.altHeld) this.powerAction('alt', 'release');
    this.altHeld = ah;
  }

  /** A power claims it, else H01's own meaning. */
  action(a: HeroActionId): void {
    if (this.powerAction(a, 'press')) return;
    switch (a) {
      case 'grab':
        // nothing grabbed it (H05): E / SLAM is a slam, which a power may own (H02 ground pound)
        if (this.powerAction('slam', 'press')) break;
        this.slam();
        break;
      case 'slam':
        this.slam();
        break;
      case 'blink':
        this.blink();
        break;
      case 'form1':
        this.setForm(this.form === 'gold' ? 'base' : 'gold');
        break;
      case 'form2':
        this.setForm(this.form === 'blue' ? 'base' : 'blue');
        break;
      case 'form3':
        this.setForm(this.form === 'violet' ? 'base' : 'violet');
        break;
      case 'formNext':
        this.setForm(FORMS[(FORMS.indexOf(this.form) + 1) % FORMS.length]);
        break;
      case 'orb':
        // H07 brings the orb itself (its power claims it): without it Kestrel raises both arms and gathers ki while held
        this.fxs.flare(this.center, 0.8, this.kiColor);
        this.body.holdClip = 'raiseOrb';
        this.ctl.state.charging = true;
        this.orbDefault = true;
        break;
      case 'orbArm':
        this.ctx.events.emit('toast', { text: '☀ The Sky Orb is off in this build', ms: 1400 });
        break;
      case 'puppet': {
        const hp = this.ctx.features.heroPlanes;
        if (!hp || !hp.pickPlane()) this.ctx.events.emit('toast', { text: '🪄 Puppet: no plane to pick right now', ms: 1600 });
        break;
      }
      case 'burst':
        this.burstNow();
        break;
      case 'powerMenu':
        this.action('puppet');
        break;
      default:
        break;
    }
  }

  private powerAction(a: HeroActionId, phase: 'press' | 'release'): boolean {
    if (a === 'orb' && phase === 'release' && this.orbDefault) {
      // the default orb gather ends (a power claiming the release still gets it below)
      this.orbDefault = false;
      this.body.holdClip = null;
      this.ctl.state.charging = false;
      this.fxs.flare(this.center, 1, this.kiColor);
      this.cam.punch(6);
    }
    for (const p of this.powers) {
      try {
        if (p.onAction?.(a, phase)) return true;
      } catch (err) {
        reportError(`[hero] power ${p.id} onAction(${a}) threw`, err);
      }
    }
    return false;
  }

  /**
   * X01 ki weapon custom fire (FIRE held = 8 per second): a power that owns FIRE right now → a punch in reach (≤ 6 per
   * second; a fresh press may lunge to what is near) → `blast` (H02 ki blasts) → H01's fallback ki shot.
   */
  fire(): void {
    if (!this.active) return;
    if (this.ctl.ap.on && this.ctl.ap.onArrive) return; // mid-lunge: the punch lands on arrival
    if (this.powerAction('fire', 'press')) return;
    const now = this.ctx.engine.time;
    const fresh = now - this.fireDownT < 0.2 || !this.fireHeld;
    if (now - this.lastPunchT >= 0.16) {
      if (this.melee.fire(this.mh, fresh)) {
        this.lastPunchT = now;
        return;
      }
    } else if (this.melee.find(this.mh, HERO.punchReach, HERO.punchConeDeg / 2)) return; // between punches
    if (this.powerAction('blast', 'press')) return;
    this.kiShot();
  }

  // ───────────────────────────── per step / frame ─────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.active || (this.ctx.game.mode as string) !== 'hero') return;
    const it = this.intent;
    it.jumpPress = this.jumpLatch;
    this.jumpLatch = false;
    const s = this.ctl.state;
    const v0 = s.speed;
    this.ctl.step(dt, it, this.powerScale());
    this.afterStep(v0);
    for (const p of this.powers) {
      try {
        p.fixedUpdate?.(dt);
      } catch (err) {
        reportError(`[hero] power ${p.id} fixedUpdate threw`, err);
      }
    }
  }

  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    if (this.hitStopT > 0) {
      this.hitStopT -= realDt;
      if (this.hitStopT <= 0) ctx.game.holdTimeScale('hero.hitstop', null);
    }
    this.hud.update(realDt, this.active && ctx.game.state === 'driving', this.ctl.state);
    if (!this.active) return;
    if ((ctx.game.mode as string) !== 'hero') {
      this.deactivate();
      return;
    }
    this.readInput(realDt);
    flushHeroPending(this);
    this.helm.update(realDt);
    if (!this.active) return; // the helm was taken this frame (Become → ship)
    // C cycles the hero camera: the rig's own cycle runs under it, its mode change is our cue
    const rm = ctx.cameraRig.mode;
    if (this.rigMode && rm !== this.rigMode && rm !== 'cinematic' && rm !== 'showcase') {
      // H05: while a puppet flies, C brings its camera back instead (the rig's own C already ends it when it is on)
      let taken = false;
      try {
        taken = !!this.camCycleFirst?.() || !!this.cycleHook?.();
      } catch (err) {
        reportError('[hero] camera cycle hook threw', err);
      }
      if (!taken) {
        const m = this.cam.cycle();
        ctx.events.emit('toast', { text: `🎥 ${m}`, ms: 900 });
      }
    }
    this.rigMode = rm;
    const s = this.ctl.state;
    // autopilot flights (video maker): the look eases along the flight so the camera rides behind
    const ap = this.ctl.ap;
    if (ap.on && s.speed > 12 && !ctx.input.state.lookX && !ctx.input.state.lookY) {
      const v = s.velocity;
      const hd = Math.atan2(v.x, v.z);
      let dy = hd - s.yaw;
      while (dy > Math.PI) dy -= Math.PI * 2;
      while (dy < -Math.PI) dy += Math.PI * 2;
      const k = 1 - Math.exp(-realDt * 2.5);
      s.yaw += dy * k;
      const climb = Math.asin(Math.max(-1, Math.min(1, v.y / s.speed)));
      s.pitch += (climb * 0.7 - 0.12 - s.pitch) * k;
    }
    this.center.lerpVectors(this.ctl.prev, this.ctl.curr, Math.min(1, Math.max(0, alpha)));
    // ASK-T2-mxrcnaro: on a pocket planet the body + camera work in the sphere's frame (then rotated into the world)
    const planet = this.ctl.upOn;
    if (planet) this.ctl.syncAim();
    const vs = planet ? this.ctl.localView() : s;
    this.body.update(dt, this.center, vs, this.ctl);
    this.cam.update(realDt, this.center, vs, planet ? this.ctl.frameQ : null, this.ctl.upV);
    this.fxs.update(dt, this.center, s.velocity);
    this.fxs.wake(dt, this.center, s.velocity, s.speed, s.agl);
    const aura = this.form === 'base' ? 0 : this.form === 'gold' ? 0.7 : this.form === 'blue' ? 0.85 : 1;
    this.fxs.trail(dt, this.center, s.velocity, s.speed, this.kiColor, s.charging ? Math.max(aura, 0.9) : aura);
    this.aim.update(realDt, this.center);
    // first frame X01 sees the hero: fists in hand
    if (this.weaponPending && ctx.weapons?.host?.kind === 'hero') {
      this.weaponPending = false;
      if (ctx.weapons.current?.id !== 'ki') ctx.weapons.select('ki');
    }
    if (s.speed > this.stats.maxSpeed) this.stats.maxSpeed = s.speed;
    this.kiT -= dt;
    for (const p of this.powers) {
      try {
        p.update?.(dt);
      } catch (err) {
        reportError(`[hero] power ${p.id} update threw`, err);
      }
    }
  }

  /** What the step did: take-off ring, landing crater, smash-through damage, the sound barrier. */
  private afterStep(v0: number): void {
    const ctx = this.ctx;
    const s = this.ctl.state;
    const ev = this.ctl.ev;
    if (ev.tookOff) {
      if (s.agl < 3) this.fxs.takeoff(ev.takeoffAt, 1);
      this.cam.shake(0.35);
      this.cam.punch(5);
      this.emitAction('takeoff', ev.takeoffAt, 1);
    }
    for (let i = 0; i < ev.smashes; i++) {
      const at = ev.smashAt[i];
      const sp = Math.max(v0, s.speed / HERO.keepSpeed);
      try {
        ctx.damage?.apply({ position: at, radius: Math.min(45, 3 + sp / 40), impulse: Math.min(80, 6 + sp / 12), kind: 'impact', source: 'hero.smash', sourceRef: this, collider: ev.smashCol[i], dir: _v.copy(s.velocity).normalize(), normal: ev.smashN[i] });
      } catch (err) {
        reportError('[hero] smash damage failed', err);
      }
      // a car in the way is thrown, not just dented
      const tag = ctx.physics.tagOf(ev.smashCol[i]);
      if (tag?.kind === 'parkedCar') this.melee.hitCar(ev.smashCol[i], at, _v, true);
      this.fxs.smash(at, ev.smashN[i], sp);
      this.cam.shake(Math.min(0.7, 0.25 + sp / 900));
      this.stats.smashes++;
      this.emitAction('smash', at, Math.min(1, sp / 400));
    }
    if (ev.landed) {
      const sp = ev.landSpeed;
      if (ev.water === ev.water) {
        ctx.fx.splash?.({ position: ev.landAt, velocity: _v.set(0, -sp, 0), size: Math.min(14, 2 + sp / 30) });
        this.cam.shake(Math.min(0.8, sp / 250));
      } else if (sp > HERO.landSpeed) {
        // D04 crater under him (Violet ki melts the floor of every real landing, like H03's hammer-fist)
        const rim = this.fxs.landing(ev.landAt, ev.landNormal, sp, this, { effect: this.effectScale(), heat: this.form === 'violet' ? 0.6 : 0 });
        this.cam.shake(Math.min(1, 0.4 + sp / 500));
        this.cam.punch(Math.min(12, 4 + sp / 60));
        if (sp > 160) {
          ctx.game.slowMo(0.3, Math.min(1.4, 0.6 + sp / 900));
          this.landingShot(ev.landAt, rim > 0 ? this.fxs.lastCrater.rc : 0, Math.max(0, rim));
        }
        this.stats.landings++;
        this.lastLand.speed = sp;
        this.lastLand.at.copy(ev.landAt);
      } else if (sp > 6) this.fxs.takeoff(ev.landAt, 0.35);
      ctx.events.emit('heroLand', { position: ev.landAt, speed: sp });
    }
    if (ev.bump > 8) this.cam.shake(Math.min(0.4, ev.bump / 60));
    // the sound barrier, once per crossing
    if (s.supersonic && !this.wasSupersonic) {
      this.fxs.boom(this.ctl.curr, s.velocity, s.agl);
      // the pressure shell (F02, no damage): near the ground it rocks cars, sets off alarms, breaks glass
      try {
        ctx.features.shockwave?.spawn({ position: this.ctl.curr, tier: 'medium', strength: s.agl < 150 ? 0.4 : 0.22, damage: false, airOnly: s.agl > 80, source: 'hero.boom' });
      } catch (err) {
        reportError('[hero] boom wave failed', err);
      }
      this.cam.shake(0.55);
      this.cam.punch(8);
      this.stats.booms++;
      ctx.events.emit('heroBoom', { position: this.ctl.curr, speed: s.speed });
    }
    this.wasSupersonic = s.speed > 330 ? s.supersonic || this.wasSupersonic : false;
  }

  // ───────────────────────────── moves ─────────────────────────────
  /** Dash: instant top speed along the look (or the stick) for `sec` s, with a crack. jump false = only the quick
   * acceleration (autopilot launches). */
  dash(sec: number, jump = true): void {
    const s = this.ctl.state;
    if (s.mode === 'ground') this.ctl.takeOff(8);
    s.dash = sec;
    if (jump) {
      const cp = Math.cos(s.pitch);
      _v.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
      const sp = Math.min(Math.max(s.speed, HERO.dash * this.powerScale() * 0.75), this.ctl.limitSpeed);
      s.velocity.copy(_v).multiplyScalar(sp);
    }
    this.cam.punch(10);
    this.cam.shake(0.3);
    this.fxs.flare(this.center, 0.5, this.kiColor);
    this.emitAction('dash', this.center, 1);
  }

  /** Q / E (nothing to grab) / r3: in the air a meteor dive into a superhero landing; on the ground a stomp. */
  slam(): void {
    const s = this.ctl.state;
    if (s.mode !== 'ground' && s.agl > 3) {
      const ap = this.ctl.ap;
      ap.on = true;
      ap.land = true;
      ap.hasTarget = false;
      ap.speed = Math.max(HERO.boost * 1.5, Math.min(HERO.dash * this.powerScale(), s.speed + s.agl * 0.6));
      if (this.ctl.upOn) {
        // ASK-T2-mxrcnaro: the meteor dive goes down the planet's up
        const u = this.ctl.upV, vn = s.velocity.dot(u);
        s.velocity.addScaledVector(u, -vn).multiplyScalar(0.2).addScaledVector(u, -Math.max(30, s.speed * 0.5));
      } else s.velocity.set(s.velocity.x * 0.2, -Math.max(30, s.speed * 0.5), s.velocity.z * 0.2);
      this.fxs.flare(this.center, 0.6, this.kiColor);
      this.emitAction('slam', this.center, 1);
      return;
    }
    // stomp: a ki ring at the feet
    if (this.ctl.upOn) _a.copy(this.center).addScaledVector(this.ctl.upV, -HIP); // ASK-T2-mxrcnaro
    else _a.set(this.center.x, this.ctl.support, this.center.z);
    this.fxs.takeoff(_a, 1.4);
    this.fxs.ringPush(_a, 14, 9, 0.9);
    const ctx = this.ctx;
    try {
      ctx.npcs.ragdollBlast?.(_a, 12, 12);
      ctx.ragdolls?.impulseAt(_a, 12, 12, 0.7);
      ctx.damage?.apply({ position: _a, radius: 5, impulse: 12, kind: 'impact', source: 'hero.slam', sourceRef: this });
    } catch (err) {
      reportError('[hero] stomp failed', err);
    }
    this.body.hit('uppercut');
    this.cam.shake(0.6);
    this.cam.punch(6);
    this.emitAction('slam', _a, 0.7);
  }

  /** V / r4: vanish and reappear where the crosshair points (≤ 600 m), a little short of it. */
  blink(): void {
    const s = this.ctl.state;
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_v);
    this.aim.update(0, this.center, true);
    let dist = 120;
    if (this.aim.has) dist = Math.min(600, Math.max(4, this.aim.target.point.distanceTo(this.center) - 3));
    _b.copy(this.center).addScaledVector(_v, dist);
    this.blinkTo(_b, { vel: s.velocity });
  }

  /**
   * The one blink path (V, H03 blink-behind, commands; H08 adds its afterimages here): vanish, reappear at `to`
   * (LOCAL, kept ≥ the floor), streak + flares + a camera cut + the blink sound.
   */
  blinkTo(to: THREE.Vector3, o?: { vel?: THREE.Vector3 | null; punch?: number }): void {
    const s = this.ctl.state;
    _bf.copy(this.center);
    _bt.copy(to);
    const g = this.ctl.floorAt(_bt.x, _bt.z);
    if (_bt.y < g + HIP + 0.3) _bt.y = g + HIP + 0.3;
    this.fxs.streak(_bf, _bt, this.kiColor);
    this.fxs.flare(_bf, 0.4, this.kiColor);
    const air = s.mode !== 'ground' || _bt.y - HIP - g > 0.8;
    this.ctl.place(_bt, o?.vel ?? s.velocity, air);
    this.center.copy(_bt);
    this.fxs.flare(_bt, 0.5, this.kiColor);
    this.cam.snap();
    this.cam.punch(o?.punch ?? 7);
    // H08 reads `from` (afterimages along the path)
    this.ctx.events.emit('heroAction', { kind: 'blink', position: _bt, power: 1, from: _bf });
  }

  /** H08 super-speed dash: fly level at the floor (Controller.od) while set; null = back to normal flight. */
  overdrive(o: { speed: number; accel: number; turnDeg: number; agl: number } | null): void {
    const od = this.ctl.od;
    if (!o) {
      od.on = false;
      return;
    }
    od.on = true;
    od.speed = o.speed;
    od.accel = o.accel;
    od.turn = o.turnDeg;
    od.agl = o.agl;
  }

  /** 1 / 2 / 3, pad SPECIAL3, POWER: forms (H01: the ki colour + a speed multiplier; H04 stages the rest and calls
   *  this with fx = false). */
  setForm(form: Form | string, fx = true): void {
    const f = (FORMS as readonly string[]).includes(form) ? (form as Form) : 'base';
    if (f === this.form) return;
    this.form = f;
    this.ctl.state.form = f;
    if (!fx) return;
    this.fxs.flare(this.center, f === 'base' ? 0.4 : 1, this.kiColor);
    this.cam.shake(f === 'base' ? 0.15 : 0.5);
    this.cam.punch(f === 'base' ? 3 : 9);
    this.emitAction('aura', this.center, f === 'base' ? 0.3 : 1);
    this.ctx.events.emit('toast', { text: f === 'base' ? '✴ Base form' : `✴ ${f[0].toUpperCase()}${f.slice(1)} form · ×${FORM_SCALE[f]} speed`, ms: 1300 });
  }

  /** X / 💥 / pad Y tap: a ki burst all around (never hurts Kestrel). A power may own it (H04: the aura burst). */
  burst(): void {
    if (!this.active) return;
    if (this.powerAction('burst', 'press')) return;
    this.burstNow();
  }

  /** H01's own burst (no power took it). */
  private burstNow(): void {
    if (!this.active) return;
    const ctx = this.ctx;
    const c = this.center;
    this.fxs.flare(c, 1, this.kiColor);
    this.fxs.ringPush(c, 22, 14, 0.7);
    try {
      ctx.damage?.apply({ position: c, radius: 16, impulse: 18, kind: 'explosion', source: 'hero.burst', sourceRef: this });
      ctx.npcs.ragdollBlast?.(c, 24, 16);
      ctx.ragdolls?.impulseAt(c, 24, 16, 0.6);
      ctx.features.shockwave?.spawn({ position: c, tier: 'medium', strength: 0.8, inner: 22, source: 'hero.burst', pure: true, damage: false, airOnly: this.ctl.state.agl > 40 });
    } catch (err) {
      reportError('[hero] burst failed', err);
    }
    this.cam.shake(0.8);
    this.cam.punch(10);
    this.emitAction('burst', c, 1);
  }

  /** H01 fallback for a far FIRE (H02 brings real ki blasts): a ki ray to the crosshair, a ring + D01 at the end. */
  private kiShot(): void {
    if (this.kiT > 0) return;
    this.kiT = 0.12;
    const ctx = this.ctx;
    this.aim.update(0, this.center, true);
    const hand = this.body.hand(this.center, _a);
    if (this.aim.has && this.aim.target.distance < 600) _b.copy(this.aim.target.point);
    else {
      ctx.engine.camera.getWorldDirection(_v);
      _b.copy(hand).addScaledVector(_v, 300);
    }
    this.fxs.streak(hand, _b, this.kiColor);
    this.body.hit(Math.random() < 0.5 ? 'jabL' : 'jabR');
    if (this.aim.has && this.aim.target.distance < 600) {
      _v.subVectors(_b, hand).normalize();
      this.fxs.punch(_b, _v, 0.8, this.kiColor);
      try {
        ctx.damage?.apply({ position: _b, radius: 3.5, impulse: 9, kind: 'impact', source: 'hero.ki', dir: _v });
        if (this.aim.target.kind === 'car' && typeof this.aim.target.ref === 'number') this.melee.hitCar(this.aim.target.ref, _b, _v, false);
        ctx.npcs.ragdollHit?.(_b.x, _b.y, _b.z, 2.2, _v.x * 18, 7, _v.z * 18);
        ctx.ragdolls?.impulseAt(_b, 2.5, 14, 0.6);
      } catch (err) {
        reportError('[hero] ki shot failed', err);
      }
    }
    this.emitAction('blast', hand, 0.5);
  }

  private strikeFx(kind: 'jab' | 'kick', at: THREE.Vector3, dir: THREE.Vector3, power: number, faceYaw: number): void {
    const n = this.melee.punches % 2;
    this.body.hit(kind === 'kick' ? 'kick' : n === 1 ? 'jabL' : 'jabR', faceYaw);
    this.fxs.punch(at, dir, power, this.kiColor);
    this.cam.shake(kind === 'kick' ? 0.45 : 0.28);
    this.cam.punch(kind === 'kick' ? 6 : 3.5);
    // hit-stop: a beat of near-freeze on contact (real time)
    this.ctx.game.holdTimeScale('hero.hitstop', 0.06);
    this.hitStopT = HERO.hitStop * (kind === 'kick' ? 1.6 : 1);
    this.emitAction(kind, at, power);
  }

  /**
   * The superhero-landing shot: for 1.5 s (real) the camera sits low in front of Kestrel, looking up at him in the
   * crater while the dust wall races out behind; any look input or C ends it.
   */
  private landingShot(at: THREE.Vector3, rc = 0, rim = 0): void {
    if (this.cam.override || this.cam.mode !== 'chase' || this.ctl.upOn) return; // (ASK-T2-mxrcnaro: world-up shot)
    const yaw = this.body.bodyYaw;
    const side = Math.random() < 0.5 ? 1 : -1;
    const camAt = this.landCamAt.set(at.x + Math.sin(yaw) * 5.2 + Math.cos(yaw) * 2.2 * side, at.y + 0.5, at.z + Math.cos(yaw) * 5.2 - Math.sin(yaw) * 2.2 * side);
    const g = this.ctl.floorAt(camAt.x, camAt.z);
    if (camAt.y < g + 0.4) camAt.y = g + 0.4;
    if (rc > 0 && rim > 0) {
      // the D04 rim rising round him (inner wall 0.82 → crest 0.97–1.03 → outer foot 1.6 rc): the lens peeks over it
      const dx = camAt.x - at.x, dz = camAt.z - at.z;
      const rho = Math.sqrt(dx * dx + dz * dz) / rc;
      const h = rho <= 0.82 || rho >= 1.6 ? 0 : rho < 0.97 ? (rho - 0.82) / 0.15 : rho <= 1.03 ? 1 : (1.6 - rho) / 0.57;
      if (camAt.y < g + h * rim + 0.45) camAt.y = g + h * rim + 0.45;
    }
    const look = new THREE.Vector3();
    const m = new THREE.Matrix4();
    let t = 0;
    this.cam.override = (dt, out) => {
      t += dt;
      const inp = this.ctx.input.state;
      if (t > 1.5 || !this.active || Math.abs(inp.lookX) + Math.abs(inp.lookY) > 4 || this.ctl.state.mode !== 'ground' || this.cam.mode !== 'chase') return false;
      look.set(this.center.x, this.center.y + 0.2, this.center.z);
      out.position.copy(camAt);
      out.position.y += t * 0.25;
      m.lookAt(out.position, look, UP);
      out.quaternion.setFromRotationMatrix(m);
      out.fov = 50 + t * 4;
      return true;
    };
  }

  /** The melee host (agent punches). */
  get meleeHost(): MeleeHost {
    return this.mh;
  }

  /** Fly to a point at lunge speed, then call back (punch on arrival). */
  lungeTo(p: THREE.Vector3, then: () => void): void {
    const ap = this.ctl.ap;
    if (this.ctl.state.mode === 'ground') this.ctl.toAir();
    ap.on = true;
    ap.land = false;
    ap.hasTarget = true;
    ap.brake = true;
    ap.target.copy(p);
    ap.agl = -1;
    ap.speed = HERO.lungeSpeed * Math.sqrt(this.powerScale());
    ap.arriveR = 1.2;
    ap.onArrive = () => {
      then();
      // back on the ground if the target stood there
      const s = this.ctl.state;
      const floor = this.ctl.upOn ? s.position.y - HIP - s.agl : this.ctl.floorUnder();
      if (s.position.y - HIP - floor < 1.6) {
        this.ctl.place(s.position, null, false);
      }
    };
    this.emitAction('dash', this.center, 0.4);
  }

  private blastKick(at: THREE.Vector3, radius: number): void {
    const d = this.center.distanceTo(at);
    const reach = Math.max(6, radius * 1.6);
    if (d > reach) return;
    _v.subVectors(this.center, at);
    if (_v.lengthSq() < 1e-4) _v.set(0, 1, 0);
    _v.normalize();
    _v.y += 0.5;
    _v.normalize().multiplyScalar(Math.min(45, (radius * 3) / (d + 2)) * (1 - d / reach));
    if (_v.lengthSq() > 4) this.knock(_v);
  }

  private emitAction(kind: 'jab' | 'kick' | 'takeoff' | 'dash' | 'smash' | 'burst' | 'blink' | 'slam' | 'aura' | 'blast', at: THREE.Vector3, power: number): void {
    this.ctx.events.emit('heroAction', { kind, position: at, power });
  }

  // ───────────────────────────── Playable ─────────────────────────────
  private enter(h: Handoff): void {
    const ctx = this.ctx;
    // from a ship's helm (F there / Become): up off the roof over her helm with her speed and a leap (Helm.ts)
    const leap = this.modeBefore === 'ship' && this.helm.leap(h, _c, _v);
    const air = leap || (!h.grounded && h.agl > 2);
    if (!leap) {
      _c.copy(h.position);
      _v.copy(h.velocity);
    }
    if (leap) {
      // keep her full speed: he leaves the bridge as fast as she sails
    } else if (air) {
      // out of a plane: above it, clear of the fin; out of a falling car: right there
      if (h.agl > 50 && _v.length() > 40) _c.y += 22;
      _v.multiplyScalar(HERO.becomeKeep);
    } else {
      // step out beside what you drove (left = +X at yaw 0)
      if (h.agl < 3) {
        _c.x += Math.cos(h.yaw) * 2.6;
        _c.z -= Math.sin(h.yaw) * 2.6;
      }
      _v.y = 0;
      const hs = _v.length();
      if (hs > HERO.run) _v.multiplyScalar(HERO.run / hs);
    }
    this.ctl.place(_c, _v, air);
    const s = this.ctl.state;
    s.yaw = h.yaw;
    s.pitch = air ? 0 : -0.12;
    this.ctl.bodyYaw = this.ctl.frameYawOf(h.yaw); // ASK-T2-mxrcnaro: the planet frame's yaw (= h.yaw on Earth)
    this.ctl.ap.on = false;
    this.center.copy(s.position);
    this.active = true;
    this.wasActive = true;
    this.wasSupersonic = s.velocity.length() > 343;
    this.body.show(true, h.yaw);
    this.cam.mode = this.cam.mode === 'front' || this.cam.mode === 'orbit' ? 'chase' : this.cam.mode;
    this.cam.snap();
    this.rigMode = ctx.cameraRig.mode;
    this.weaponPending = true;
    this.jumpLatch = false;
    this.upPrev = this.boostPrev = false;
    ctx.features.heroPlanes?.setAnchor((out) => {
      if (!this.active) return false;
      this.body.hand(this.center, out);
      return true;
    });
    this.fxs.flare(this.center, 0.6, this.kiColor);
    this.emitAction('aura', this.center, 0.5);
    if (leap) {
      this.emitAction('takeoff', this.center, 1);
      this.cam.shake(0.35);
      this.cam.punch(6);
    }
    this.hud.entered();
  }

  private exit(): Handoff {
    const out = this.handoffOut(this.exitH);
    this.deactivate();
    return out;
  }

  /** Control went elsewhere: hide, drop holds, forget the autopilot. */
  private deactivate(): void {
    if (!this.wasActive && !this.active) return;
    this.active = false;
    this.wasActive = false;
    this.body.show(false, 0);
    this.ctl.ap.on = false;
    this.cam.override = null;
    this.body.holdClip = null;
    this.body.faceAim = false;
    this.body.armsOn = false;
    this.ctl.drift.set(0, 0, 0);
    this.ctl.state.charging = false;
    this.altHeld = false;
    this.orbDefault = false;
    this.stances.clear();
    this.shields.clear();
    this.releaseHolds();
    // H05 holds (the powers' onReset below drops the plane / leaves the wing too)
    this.limits.clear();
    this.ctl.limitSpeed = this.ctl.limitTurn = Infinity;
    this.externals.clear();
    this.ctl.external = false;
    this.ctl.ignoreSky = -1;
    this.body.frameOn = false;
    this.ctl.state.grabbing = false;
    for (const p of this.powers) {
      try {
        p.onReset?.();
      } catch (err) {
        reportError(`[hero] power ${p.id} onReset threw`, err);
      }
    }
    this.ctx.features.heroPlanes?.setAnchor(null);
    const t = this.ctx.input.touch;
    t.up = t.down = 0;
    t.boost = false;
  }

  private releaseHolds(): void {
    this.ctx.game.holdTimeScale('hero.hitstop', null);
    this.hitStopT = 0;
  }

  private place(h: Handoff): void {
    const air = !h.grounded && h.agl > 1;
    this.ctl.place(h.position, h.velocity, air);
    const s = this.ctl.state;
    s.yaw = h.yaw;
    s.pitch = air ? Math.max(-0.5, Math.min(0.3, h.pitch)) : -0.12;
    this.ctl.ap.on = false;
    this.center.copy(s.position);
    this.cam.snap();
  }

  handoffOut(out: Handoff): Handoff {
    const s = this.ctl.state;
    out.position.copy(this.active ? this.center : s.position);
    out.velocity.copy(s.velocity);
    out.yaw = s.mode !== 'ground' && s.speed > 5 ? Math.atan2(s.velocity.x, s.velocity.z) : s.yaw;
    out.pitch = s.pitch;
    out.agl = s.agl;
    out.grounded = s.mode === 'ground' && this.ctl.grounded;
    return out;
  }

  private focusPoint(): THREE.Vector3 | null {
    if (!this.active) return null;
    const cf = this.ctx.features.heroPlanes?.camFocus;
    if (cf && this.ctl.state.mode !== 'ground') return cf;
    return this.center;
  }

  /** R: the hero stays the hero, hovering 2 m above the nearest road. */
  private reset(): void {
    const ctx = this.ctx;
    // H06: R inside a plane cabin put him outside beside the plane already (resetRequested came first)
    if (performance.now() - this.resetClaimT < 500) {
      this.resetClaimT = -9;
      return;
    }
    const pose = ctx.world.findRespawn(this.center, this.ctl.state.yaw);
    ctx.ui.fade(() => {
      _c.set(pose.position.x, pose.position.y + 2 + HIP, pose.position.z);
      this.ctl.place(_c, null, true);
      this.ctl.state.yaw = pose.yaw;
      this.ctl.state.pitch = 0;
      this.center.copy(_c);
      this.cam.snap();
      for (const p of this.powers) {
        try {
          p.onReset?.();
          p.onHardReset?.();
        } catch (err) {
          reportError(`[hero] power ${p.id} reset threw`, err);
        }
      }
    });
  }

  /**
   * F: a ship's helm in reach (unless your car is nearer) · next to your car = get in · a ship in the crosshair = swoop
   * to her helm (Helm.ts; H06 adds boarding planes).
   */
  private interact(): boolean {
    const ctx = this.ctx;
    if (this.powerAction('interact', 'press')) return true;
    const v = ctx.vehicle;
    const carD = v.active && !v.state.exploded ? v.state.position.distanceTo(this.center) : Infinity;
    if (this.helm.interact(carD)) return true;
    if (ctx.features.circus?.boardFrom('hero')) return true; // T8-N03: F at the circus cannon / Globe
    if (ctx.features.bassquake?.boardFrom('hero')) return true; // T8-N11: F at the festival's DJ booth = the decks
    if (carD < 7) {
      void ctx.control.become('car');
      return true;
    }
    const ships = ctx.ships?.boardFrom ? ' · aim at a ship: F takes her helm' : '';
    ctx.events.emit('toast', { text: `🚗 F next to your car gets you in · "become car" brings it here${ships}`, ms: 2000 });
    return false;
  }
}
