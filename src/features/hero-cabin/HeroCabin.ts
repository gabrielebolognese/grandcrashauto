import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { clamp, len2 } from '../../core/math';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { PlaneCabin, PlaneTypeId, PlaneVisual } from '../../plane/types';
import { Walker, type CabinPose } from '../../walk/Walker';
import { BECOME } from '../become/config';
import { bodyOf } from '../hero-planes/Carry';
import { jointsNear } from '../hero-planes/geo';
import { HIP } from '../hero/Controller';
import { heroLook } from '../hero/HeroBody';
import { skyPlanes } from '../hero/planeHit';
import type { HeroCameraFn, HeroPower, IHero } from '../hero/types';
import type { CharacterHandle } from '../characters/types';
import { HC } from './config';
import { CabinHint } from './hint';
import { SeatPile } from './SeatPile';
import type { HeroCabinApi } from './types';

const UP = new THREE.Vector3(0, 1, 0);
const DEG = Math.PI / 180;
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Vector3();
const _qi = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _rq = { x: 0, y: 0, z: 0, w: 1 };
/** A body lying face down along +Z (the carried passenger): its up (+Y) turned to +Z. */
const _mx = new THREE.Matrix4().makeRotationX(Math.PI / 2);
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };

type Phase = 'off' | 'swoop' | 'inside' | 'breach' | 'rip';
type Side = 'L' | 'R';
/** Plane types with a walkable cabin. */
const CABIN_TYPES: ReadonlySet<PlaneTypeId> = new Set<PlaneTypeId>(['bizjet', 'airliner', 'jumbo']);

/** Sample a cabin profile array (halfW / ceil) at root z. */
function sampleAt(cab: PlaneCabin, arr: Float32Array, z: number): number {
  const f = clamp((z - cab.rearZ) / cab.step, 0, arr.length - 1);
  const i = Math.floor(f);
  const j = Math.min(arr.length - 1, i + 1);
  return arr[i] + (arr[j] - arr[i]) * (f - i);
}

/** Walkable half-width of the cabin at root (z, y) (0.12 m in from the skin). */
function halfWidth(cab: PlaneCabin, z: number, y: number): number {
  return cab.halfWidthAt ? cab.halfWidthAt(z, y) : sampleAt(cab, cab.halfW, z);
}

/**
 * H06 · HERO INSIDE PLANES (owner T8). Kestrel boards a cruising plane (F within 40 m: a swoop to the nearest window,
 * a punch, glass everywhere, he tumbles over a seat row into the aisle while the passengers scream and brace) and walks
 * its cabin as the walker's hero mode (src/walk/Walker.ts: real apparent gravity, anti-noclip, first / third person,
 * faster, higher jumps, the shoulder dash). The player mode stays 'plane' (the plane system flies it: assisted, held).
 * From inside: FIRE punches (a person = thrown out of the seat; a wall within reach = SMASH OUT: the hull bursts, the
 * decompression drags him to the hole and out), Q = BURST UP through the roof at 60 m/s, hold E facing the window over
 * a wing = RIP THE WING (the window pops, the wing tears in half, 0.6 s later the whole wing goes and he rides it down:
 * H05), F at the cockpit = the controls (Q there shoves the yoke: a jammed 25° dive, he gets up to watch), V = BLINK
 * OUT (25 m beside it, its speed), R = out beside it, hovering. Every exit hands the airframe to the sky first (G03
 * leave-behind forced on), then breaks the SKY plane, so the plane flies on / falls apart as a sky plane. Thrown out
 * by anything else (X, a split, a crash) he comes out as the hero too. Allocation-free per frame; exits allocate.
 */
export class HeroCabinSystem implements FeatureSystem, HeroCabinApi {
  readonly name = 'heroCabin';
  private phase: Phase = 'off';
  private power: (() => void) | null = null;
  private offs: (() => void)[] = [];
  private btns: HudButtonHandle[] = [];
  private hint: CabinHint | null = null;
  private readonly pose: CabinPose = {
    sec: 0, part: '', p: new THREE.Vector3(), v: new THREE.Vector3(), yaw: 0, pitch: 0, seat: -1, floating: false,
    world: new THREE.Vector3(), frameVel: new THREE.Vector3(), partQ: new THREE.Quaternion(),
    front: 0, back: 0, zMin: 0, zMax: 0, openFront: false, openRear: false,
  };
  // per-frame flags (cheap gates for input / HUD)
  private cabinOn = false;
  private pilotOn = false;
  private cand = -1;
  private candT = 0;
  // input edges
  private fireWas = false;
  private punchCd = 0;
  private uiPunch = false;
  private ripHeld = false;
  private jumpHeld = false;
  private keyQ = false;
  private keyV = false;
  // board swoop
  private swoopId = -1;
  private swoopT = 0;
  private swoopArrived = false;
  private swoopSide = 1;
  private swoopZ = 0;
  private readonly onArrive = (): void => {
    this.swoopArrived = true;
  };
  /** The passengers are built on the walker's next frame: the entry's screams / shoves wait for them. */
  private readonly entryAt = new THREE.Vector3();
  private entryFrames = 0;
  // breach (smash out) / rip
  private readonly hole = new THREE.Vector3();
  private readonly holeN = new THREE.Vector3();
  private breachT = 0;
  private ripT = 0;
  private ripSide: Side | null = null;
  private ripPhaseT = 0;
  private ripPending: { id: number; side: Side; t: number } | null = null;
  // nosedive
  private diveOn = false;
  private diveT = 0;
  private gammaSet = false;
  private diveGetUp = false;
  // crash / thrown out
  private crashT = -1;
  // hand-over
  private listening = false;
  private leftId = -1;
  // camera beat (the plane over his shoulder)
  private camId = -1;
  private camT = 0;
  private camAbove = false;
  private readonly camAt = new THREE.Vector3();
  // seat-row bowling: the torn seats (hidden in the interior, tumbling as one instanced pile) and this run's rows
  private readonly pile: SeatPile;
  private readonly bowlRows = new Set<number>();
  private bowlWas = false;
  private bowlScript = false;
  private bowlSoundT = 0;
  private noseGone = false;
  private seatsFor = -1;
  private pileFront = 0;
  private pileOpen = false;
  // rescue: the passenger under his arm (a C01 character), then set down on the ground, cheering
  private rescueWho = -1;
  private rescueT = 0;
  private carried: CharacterHandle | null = null;
  private carryPhase: 'none' | 'carry' | 'cheer' = 'none';
  private carryT = 0;
  private readonly carryAt = new THREE.Vector3();
  // time holds (real time)
  private slowT = 0;
  private slowOwner = '';
  private hintT = 0;
  stats = { boarded: 0, punches: 0, smashOuts: 0, burstUps: 0, wings: 0, blinks: 0, dives: 0, thrown: 0, seatsTorn: 0, noses: 0, rescued: 0 };

  constructor(private readonly ctx: GameContext) {
    this.pile = new SeatPile(ctx);
    const inp = ctx.input;
    // inside the cabin (input actionMode 'foot'): V / pad D-pad → = blink out. Q = burst up comes through the walker's
    // window key (core 'cabin': Q / pad D-pad ←), E = rip / rescue through the walker's grab (E / pad B).
    inp.registerAction('heroCabin.blink', { label: 'Inside a plane as Kestrel: blink out', keys: ['KeyV'], pad: ['SPECIAL2'], touch: 'r4', modes: ['foot'], when: () => this.cabinOn });
    // at the controls of the plane he boarded: pad L3 shoves the yoke (keyboard Q: read raw, Q is the rudder there)
    inp.registerAction('heroCabin.dive', { label: 'Kestrel at the controls: shove the yoke (nosedive)', pad: ['HORN'], touch: 'r4', modes: ['plane'], when: () => this.pilotOn });
  }

  // ─────────────────────────────── API ───────────────────────────────
  get fists(): boolean {
    return this.cabinOn;
  }
  get inside(): boolean {
    return this.cabinOn;
  }
  get pilot(): boolean {
    return this.pilotOn;
  }
  get candidate(): number {
    return this.cand;
  }

  private get walker(): Walker | null {
    const w = this.ctx.walker;
    return w instanceof Walker ? w : null;
  }

  private get hero(): IHero | null {
    return this.ctx.hero ?? null;
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const ctx = this.ctx;
    const ev = ctx.events;
    this.offs.push(
      ev.on('planes.leftBehind', (e) => {
        if (this.listening) this.leftId = e.skyId;
      }),
      ev.on('originShift', ({ delta }) => {
        this.camAt.sub(delta);
        this.carryAt.sub(delta);
      }),
      // the plane system flies a visual we tore seats out of again (repaired): the seats come back
      ev.on('planeSpawned', () => this.pile.onPlaneSpawned()),
      // R inside: out beside the plane, hovering (the hero's own reset is told to skip this one)
      ev.on('resetRequested', () => {
        if (!this.cabinOn && !this.pilotOn) return;
        const r = this.blinkOut(true);
        if (!r.startsWith('error')) this.hero?.claimReset?.();
      }),
      ev.on('stateChanged', ({ to }) => {
        if (to !== 'driving') this.releaseSlow();
      }),
    );
    const w = this.walker;
    if (w) w.heroHooks = { window: () => !this.burstUp().startsWith('error') };
    const hero = this.hero;
    if (hero) {
      const power: HeroPower = {
        id: 'heroCabin',
        priority: 11,
        onAction: (a, ph) => a === 'interact' && ph === 'press' && this.interactPress(),
        preCommand: (args) => this.preCommand(args),
        status: (out) => {
          out.cabin = this.status();
        },
        onReset: () => this.cancelSwoop(),
      };
      this.power = hero.addPower(power);
    }
    this.hint = new CabinHint(ctx);
    this.pile.init();
    this.addButtons();
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    for (const b of this.btns) b.remove();
    this.btns = [];
    this.power?.();
    this.power = null;
    const w = this.walker;
    if (w && w.heroHooks) w.heroHooks = null;
    this.endDive();
    this.releaseSlow();
    this.hint?.dispose();
    this.hint = null;
    this.pile.dispose();
    this.carried?.dispose();
    this.carried = null;
  }

