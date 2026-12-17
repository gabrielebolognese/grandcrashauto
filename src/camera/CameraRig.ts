import * as THREE from 'three';
import { CONFIG } from '../config';
import { reportError } from '../core/debugOverlay';
import { clamp, DEG, len2 } from '../core/math';
import type { CameraMode, CameraOverride, GameContext, ICameraRig } from '../game/contracts';
import { blendPoses, CamPose, smooth01, smoother01 } from './camMath';
import { CarFrame } from './CarFrame';
import { ChaseCam } from './ChaseCam';
import { CinematicCam } from './CinematicCam';
import { HoodCam } from './HoodCam';
import { OrbitCam } from './OrbitCam';
import { PlaneRig } from './PlaneRig';
import { ScreenFlash } from './ScreenFlash';
import { Shake } from './Shake';
import { Showcase } from './Showcase';
import { UP_FRAME, upToReal, upToVirtual } from './UpFrame';

/** Which controller currently produces the pose ('hold' = freeze on the last pose, nothing to follow). */
type Ctrl = 'chase' | 'hood' | 'orbit' | 'cine' | 'show' | 'plane' | 'hold';

const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _v = new THREE.Vector3();
const _zAxis = new THREE.Vector3(0, 0, 1);
const _yAxis = new THREE.Vector3(0, 1, 0);
const _q2 = new THREE.Quaternion();
const _g = new THREE.Vector3();

/**
 * Camera rig (SPEC §10, §11, §13; PART2 cameras/crash camera; PART3 turbo/stunts/floating origin). Owner: camera.
 *
 * Car modes: chase (spring follow), hood (mounted), orbit (drag, auto-returns), cinematic (explosion orbit) and
 * showcase (title/menu city tour). In plane mode a PlaneRig (chase/cockpit/wing/orbit + explosion/crash phases)
 * takes over. Every controller writes a CamPose; the rig picks the active one, blends between controllers
 * (spherically around the subject so transitions swing around it rather than through it), then adds trauma
 * shake + FOV punch, an aspect-aware FOV correction and view-dependent near/far before writing `engine.camera`.
 *
 * All smoothing runs on real time (`engine.realDt`), so explosion slow-mo plays out while the camera keeps moving
 * at full speed — the classic "bullet time" look. Every tunable lives in CONFIG.camera.
 */
export class CameraRig implements ICameraRig {
  readonly name = 'camera';
  private _mode: CameraMode = 'showcase';

  get mode(): CameraMode {
    if (this.planeMode()) return this.plane.modeLabel;
    return this._mode;
  }

  /** Concrete view (adds plane 'cockpit' / 'wing'): chase | hood | orbit | cockpit | wing | cinematic | showcase. */
  get view(): 'chase' | 'hood' | 'orbit' | 'cockpit' | 'wing' | 'cinematic' | 'showcase' {
    if (this.planeMode()) return this.plane.viewLabel as 'chase';
    return this._mode;
  }

  private readonly frame = new CarFrame();
  private readonly chase = new ChaseCam();
  private readonly hood = new HoodCam();
  private readonly orbit = new OrbitCam();
  private readonly cine = new CinematicCam();
  private readonly show: Showcase;
  private readonly shakeFx = new Shake();
  private readonly flash = new ScreenFlash();
  private readonly plane: PlaneRig;

  /** Final pose before shake. */
  private readonly out = new CamPose();
  private readonly holdPose = new CamPose();
  private readonly frozen = new CamPose();
  private readonly frozenRel = new THREE.Vector3();
  private active: Ctrl = 'show';
  private blendFrom: Ctrl | 'frozen' | null = null;
  private blendT = 0;
  private blendDur = 0;
  private cutNext = true;
  private snapPending = false;
  private cineReturn: CameraMode = 'chase';
  /** 0..1 linear look-back progress. */
  private lookBack = 0;
  private externalDrag = false;
  private dragId = -1;
  private lastX = 0;
  private lastY = 0;
  private dragAccum = 0;
  private dragging = false;
  private unsubs: (() => void)[] = [];
  private domCleanup: (() => void)[] = [];
  /** F08 bullet time: FOV offset (deg) easing toward its target; tighter while time crawls, snaps back on exit. */
  private slowFov = 0;
  /** T2-N07: extra lens (deg, written by the portals' infinite drop; 0 = none). */
  extraFov = 0;
  // ── T2-N11 tilt: the horizon follows gravity (a roll about the view axis, applied last in lateUpdate) ──
  private readonly tiltG = new THREE.Vector3(0, -1, 0);
  private tiltOn = false;
  private tiltEase = 0.8;
  private tiltTarget = 0;
  /** The roll on screen now (rad, eased, unwrapped). */
  tiltRoll = 0;
  private readonly rollWrote = new THREE.Quaternion();
  private rolled = false;
  // ── T2-N14 pocket planets: the up frame (see UpFrame.ts) ──
  private upOwner: string | null = null;
  private readonly upTarget = new THREE.Vector3(0, 1, 0);
  /** The eased "up" the camera uses now (unit, world). */
  private readonly upE = new THREE.Vector3(0, 1, 0);
  private slowFovTarget = 0;
  /** The current car death already got its cinematic; cleared as soon as the car is whole again. */
  private deathCine = false;
  /** Near-miss recoil: world-space offset (m) + velocity of a critically damped spring, added in writeCamera. */
  private readonly push = new THREE.Vector3();
  private readonly pushVel = new THREE.Vector3();
  private pushOn = false;
  /** T8 hook (F01): last fx.blast (x, y, z, performance.now()); its legacy 'explosion' must not shake a second time. */
  private readonly lastBlast = new THREE.Vector4(0, 0, 0, -1e9);
  // ── F03 camera override (director shots, G15 free cam…): composed in lateUpdate() over whatever drove the camera ──
  private ovr: CameraOverride | null = null;
  /** The override's own pose this frame, then the same with lens correction + shake. */
  private readonly ovrPose = new CamPose();
  private readonly ovrLens = new CamPose();
  private ovrT = 0;
  private ovrIn = 0;
  /** Blend in from the live home pose (true) or from the frozen frame that was on screen (an override replaced). */
  private ovrFromLive = true;
  private readonly ovrFrom = new CamPose();
  /** ≥ 0 while blending home after an override ended (seconds into the fade). */
  private fadeT = -1;
  private fadeDur = 0;
  private readonly fadePose = new CamPose();
  /** The camera as drove by the rig / walker / heroes this frame (read back in lateUpdate). */
  private readonly home = new CamPose();
  private readonly lateOut = new CamPose();
  /** What lateUpdate wrote last frame (valid while lateValid). */
  private readonly lastLate = new CamPose();
  private lateValid = false;
  private lateDone = true;
  // ── G03 Become swap: ease from the view before the swap (snap() does not cancel it) + a FOV punch ──
  private easeT = -1;
  private easeDur = 0;
  private readonly easePose = new CamPose();
  private punchT = -1;
  private punchDur = 0;
  private punchDeg = 0;
  /** The punched FOV written last frame and the FOV under it: a driver that did not rewrite the FOV is not re-punched. */
  private punchWrote = -1;
  private punchBase = 0;