  // ─────────────────────────────── phone buttons ───────────────────────────────
  private addButtons(): void {
    const { ctx } = this;
    const ui = ctx.ui;
    const P = ['plane'] as const;
    const add = (b: HudButtonHandle | null | undefined) => b && this.btns.push(b);
    const inCab = () => this.cabinOn && this.phase !== 'rip';
    add(ui.addButton({ id: 'heroCabin.punch', slot: 'fire', label: 'PUNCH', icon: '✊', modes: P, touchOnly: true, priority: 5, visible: inCab, onHold: (d) => (this.uiPunch = d) }));
    add(ui.addButton({ id: 'heroCabin.jump', slot: 'alt', label: 'JUMP', icon: '⤒', modes: P, touchOnly: true, priority: 5, visible: inCab, onHold: (d) => (this.jumpHeld = d) }));
    add(ui.addButton({ id: 'heroCabin.burst', slot: 'r1', label: 'BURST UP', icon: '⏫', modes: P, touchOnly: true, priority: 5, visible: inCab, onPress: () => this.toast(this.burstUp()) }));
    add(ui.addButton({ id: 'heroCabin.dash', slot: 'r2', label: 'DASH', icon: '⚡', modes: P, touchOnly: true, priority: 5, visible: inCab, onPress: () => this.walker?.heroDash() }));
    add(ui.addButton({
      id: 'heroCabin.rip', slot: 'r3', label: 'RIP WING', icon: '🪽', modes: P, touchOnly: true, priority: 5,
      visible: () => inCab() && this.ripSide !== null, onHold: (d) => (this.ripHeld = d), progress: () => (this.ripT > 0 ? this.ripT / HC.ripHold : -1),
    }));
    add(ui.addButton({
      id: 'heroCabin.rescue', slot: 'r3', label: 'RESCUE', icon: '🫂', modes: P, touchOnly: true, priority: 4,
      visible: () => inCab() && this.ripSide === null && this.rescueWho >= 0, onHold: (d) => (this.ripHeld = d), progress: () => (this.rescueT > 0 ? this.rescueT / HC.rescueHold : -1),
    }));
    add(ui.addButton({ id: 'heroCabin.blinkOut', slot: 'r4', label: 'BLINK OUT', icon: '✦', modes: P, touchOnly: true, priority: 5, visible: () => this.cabinOn, action: 'heroCabin.blink', onPress: () => this.toast(this.blinkOut()) }));
    add(ui.addButton({ id: 'heroCabin.controls', slot: 'r5', label: 'CONTROLS', icon: '✈', modes: P, touchOnly: true, priority: 5, visible: () => inCab() && !!this.walker?.canTakeControls, onPress: () => this.walker?.interact() }));
    add(ui.addButton({ id: 'heroCabin.view', slot: 'r6', label: 'VIEW', icon: '👁', modes: P, touchOnly: true, priority: 5, visible: inCab, action: 'camera', onPress: () => this.walker?.toggleView() }));
    // at the controls of the plane he boarded
    add(ui.addButton({ id: 'heroCabin.nosedive', slot: 'r4', label: 'NOSEDIVE', icon: '🛬', modes: P, touchOnly: true, priority: 5, visible: () => this.pilotOn && !this.diveOn, action: 'heroCabin.dive', onPress: () => this.toast(this.nosedive()) }));
    add(ui.addButton({ id: 'heroCabin.pilotBlink', slot: 'r6', label: 'BLINK OUT', icon: '✦', modes: P, touchOnly: true, priority: 5, visible: () => this.pilotOn, onPress: () => this.toast(this.blinkOut()) }));
    // outside, as the hero: a boardable plane within reach
    add(ui.addButton({ id: 'heroCabin.board', slot: 'context', label: 'BOARD THE PLANE', icon: '🛫', modes: ['hero'], priority: 4, action: 'interact', visible: () => this.cand >= 0 && this.phase === 'off', onPress: () => this.interactPress() }));
  }