  constructor(private readonly ctx: GameContext) {
    this.show = new Showcase(ctx);
    this.plane = new PlaneRig(ctx, this.shakeFx, this.flash);
  }

  init(): void {
    const { events } = this.ctx;
    this.show.init();
    this.flash.init();
    this.plane.init();
    this.unsubs.push(
      events.on('explosion', (e) => this.onExplosion(e.position, e.force, e.radius)),
      events.on('blast', (e) => this.lastBlast.set(e.position.x, e.position.y, e.position.z, performance.now())), // T8 hook (F01)
      events.on('impact', (e) => this.onImpact(e.strength)),
      events.on('stateChanged', ({ to }) => {
        // The showcase overlay must never linger over the garage or the drive.
        if (to !== 'title' && to !== 'menu') this.show.stop();
        if (to !== 'driving' && to !== 'paused') this.flash.clear();
      }),
      events.on('originShift', ({ delta }) => this.onOriginShift(delta.x, delta.z)),
      events.on('turbo', ({ on }) => {
        if (!on || this.planeMode() || this._mode === 'showcase') return;
        const c = CONFIG.camera;
        this.shakeFx.add(c.turboShake, 0.6);
        this.shakeFx.kick(c.turboPunch);
      }),
      events.on('stunt', (e) => this.onStunt(e.kind)),
      events.on('modeChanged', ({ mode }) => {
        if (mode === 'plane') this.plane.snap();
      }),
      events.on('slowmo', (e) => this.onSlowMo(e.on, e.freeze, e.auto)),
      events.on('stateChanged', ({ to }) => {
        if (to === 'menu' || to === 'title' || to === 'garage') this.slowFov = this.slowFovTarget = 0;
      }),
    );
    this.bindPointer();
    this.out.pos.copy(this.ctx.engine.camera.position);
    this.out.quat.copy(this.ctx.engine.camera.quaternion);
    this.out.fov = CONFIG.camera.fov;
    this.holdPose.copy(this.out);
  }

  private planeMode(): boolean {
    return this.ctx.game?.mode === 'plane' && this._mode !== 'showcase';
  }

  // ───────────────────────────── ICameraRig ─────────────────────────────
  cycleMode(): void {
    // F03: C / pad CAM during a director shot (or any cancellable override) hands the camera back, nothing else
    if (this.touchCancel()) return;
    if (this._mode === 'showcase') return;
    if (this.planeMode()) {
      const label = this.plane.cycle();
      if (label) this.ctx.events.emit('toast', { text: label, ms: 1100 });
      return;
    }
    if (this._mode === 'cinematic') {
      this.endCinematic(false);
      return;
    }
    const next: CameraMode = this._mode === 'chase' ? 'hood' : this._mode === 'hood' ? 'orbit' : 'chase';
    this.applyUserMode(next, true);
    const label = next === 'chase' ? 'Chase camera' : next === 'hood' ? 'Hood camera' : 'Orbit camera — drag to look around';
    this.ctx.events.emit('toast', { text: label, ms: 1100 });
  }

  setMode(mode: CameraMode): void {
    if (mode === 'showcase') {
      this.enterShowcase();
      return;
    }
    if (mode === 'cinematic') {
      const target = this.frame.active ? this.frame.pivot : this.chase.pivot;
      this.startCinematic(target, CONFIG.camera.cineDuration);
      return;
    }
    if (this._mode === 'showcase') this.show.stop();
    this.applyUserMode(mode, true);
  }

  shake(intensity: number, duration: number): void {
    this.shakeFx.add(intensity, duration);
  }

  // T4 hook (F13): continuous ground vibration (quakes) on the Shake vibration channel, in every view
  private extVib = 0;
  private extVibT = 0;
  vibrate(amount: number, seconds: number): void {
    this.extVib = amount > 0 ? amount : 0;
    this.extVibT = seconds;
  }

  /** T8 hook (F01): an fx.blast's shake + FOV kick, called by fx when its boom reaches the camera (d / 343 s). */
  blastShake(trauma: number, duration: number, fovKick: number): void {
    if (this._mode === 'showcase') return;
    this.shakeFx.add(trauma, duration);
    this.shakeFx.kick(fovKick);
  }

  startCinematic(target: THREE.Vector3, duration: number): void {
    if (this._mode === 'showcase') return;
    if (this._mode !== 'cinematic') this.cineReturn = this._mode === 'orbit' ? 'chase' : this._mode;
    this.cine.start(this.ctx, target, duration > 0 ? duration : CONFIG.camera.cineDuration, this.out.pos);
    this._mode = 'cinematic';
  }

  skipCinematic(): void {
    if (this.planeMode()) this.plane.endPhase();
    if (this._mode !== 'cinematic') return;
    this.endCinematic(true);
  }

  snap(): void {
    if (this._mode === 'showcase') return;
    this.snapPending = true;
    this.cutNext = true;
    this.blendFrom = null;
    this.fadeT = -1; // F03: home jumped (reset / teleport): no blend from a stale override frame
    this.clearPush();
    if (this.planeMode()) {
      this.plane.snap();
      return;
    }
    // Best effort right now; repeated on the next update with fresh vehicle state (spawn/reset happen
    // before the vehicle has re-published its interpolated transform).
    if (this.frame.update(this.ctx, 0)) {
      this.doSnap(false);
      this.writeCamera(0);
    }
  }

  orbitDrag(dx: number, dy: number): void {
    this.externalDrag = true;
    this.touchCancel(); // F03: a drag takes the camera back from a director shot (and keeps orbiting as usual)
    this.drag(dx, dy);
  }

  // ───────────────────────────── F03 camera override ─────────────────────────────
  get override(): CameraOverride | null {
    return this.ovr;
  }

  setOverride(o: CameraOverride | null, blendOut?: number): void {
    const prev = this.ovr;
    if (o === prev) return;
    if (!o) {
      if (prev) this.endOverride(null, blendOut ?? prev.blendOut);
      return;
    }
    // Starting while another override (or its fade home) is on screen: blend from that frozen frame, not from home.
    const busy = !!prev || this.fadeT >= 0;
    this.ovrFromLive = !(busy && this.lateValid);
    if (!this.ovrFromLive) this.ovrFrom.copy(this.lastLate);
    this.ovr = o;
    this.ovrT = 0;
    this.ovrIn = Math.max(0, Number.isFinite(o.blendIn) ? o.blendIn : 0);
    this.fadeT = -1;
    if (prev) {
      try {
        prev.onEnd?.('replaced');
      } catch (err) {
        reportError('[camera] override onEnd threw', err);
      }
    }
  }

  /** The player touched the camera (C, pad CAM, a drag): a cancellable override ends at once. True when one did. */
  private touchCancel(): boolean {
    const o = this.ovr;
    if (!o || o.cancellable === false) return false;
    this.endOverride('cancel', Math.min(o.blendOut, CONFIG.camera.overrideCancelBlend));
    return true;
  }

  /** Drop the override and blend home from the frame on screen; `reason` null = its owner let go (no callback). */
  private endOverride(reason: 'done' | 'cancel' | null, blendOut: number): void {
    const o = this.ovr;
    if (!o) return;
    this.ovr = null;
    const dur = Number.isFinite(blendOut) ? Math.max(0, blendOut) : 0;
    if (dur > 0 && this.lateValid) {
      this.fadePose.copy(this.lastLate);
      this.fadeT = 0;
      this.fadeDur = dur;
    } else this.fadeT = -1;
    if (!reason) return;
    try {
      o.onEnd?.(reason);
    } catch (err) {
      reportError('[camera] override onEnd threw', err);
    }
  }

  /**
   * G03 Become: the camera eases from `from` (the view on screen before the swap, LOCAL) to wherever the new playable
   * puts it over `seconds` real seconds (spherical around the new subject when both are near it), plus a FOV punch of
   * `punchDeg` that settles in `punchS`. The new playable's snap() does not cancel it; a director shot / free cam
   * starting does. Composed in lateUpdate() (the director feature calls it every frame).
   */
  swapEase(from: { pos: THREE.Vector3; quat: THREE.Quaternion; fov: number }, seconds: number, punchDeg = 0, punchS = 0.25): void {
    if (this._mode === 'showcase') return;
    if (seconds > 0 && Number.isFinite(from.pos.x) && Number.isFinite(from.pos.y)) {
      this.fadeT = -1; // `from` already is what was on screen (an override's fade home included)
      this.easePose.pos.copy(from.pos);
      this.easePose.quat.copy(from.quat);
      this.easePose.fov = from.fov;
      this.easeT = 0;
      this.easeDur = seconds;
    }
    if (punchDeg && punchS > 0) {
      this.punchT = 0;
      this.punchDur = punchS;
      this.punchDeg = punchDeg;
    }
  }

  lateUpdate(): void {
    if (this.lateDone) return; // once per frame (update() re-arms it)
    this.lateDone = true;
    const ctx = this.ctx;
    const dt = Math.min(0.1, Math.max(0, ctx.engine.realDt));
    const o = this.ovr;
    if (o) {
      let alive = false;
      try {
        alive = o.pose(dt, this.ovrPose) !== false;
      } catch (err) {
        reportError(`[camera] override "${o.owner}" pose threw`, err);
      }
      if (!alive) this.endOverride('done', o.blendOut);
    }
    if (this.ovr) this.easeT = this.punchT = -1; // a shot / free cam took over: no swap ease under it
    if (!this.ovr && this.fadeT < 0 && this.easeT < 0 && this.punchT < 0) {
      this.lateValid = false;
      this.applyTilt(dt);
      return;
    }
    // home = the camera exactly as the rig / walker / missiles / a hero wrote it this frame (shake + lens included)
    const cam = ctx.engine.camera;
    const home = this.home;
    home.pos.copy(cam.position);
    home.quat.copy(cam.quaternion);
    home.fov = this.punchWrote > 0 && Math.abs(cam.fov - this.punchWrote) < 1e-3 ? this.punchBase : cam.fov;
    this.punchWrote = -1;
    const out = this.lateOut;
    const live = this.ovr;
    if (live) {
      const shot = this.lensPose(this.ovrPose, live.shake !== false ? 1 : 0, cam.aspect, live.rawFov === true);
      this.ovrT += dt;
      const w = this.ovrIn > 0 ? smoother01(this.ovrT / this.ovrIn) : 1;
      if (this.ovrFromLive) blendPoses(home, shot, w, this.blendPivot(home, shot, live.pivot?.() ?? null), out);
      else blendPoses(this.ovrFrom, shot, w, null, out);
    } else if (this.fadeT >= 0) {
      this.fadeT += dt;
      const w = this.fadeDur > 0 ? smoother01(this.fadeT / this.fadeDur) : 1;
      blendPoses(this.fadePose, home, w, this.blendPivot(this.fadePose, home, this.homePivot()), out);
      if (w >= 1) this.fadeT = -1;
    } else if (this.easeT >= 0) {
      // G03 swap ease: from the old view to the new playable's camera
      this.easeT += dt;
      const w = this.easeDur > 0 ? smoother01(this.easeT / this.easeDur) : 1;
      blendPoses(this.easePose, home, w, this.blendPivot(this.easePose, home, this.homePivot()), out);
      if (w >= 1) this.easeT = -1;
    } else out.copy(home);
    if (!live && this.punchT >= 0) {
      // G03 swap punch: the lens kicks wide and settles (sin² bump)
      this.punchT += dt;
      const k = this.punchDur > 0 ? this.punchT / this.punchDur : 1;
      if (k >= 1) this.punchT = -1;
      else {
        this.punchBase = out.fov;
        out.fov = clamp(out.fov + this.punchDeg * Math.sin(Math.PI * k) ** 2, 20, 110);
        this.punchWrote = out.fov;
      }
    }
    cam.position.copy(out.pos);
    cam.quaternion.copy(out.quat);
    if (Math.abs(out.fov - cam.fov) > 1e-3) {
      cam.fov = out.fov;
      cam.updateProjectionMatrix();
    }
    this.lastLate.copy(out);
    this.lateValid = true;
    this.applyTilt(dt);
  }