  private toast(r: string): void {
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: `⚠ ${r.slice(7)}`, ms: 1800 });
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    const w = this.walker;
    const driving = ctx.game.state === 'driving';
    const plane = driving && ctx.game.mode === 'plane';
    this.cabinOn = plane && !!w && w.hero && w.mode === 'cabin';
    const P = ctx.planes;
    this.pilotOn = plane && !!w && !w.active && w.heroFlight && P.active && !P.crashed && !!P.currentTracked?.body;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.releaseSlow();
    }
    if (this.hintT > 0) this.hintT -= realDt;
    this.hint?.update(this.cabinOn || this.pilotOn ? this.hintText() : null, realDt);
  }

  fixedUpdate(_dt: number): void {
    // the jammed dive: the assists hold this flight path (the agent clears the field first every step: written after)
    const P = this.ctx.planes;
    if (this.diveOn) {
      if (!P.active || P.crashed || this.ctx.game.mode !== 'plane') this.endDive();
      else {
        P.autopilotGamma = HC.diveGamma;
        this.gammaSet = true;
      }
    }
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const w = this.walker;
    this.punchCd = Math.max(0, this.punchCd - dt);
    if (this.camT > 0) this.camT -= dt;
    this.bowlSoundT -= dt;
    this.pile.tick(dt);
    if (this.carryPhase !== 'none') this.stepCarry(dt);
    // the hero outside: boarding candidates (5 Hz) and the swoop
    const hero = this.hero;
    if (hero?.active) {
      this.candT -= dt;
      if (this.candT <= 0) {
        this.candT = 0.2;
        this.cand = this.phase === 'off' ? this.findCandidate(hero) : -1;
      }
      if (this.phase === 'swoop') this.stepSwoop(hero, dt);
      if (this.ripPending) this.stepRipPending(hero, dt);
    } else this.cand = -1;
    if (this.phase === 'swoop' && !hero?.active) this.cancelSwoop();
    // inside: the walker carries him; read FIRE / E / jump, the rules, the exits
    if (w && this.cabinOn) {
      if (this.phase === 'off' || this.phase === 'swoop') {
        this.phase = 'inside';
        this.hintT = HC.hintS;
      }
      w.touchJump = this.jumpHeld;
      this.stepInside(w, dt);
    } else {
      if (w) w.touchJump = false;
      // the pile keeps falling out of a plane he left
      this.pile.update(dt, this.pileFront, this.pileOpen, null, null);
      this.bowlScript = false;
      this.rescueWho = -1;
      if (this.phase === 'inside' || this.phase === 'breach' || this.phase === 'rip') {
        // thrown out of the plane by something else (X, a split, a crash): out comes the hero
        if (w && w.hero && (w.mode === 'fall' || w.mode === 'ground')) this.exitFall(w);
        else if (!this.pilotOn && !(w && w.hero && w.mode === 'cabin')) this.phase = 'off'; // (boarded this frame: the flags catch up)
      }
      this.ripSide = null;
      this.ripT = 0;
    }
    // at the controls: Q shoves the yoke, V blinks out (raw keys: the rudder / part switch keep working)
    if (this.pilotOn) {
      const q = ctx.input.isKeyDown('KeyQ');
      const v = ctx.input.isKeyDown('KeyV');
      if (q && !this.keyQ) this.toast(this.nosedive());
      if (v && !this.keyV) this.toast(this.blinkOut());
      this.keyQ = q;
      this.keyV = v;
      if (ctx.input.pressed('heroCabin.dive')) this.toast(this.nosedive());
      // back in the seat after the dive: the controls are his again
      if (this.diveOn && !this.diveGetUp && this.diveT > HC.diveGetUp + 0.6) this.endDive();
    } else this.keyQ = this.keyV = false;
    if (this.diveOn) {
      this.diveT += dt;
      if (this.diveGetUp && this.diveT >= HC.diveGetUp) {
        this.diveGetUp = false;
        this.getUp();
      }
    }
  }

  // ─────────────────────────────── inside ───────────────────────────────
  private stepInside(w: Walker, dt: number): void {
    const ctx = this.ctx;
    const pose = w.cabinPose(this.pose);
    const P = ctx.planes;
    const cab = P.visual?.cabin ?? null;
    if (!pose || !cab) return;
    // a crash with him inside: he bursts out of the wreck (a split high up: the decompression / the fall get him out,
    // and if he is still in there 4 s later he bursts out anyway)
    if (P.crashed) {
      if (this.crashT < 0) this.crashT = 0;
      this.crashT += dt;
      let g = 0;
      try {
        const gg = ctx.world.groundHeightAt(pose.world.x, pose.world.z);
        g = Number.isFinite(gg) ? gg : 0;
      } catch {
        g = 0;
      }
      const low = pose.world.y - g < 40;
      if ((low && this.crashT >= HC.crashDelay) || this.crashT > 4) {
        this.exitCrash(w);
        return;
      }
    } else this.crashT = -1;
    // the entry: once the passengers exist (built on the walker's first frame), they scream, brace and get shoved
    if (this.entryFrames > 0) {
      const people = w.cabinPeople;
      if (people.aboard > 0 || --this.entryFrames <= 0) {
        this.entryFrames = 0;
        people.startle(this.entryAt, 3, 1.25);
        people.throwNear(this.entryAt, 1.6, 3);
      }
    }
    if (ctx.input.pressed('heroCabin.blink')) {
      this.toast(this.blinkOut());
      return;
    }
    if (this.phase === 'breach') {
      this.breachT += dt;
      if (this.breachT >= HC.breachTime || pose.p.distanceTo(this.hole) < 0.9) this.exitBreach(w);
      return;
    }
    if (this.phase === 'rip') {
      this.ripPhaseT += dt;
      if (this.ripPhaseT >= HC.ripDelay) this.exitRip();
      return;
    }
    // FIRE (mouse / J / pad RB through the weapons' action, the phone's PUNCH)
    const fire = ctx.input.held('weapon.fire') || this.uiPunch;
    if (fire && !this.fireWas && this.punchCd <= 0) this.punch(w, cab);
    this.fireWas = fire;
    // hold E facing the window over a wing: rip it off
    this.ripSide = this.overWing(cab);
    const grab = ctx.input.state.grab || this.ripHeld;
    if (this.ripSide && grab) {
      this.ripT += dt;
      if (this.ripT >= HC.ripHold) this.popWindow(w, cab, this.ripSide);
    } else this.ripT = Math.max(0, this.ripT - dt * 2);
    if (this.phase !== 'inside') return;
    // seat-row bowling: a fast shoulder dash tears the rows it touches loose; the front wall: the nose goes
    const vis = P.visual!;
    if (this.pile.planeVisual !== vis) {
      this.pile.begin(vis, cab);
      this.noseGone = false;
      this.bowlRows.clear();
    }
    if (this.seatsFor !== w.startSerial) {
      // the walker forgets torn seats at every start: they stay gone (up from the pilot seat, F again)
      this.seatsFor = w.startSerial;
      this.pile.forEachTorn((k) => w.tearSeat(k));
    }
    const dashing = w.dashing > 0;
    if (dashing && !this.bowlWas) this.bowlRows.clear();
    this.bowlWas = dashing;
    if (this.bowlScript) {
      if (this.noseGone || pose.openFront) this.bowlScript = false;
      else if (!dashing && pose.p.z < pose.zMax - 1.5) w.heroDash();
    }
    if (dashing && len2(pose.v.x, pose.v.z) >= HC.bowlSpeed) this.bowl(w, cab, pose);
    this.pileFront = pose.front === 0 ? cab.frontZ : pose.zMax;
    this.pileOpen = pose.openFront;
    this.pile.update(dt, this.pileFront, this.pileOpen, pose.p, pose.v);
    // the rescue: hold E on a passenger while the plane is breaking: he carries them out under one arm
    const breaking = (P.currentTracked?.brokenJoints.size ?? 0) > 0 || !!P.wingFailure || this.diveOn;
    if (breaking && !this.ripSide) {
      const cp = Math.cos(pose.pitch);
      const fist = _a.set(Math.sin(pose.yaw) * cp, Math.sin(pose.pitch), Math.cos(pose.yaw) * cp).multiplyScalar(0.8).add(pose.p);
      fist.y += pose.floating ? 0.9 : 1.4;
      this.rescueWho = w.cabinPeople.nearest(fist, HC.passengerReach + 0.4);
      if (this.rescueWho >= 0 && grab) {
        this.rescueT += dt;
        if (this.rescueT >= HC.rescueHold) this.rescue(w, this.rescueWho);
      } else this.rescueT = 0;
    } else {
      this.rescueWho = -1;
      this.rescueT = 0;
    }
  }

  /** The dash tears the seats beside / ahead of him out of their rows (and the people in them go too). */
  private bowl(w: Walker, cab: PlaneCabin, pose: CabinPose): void {
    const ctx = this.ctx;
    const S = cab.seats;
    const p = pose.p, v = pose.v;
    const dirZ = Math.sign(v.z) || 1;
    let torn = 0;
    for (let k = 0; k < S.length; k++) {
      const s = S[k];
      if (Math.abs(s.z - p.z) > 0.62 || Math.abs(s.x - p.x) > 1.85) continue;
      if ((s.z - p.z) * dirZ < -0.35 || s.z > pose.zMax || s.z < pose.zMin || w.seatTorn(k)) continue;
      w.tearSeat(k);
      _c.set(v.x * 0.8, 0, v.z * 1.02);
      this.pile.tear(k, _c);
      // whoever sits there flies with the row
      const who = w.cabinPeople.nearest(_b.set(s.x, s.y + 0.75, s.z), 0.6, true);
      if (who >= 0) {
        _c.set(v.x * 0.9 + (Math.random() - 0.5) * 2, 2.5 + Math.random() * 2, v.z * 1.05);
        w.cabinPeople.throwPerson(who, _c);
        this.stats.thrown++;
      }
      this.bowlRows.add(Math.round(s.z * 4));
      torn++;
    }
    if (!torn) return;
    this.stats.seatsTorn += torn;
    w.extendDash(0.16);
    w.shake(0.6, 0.3);
    if (this.bowlSoundT <= 0) {
      this.bowlSoundT = 0.12;
      w.rootToWorld(_b.set(p.x, p.y + 0.6, p.z + dirZ * 0.8), _e);
      ctx.events.emit('heroAction', { kind: 'bowl', position: _e, power: 1, n: this.bowlRows.size });
      w.cabinPeople.startle(_b, 2, 1.1);
    }
    // the front bulkhead after a real run: the nose separates in front of him
    if (!this.noseGone && this.bowlRows.size >= 3 && pose.front === 0 && !pose.openFront && p.z > cab.frontZ - 1.4 && dirZ > 0) this.breakNose(w, cab, pose);
  }

  /** The cockpit's joint to the front cabin section breaks (the player's plane splits): the nose falls away. */
  private breakNose(w: Walker, cab: PlaneCabin, pose: CabinPose): void {
    const ctx = this.ctx;
    const P = ctx.planes;
    const vis = P.visual;
    const tracked = P.currentTracked;
    const s0 = cab.sections[0]?.part;
    if (!vis || !tracked || !s0) return;
    const j = vis.joints.find((x) => (x.a === 'cockpit' && x.b === s0) || (x.b === 'cockpit' && x.a === s0));
    if (!j || tracked.brokenJoints.has(j.id)) return;
    this.noseGone = true;
    this.bowlScript = false;
    this.stats.noses++;
    const door = w.rootToWorld(_b.set(0, cab.floorY + 1, cab.frontZ), new THREE.Vector3());
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(pose.partQ);
    const v = new THREE.Vector3().copy(pose.frameVel).addScaledVector(fwd, 9);
    try {
      ctx.fx.debrisBurst?.({ position: door, velocity: v, count: 34, size: 0.4, kind: 'panel' });
      ctx.fx.debrisBurst?.({ position: door, velocity: v, count: 22, size: 0.3, kind: 'metal' });
      ctx.fx.debrisBurst?.({ position: door, velocity: v, count: 26, size: 0.16, kind: 'paper' });
      ctx.fx.glassShards(door, 30);
      ctx.fx.mist?.(door, pose.frameVel, 6);
      ctx.fx.sparks(door, fwd, 1.5);
      ctx.breakup.breakJoints(tracked, [j.id], { center: door.clone(), energy: 450, kind: 'impact' });
    } catch (err) {
      reportError('[heroCabin] the nose break failed', err);
    }
    this.pile.spill(7);
    w.shake(1.2, 1.1);
    this.slow(0.3, 1.1, 'heroCabin.nose');
    ctx.events.emit('heroAction', { kind: 'bowl', position: door, power: 1, n: 0 });
    ctx.events.emit('vibrate', { pattern: [140, 40, 200] });
    ctx.events.emit('toast', { text: '💥 The nose snapped off in front of you', ms: 2000 });
  }

  // ─────────────────────────────── rescue ───────────────────────────────
  /** Kestrel takes passenger i under one arm and gets out of the breaking plane with them. */
  private rescue(w: Walker, i: number): void {
    const ctx = this.ctx;
    const chars = ctx.characters;
    this.rescueT = 0;
    if (!chars || this.carried || !w.cabinPeople.take(i)) return;
    const pose = w.cabinPose(this.pose);
    if (!pose) return;
    try {
      this.carried = chars.create({ look: 'passenger', seed: 1000 + i * 7 + this.stats.rescued, shadow: true, rubberneck: false, clip: 'flail' });
    } catch {
      this.carried = null;
    }
    const at = new THREE.Vector3().copy(pose.world);
    ctx.events.emit('heroAction', { kind: 'rescue', position: at, power: 1, n: 0 });
    const r = this.blinkOut(false, true);
    if (r.startsWith('error') || !this.hero?.active) {
      this.carried?.dispose();
      this.carried = null;
      return;
    }
    this.carryPhase = 'carry';
    this.carryT = 0;
    this.stats.rescued++;
    ctx.events.emit('toast', { text: '🫂 Kestrel carries a passenger out: down to the ground', ms: 2000 });
  }

  /** Per frame while carrying: the passenger under his arm, he flies down; on the ground they are set down, cheering. */
  private stepCarry(dt: number): void {
    const ctx = this.ctx;
    const hero = this.hero;
    const h = this.carried;
    this.carryT += dt;
    if (!h || !h.alive) {
      this.carryPhase = 'none';
      this.carried = null;
      return;
    }
    if (this.carryPhase === 'cheer') {
      // cheering where he set them down; gone after a while (or when far away)
      if (this.carryT > 2 && h.clip !== 'wave' && this.carryT < 3) h.play('wave', 0.4);
      const far = ctx.engine.camera.position.distanceToSquared(this.carryAt) > 600 * 600;
      if (this.carryT > 30 || far) {
        h.dispose();
        this.carried = null;
        this.carryPhase = 'none';
      }
      return;
    }
    if (!hero?.active) {
      // he became something else on the way: they land safe where they are
      this.setDown(h, null);
      return;
    }
    const s = hero.state;
    const c = hero.centerOf ? hero.centerOf(_c) : _c.copy(s.position);
    const yaw = s.speed > 3 ? Math.atan2(s.velocity.x, s.velocity.z) : s.yaw;
    // under his left arm (+X = left at yaw 0): lying across his hip, face down, feet behind
    const lx = Math.cos(yaw), lz = -Math.sin(yaw);
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    _m.makeRotationY(yaw).multiply(_mx);
    _m.setPosition(c.x + lx * 0.42 - fx * 0.85, c.y - 0.15, c.z + lz * 0.42 - fz * 0.85);
    h.setMatrix(_m);
    // down to the ground below him, slowing to a touch-down
    const g = hero.floorAt ? hero.floorAt(c.x, c.z, c.y) : 0;
    const tgt = _d.set(c.x + s.velocity.x * 0.15, g + HIP + 0.4, c.z + s.velocity.z * 0.15);
    const dist = c.distanceTo(tgt);
    if (c.y - HIP - g < 1.6 || this.carryT > 20) {
      hero.flyTo?.(null);
      hero.settle?.(2);
      this.setDown(h, hero);
      return;
    }
    hero.flyTo?.(tgt, clamp(dist * 0.9, 8, 160), 1.2, null);
  }

  /** On the ground beside him (or right below where they are), facing him, cheering. */
  private setDown(h: CharacterHandle, hero: IHero | null): void {
    const ctx = this.ctx;
    const c = hero?.centerOf ? hero.centerOf(_c) : _c.setFromMatrixPosition(h.matrix);
    const yaw = hero ? hero.state.yaw : 0;
    const x = c.x + Math.cos(yaw) * 1.1, z = c.z - Math.sin(yaw) * 1.1;
    let g = c.y - HIP;
    try {
      const gg = hero?.floorAt ? hero.floorAt(x, z, c.y) : ctx.world.groundHeightAt(x, z);
      if (Number.isFinite(gg)) g = gg;
    } catch {
      /* ground */
    }
    h.setPose(x, g, z, Math.atan2(c.x - x, c.z - z));
    h.play('cheer', 0.3);
    this.carryAt.set(x, g, z);
    this.carryPhase = 'cheer';
    this.carryT = 0;
    ctx.events.emit('heroAction', { kind: 'rescue', position: this.carryAt, power: 1, n: 1 });
    ctx.events.emit('npcStartled', { position: this.carryAt, count: 1, scream: false });
    ctx.events.emit('toast', { text: '🙌 Set down safe: they cheer', ms: 1800 });
  }

  /** The window side of the over-wing seats he faces ('L' = +X), or null. */
  private overWing(cab: PlaneCabin): Side | null {
    const vis = this.ctx.planes.visual;
    if (!vis) return null;
    const p = this.pose.p;
    const sx = Math.sin(this.pose.yaw);
    if (Math.abs(sx) < 0.45) return null;
    const side: Side = sx > 0 ? 'L' : 'R';
    if (Math.sign(p.x) !== (side === 'L' ? 1 : -1) && Math.abs(p.x) > 0.3) return null;
    const wing = vis.partByName[`wing${side}1`];
    if (!wing || wing.object.parent !== vis.root) return null;
    const c = wing.boxCenter, h = wing.halfExtents;
    if (p.z < c.z - h.z || p.z > c.z + h.z) return null;
    // close to the windows of that side (the aisle next to the window block, or the seats themselves)
    const hw = halfWidth(cab, p.z, cab.floorY + 1);
    return Math.abs(p.x) > hw * 0.35 ? side : null;
  }

  /** FIRE inside: a person in reach is thrown out of the seat; a wall along the look within reach = smash out. */
  private punch(w: Walker, cab: PlaneCabin): void {
    const ctx = this.ctx;
    const pose = this.pose;
    this.punchCd = HC.punchCooldown;
    this.stats.punches++;
    w.punchSwing(1);
    const cp = Math.cos(pose.pitch);
    const dir = _d.set(Math.sin(pose.yaw) * cp, Math.sin(pose.pitch), Math.cos(pose.yaw) * cp);
    const eyeY = pose.floating ? 0.9 : Math.min(1.62, sampleAt(cab, cab.ceil, pose.p.z) - cab.floorY - 0.12);
    const eye = _a.copy(pose.p);
    eye.y += eyeY;
    // a person within reach of the fist: unbelted and thrown
    const people = w.cabinPeople;
    const fist = _b.copy(eye).addScaledVector(dir, 0.75);
    const who = people.nearest(fist, HC.passengerReach);
    if (who >= 0) {
      _c.copy(dir).multiplyScalar(HC.punchThrow);
      _c.y = Math.max(_c.y, 0) + 2.2;
      people.throwPerson(who, _c);
      people.startle(fist, 2, 1);
      this.stats.thrown++;
      w.shake(0.3, 0.2);
      w.rootToWorld(fist, _e);
      ctx.events.emit('heroAction', { kind: 'cabinPunch', position: _e, power: 0.8, n: 1 });
      return;
    }
    // the wall / the roof along the look
    const ceilAt = (z: number) => sampleAt(cab, cab.ceil, z);
    for (let t = 0.3; t <= HC.punchReach; t += 0.08) {
      const q = _b.copy(eye).addScaledVector(dir, t);
      if (q.z > cab.frontZ - 0.1 || q.z < cab.rearZ + 0.1) {
        // the front / rear bulkhead: a dent and a boom (the cockpit door holds)
        w.shake(0.5, 0.3);
        w.rootToWorld(q, _e);
        ctx.events.emit('heroAction', { kind: 'cabinPunch', position: _e, power: 1, n: 1 });
        return;
      }
      if (q.y >= ceilAt(q.z) - 0.04) {
        this.breach(w, q, _c.set(0, 1, 0));
        return;
      }
      if (q.y <= cab.floorY + 0.02) {
        w.shake(0.45, 0.25);
        w.rootToWorld(q, _e);
        ctx.events.emit('heroAction', { kind: 'cabinPunch', position: _e, power: 0.9, n: 1 });
        return;
      }
      if (Math.abs(q.x) >= halfWidth(cab, q.z, q.y) + 0.05) {
        this.breach(w, q, _c.set(Math.sign(q.x), 0, 0));
        return;
      }
    }
    w.rootToWorld(fist, _e);
    ctx.events.emit('heroAction', { kind: 'cabinPunch', position: _e, power: 0.3, n: 0 });
  }

  /** The hull bursts at root point q (normal n out of the cabin): decompression drags him to the hole. */
  private breach(w: Walker, q: THREE.Vector3, n: THREE.Vector3): void {
    const ctx = this.ctx;
    const pose = this.pose;
    this.phase = 'breach';
    this.breachT = 0;
    this.hole.copy(q);
    this.holeN.copy(n);
    const at = w.rootToWorld(q, new THREE.Vector3());
    const out = _c.copy(n).applyQuaternion(pose.partQ);
    const v = new THREE.Vector3().copy(pose.frameVel).addScaledVector(out, 7);
    try {
      ctx.fx.glassShards(at, 40);
      ctx.fx.debrisBurst?.({ position: at, velocity: v, count: 26, size: 0.32, kind: 'panel' });
      ctx.fx.debrisBurst?.({ position: at, velocity: v, count: 18, size: 0.26, kind: 'cushion' });
      ctx.fx.debrisBurst?.({ position: at, velocity: v, count: 34, size: 0.18, kind: 'paper' });
      ctx.fx.mist?.(at, pose.frameVel, 5);
      ctx.fx.sparks(at, out, 1);
    } catch (err) {
      reportError('[heroCabin] breach fx failed', err);
    }
    w.pull(q, HC.breachPull, HC.breachTime + 0.3);
    w.shake(1.1, 0.8);
    // the people near the hole go flying toward it
    _e.copy(q).sub(pose.p).normalize().multiplyScalar(5);
    w.cabinPeople.throwNear(q, 4.5, 3, _e);
    w.cabinPeople.startle(q, 3, 1.3);
    this.slow(HC.breachSlow, 0.5, 'heroCabin.breach');
    ctx.events.emit('heroAction', { kind: 'smashOut', position: at, power: 1, n: 0 });
    ctx.events.emit('vibrate', { pattern: [90, 30, 140] });
  }

  /** Window over the wing: pops, the wing tears in half (the plane's own flow), the rest goes after ripDelay. */
  private popWindow(w: Walker, cab: PlaneCabin, side: Side): void {
    const ctx = this.ctx;
    const pose = this.pose;
    const sx = side === 'L' ? 1 : -1;
    this.phase = 'rip';
    this.ripPhaseT = 0;
    this.ripT = 0;
    this.ripSide = side;
    const y = cab.floorY + 1.25;
    this.hole.set(sx * (halfWidth(cab, pose.p.z, y) + 0.1), y, pose.p.z);
    this.holeN.set(sx, 0, 0);
    const at = w.rootToWorld(this.hole, new THREE.Vector3());
    try {
      ctx.fx.glassShards(at, 50);
      ctx.fx.mist?.(at, pose.frameVel, 3);
      ctx.fx.debrisBurst?.({ position: at, velocity: pose.frameVel.clone(), count: 20, size: 0.16, kind: 'paper' });
    } catch (err) {
      reportError('[heroCabin] window fx failed', err);
    }
    ctx.events.emit('glassBreak', { position: at, shattered: true });
    w.punchSwing(1.5);
    w.shake(1.1, 1.1);
    w.pull(this.hole, 10, 0.5);
    w.cabinPeople.startle(this.hole, 3, 1.3);
    // the wing tears in half now (the plane's own wing failure: it starts to roll)
    try {
      ctx.planes.breakWing?.(side, 'half');
    } catch (err) {
      reportError('[heroCabin] breakWing failed', err);
    }
    this.slow(0.5, 0.6, 'heroCabin.rip');
    ctx.events.emit('heroAction', { kind: 'ripWing', position: at, power: 1, n: 0 });
  }

  // ─────────────────────────────── exits ───────────────────────────────
  /**
   * Leave the flown plane as the hero with the airframe handed to the sky (G03 leave-behind forced on for this one).
   * Returns its sky id, -1 when nothing flies on (a wreck), -2 when the hero could not take over.
   */
  private leavePlane(): number {
    const ctx = this.ctx;
    const P = ctx.planes;
    const body = P.currentTracked?.body ?? null;
    const type = P.currentType ?? null;
    const intact = !!body && !P.crashed && !P.wrecked;
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const vel = new THREE.Vector3();
    let have = false;
    if (body && intact) {
      try {
        const t = body.translation(_rt), r = body.rotation(_rq), lv = body.linvel(_rv);
        pos.set(t.x, t.y, t.z);
        quat.set(r.x, r.y, r.z, r.w);
        vel.set(lv.x, lv.y, lv.z);
        have = true;
      } catch {
        have = false;
      }
    }
    this.leftId = -1;
    this.listening = true;
    const saved = { lb: BECOME.leaveBehind, ms: BECOME.minSpeed, ma: BECOME.minAgl };
    BECOME.leaveBehind = true;
    BECOME.minSpeed = 0;
    BECOME.minAgl = 0;
    let r = '';
    try {
      const cm = ctx.control as { becomeNow?: (id: string, o?: object) => string };
      r = cm.becomeNow ? cm.becomeNow('hero') : (void ctx.control.become('hero'), '');
    } catch (err) {
      r = `error: ${(err as Error)?.message ?? err}`;
    } finally {
      BECOME.leaveBehind = saved.lb;
      BECOME.minSpeed = saved.ms;
      BECOME.minAgl = saved.ma;
      this.listening = false;
    }
    this.walker?.forgetHero();
    this.endDive();
    this.phase = 'off';
    if (r.startsWith('error') || !this.hero?.active) return -2;
    // the session's ghosts are off: the plane system took it home, a fresh one flies on in its place
    if (this.leftId < 0 && have && type && ctx.skyTraffic) {
      try {
        this.leftId = ctx.skyTraffic.adopt({ type, pos, quat, vel, pilotless: true });
      } catch (err) {
        reportError('[heroCabin] adopt failed', err);
      }
    }
    return this.leftId;
  }

  /** Thrown out of the plane by something else (X, a split): the hero where the walker is, with its velocity. */
  private exitFall(w: Walker): void {
    const at = new THREE.Vector3().copy(w.worldPosition);
    const vel = new THREE.Vector3().copy(w.worldVelocity);
    at.y += HIP;
    const id = this.leavePlane();
    if (id === -2) return;
    const hero = this.hero!;
    hero.teleport(at, vel);
    hero.knock(_a.set(0, 3, 0));
    this.ctx.events.emit('heroAction', { kind: 'burst', position: at, power: 0.5 });
  }

  /** The plane hit the ground with him inside: he bursts out of the wreck. */
  private exitCrash(w: Walker): void {
    const ctx = this.ctx;
    const pose = w.cabinPose(this.pose);
    if (!pose) return;
    const at = new THREE.Vector3().copy(pose.world);
    const vel = new THREE.Vector3().copy(pose.frameVel).multiplyScalar(0.25);
    this.crashT = -1;
    if (this.leavePlane() === -2) return;
    const hero = this.hero!;
    at.y += 2.5 + HIP;
    vel.y += HC.crashUp;
    hero.teleport(at, vel);
    hero.fovPunch?.(12);
    hero.shake?.(1);
    try {
      ctx.fx.debrisBurst?.({ position: at, velocity: _a.set(0, 18, 0), count: 30, size: 0.5, kind: 'metal' });
      ctx.fx.dust(at, 2.5, 0x8a7f74);
    } catch {
      /* fx */
    }
    this.slow(0.35, 0.7, 'heroCabin.crash');
    ctx.events.emit('heroAction', { kind: 'burstUp', position: at, power: 1, n: 1 });
    ctx.events.emit('toast', { text: '⚡ Kestrel bursts out of the wreck', ms: 1800 });
  }

  /** The decompression has him at the hole: out he goes; the plane (a sky plane now) splits at his section. */
  private exitBreach(w: Walker): void {
    const ctx = this.ctx;
    const pose = w.cabinPose(this.pose);
    if (!pose) return;
    const out = new THREE.Vector3().copy(this.holeN).applyQuaternion(pose.partQ);
    const at = w.rootToWorld(_a.copy(this.hole).addScaledVector(this.holeN, 1.6), new THREE.Vector3());
    const holeW = w.rootToWorld(this.hole, new THREE.Vector3());
    const vel = new THREE.Vector3().copy(pose.frameVel).addScaledVector(out, HC.holeOut).addScaledVector(UP, 2);
    const q = this.hole.clone();
    const part = pose.part;
    const id = this.leavePlane();
    if (id === -2) return;
    const hero = this.hero!;
    hero.teleport(at, vel);
    hero.knock(_a.copy(out).multiplyScalar(5));
    hero.fovPunch?.(10);
    this.stats.smashOuts++;
    if (id >= 0) this.breakSky(id, q, part, holeW, HC.smashEnergy, false);
    this.passengersOut(holeW, out, pose.frameVel);
    this.lookBack(id, holeW, false);
    ctx.events.emit('toast', { text: '💥 Sucked out through the hull', ms: 1600 });
  }

  /** 0.6 s after the window popped: he is pulled out and tears the whole wing off from its root (H05 ride). */
  private exitRip(): void {
    const ctx = this.ctx;
    const side = this.ripSide ?? 'L';
    const id = this.leavePlane();
    if (id === -2) return;
    this.stats.wings++;
    if (id >= 0) this.ripPending = { id, side, t: 0 };
    else ctx.events.emit('toast', { text: '🪽 The wing went with the plane', ms: 1600 });
  }

  private stepRipPending(hero: IHero, dt: number): void {
    const ctx = this.ctx;
    const rp = this.ripPending!;
    rp.t += dt;
    const api = ctx.features.heroPlanes;
    const r = api?.ripWing ? api.ripWing(rp.id, rp.side) : 'error: no H05';
    if (!r.startsWith('error')) {
      this.ripPending = null;
      const p = ctx.skyTraffic?.byId(rp.id);
      ctx.events.emit('heroAction', { kind: 'ripWing', position: p?.pos ?? hero.state.position, power: 1, n: 1 });
      ctx.events.emit('toast', { text: `🪽 ${rp.side === 'L' ? 'Left' : 'Right'} wing ripped off: riding it down · Space jumps off`, ms: 2400 });
      return;
    }
    if (rp.t < 0.5) return;
    // fallback (no H05 / the plane is unreachable): tear the wing's root joints on the sky plane, he flies free
    this.ripPending = null;
    const p = ctx.skyTraffic?.byId(rp.id) ?? null;
    if (!p || p.gone) return;
    const vis = p.visual;
    const part = `wing${rp.side}1`;
    const ids: string[] = [];
    for (const j of vis.joints) if ((j.a === part || j.b === part) && !p.tracked.brokenJoints.has(j.id)) ids.push(j.id);
    if (!ids.length) return;
    try {
      if (!p.hit) ctx.skyTraffic?.markHit(p);
      const c = vis.partByName[part]?.boxCenter ?? vis.root.position;
      _a.copy(c).applyQuaternion(vis.root.quaternion).add(vis.root.position);
      ctx.breakup.breakJoints(p.tracked, ids, { center: _a.clone(), energy: 400, kind: 'impact' });
    } catch (err) {
      reportError('[heroCabin] wing fallback failed', err);
    }
  }

  /** Burst up through the roof: out at burstSpeed, the section's joints blown apart around the roof point. */
  burstUp(): string {
    const ctx = this.ctx;
    const w = this.walker;
    if (!w || !this.cabinOn) return 'error: not inside a plane (hero board nearest)';
    if (this.phase === 'rip' || this.phase === 'breach') return 'error: busy';
    const pose = w.cabinPose(this.pose);
    const cab = ctx.planes.visual?.cabin;
    if (!pose || !cab) return 'error: no cabin';
    const roof = _a.set(clamp(pose.p.x, -0.6, 0.6), sampleAt(cab, cab.ceil, pose.p.z) + 0.3, pose.p.z);
    const roofW = w.rootToWorld(roof, new THREE.Vector3());
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(pose.partQ);
    const planeVel = new THREE.Vector3().copy(pose.frameVel);
    const q = roof.clone();
    const part = pose.part;
    const id = this.leavePlane();
    if (id === -2) return 'error: the hero could not take over';
    const hero = this.hero!;
    const at = _b.copy(roofW).addScaledVector(up, 2.5);
    const vel = _c.copy(planeVel).addScaledVector(up, HC.burstSpeed * Math.sqrt(hero.effectScale?.() ?? 1));
    hero.teleport(at, vel);
    hero.fovPunch?.(14);
    hero.shake?.(0.9);
    this.stats.burstUps++;
    if (id >= 0) this.breakSky(id, q, part, roofW, HC.burstEnergy, true);
    try {
      const v = _d.copy(planeVel).addScaledVector(up, 26);
      ctx.fx.debrisBurst?.({ position: roofW, velocity: v, count: 40, size: 0.45, kind: 'panel' });
      ctx.fx.debrisBurst?.({ position: roofW, velocity: v, count: 26, size: 0.3, kind: 'metal' });
      ctx.fx.debrisBurst?.({ position: roofW, velocity: v, count: 20, size: 0.24, kind: 'cushion' });
      ctx.fx.debrisBurst?.({ position: roofW, velocity: v, count: 30, size: 0.16, kind: 'paper' });
      ctx.fx.mist?.(roofW, planeVel, 6);
      ctx.fx.sparks(roofW, up, 1.4);
      ctx.fx.flash?.(roofW.x, roofW.y, roofW.z, 2600, 8, 140);
    } catch (err) {
      reportError('[heroCabin] burst fx failed', err);
    }
    this.passengersOut(roofW, up, planeVel);
    this.slow(0.4, 0.55, 'heroCabin.burst');
    this.lookBack(id, roofW, true);
    ctx.events.emit('heroAction', { kind: 'burstUp', position: roofW, power: 1, n: 0 });
    ctx.events.emit('vibrate', { pattern: [120, 30, 160] });
    return `⏫ Burst up through the roof at ${Math.round(HC.burstSpeed)} m/s${id >= 0 ? ` (the plane is sky #${id})` : ''}`;
  }

  /** Smash out (command / phone): the wall beside him (the side he faces, else the nearer one) bursts. */
  smashOut(): string {
    const ctx = this.ctx;
    const w = this.walker;
    if (!w || !this.cabinOn) return 'error: not inside a plane (hero board nearest)';
    if (this.phase !== 'inside') return 'error: busy';
    const pose = w.cabinPose(this.pose);
    const cab = ctx.planes.visual?.cabin;
    if (!pose || !cab) return 'error: no cabin';
    const sx = Math.sin(pose.yaw);
    const side = Math.abs(sx) > 0.4 ? Math.sign(sx) : pose.p.x >= 0 ? 1 : -1;
    const y = cab.floorY + 1.3;
    const q = _a.set(side * (halfWidth(cab, pose.p.z, y) + 0.08), y, pose.p.z);
    w.punchSwing(1.6);
    this.breach(w, q, _b.set(side, 0, 0));
    return `💥 The hull bursts (${side > 0 ? 'left' : 'right'} side): sucked out`;
  }

  /** Blink out: a flash, he is 25 m beside the plane outside with its speed (hover: none). */
  blinkOut(hover = false, below = false): string {
    const ctx = this.ctx;
    const w = this.walker;
    const P = ctx.planes;
    const inCabin = this.cabinOn;
    if (!inCabin && !this.pilotOn) return 'error: not inside a plane (hero board nearest)';
    // where the plane is and which side he goes out on
    let side = 1;
    const c = new THREE.Vector3();
    const vel = new THREE.Vector3();
    const q = new THREE.Quaternion();
    if (inCabin && w) {
      const pose = w.cabinPose(this.pose);
      if (pose) {
        side = pose.p.x >= 0 ? 1 : -1;
        c.copy(pose.world);
        vel.copy(pose.frameVel);
        q.copy(pose.partQ);
      }
    }
    const body = P.currentTracked?.body ?? null;
    if (body) {
      try {
        const t = body.translation(_rt), r = body.rotation(_rq), lv = body.linvel(_rv);
        c.set(t.x, t.y, t.z);
        q.set(r.x, r.y, r.z, r.w);
        vel.set(lv.x, lv.y, lv.z);
      } catch {
        /* gone */
      }
    }
    const span = P.visual?.dims.span ?? 30;
    const from = _e.copy(c);
    try {
      ctx.fx.flash?.(from.x, from.y, from.z, 1800, 9, 60);
    } catch {
      /* fx */
    }
    const id = this.leavePlane();
    if (id === -2) return 'error: the hero could not take over';
    const hero = this.hero!;
    const sideW = _a.set(side, 0, 0).applyQuaternion(q);
    sideW.y = 0;
    if (sideW.lengthSq() < 1e-4) sideW.set(1, 0, 0);
    sideW.normalize();
    const to = _b.copy(c).addScaledVector(sideW, Math.max(HC.blinkSide, span * 0.15)).addScaledVector(UP, below ? -HC.blinkUp * 2 : HC.blinkUp);
    const v = hover ? _c.set(0, 0, 0) : below ? _c.copy(vel).multiplyScalar(0.35) : _c.copy(vel);
    if (hero.blinkTo) hero.blinkTo(to, { vel: v, punch: 9 });
    else hero.teleport(to, v);
    this.stats.blinks++;
    this.lookBack(id, c, false);
    ctx.events.emit('heroAction', { kind: 'blinkOut', position: to, power: 1 });
    return `✦ Blinked out${hover ? ', hovering' : ''} beside the plane${id >= 0 ? ` (it flies on as sky #${id})` : ''}`;
  }

  /** Shove the yoke: the assists hold a jammed dive; he gets up to watch it from the cabin. */
  nosedive(): string {
    const ctx = this.ctx;
    const P = ctx.planes;
    if (!this.pilotOn && !this.cabinOn) return 'error: not at the controls of a plane (hero pilot)';
    if (!P.active || P.crashed || !P.currentTracked?.body) return 'error: no plane to dive';
    if (this.diveOn) return 'already diving';
    this.diveOn = true;
    this.diveT = 0;
    this.diveGetUp = this.pilotOn;
    this.stats.dives++;
    const at = P.cameraTarget?.object.getWorldPosition(new THREE.Vector3()) ?? new THREE.Vector3().copy(P.state.position);
    ctx.events.emit('heroAction', { kind: 'nosedive', position: at, power: 1 });
    ctx.events.emit('vibrate', { pattern: [60, 30, 60] });
    ctx.events.emit('toast', { text: '🛬 Yoke shoved forward: she dives · walk back and watch · V blinks out', ms: 2600 });
    return `🛬 Nosedive: the ${P.visual?.name ?? 'plane'} holds ${Math.round(-HC.diveGamma / DEG)}° down`;
  }

  private endDive(): void {
    this.diveOn = false;
    this.diveGetUp = false;
    if (this.gammaSet) {
      this.gammaSet = false;
      const P = this.ctx.planes;
      if (P.autopilotGamma !== undefined) P.autopilotGamma = null;
    }
  }

  /** Out of the pilot seat into the cabin (the cockpit door), facing the tail. */
  private getUp(): void {
    const w = this.walker;
    const P = this.ctx.planes;
    const cab = P.visual?.cabin;
    if (!w || w.active || !cab) return;
    const aisle = cab.aisles.reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a), cab.aisles[0] ?? 0);
    w.start({ hero: true, look: heroLook(this.ctx), at: _a.set(aisle, cab.floorY, cab.frontZ - 1.0), yaw: Math.PI, quiet: true });
  }

  // ─────────────────────────────── boarding ───────────────────────────────
  boardable(id: number): boolean {
    const p = this.ctx.skyTraffic?.byId(id) ?? null;
    return !!p && this.okToBoard(p) === null;
  }

  /** null = boardable, else why not. */
  private okToBoard(p: SkyPlane): string | null {
    if (p.gone || p.down) return 'error: that plane is gone';
    if (!p.visual.cabin || !CABIN_TYPES.has(p.type)) return 'error: no cabin to walk in (an airliner, a jumbo or a private jet)';
    if (p.hit || p.tracked.brokenJoints.size > 0 || (p.dmg && p.dmg.size > 0) || p.limp > 0) return 'error: too broken to board: ride it instead (E on its roof)';
    if (!bodyOf(this.ctx, p)) return 'error: that plane could not be reached';
    if (this.ctx.features.heroPlanes?.holding === p.id) return 'error: let go of it first';
    return null;
  }

  /** Nearest boardable real sky plane whose fuselage is within boardRange of the hero, -1 = none. */
  private findCandidate(hero: IHero): number {
    const list = skyPlanes(this.ctx);
    const hp = hero.state.position;
    let best = -1, bd = HC.boardRange;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (p.gone || p.hit || p.down || !p.visual.cabin || !CABIN_TYPES.has(p.type)) continue;
      const d0 = p.pos.distanceTo(hp);
      if (d0 > HC.boardRange + p.visual.dims.length) continue;
      const d = this.fuselageDistance(p, hp);
      if (d < bd && this.okToBoard(p) === null) {
        bd = d;
        best = p.id;
      }
    }
    return best;
  }

  /** Distance from a LOCAL point to the plane's fuselage (its cabin tube, root space). */
  private fuselageDistance(p: SkyPlane, at: THREE.Vector3): number {
    const r = this.toRoot(p, at, _e);
    const cab = p.visual.cabin;
    if (!cab) return Infinity;
    const z = clamp(r.z, cab.rearZ, cab.frontZ);
    const hw = sampleAt(cab, cab.halfW, z) + 0.3;
    const dx = Math.max(0, Math.abs(r.x) - hw);
    const dz = r.z - z;
    const dy = Math.max(0, Math.abs(r.y - (cab.floorY + 1.2)) - hw);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  /** A LOCAL point in the plane's root space (its visual root, interpolated). */
  private toRoot(p: SkyPlane, at: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const root = p.visual.root;
    return out.copy(at).sub(root.position).applyQuaternion(_qi.copy(root.quaternion).invert());
  }

  /** F as the hero: board the candidate (a swoop to its window). */
  private interactPress(): boolean {
    const hero = this.hero;
    if (!hero?.active || this.phase !== 'off') return false;
    const id = this.cand >= 0 ? this.cand : this.findCandidate(hero);
    if (id < 0) return false;
    this.toast(this.board(id, { swoop: true }));
    return true;
  }

  board(id: number, o: { swoop?: boolean; roof?: { x: number; y: number; z: number } } = {}): string {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic';
    if (this.cabinOn || this.pilotOn) return 'error: already inside a plane';
    const p = sky.pin(id, 60);
    if (!p) return `error: no sky plane #${id} ("traffic" lists them)`;
    const why = this.okToBoard(p);
    if (why) return why;
    const hero = this.hero;
    // where he goes in: the window on his side at his z (the roof: where H05 punched)
    const cab = p.visual.cabin!;
    if (hero?.active) this.toRoot(p, hero.state.position, _a);
    else _a.set(1, 0, (cab.frontZ + cab.rearZ) / 2);
    this.swoopSide = _a.x >= 0 ? 1 : -1;
    this.swoopZ = clamp(_a.z, cab.rearZ + 1.6, cab.frontZ - 1.6);
    if (o.swoop && hero?.active && !o.roof && this.fuselageDistance(p, hero.state.position) > 6) {
      this.phase = 'swoop';
      this.swoopId = id;
      this.swoopT = 0;
      this.swoopArrived = false;
      hero.ignoreSky?.(id);
      return `🛫 Swooping to a window of the ${p.name.split(' · ')[0]}`;
    }
    return this.boardNow(p, o.roof ?? null);
  }

  private cancelSwoop(): void {
    if (this.phase !== 'swoop') return;
    this.phase = 'off';
    this.swoopId = -1;
    this.hero?.flyTo?.(null);
  }

  /** The window he flies at (LOCAL): root (side × (hull + 1.5), window height, z). */
  private windowPoint(p: SkyPlane, out: THREE.Vector3, off = 1.5): THREE.Vector3 {
    const cab = p.visual.cabin!;
    const y = cab.floorY + 1.25;
    const x = this.swoopSide * (sampleAt(cab, cab.halfW, this.swoopZ) + 0.35 + off);
    const root = p.visual.root;
    return out.set(x, y, this.swoopZ).applyQuaternion(root.quaternion).add(root.position);
  }

  private stepSwoop(hero: IHero, dt: number): void {
    const p = this.ctx.skyTraffic?.byId(this.swoopId) ?? null;
    if (!p || this.okToBoard(p)) {
      this.cancelSwoop();
      this.ctx.events.emit('toast', { text: '⚠ It got away (too broken to board now)', ms: 1600 });
      return;
    }
    this.swoopT += dt;
    hero.ignoreSky?.(p.id);
    const target = this.windowPoint(p, _a, 1.5);
    const sp = len2(p.vel.x, p.vel.z) + HC.swoopSpeed;
    if (!this.swoopArrived && hero.state.position.distanceTo(target) < 4) this.swoopArrived = true;
    if (this.swoopArrived || this.swoopT > HC.swoopTimeout) {
      hero.flyTo?.(null);
      hero.strike?.('jabR', undefined, this.windowPoint(p, _b, 0));
      const r = this.boardNow(p, null);
      this.toast(r);
      return;
    }
    hero.flyTo?.(target, sp, 3.5, this.onArrive);
    hero.look?.(this.windowPoint(p, _b, 0));
  }

  /**
   * The swap: the sky plane leaves the sky, the same type starts as YOUR flight at its exact pose and speed, the hero
   * tumbles in through the window (or drops through the roof) and walks the cabin.
   */
  private boardNow(p: SkyPlane, roof: { x: number; y: number; z: number } | null): string {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic!;
    const P = ctx.planes;
    this.phase = 'off';
    this.swoopId = -1;
    if (!P.spawnAir) return 'error: the plane system cannot start in the air';
    const name = p.name.split(' · ')[0];
    const pose = sky.remove(p.id);
    if (!pose) return 'error: that plane could not be boarded';
    let g = 0;
    try {
      const gg = ctx.world.groundHeightAt(pose.pos.x, pose.pos.z);
      g = Number.isFinite(gg) ? gg : 0;
    } catch {
      g = 0;
    }
    const agl = Math.max(40, pose.pos.y - g);
    const hs = len2(pose.vel.x, pose.vel.z);
    const speed = Math.max(40, hs);
    _a.set(0, 0, 1).applyQuaternion(pose.quat);
    const dirX = hs > 5 ? pose.vel.x / hs : _a.x, dirZ = hs > 5 ? pose.vel.z / hs : _a.z;
    const dl = len2(dirX, dirZ) || 1;
    const cm = ctx.control as { becomeNow?: (id: string, o?: { agl?: number; speed?: number }) => string };
    let r = '';
    try {
      r = cm.becomeNow ? cm.becomeNow(`plane.${pose.type}`, { agl, speed }) : (void ctx.control.become(`plane.${pose.type}`, { agl, speed }), '');
    } catch (err) {
      r = `error: ${(err as Error)?.message ?? err}`;
    }
    if (r.startsWith('error')) {
      // give the sky its plane back
      sky.adopt({ type: pose.type, pos: pose.pos, quat: pose.quat, vel: pose.vel });
      return r;
    }
    // exactly where the sky plane was (becomeNow started it at the hero's hand-off)
    P.spawnAir(pose.type, pose.pos.x, pose.pos.z, agl, dirX / dl, dirZ / dl, speed);
    if (!P.active || P.currentType !== pose.type) return 'error: could not start that plane';
    const w = this.walker;
    const cab = P.visual?.cabin;
    if (!w || !cab) return 'error: no cabin to walk in';
    // in through the window over the seat row on his side (or down through the roof), tumbling into the aisle
    const at = new THREE.Vector3();
    const vel = new THREE.Vector3();
    let yaw: number;
    const sx = this.swoopSide;
    if (roof) {
      const z = clamp(roof.z, cab.rearZ + 1, cab.frontZ - 1);
      at.set(clamp(roof.x, -0.5, 0.5), sampleAt(cab, cab.ceil, z) - 1.05, z);
      vel.set(0, -2.5, 0);
      yaw = Math.PI;
    } else {
      const y = cab.floorY + 1.25;
      at.set(sx * (halfWidth(cab, this.swoopZ, y) - 0.25), y, this.swoopZ);
      vel.set(-sx * HC.entryIn, HC.entryUp, 0);
      yaw = -sx * Math.PI * 0.5;
    }
    if (!w.start({ hero: true, look: heroLook(this.ctx), at, vel, yaw, quiet: true })) return 'error: the cabin could not be entered';
    this.phase = 'inside';
    this.hintT = HC.hintS;
    this.stats.boarded++;
    const win = w.rootToWorld(roof ? _b.set(at.x, at.y + 1.0, at.z) : _b.set(sx * (sampleAt(cab, cab.halfW, this.swoopZ) + 0.2), at.y, at.z), new THREE.Vector3());
    try {
      ctx.fx.glassShards(win, roof ? 20 : 45);
      ctx.fx.mist?.(win, pose.vel, 2.5);
      ctx.fx.sparks(win, _c.set(0, 1, 0), 0.8);
      if (roof) ctx.fx.debrisBurst?.({ position: win, velocity: pose.vel, count: 24, size: 0.3, kind: 'panel' });
    } catch (err) {
      reportError('[heroCabin] board fx failed', err);
    }
    ctx.events.emit('glassBreak', { position: win, shattered: true });
    this.entryAt.copy(at);
    this.entryFrames = 4;
    w.shake(0.8, 0.5);
    this.slow(HC.boardSlow, HC.boardSlowS, 'heroCabin.board');
    ctx.events.emit('heroAction', { kind: 'board', position: win, power: 1 });
    ctx.events.emit('toast', { text: `⚡ Kestrel is in the cabin of the ${name}`, ms: 2200 });
    return `🛫 Boarded the ${name} through ${roof ? 'the roof' : 'a window'} (${Math.round(pose.pos.y)} m, ${Math.round(speed * 3.6)} km/h): mode plane, the hero walks its cabin`;
  }

  // ─────────────────────────────── the sky plane after an exit ───────────────────────────────
  /**
   * Break the sky plane's joints around root point q: the joints of `part` within smashJointR (else its nearest one);
   * roof = every joint of the part (burst up). The plane is marked hit: it falls with its momentum.
   */
  private breakSky(id: number, q: THREE.Vector3, part: string, centre: THREE.Vector3, energy: number, roof: boolean): void {
    const ctx = this.ctx;
    const p = ctx.skyTraffic?.byId(id) ?? null;
    if (!p || p.gone) return;
    const vis = p.visual;
    const broken = p.tracked.brokenJoints;
    const ids: string[] = [];
    let nearest = '';
    let nd = Infinity;
    for (const j of vis.joints) {
      if (broken.has(j.id) || (j.a !== part && j.b !== part)) continue;
      const d = j.position.distanceTo(q);
      if (roof || d <= HC.smashJointR) ids.push(j.id);
      else if (d < nd) {
        nd = d;
        nearest = j.id;
      }
    }
    if (!ids.length && nearest) ids.push(nearest);
    if (!ids.length) jointsNear(vis, q, HC.smashJointR, broken, ids);
    if (!ids.length) return;
    try {
      if (!p.hit) ctx.skyTraffic?.markHit(p);
      ctx.breakup.breakJoints(p.tracked, ids, { center: centre.clone(), energy, kind: 'impact' });
      ctx.damage?.apply({ position: centre, radius: 4, impulse: 8, kind: 'impact', source: 'hero.cabin', legacyEvent: false });
    } catch (err) {
      reportError('[heroCabin] break the sky plane failed', err);
    }
  }

  /** Passengers tumble out of the hole with him (C03 ragdolls, flailing). */
  private passengersOut(at: THREE.Vector3, out: THREE.Vector3, vel: THREE.Vector3): void {
    const rag = this.ctx.ragdolls;
    const n = Math.round(HC.suckedOut * (this.ctx.quality.level === 'low' ? 0.5 : 1));
    if (!rag || n <= 0) return;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 5 + Math.random() * 8;
      try {
        rag.launch({
          from: { x: at.x + out.x * 1.2 + Math.cos(a) * 0.8, y: at.y + out.y * 1.2 + Math.sin(a) * 0.6, z: at.z + out.z * 1.2 + Math.sin(a) * 0.8, yaw: a, clip: 'sitPilot' },
          velocity: { x: vel.x * 0.92 + out.x * sp, y: vel.y * 0.92 + out.y * sp + 2 + Math.random() * 3, z: vel.z * 0.92 + out.z * sp },
          spin: { x: (Math.random() - 0.5) * 8, y: (Math.random() - 0.5) * 6, z: (Math.random() - 0.5) * 8 },
          owner: { kind: 'none' },
          source: 'plane',
          conscious: true,
        });
      } catch {
        /* pool full */
      }
    }
  }

  // ─────────────────────────────── camera beat ───────────────────────────────
  /** For camLook s: the plane over his shoulder (above: looking down at it as he rises); ends on look input. */
  private lookBack(id: number, at: THREE.Vector3, above: boolean): void {
    const hero = this.hero;
    if (!hero) return;
    this.camId = id;
    this.camAt.copy(at);
    this.camAbove = above;
    this.camT = HC.camLook;
    hero.cameraOverride(this.camFn);
  }

  private readonly camFn: HeroCameraFn = (_dt, out) => {
    const hero = this.hero;
    if (!hero?.active || this.camT <= 0) return false;
    const inp = this.ctx.input.state;
    if (Math.abs(inp.lookX) + Math.abs(inp.lookY) > 4) return false;
    const p = this.camId >= 0 ? (this.ctx.skyTraffic?.byId(this.camId) ?? null) : null;
    if (p && !p.gone) this.camAt.copy(p.pos);
    const c = hero.centerOf ? hero.centerOf(_c) : _c.copy(hero.state.position);
    const d = _d.subVectors(c, this.camAt);
    const l = d.length();
    if (l < 1e-3) d.set(0, 0, 1);
    else d.multiplyScalar(1 / l);
    const back = this.camAbove ? 7 : 9;
    out.position.copy(c).addScaledVector(d, back).addScaledVector(UP, this.camAbove ? 9 : 2.5);
    // look between him and the plane (both in frame)
    const tgt = _e.copy(c).lerp(this.camAt, 0.35);
    _m.lookAt(out.position, tgt, UP);
    out.quaternion.setFromRotationMatrix(_m);
    out.fov = 64;
    return true;
  };

  // ─────────────────────────────── time holds ───────────────────────────────
  private slow(scale: number, realS: number, owner: string): void {
    if (this.slowOwner && this.slowOwner !== owner) this.ctx.game.holdTimeScale(this.slowOwner, null);
    this.slowOwner = owner;
    this.slowT = realS;
    this.ctx.game.holdTimeScale(owner, scale);
  }

  private releaseSlow(): void {
    if (this.slowOwner) this.ctx.game.holdTimeScale(this.slowOwner, null);
    this.slowOwner = '';
    this.slowT = 0;
  }

  // ─────────────────────────────── hint / status ───────────────────────────────
  private hintText(): string | null {
    if (this.pilotOn) return this.diveOn ? null : '⚡ KESTREL AT THE CONTROLS · Q shove the yoke (nosedive) · F get up · V blink out';
    if (this.phase === 'rip') return '🪽 THE WING GOES…';
    if (this.rescueWho >= 0 && !this.ripSide) {
      const k = clamp(this.rescueT / HC.rescueHold, 0, 1);
      const n = Math.round(k * 8);
      return `🫂 It's breaking up · hold E: carry this passenger out  ${'▮'.repeat(n)}${'▯'.repeat(8 - n)}`;
    }
    if (this.ripSide) {
      const k = clamp(this.ripT / HC.ripHold, 0, 1);
      const n = Math.round(k * 8);
      return `🪽 Hold E: rip the ${this.ripSide === 'L' ? 'left' : 'right'} wing off  ${'▮'.repeat(n)}${'▯'.repeat(8 - n)}`;
    }
    if (this.hintT <= 0) return null;
    return '⚡ KESTREL ABOARD · click punch (a wall: SMASH OUT) · Shift×2 dash · Q burst up · hold E at a wing window: rip it · F at the cockpit: fly · V blink out';
  }

  status(): Record<string, unknown> {
    const w = this.walker;
    const pose = this.cabinOn && w ? w.cabinPose(this.pose) : null;
    return {
      inside: this.cabinOn,
      pilot: this.pilotOn,
      phase: this.phase,
      section: pose?.part ?? null,
      plane: this.cabinOn || this.pilotOn ? (this.ctx.planes.currentType ?? null) : null,
      candidate: this.cand,
      overWing: this.ripSide,
      nosedive: this.diveOn,
      aboard: this.cabinOn && w ? w.cabinPeople.aboard : 0,
      pile: this.pile.torn,
      noseGone: this.noseGone,
      carrying: this.carryPhase,
      ...this.stats,
    };
  }

  // ─────────────────────────────── commands ───────────────────────────────
  /** `hero …` words that work before the hero becomes the controllable; null = not mine. */
  private preCommand(args: string[]): string | null {
    const sub = args[0] ?? '';
    const a1 = args[1] ?? '';
    switch (sub) {
      case 'board':
        if (a1 === 'ship') return null; // T7 SH02: the helm
        return this.cmdBoard(args.slice(1));
      case 'smash':
        if (a1 && a1 !== 'out') return null;
        return this.smashOut();
      case 'burst':
        if (a1 !== 'up') return null; // H01's ki burst
        return this.burstUp();
      case 'rip':
        return this.cmdRip(args[2] === 'right' || a1 === 'right' ? 'R' : 'L');
      case 'pilot':
        return this.cmdPilot();
      case 'walk':
        return this.cmdWalk();
      case 'nosedive':
      case 'dive':
        if (sub === 'dive' && !this.cabinOn && !this.pilotOn) return null;
        return this.nosedive();
      case 'blink':
        if (a1 !== 'out') return null; // H01's blink to the crosshair
        return this.blinkOut(args[2] === 'hover');
      case 'bowl':
        return this.cmdBowl();
      case 'rescue':
        return this.cmdRescue();
      case 'cabin':
        return JSON.stringify(this.status());
      default:
        return null;
    }
  }

  /** `hero board [nearest|<id>|new [airliner|jumbo|bizjet]]`. */
  private cmdBoard(words: string[]): string {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic';
    if (this.cabinOn || this.pilotOn) return 'error: already inside a plane';
    const w0 = words[0] ?? 'nearest';
    if (w0 === 'new') {
      const t = (words[1] ?? 'airliner') as PlaneTypeId;
      if (!CABIN_TYPES.has(t)) return 'error: hero board new airliner|jumbo|bizjet';
      const id = this.spawnNear(t);
      if (id < 0) return 'error: could not put a plane in the sky';
      return this.board(id);
    }
    const n = Number(w0);
    if (Number.isFinite(n) && w0 !== '') return this.board(n);
    // nearest: real ones first (any distance), else the nearest flight of any tier (promoted)
    const from = this.hero?.active ? this.hero.state.position : ctx.engine.camera.position;
    let best = -1, bd = Infinity;
    for (const p of skyPlanes(ctx)) {
      if (this.okToBoard(p) !== null) continue;
      const d = p.pos.distanceToSquared(from);
      if (d < bd) {
        bd = d;
        best = p.id;
      }
    }
    if (best < 0) {
      const off = ctx.origin.offset;
      for (const f of ctx.missiles?.sky ?? []) {
        if (f.hit || !CABIN_TYPES.has(f.type)) continue;
        const d = (f.ax - off.x - from.x) ** 2 + (f.alt - from.y) ** 2 + (f.az - off.z - from.z) ** 2;
        if (d < bd) {
          bd = d;
          best = f.id;
        }
      }
    }
    if (best < 0) {
      best = this.spawnNear('airliner');
      if (best < 0) return 'error: no plane with a cabin in the sky (try: hero board new jumbo)';
    }
    return this.board(best);
  }

  /** A fresh cruising plane of `type` 300 m ahead of the camera, 1.5 km up (TRY IT / `hero board new`). */
  private spawnNear(type: PlaneTypeId): number {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic;
    if (!sky) return -1;
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_a);
    _a.y = 0;
    if (_a.lengthSq() < 1e-4) _a.set(0, 0, 1);
    _a.normalize();
    const pos = new THREE.Vector3().copy(cam.position).addScaledVector(_a, 300);
    let g = 0;
    try {
      const gg = ctx.world.groundHeightAt(pos.x, pos.z);
      g = Number.isFinite(gg) ? gg : 0;
    } catch {
      g = 0;
    }
    pos.y = Math.max(pos.y, g + 1500);
    const yaw = Math.atan2(_a.x, _a.z);
    const quat = new THREE.Quaternion().setFromAxisAngle(UP, yaw);
    const vel = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw)).multiplyScalar(type === 'bizjet' ? 150 : 140);
    try {
      return sky.adopt({ type, pos, quat, vel });
    } catch (err) {
      reportError('[heroCabin] spawn a plane failed', err);
      return -1;
    }
  }

  /** `hero rip wing left|right`: to the over-wing window of that side and straight to the pop. */
  private cmdRip(side: Side): string {
    const ctx = this.ctx;
    const w = this.walker;
    const vis = ctx.planes.visual;
    const cab = vis?.cabin;
    if (!w || !this.cabinOn || !vis || !cab) return 'error: not inside a plane (hero board nearest)';
    if (this.phase !== 'inside') return 'error: busy';
    const wing = vis.partByName[`wing${side}1`];
    if (!wing || wing.object.parent !== vis.root) return `error: no ${side === 'L' ? 'left' : 'right'} wing to rip`;
    const sx = side === 'L' ? 1 : -1;
    const z = clamp(wing.boxCenter.z, cab.rearZ + 1, cab.frontZ - 1);
    const aisle = cab.aisles.reduce((a, b) => (Math.sign(b) === sx && Math.abs(b) > Math.abs(a) ? b : a), cab.aisles[0] ?? 0);
    w.placeAt(_a.set(aisle, cab.floorY, z), sx * Math.PI * 0.5);
    w.cabinPose(this.pose);
    this.popWindow(w, cab, side);
    return `🪽 The window over the ${side === 'L' ? 'left' : 'right'} wing pops: the wing tears…`;
  }

  /** `hero pilot`: to the cockpit door and into the seat. */
  private cmdPilot(): string {
    const ctx = this.ctx;
    const w = this.walker;
    const cab = ctx.planes.visual?.cabin;
    if (this.pilotOn) return 'already at the controls';
    if (!w || !this.cabinOn || !cab) return 'error: not inside a plane (hero board nearest)';
    const aisle = cab.aisles.reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a), cab.aisles[0] ?? 0);
    w.placeAt(_a.set(aisle, cab.floorY, cab.frontZ - 1.0), 0);
    if (!w.canTakeControls) return 'error: the cockpit cannot be reached (the nose is gone?)';
    w.interact();
    return '✈ Kestrel takes the controls: mode plane, the hero is the pilot (hero walk gets him up)';
  }

  /** `hero bowl`: from the rear of the cabin, dashing up the aisle until the nose goes. */
  private cmdBowl(): string {
    const ctx = this.ctx;
    const w = this.walker;
    const cab = ctx.planes.visual?.cabin;
    if (!w || !this.cabinOn || !cab) return 'error: not inside a plane (hero board nearest)';
    if (this.phase !== 'inside') return 'error: busy';
    const pose = w.cabinPose(this.pose);
    if (!pose) return 'error: no cabin';
    // the aisle with the most seats beside it (the nearest one to the centre on a tie)
    let aisle = cab.aisles[0] ?? 0;
    let best = -1;
    for (const a of cab.aisles) {
      let n = 0;
      for (const s of cab.seats) if (Math.abs(s.x - a) < 1.85 && s.z >= pose.zMin && s.z <= pose.zMax) n++;
      if (n > best || (n === best && Math.abs(a) < Math.abs(aisle))) {
        best = n;
        aisle = a;
      }
    }
    w.placeAt(_a.set(aisle, cab.floorY, pose.zMin + 1.2), 0);
    w.heroDash();
    this.bowlScript = true;
    this.bowlRows.clear();
    return '🎳 Shoulder dash up the aisle: the seat rows go, the nose at the end';
  }

  /** `hero rescue`: the nearest passenger, carried out and set down on the ground. */
  private cmdRescue(): string {
    const w = this.walker;
    if (!w || !this.cabinOn) return 'error: not inside a plane (hero board nearest)';
    const pose = w.cabinPose(this.pose);
    if (!pose) return 'error: no cabin';
    const who = w.cabinPeople.nearest(_a.copy(pose.p).setY(pose.p.y + 1), 60);
    if (who < 0) return 'error: nobody left aboard';
    this.rescue(w, who);
    return this.carried ? '🫂 Carrying a passenger out: down to the ground, where they cheer' : 'error: could not take them';
  }

  /** `hero walk`: up from the pilot seat, back into the cabin as the hero. */
  private cmdWalk(): string {
    if (this.cabinOn) return 'already walking the cabin';
    if (!this.pilotOn) return 'error: not at the controls of a plane he boarded';
    this.getUp();
    return this.walker?.hero ? '🚶 Kestrel gets up and walks the cabin' : 'error: could not get up';
  }
}