  /**
   * T2-N11 tilt: the gravity direction (unit, world) the horizon follows; `follow` false = the camera eases back level.
   * The roll = the angle of gravity projected on the screen (atan2(g·right, −g·up)); beyond 90° it turns the sky below.
   */
  setTilt(x: number, y: number, z: number, follow: boolean, easeS = 0.8): void {
    this.tiltG.set(x, y, z);
    this.tiltOn = follow;
    this.tiltEase = Math.max(0.05, easeS);
  }

  /**
   * T2-N14 pocket planets: the local "up" (unit, world; null = back to world up) for `owner`, the rotation centre
   * (LOCAL, the planet's) and the chase pull-back (orbit view). Car views are composed upright in a virtual frame and
   * turned onto the planet (slerp `upEaseS`, parallel transport); other modes get the horizon roll of −up.
   */
  setUpFrame(owner: string, up: THREE.Vector3 | null, centre?: THREE.Vector3, pull = 1): void {
    if (!up) {
      if (this.upOwner !== owner) return;
      this.upOwner = null;
      UP_FRAME.on = false;
      UP_FRAME.q.identity();
      UP_FRAME.qi.identity();
      UP_FRAME.pull = 1;
      this.upE.set(0, 1, 0);
      this.snapPending = true;
      return;
    }
    if (centre) UP_FRAME.c.copy(centre);
    UP_FRAME.pull = Number.isFinite(pull) && pull > 0 ? pull : 1;
    this.upTarget.copy(up).normalize();
    if (this.upOwner !== owner) {
      this.upOwner = owner;
      this.upE.copy(this.upTarget);
      UP_FRAME.q.setFromUnitVectors(_yAxis, this.upE);
      UP_FRAME.qi.copy(UP_FRAME.q).invert();
      this.snapPending = true;
    }
  }

  /** Per frame: ease the up toward its target (parallel transport of the frame), decide virtual vs roll. */
  private stepUp(dt: number, planeMode: boolean): void {
    if (!this.upOwner) {
      UP_FRAME.on = false;
      return;
    }
    const ease = Math.max(0.02, (CONFIG.camera as { upEaseS?: number }).upEaseS ?? 0.25);
    _q.setFromUnitVectors(this.upE, this.upTarget);
    _q2.identity().slerp(_q, dt > 0 ? 1 - Math.exp(-dt / ease) : 1);
    this.upE.applyQuaternion(_q2).normalize();
    UP_FRAME.q.premultiply(_q2).normalize();
    UP_FRAME.qi.copy(UP_FRAME.q).invert();
    const on = !planeMode && this._mode !== 'showcase';
    if (on !== UP_FRAME.on) this.snapPending = true; // car ⇄ plane / character on a planet: no blend across spaces
    UP_FRAME.on = on;
  }

  private applyTilt(dt: number): void {
    const cam = this.ctx.engine.camera;
    if (this.rolled && cam.quaternion.equals(this.rollWrote)) return; // nobody rewrote the camera: rolled already
    this.rolled = false;
    let target = this.tiltRoll - wrapPi(this.tiltRoll); // off: the nearest level
    const upRoll = !!this.upOwner && !UP_FRAME.on; // T2-N14: planes / characters on a planet: the horizon follows −up
    const follow = this.tiltOn || upRoll;
    if (follow) {
      const g = upRoll ? _g.copy(this.upE).negate() : this.tiltG;
      const gx = g.dot(_v.set(1, 0, 0).applyQuaternion(cam.quaternion));
      const gy = g.dot(_v.set(0, 1, 0).applyQuaternion(cam.quaternion));
      // gravity along the view axis: no screen direction, hold the last target
      target = gx * gx + gy * gy > 0.02 ? this.tiltRoll + wrapPi(Math.atan2(gx, -gy) - this.tiltRoll) : this.tiltTarget;
    }
    this.tiltTarget = target;
    this.tiltRoll += (target - this.tiltRoll) * (1 - Math.exp((-4 * dt) / this.tiltEase));
    if (!follow && Math.abs(this.tiltRoll - target) < 1e-4) {
      this.tiltRoll = this.tiltTarget = 0;
      return;
    }
    cam.quaternion.multiply(_q.setFromAxisAngle(_zAxis, this.tiltRoll));
    this.rollWrote.copy(cam.quaternion);
    this.rolled = true;
  }

  /** An override's design pose → what the lens shows: aspect-corrected FOV, bullet-time lens, trauma shake + FOV kick. */
  private lensPose(p: CamPose, shake: number, aspect: number, raw = false): CamPose {
    const o = this.ovrLens.copy(p);
    const s = this.shakeFx;
    let kick = 0;
    if (shake > 0) {
      _e.set(s.pitch * shake, s.yaw * shake, s.roll * shake, 'YXZ');
      o.quat.multiply(_q.setFromEuler(_e));
      _v.set(s.x, s.y, s.z).multiplyScalar(shake).applyQuaternion(o.quat);
      o.pos.add(_v);
      kick = s.fovKick * shake;
    }
    // G15: a photo lens is exact (8–120° vertical, no aspect correction, no bullet-time lens)
    o.fov = raw ? clamp(p.fov + kick, 1, 150) : this.aspectFov(p.fov + kick + this.slowFov + this.extraFov, aspect);
    return o;
  }

  /** Swing around the subject only when both ends are near it (a 400 m cut would otherwise orbit through the sky). */
  private blendPivot(a: CamPose, b: CamPose, pivot: THREE.Vector3 | null): THREE.Vector3 | null {
    if (!pivot) return null;
    const r = CONFIG.camera.overridePivotRange;
    return a.pos.distanceToSquared(pivot) < r * r && b.pos.distanceToSquared(pivot) < r * r ? pivot : null;
  }

  private homePivot(): THREE.Vector3 | null {
    if (this.planeMode()) return this.plane.active ? this.plane.pivot : null;
    return this.frame.active ? this.chase.pivot : null;
  }

  // ───────────────────────────── mode plumbing ─────────────────────────────
  private applyUserMode(mode: CameraMode, explicit: boolean): void {
    if (mode !== 'chase' && mode !== 'hood' && mode !== 'orbit') return;
    const prev = this._mode;
    if (prev === 'cinematic') this.cutNext = true;
    this._mode = mode;
    if (mode === 'orbit' && prev !== 'orbit') {
      const from = prev === 'hood' ? this.chase.pose.pos : this.out.pos;
      this.orbit.enter(from, this.chase.pivot, explicit);
    }
    if (mode === 'hood' && prev !== 'hood') this.hood.snap();
  }

  private enterShowcase(): void {
    if (this._mode === 'showcase' && this.show.active) return;
    if (this.ovr) this.endOverride('cancel', 0); // F03: title / menu: overrides end with a cut
    this.fadeT = -1;
    this._mode = 'showcase';
    this.cutNext = true;
    this.blendFrom = null;
    this.lookBack = 0;
    this.shakeFx.reset();
    this.clearPush();
    this.flash.clear();
    this.show.start();
  }

  private endCinematic(cut: boolean): void {
    this._mode = this.cineReturn;
    if (cut) this.cutNext = true;
    // Hand over seamlessly: the chase heading picks up from wherever the cinematic camera is.
    if (this.frame.active) this.chase.faceFrom(this.out.pos, this.frame);
  }

  private doSnap(clearPending: boolean): void {
    const f = this.frame;
    f.resetHistory();
    this.chase.snap(f);
    this.hood.snap();
    this.shakeFx.reset();
    this.clearPush();
    this.lookBack = 0;
    this.blendFrom = null;
    this.chase.update(this.ctx, f, 0, 0);
    if (this._mode === 'hood' && !f.exploded) this.hood.update(f, 0, false);
    this.out.copy(this._mode === 'hood' && !f.exploded ? this.hood.pose : this.chase.pose);
    this.active = this._mode === 'hood' && !f.exploded ? 'hood' : this._mode === 'orbit' ? 'orbit' : 'chase';
    if (this.active === 'orbit') this.orbit.enter(this.chase.pose.pos, this.chase.pivot, this.orbit.explicit);
    this.cutNext = false;
    if (clearPending) this.snapPending = false;
  }

  private blendDuration(from: Ctrl, to: Ctrl): number {
    const c = CONFIG.camera;
    if (from === 'show' || to === 'show' || from === 'hold' || to === 'hold') return 0;
    if (to === 'plane') return c.planeBoardBlend; // camera move from the car to the plane
    if (from === 'plane') return c.planeExitBlend;
    if (to === 'cine') return c.cineBlendIn + this.cine.extraBlend;
    if (from === 'cine') return c.cineBlendOut;
    if (from === 'orbit' && to === 'chase') return this.lookBack > 0 ? Math.max(0.05, c.lookBackBlend) : c.orbitBlend;
    if (from === 'chase' && to === 'orbit') return this.lookBack > 0 ? Math.max(0.05, c.lookBackBlend) : 0;
    return 0; // chase ⇄ hood: a clean cut (a blend would fly through the car body)
  }

  /** Pivot for spherical blending: the subject we are blending TO. */
  private pivotFor(_a: Ctrl | 'frozen' | null, b: Ctrl): THREE.Vector3 | null {
    if (b === 'plane') return this.plane.active ? this.plane.pivot : null;
    return this.frame.active ? this.chase.pivot : null;
  }

  private frozenOnCar = false;

  private transition(to: Ctrl): void {
    const from = this.active;
    const dur = this.cutNext ? 0 : this.blendDuration(from, to);
    this.cutNext = false;
    if (dur <= 0) {
      this.blendFrom = null;
    } else if (this.blendFrom !== null || from === 'plane' || to === 'plane') {
      // Interrupted mid-blend: freeze what's on screen, riding along with the car. Crossing car ⇄ plane: the
      // subject we leave is parked, so the frozen shot simply stays put in the world.
      this.frozen.copy(this.out);
      this.frozenOnCar = from !== 'plane' && to !== 'plane' && this.frame.active;
      if (this.frozenOnCar) this.frozenRel.subVectors(this.out.pos, this.chase.pivot);
      this.blendFrom = 'frozen';
    } else {
      this.blendFrom = from;
    }
    this.blendT = 0;
    this.blendDur = dur;
    this.active = to;
  }

  private poseOf(c: Ctrl | 'frozen'): CamPose {
    switch (c) {
      case 'chase': return this.chase.pose;
      case 'hood': return this.hood.pose;
      case 'orbit': return this.orbit.pose;
      case 'cine': return this.cine.pose;
      case 'show': return this.show.pose;
      case 'plane': return this.plane.pose;
      case 'frozen':
        if (this.frozenOnCar && this.frame.active) this.frozen.pos.addVectors(this.chase.pivot, this.frozenRel);
        return this.frozen;
      default: return this.holdPose;
    }
  }

  // ───────────────────────────── per frame ─────────────────────────────
  /** G06: owners that drive the camera full time (the editor's free-fly camera): the rig's own views are skipped. */
  private readonly yields = new Set<string>();

  yield(owner: string, on: boolean): void {
    const had = this.yields.size > 0;
    if (on) this.yields.add(owner);
    else this.yields.delete(owner);
    if (had && !this.yields.size) this.snapPending = true; // back home behind the car, no blend from a stale pose
  }

  /** ASK-T1-mxr54yl9: perf spans inside the camera owner (frame / plane rig / chase / director shots). */
  private sp: { frame: number; plane: number; chase: number; cine: number } | null = null;

  update(_dt: number, _alpha: number): void {
    const ctx = this.ctx;
    const perf = ctx.perf;
    const sp = (this.sp ??= { frame: perf.id('camera.frame'), plane: perf.id('camera.plane'), chase: perf.id('camera.chase'), cine: perf.id('camera.cine') });
    this.lateDone = false; // F03: lateUpdate() composes an override once after everything drove the camera
    if (this.yields.size) return; // G06: the editor's free-fly camera owns the view (composed in lateUpdate)
    // the car is whole again (reset / respawn / new car): its next death gets the cinematic again
    if (this.deathCine && !ctx.vehicle?.state?.exploded) this.deathCine = false;
    // the control room / NUKE CAM / HIT PLANE CAM own the camera (they snap() it back when they let go): writing the
    // rig's FOV + pose under them every frame made their zoom pump (the missile "flicker")
    if (ctx.missiles?.controlling || ctx.missiles?.viewing) return;
    const c = CONFIG.camera;
    const dt = Math.min(0.1, Math.max(0, ctx.engine.realDt));
    const f = this.frame;
    perf.begin(sp.frame);
    const planeMode = this.planeMode();
    this.stepUp(dt, planeMode); // T2-N14: before the car frame (it reads the virtual space)
    const hasCar = f.update(ctx, dt);

    if (this._mode === 'showcase' && !this.show.active) this.show.start();
    if (!planeMode && hasCar && this._mode !== 'showcase' && (this.snapPending || f.fresh)) this.doSnap(true);
    perf.end(sp.frame);
    if (planeMode) this.snapPending = false;

    // Look-back (held): chase arcs around quickly, hood cuts to the tail camera.
    const lbHeld = !planeMode && hasCar && !f.exploded && this._mode !== 'showcase' && this._mode !== 'cinematic' && !!ctx.input?.state?.lookBack;
    const lbDur = c.lookBackBlend;
    this.lookBack = lbDur > 0 ? clamp(this.lookBack + (lbHeld ? dt : -dt) / lbDur, 0, 1) : lbHeld ? 1 : 0;
    const lbW = smoother01(this.lookBack);

    perf.begin(sp.plane);
    if (planeMode) this.plane.update(dt);
    else this.flash.update(dt);
    perf.end(sp.plane);

    let want: Ctrl;
    if (this._mode === 'showcase') want = 'show';
    else if (planeMode) want = this.plane.active ? 'plane' : 'hold';
    else if (this._mode === 'cinematic') want = 'cine';
    else if (!hasCar) want = 'hold';
    else if (this._mode === 'hood' && !f.exploded) want = 'hood';
    else if (this._mode === 'orbit' && !lbHeld) want = 'orbit';
    else want = 'chase';
    if (want !== this.active) this.transition(want);

    // Controllers. The chase cam always runs with a car: it is "home" for every return blend.
    const needs = (k: Ctrl) => this.active === k || this.blendFrom === k;
    perf.begin(sp.chase);
    if (hasCar) this.chase.update(ctx, f, dt, lbW);
    perf.end(sp.chase);
    if (hasCar && needs('hood')) {
      this.hood.update(f, dt, lbHeld);
      // V05: a popped hood slamming up against its stop right in front of the lens
      if (this.active === 'hood' && this.hood.slam > 0) {
        this.shakeFx.add(this.hood.slam * c.hoodSlamShake, 0.35);
        this.shakeFx.kick(this.hood.slam * c.hoodSlamKick);
      }
    }
    if (hasCar && needs('orbit')) this.orbit.update(ctx, f, this.chase.pivot, this.chase.dist, dt);
    perf.begin(sp.cine);
    if (needs('cine')) this.cine.update(ctx, f, dt);
    if (needs('show')) this.show.update(dt);
    perf.end(sp.cine);

    // Compose (with blend).
    const pose = this.poseOf(this.active);
    if (this.blendFrom && this.blendDur > 0) {
      this.blendT += dt;
      const w = smoother01(this.blendT / this.blendDur);
      blendPoses(this.poseOf(this.blendFrom), pose, w, this.pivotFor(this.blendFrom, this.active), this.out);
      if (this.blendT >= this.blendDur) this.blendFrom = null;
    } else {
      this.out.copy(pose);
    }
    this.holdPose.copy(this.out);

    // Mode bookkeeping for next frame.
    if (!planeMode && this._mode === 'cinematic' && this.cine.done) this.endCinematic(false);
    if (!planeMode && this._mode === 'orbit' && this.active === 'orbit' && this.orbit.wantsReturn) this._mode = 'chase';

    // Shake sources from the car itself: landings, top-speed vibration, off-road rumble, turbo body shake.
    let vib = 0;
    if (!planeMode && hasCar && !f.exploded && (this.active === 'chase' || this.active === 'hood')) {
      if (f.landing > 5) this.shakeFx.add(clamp((f.landing - 5) / 14, 0, 1) * c.landingShake);
      if (!f.airborne) {
        vib = smooth01((f.speedN - c.speedShakeStart) / Math.max(0.05, 1 - c.speedShakeStart)) * c.speedShake;
        if (f.offroad) vib += c.offroadShake * smooth01(f.hSpeed / 15);
      }
      vib += c.turboVibration * f.turbo;
    }
    let scale = 1;
    if (this.active === 'show') scale = 0;
    else if (this.ovr) vib = 0; // F03: a director lens is not riding the car (full trauma shake, no engine rumble)
    else if (this.active === 'hood') scale = c.hoodShake;
    else if (this.active === 'plane' && this.plane.isMounted && !ctx.planes?.inCockpitSequence) scale = c.planeCockpitShake;
    if (this.extVibT > 0) { // T4 hook (F13): quake vibration
      this.extVibT -= dt;
      vib += this.extVib;
    }
    this.shakeFx.sample(dt, vib, scale);
    if (this.pushOn) this.stepPush(dt);
    // bullet time: lens tightens slowly as time sinks, releases fast when it snaps back
    const tighten = this.slowFovTarget < this.slowFov;
    this.slowFov += (this.slowFovTarget - this.slowFov) * (1 - Math.exp(-dt * (tighten ? 3.2 : 9)));
    if (Math.abs(this.slowFov) < 0.01 && this.slowFovTarget === 0) this.slowFov = 0;
    this.writeCamera(scale);
    f.settle();
  }

  /** F08 `slowmo` event: tighter lens while bullet time / a freeze runs, a kick + thump when it snaps back. */
  private onSlowMo(on: boolean, freeze: boolean, auto: boolean): void {
    if (this._mode === 'showcase') return;
    const k = CONFIG.features.slowmo as { cameraFov?: number; cameraFreezeFov?: number; cameraExitKick?: number } | undefined;
    if (auto) {
      if (on) this.shakeFx.add(0.16, 0.3);
      return;
    }
    this.slowFovTarget = on ? (freeze ? (k?.cameraFreezeFov ?? -8) : (k?.cameraFov ?? -5)) : 0;
    if (!on) {
      this.shakeFx.kick(k?.cameraExitKick ?? 6);
      this.shakeFx.add(0.12, 0.25);
    }
  }

  private writeCamera(shakeScale: number): void {
    const cam = this.ctx.engine.camera;
    cam.position.copy(this.out.pos);
    cam.quaternion.copy(this.out.quat);
    if (UP_FRAME.on && this.active !== 'plane' && this.active !== 'show') {
      // T2-N14: the virtual (upright) pose turned onto the planet
      upToReal(cam.position);
      cam.quaternion.premultiply(UP_FRAME.q);
    }
    const s = this.shakeFx;
    let kick = 0;
    if (shakeScale > 0) {
      _e.set(s.pitch, s.yaw, s.roll, 'YXZ');
      cam.quaternion.multiply(_q.setFromEuler(_e));
      _v.set(s.x, s.y, s.z).applyQuaternion(cam.quaternion);
      cam.position.add(_v);
      kick = s.fovKick;
      if (this.pushOn) cam.position.addScaledVector(this.push, Math.min(1, shakeScale));
    }
    let dirty = false;
    const fov = this.aspectFov(this.out.fov + kick + this.slowFov + this.extraFov, cam.aspect);
    if (Math.abs(fov - cam.fov) > 1e-3) {
      cam.fov = fov;
      dirty = true;
    }
    const { near, far } = this.clipPlanes();
    if (Math.abs(near - cam.near) > near * 0.02 || Math.abs(far - cam.far) > far * 0.02) {
      cam.near = near;
      cam.far = far;
      dirty = true;
    }
    if (dirty) cam.updateProjectionMatrix();
  }

  /**
   * Near/far by view: hood/cockpit need a close near plane; the far plane covers the terrain view distance
   * (Part 3) and grows with altitude in a plane (haze to ~10 km) — env's fog and ocean radius follow it.
   */
  private clipPlanes(): { near: number; far: number } {
    const c = CONFIG.camera;
    const q = (this.ctx.quality?.current ?? {}) as { terrainViewDistance?: number; viewDistance?: number };
    const view = Math.max(q.terrainViewDistance ?? 0, q.viewDistance ?? 0);
    let far = Math.max(c.far, view * 1.15 + 150);
    let near = this.active === 'hood' ? c.nearHood : c.near;
    if (this.active === 'plane') {
      near = this.plane.near;
      const agl = Math.max(0, this.ctx.planes?.state?.altitudeAgl ?? 0, this.out.pos.y - CONFIG.world.waterLevel);
      far = clamp(Math.max(far, view * 1.2 + agl * 3.5), c.far, c.planeFar);
    }
    return { near, far };
  }

  /**
   * Keep framing sane on any screen: the design FOV is for 16:9. On wider screens (landscape phones ~2.16:1)
   * the vertical FOV shrinks part-way so the horizontal view doesn't balloon; on narrower ones (4:3 tablets)
   * it grows part-way so the sides aren't cropped.
   */
  private aspectFov(vfov: number, aspect: number): number {
    const c = CONFIG.camera;
    if (!(aspect > 0)) return vfov;
    const ref = c.aspectRef > 0 ? c.aspectRef : 16 / 9;
    const k = aspect > ref ? c.aspectWideK : c.aspectNarrowK;
    const t = Math.tan((vfov * DEG) / 2) * Math.pow(ref / aspect, k);
    return clamp((2 * Math.atan(t)) / DEG, 20, 100);
  }

  // ───────────────────────────── events ─────────────────────────────
  private onOriginShift(dx: number, dz: number): void {
    // Core already moved every scene child (incl. engine.camera); shift every cached world-space position too,
    // or springs/blends would swoop across kilometres.
    for (const p of [this.out, this.holdPose, this.frozen, this.ovrPose, this.ovrLens, this.ovrFrom, this.fadePose, this.easePose, this.home, this.lateOut, this.lastLate]) {
      p.pos.x -= dx;
      p.pos.z -= dz;
    }
    this.ovr?.shift?.(dx, dz);
    UP_FRAME.c.x -= dx; // T2-N14 (the planet feature re-sets it every frame anyway)
    UP_FRAME.c.z -= dz;
    this.frame.shift(dx, dz);
    this.chase.shift(dx, dz);
    this.hood.shift(dx, dz);
    this.orbit.shift(dx, dz);
    this.cine.shift(dx, dz);
    this.show.shift(dx, dz);
    this.plane.shift(dx, dz);
  }

  private onStunt(kind: string): void {
    if (this.planeMode() || this._mode === 'showcase') return;
    const c = CONFIG.camera;
    if (kind === 'barrelRoll') this.chase.showRoll(c.rollShowTime);
    else if (kind === 'cleanLanding') {
      this.chase.bump(c.landingBump);
      this.shakeFx.add(0.12);
    } else if (kind === 'crashLanding') this.shakeFx.add(0.5, 0.8);
  }

  private onExplosion(pos: THREE.Vector3, force: number, radius: number): void {
    if (!pos) return;
    // The death cinematic is for the player's OWN car only, once per death: every weapon blast reaches this event
    // too (D01 bridge). The vehicle sets state.exploded right before it emits its own blast, so the first blast
    // seen while the car is dead is its death (latched even on foot / in a plane, so coming back to the wreck
    // never replays it). Rockets, sticky bombs, tankers and the wreck's chain reactions only shake (+ shove).
    const v = this.ctx.vehicle;
    const ownDeath = !this.deathCine && !!v?.active && !!v.state?.exploded;
    if (ownDeath) this.deathCine = true;
    if (this._mode === 'showcase' || this.ctx.game?.state !== 'driving' || this.planeMode()) return;
    const b = this.lastBlast; // T8 hook (F01): an fx.blast's legacy event: its shake arrives later (blastShake), the shove stays
    if (performance.now() - b.w < 350 && (pos.x - b.x) ** 2 + (pos.z - b.z) ** 2 < 100) {
      if (this._mode !== 'cinematic') this.blastPush(pos, this.ctx.engine.camera.position.distanceTo(pos), radius, force);
      return;
    }
    const c = CONFIG.camera;
    const d = this.ctx.engine.camera.position.distanceTo(pos);
    const k = clamp(1 - d / Math.max(1, c.explosionShakeRange), 0.15, 1) * clamp(Number.isFinite(force) && force > 0 ? force : 1, 0.4, 1.5);
    this.shakeFx.add(c.explosionShake * k, c.explosionShakeTime);
    this.shakeFx.kick(c.fovKick * k);
    if (ownDeath && this.ctx.game?.mode === 'car' && c.cineEnabled > 0) {
      // a chain reaction can reach us first (nested emits): then orbit the wreck, not the neighbour's blast
      const car = v.state.position;
      const at = _g.copy(car.distanceTo(pos) < 8 ? pos : car);
      if (UP_FRAME.on) upToVirtual(at); // T2-N14: the death orbit runs in the planet's virtual frame
      this.startCinematic(at, c.cineDuration);
      return;
    }
    if (this._mode !== 'cinematic') this.blastPush(pos, d, radius, force);
  }

  /** Near-miss recoil: a blast close to the camera shoves it away from the fireball (a quick, critically damped
   *  spring on real time: peaks after ~70 ms, settles in ~0.5 s). Stacked blasts are capped at twice the peak. */
  private blastPush(pos: THREE.Vector3, d: number, radius: number, force: number): void {
    const c = CONFIG.camera;
    if (!(c.blastPushPeak > 0)) return;
    const r = Number.isFinite(radius) && radius > 0 ? radius : 6;
    const range = clamp(r * c.blastPushRangeK, c.blastPushRangeMin, Math.max(c.blastPushRangeMin, c.blastPushRangeMax));
    if (!(d < range)) return;
    const cam = this.ctx.engine.camera.position;
    let dx = cam.x - pos.x;
    let dz = cam.z - pos.z;
    const h = len2(dx, dz);
    if (h > 1e-3) {
      dx /= h;
      dz /= h;
    } else {
      dx = dz = 0; // straight above / below: just a lift
    }
    const w = Math.PI * 2 * Math.max(0.5, c.blastPushFreq);
    const near = 1 - d / range;
    const f = clamp(Number.isFinite(force) && force > 0 ? force : 1, 0.6, 1.4);
    // critically damped impulse response x(t) = v0·t·e^(−wt) peaks at v0 / (w·e)
    const v0 = c.blastPushPeak * near * f * w * Math.E;
    this.pushVel.x += dx * v0;
    this.pushVel.y += 0.35 * v0;
    this.pushVel.z += dz * v0;
    const cap = 2 * c.blastPushPeak * w * Math.E;
    if (this.pushVel.lengthSq() > cap * cap) this.pushVel.setLength(cap);
    this.pushOn = true;
  }

  /** Exact critically damped step (stable for any dt): x'' = −w²x − 2w·x'. */
  private stepPush(dt: number): void {
    if (dt <= 0) return;
    const w = Math.PI * 2 * Math.max(0.5, CONFIG.camera.blastPushFreq);
    const e = Math.exp(-w * dt);
    const p = this.push;
    const v = this.pushVel;
    const cx = v.x + w * p.x;
    const cy = v.y + w * p.y;
    const cz = v.z + w * p.z;
    p.set((p.x + cx * dt) * e, (p.y + cy * dt) * e, (p.z + cz * dt) * e);
    v.set((v.x - w * cx * dt) * e, (v.y - w * cy * dt) * e, (v.z - w * cz * dt) * e);
    if (p.lengthSq() < 1e-8 && v.lengthSq() < 1e-6) this.clearPush();
  }

  private clearPush(): void {
    this.push.set(0, 0, 0);
    this.pushVel.set(0, 0, 0);
    this.pushOn = false;
  }

  private onImpact(strength: number): void {
    if (this._mode === 'showcase' || this.planeMode()) return;
    const c = CONFIG.camera;
    if (!(strength > c.impactMin)) return;
    this.shakeFx.add(Math.min(1, strength) * c.impactShake);
  }

  // ───────────────────────────── pointer input ─────────────────────────────
  private canDrag(): boolean {
    if (this.ctx.game?.state !== 'driving') return false;
    if (this.planeMode()) return this.plane.active;
    return this.frame.active && (this._mode === 'chase' || this._mode === 'orbit' || this._mode === 'hood');
  }

  private drag(dx: number, dy: number): void {
    if (!this.canDrag() || !(Number.isFinite(dx) && Number.isFinite(dy))) return;
    if (this.planeMode()) {
      this.plane.drag(dx, dy);
      return;
    }
    if (this._mode === 'hood' && !this.frame.exploded) {
      this.hood.drag(dx, dy);
      return;
    }
    if (this._mode !== 'orbit') this.applyUserMode('orbit', false);
    this.orbit.drag(dx, dy);
  }

  /** Desktop: drag on the canvas (left or right button) to orbit / look, wheel to zoom. Touch is forwarded by the UI. */
  private bindPointer(): void {
    const el = this.ctx.engine?.canvas;
    if (!el) return;
    const down = (e: PointerEvent) => {
      if (this.dragId !== -1 || !(this.canDrag() || this.ovr)) return; // F03: a drag during an override cancels it
      if (e.pointerType === 'touch' && this.externalDrag) return; // the UI forwards touch drags itself
      if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 2) return;
      this.dragId = e.pointerId;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.dragAccum = 0;
      this.dragging = false;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== this.dragId) return;
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      if (!this.dragging) {
        this.dragAccum += Math.abs(dx) + Math.abs(dy);
        if (this.dragAccum < 4) return;
        this.dragging = true;
        this.touchCancel();
      }
      if (e.pointerType === 'touch' && this.externalDrag) return;
      this.drag(dx, dy);
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== this.dragId) return;
      this.dragId = -1;
      this.dragging = false;
      try {
        el.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    };
    const wheel = (e: WheelEvent) => {
      if (!this.canDrag() || e.ctrlKey) return;
      const d = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
      if (this.planeMode()) this.plane.zoomBy(d);
      else if (this._mode !== 'hood') this.chase.zoomBy(d);
    };
    const ctxMenu = (e: Event) => {
      if (this.ctx.game?.state === 'driving') e.preventDefault();
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('lostpointercapture', up);
    el.addEventListener('wheel', wheel, { passive: true });
    el.addEventListener('contextmenu', ctxMenu);
    this.domCleanup.push(() => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('lostpointercapture', up);
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('contextmenu', ctxMenu);
    });
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    for (const d of this.domCleanup) d();
    this.unsubs = [];
    this.domCleanup = [];
    this.show.stop();
    this.flash.dispose();
    this.ovr = null;
    this.fadeT = -1;
  }
}

/** T2-N11: an angle into (−π, π]. */
function wrapPi(a: number): number {
  a %= Math.PI * 2;
  if (a > Math.PI) a -= Math.PI * 2;
  else if (a <= -Math.PI) a += Math.PI * 2;
  return a;
}
