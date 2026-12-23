import * as THREE from 'three';
import { DroneCam } from '../../camera/DroneCam';
import { FreeCam, type FreeCamTuning } from '../../camera/FreeCam';
import { castSolid } from '../../camera/Occluder';
import { reportError } from '../../core/debugOverlay';
import { isMobileDevice } from '../../core/Quality';
import type { CameraMode, GameContext, GameSystem } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import type { Handoff } from '../../game/registry';
import { isEditable } from '../../ui/dom';
import { firstPad } from '../slowmo/pad';
import { PHOTO } from './config';
import { FILTERS, filterById, PhotoGrade } from './Grade';
import { shutterSound, sweepSound } from './sound';
import { SweepCam } from './Sweep';
import { fmtDist, MASK_RATIO, TRACK_ANGLE, type MaskId, type PhotoMode, type TrackAngle } from './types';
import { PhotoView } from './View';

export type { MaskId, PhotoMode, TrackAngle } from './types';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** G15 photo free cam (input mode only: game.mode stays what you drive). */
    free: true;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** G15: photo mode changed (off / free cam / drone). */
    'photo.mode': { mode: PhotoMode };
    /** G15: a screenshot was taken (size in bytes once encoded, 0 while encoding). */
    'photo.shot': { name: string; width: number; height: number; bytes: number };
  }
}

/** ctx.features.photomode */
export interface PhotoApi {
  readonly mode: PhotoMode;
  /** The photo time scale (1 = not held). */
  readonly time: number;
  setMode(m: PhotoMode): void;
  /** Screenshot (resolves to a report line). */
  shot(o?: { ss?: boolean; save?: boolean }): Promise<string>;
  sweep(): string;
  /** FR-0001: the free camera rides beside / behind / in front of what you control ('off' = it stops where it is). */
  track(angle: TrackAngle | 'off', o?: TrackOptions): string | null;
}

export interface TrackOptions {
  /** Low camera (looks up at the subject) on any side. */
  low?: boolean;
  dist?: number;
  up?: number;
  smooth?: number;
  fov?: number;
  /** Swing there in S real seconds (else a cut). */
  over?: number;
}

interface Blast {
  pos: THREE.Vector3;
  r: number;
  t: number;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _f = new THREE.Vector3();
const _off = new THREE.Vector3();

/** Keys the camera keeps while it tracks you (the rest drive you): time − / =, height, screenshot, the L cycle. */
const TRACK_KEYS = new Set(['Minus', 'NumpadSubtract', 'Equal', 'NumpadAdd', 'PageUp', 'PageDown', 'Enter', 'NumpadEnter', 'KeyL']);

/**
 * G15 · Free camera & photo mode. Modes: off → free (F2: HUD gone, time slowed / frozen, fly a noclip camera on real
 * time with an exact lens, dutch roll, depth of field, film looks, aspect masks, screenshots) ⇄ drone (an autonomous
 * orbit around what you control, you keep driving). Extras: the bullet-time sweep (B) and detonate-from-the-camera
 * (left click / pad LB+RB places G04's last spawnable at the crosshair).
 * Plumbing: the input mode override 'free' (Game hook) keeps the vehicle simulating with zero input while the generic
 * block (WASD, sticks, pointer-locked mouse) drives the camera; the streaming focus follows the camera on a leash
 * (Game hook `setFocusOverride`); time = `holdTimeScale('photo')`; the grade = PhotoGrade (one pass after the frame).
 */
export class Photo implements GameSystem, PhotoApi {
  readonly name = 'photomode';
  mode: PhotoMode = 'off';
  /** Photo time (1 = no hold). */
  time = 1;
  /** Time before Space paused it (Space again resumes it). */
  private timeBefore = 0.1;
  /** A command set the time before free cam was on: keep it on entry. */
  private timeArmed = false;
  /** Free cam's own 10 % is on (nobody chose a speed): a tracking shot runs at 100 % instead. */
  private timeAuto = false;
  /** FR-0001 tracking shot: the preset on screen (null = not tracking) and the heading it follows. */
  trackAngle: TrackAngle | null = null;
  private trackLow = false;
  /** The distance asked for (the rig may still be swinging there). */
  trackGoal = 0;
  private trackYaw = 0;
  /** Free cam put a first-person walker in third person (he is invisible in first person): give it back on exit. */
  private wasFirst = false;
  mask: MaskId = 'off';
  readonly opts = { underground: false, leashOff: PHOTO.leashOff, supersample: PHOTO.supersample };
  readonly grade: PhotoGrade;
  readonly free: FreeCam;
  readonly drone: DroneCam;
  readonly sweepCam: SweepCam;
  readonly view: PhotoView;
  /** Free-cam speed kept across sessions (wheel). */
  private speed = PHOTO.speedStart;
  private readonly tuning: FreeCamTuning = { speedMin: 2, speedMax: 400, smooth: 0.12, clear: 0.3, underground: false };
  private readonly focusVec = new THREE.Vector3();
  private focusOn = false;
  private readonly h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  /** Time paused → running with the focus far away: held at 0 until the player's ground streamed back. */
  private settleT = -1;
  private prevCam: CameraMode | null = null;
  // input
  private readonly keys = new Set<string>();
  private mouseR = false;
  private locked = false;
  private padPrev = new Uint8Array(17);
  /** Touch (View writes): stick, rise, look accumulators. */
  touchX = 0;
  touchY = 0;
  touchRise = 0;
  touchLookX = 0;
  touchLookY = 0;
  // sweep
  private sweepPrev: PhotoMode = 'off';
  private sweepDone = false;
  private sweepRampT = -1;
  private readonly blasts: Blast[] = [];
  private blastI = 0;
  // shots
  lastShot: { name: string; width: number; height: number; bytes: number; t: number } | null = null;
  private shooting = false;
  /** U03 'G15' cinematic hold is set (drone shot / sweep). */
  private cine = false;
  private hudHidden = false;
  private readonly unsubs: (() => void)[] = [];
  private readonly onKeyDown = (e: KeyboardEvent) => this.key(e, true);
  private readonly onKeyUp = (e: KeyboardEvent) => this.key(e, false);
  private readonly onWheel = (e: WheelEvent) => this.wheel(e);
  private readonly onPointerDown = (e: PointerEvent) => this.pointerDown(e);
  private readonly onPointerUp = (e: PointerEvent) => {
    if (e.button === 2) this.mouseR = false;
  };
  private readonly onMouseMove = (e: MouseEvent) => {
    // Alt + mouse X = dutch roll (Input feeds the look; we steal X while Alt is held)
    if (this.mode === 'free' && !this.free.tracking && this.locked && (e.altKey || this.keys.has('AltLeft') || this.keys.has('AltRight'))) {
      this.free.addRoll(THREE.MathUtils.degToRad(e.movementX * PHOTO.rollSens), THREE.MathUtils.degToRad(PHOTO.rollMax));
    }
  };
  private readonly onLockChange = () => {
    this.locked = document.pointerLockElement === this.ctx.engine.renderer.domElement;
  };
  private readonly onBlur = () => {
    this.keys.clear();
    this.mouseR = false;
  };

  constructor(readonly ctx: GameContext) {
    this.grade = new PhotoGrade(ctx);
    this.free = new FreeCam(ctx, () => this.tuning);
    this.drone = new DroneCam(ctx, (out) => this.subject(out), () => PHOTO.drone);
    this.sweepCam = new SweepCam(ctx);
    this.view = new PhotoView(ctx, this);
    for (let i = 0; i < 8; i++) this.blasts.push({ pos: new THREE.Vector3(), r: 0, t: -1e9 });
    ctx.input.registerAction('photo.toggle', { label: 'Photo mode / free camera', keys: ['F2'], modes: 'all', ui: false });
    // the rig ended one of our cameras: only someone else's take-over (a teleport ride, a cancel) ends photo mode
    this.free.onEndCb = () => {
      if (this.mode === 'free' && !this.ours()) this.setMode('off');
    };
    this.drone.onEndCb = () => {
      if (this.mode === 'drone' && !this.ours()) this.setMode('off');
    };
    this.sweepCam.onEndCb = (reason) => {
      if (reason === 'done') this.sweepDone = true;
      else if (!this.ours()) this.endSweepTime();
    };
  }

  private ours(): boolean {
    return !!this.ctx.cameraRig.override?.owner.startsWith('photo');
  }

  init(): void {
    const ctx = this.ctx;
    this.grade.install();
    this.grade.warm();
    this.view.init();
    window.addEventListener('keydown', this.onKeyDown, true);
    window.addEventListener('keyup', this.onKeyUp, true);
    window.addEventListener('wheel', this.onWheel, { capture: true, passive: false });
    window.addEventListener('pointerdown', this.onPointerDown, true);
    window.addEventListener('pointerup', this.onPointerUp, true);
    window.addEventListener('blur', this.onBlur);
    document.addEventListener('mousemove', this.onMouseMove);
    document.addEventListener('pointerlockchange', this.onLockChange);
    const on = ctx.events.on.bind(ctx.events);
    this.unsubs.push(
      on('originShift', (e) => {
        const dx = e.delta.x;
        const dz = e.delta.z;
        this.free.originShift(dx, dz);
        this.drone.originShift(dx, dz);
        this.sweepCam.originShift(dx, dz);
        this.focusVec.x -= dx;
        this.focusVec.z -= dz;
        for (const b of this.blasts) {
          b.pos.x -= dx;
          b.pos.z -= dz;
        }
      }),
      on('explosion', (e) => this.addBlast(e.position, e.radius)),
      on('planeExplosion', (e) => this.addBlast(e.position, e.radius)),
      on('blast', (e) => this.addBlast(e.position, Math.max(e.fireball || 0, e.radius * 0.35))),
      on('bigMoment', (e) => {
        this.addBlast(e.position, e.radius ?? 15);
        this.drone.bigMoment(e.position);
      }),
      on('stateChanged', (e) => {
        // leaving the game (title, garage): photo mode ends; pause keeps it
        if (e.to !== 'driving' && e.to !== 'paused' && this.mode !== 'off') this.setMode('off');
      }),
      on('carReset', () => {
        if (this.mode === 'drone') this.drone.start();
      }),
    );
  }

  private addBlast(p: THREE.Vector3, r: number): void {
    if (!p) return;
    const b = this.blasts[this.blastI];
    this.blastI = (this.blastI + 1) % this.blasts.length;
    b.pos.copy(p);
    b.r = Number.isFinite(r) && r > 0 ? r : 10;
    b.t = performance.now();
  }

  // ─────────────────────────────── modes ───────────────────────────────
  setMode(m: PhotoMode): void {
    const ctx = this.ctx;
    const prev = this.mode;
    if (m === prev) return;
    if (m !== 'off' && ctx.game.state !== 'driving' && ctx.game.state !== 'paused') return;
    this.mode = m;
    this.endTrack();
    if (prev === 'off') this.prevCam = ctx.cameraRig.mode;
    if (this.sweepCam.live) {
      this.sweepCam.stop(0);
      this.endSweepTime();
    }
    if (m === 'free') {
      this.free.speed = this.speed;
      this.free.start();
      ctx.game.setInputMode?.('photo', 'free');
      this.focusOn = true;
      this.updateFocus();
      ctx.game.setFocusOverride?.(this.focusVec);
      if (!this.timeArmed && this.time >= 1) {
        this.setTime(PHOTO.enterTime);
        this.timeAuto = true;
      }
      this.timeArmed = false;
    } else {
      ctx.game.setInputMode?.('photo', null);
      // the streaming focus was far from you: hold time until your ground is back (else the car falls through)
      if (this.focusOn && this.focusFar()) this.startSettle();
      if (this.focusOn) ctx.game.setFocusOverride?.(null);
      this.focusOn = false;
      if (document.pointerLockElement === ctx.engine.renderer.domElement) document.exitPointerLock?.();
      this.keys.clear();
    }
    if (m === 'drone') {
      // the drone films while you keep playing at full speed
      this.setTime(1);
      this.drone.start();
    } else if (prev === 'drone') this.drone.stop();
    if (m === 'off') {
      this.free.stop();
      this.setTime(1);
      this.timeArmed = false;
      this.grade.enabled = false;
      this.view.panel(false);
      // the camera mode you had (C may have cycled it underneath)
      const pc = this.prevCam;
      if (pc && pc !== ctx.cameraRig.mode && (pc === 'chase' || pc === 'hood' || pc === 'orbit')) ctx.cameraRig.setMode(pc);
      this.prevCam = null;
    } else this.grade.enabled = true;
    this.syncWalkerView();
    this.view.setMode(m);
    ctx.events.emit('photo.mode', { mode: m });
  }

  // ─────────────────────────────── tracking shot (FR-0001) ───────────────────────────────
  /** Aim point of what you control (LOCAL, chest height on foot) into out; its size, or -1. */
  private trackPoint(out: THREE.Vector3): number {
    const w = this.ctx.walker;
    if (w.active && w.focus) {
      out.copy(w.focus);
      out.y += 1.1;
      return 2;
    }
    const size = this.subject(out);
    if (size > 0) out.y += size <= 3 ? 1.1 : size < 6 ? 0.4 : 0;
    return size;
  }

  /** Where it is heading: on foot the way he walks (his look yaw is the camera's), else the vehicle's own yaw. */
  private trackHeading(): number {
    const ctx = this.ctx;
    const h = ctx.control.handoff(this.h);
    if (ctx.walker.active && ctx.game.mode !== 'plane') {
      const v = h.velocity;
      if (v.x * v.x + v.z * v.z > 0.16) this.trackYaw = Math.atan2(v.x, v.z);
    } else this.trackYaw = h.yaw;
    return this.trackYaw;
  }

  /** Start / change the tracking shot, or 'off'. Returns an error line or null. */
  track(angle: TrackAngle | 'off', o: TrackOptions = {}): string | null {
    const ctx = this.ctx;
    if (angle === 'off') {
      this.endTrack();
      if (this.mode === 'free') ctx.game.setInputMode?.('photo', 'free');
      this.view.sync();
      return null;
    }
    const over = Math.max(0, o.over ?? 0);
    const fresh = this.mode !== 'free';
    if (fresh) {
      const b = this.free.blendIn;
      if (over <= 0) this.free.blendIn = 0; // a cut, like freecam at
      this.setMode('free');
      this.free.blendIn = b;
      if ((this.mode as PhotoMode) !== 'free') return 'free cam needs the game running (state driving)';
    }
    const size = this.trackPoint(_v);
    if (size <= 0) return 'nothing to track (become foot first)';
    if (this.timeAuto) this.setTime(1);
    const T = PHOTO.track;
    const aimUp = size <= 3 ? 1.1 : size < 6 ? 0.4 : 0;
    const low = angle === 'low' || o.low === true;
    const dist = THREE.MathUtils.clamp(o.dist ?? Math.max(T.dist, T.sizeK * size), 1, 200);
    const up = THREE.MathUtils.clamp(o.up ?? (low ? T.lowUp : Math.max(T.up, 0.3 * size)), -50, 100);
    if (o.fov !== undefined || fresh) this.setFov(o.fov ?? T.fov);
    if (!this.free.tracking) this.trackYaw = ctx.control.handoff(this.h).yaw;
    const a = TRACK_ANGLE[angle];
    _off.set(Math.sin(a) * dist, up - aimUp, Math.cos(a) * dist);
    const heading = this.trackHeading();
    const far = this.free.shown.distanceTo(_v) > 80;
    this.free.startTrack(_v, heading, _off, THREE.MathUtils.clamp(o.smooth ?? T.smooth, 0, 3), T.turn, far ? 0 : over);
    this.trackAngle = angle;
    this.trackLow = low;
    this.trackGoal = dist;
    // the keys / sticks / commands drive him again (free cam holds what you control still)
    ctx.game.setInputMode?.('photo', null);
    this.updateFocus();
    this.view.sync();
    return null;
  }

  get tracksLow(): boolean {
    return this.trackLow;
  }

  /** L / the UI: off → side → behind → front → low → off (swings round him). */
  cycleTrack(): void {
    const order: (TrackAngle | 'off')[] = ['side', 'behind', 'front', 'low', 'off'];
    const i = this.trackAngle === 'left' ? 0 : this.trackAngle ? order.indexOf(this.trackAngle) : -1;
    this.trackUi(order[(i + 1) % order.length]);
  }

  trackUi(a: TrackAngle | 'off'): void {
    const err = this.track(a, { over: PHOTO.track.swing });
    this.view.caption(err ?? (a === 'off' ? '🎯 Tracking off' : `🎯 Tracking: ${a}`));
  }

  private endTrack(): void {
    if (!this.trackAngle) return;
    this.trackAngle = null;
    this.trackLow = false;
    this.free.stopTrack();
    const t = this.ctx.input.touch;
    t.moveX = t.moveY = t.steer = t.throttle = t.brake = 0;
  }

  /** The phone's stick / look pad drive him while the camera tracks (core's touch controls are folded away). */
  private touchDrive(): void {
    const t = this.ctx.input.touch;
    if (this.ctx.game.mode === 'car') {
      t.steer = this.touchX;
      t.throttle = Math.max(0, this.touchY);
      t.brake = Math.max(0, -this.touchY);
    } else {
      t.moveX = this.touchX;
      t.moveY = this.touchY;
    }
    t.lookX += this.touchLookX;
    t.lookY += this.touchLookY;
    this.touchLookX = this.touchLookY = 0;
  }

  /** The body is hidden in first person: any photo camera films him in third person. */
  private syncWalkerView(): void {
    const w = this.ctx.walker;
    if (this.mode !== 'off' || this.sweepCam.live) {
      if (w.active && w.firstPerson) {
        w.toggleView();
        this.wasFirst = true;
      }
    } else if (this.wasFirst) {
      this.wasFirst = false;
      if (!w.firstPerson) w.toggleView();
    }
  }

  toggle(): void {
    this.setMode(this.mode === 'off' ? 'free' : 'off');
  }

  setSpeed(v: number): void {
    this.speed = THREE.MathUtils.clamp(v, PHOTO.speed[0], PHOTO.speed[1]);
    this.view.sync();
  }

  toggleDrone(): void {
    this.setMode(this.mode === 'drone' ? 'off' : 'drone');
  }

  // ─────────────────────────────── time ───────────────────────────────
  setTime(s: number): void {
    const v = THREE.MathUtils.clamp(Number.isFinite(s) ? s : 1, 0, 1);
    if (this.time === 0 && v > 0 && this.focusOn && this.focusFar()) this.startSettle();
    if (v > 0) this.timeBefore = v;
    this.time = v;
    this.timeAuto = false;
    if (this.mode === 'off' && v < 1) this.timeArmed = true;
    this.applyTime();
    this.view.sync();
  }

  private applyTime(): void {
    this.ctx.game.holdTimeScale('photo', this.time >= 1 ? null : this.time);
  }

  toggleTime(): void {
    this.setTime(this.time === 0 ? Math.min(1, this.timeBefore || 0.1) : 0);
  }

  stepTime(dir: number): void {
    const steps = PHOTO.times;
    let i = 0;
    let best = Infinity;
    for (let k = 0; k < steps.length; k++) {
      const d = Math.abs(steps[k] - this.time);
      if (d < best) {
        best = d;
        i = k;
      }
    }
    this.setTime(steps[THREE.MathUtils.clamp(i + dir, 0, steps.length - 1)]);
  }

  // ─────────────────────────────── look ───────────────────────────────
  setFilter(id: string): boolean {
    const f = filterById(id) ?? FILTERS.find((x) => x.label.toLowerCase().replace(/[^a-z]/g, '') === id.toLowerCase().replace(/[^a-z]/g, ''));
    if (!f) return false;
    this.grade.params.filter = f.id;
    if (f.id !== 'none') this.grade.enabled = true;
    this.view.sync();
    return true;
  }

  setMask(m: MaskId): void {
    this.mask = m;
    this.view.sync();
  }

  /** The mask's rectangle inside a w × h image (pixels, y from the top). */
  maskRect(w: number, h: number): { x: number; y: number; w: number; h: number } {
    const r = MASK_RATIO[this.mask];
    if (!r) return { x: 0, y: 0, w, h };
    if (r > w / h) {
      const mh = Math.round(w / r);
      return { x: 0, y: Math.round((h - mh) / 2), w, h: mh };
    }
    const mw = Math.round(h * r);
    return { x: Math.round((w - mw) / 2), y: 0, w: mw, h };
  }

  setFov(f: number): void {
    this.free.setFov(THREE.MathUtils.clamp(f, PHOTO.fov[0], PHOTO.fov[1]));
    this.view.sync();
  }

  setRollDeg(d: number): void {
    this.free.roll = THREE.MathUtils.degToRad(THREE.MathUtils.clamp(d, -PHOTO.rollMax, PHOTO.rollMax));
    this.view.sync();
  }

  setFocus(m: number): void {
    this.grade.params.focus = THREE.MathUtils.clamp(m, 0.5, 5000);
    this.view.sync();
  }

  /** "Depth of field" / "Tilt-shift" / "Off" for this device + quality. */
  blurLabel(): string {
    const lv = this.ctx.quality.level;
    if (lv === 'low') return 'Off on Low quality';
    if (lv === 'high' && !isMobileDevice()) return 'Depth of field';
    return 'Tilt-shift (DOF on High)';
  }

  /** Focus on what's under the crosshair (pull focus). */
  autoFocus(): number | null {
    const d = this.crosshair(_v);
    if (d === null) return null;
    this.grade.params.dof = true;
    this.setFocus(d);
    return d;
  }

  // ─────────────────────────────── the camera's crosshair ───────────────────────────────
  /** First solid / ground hit along the view (LOCAL point into out), distance or null. */
  crosshair(out: THREE.Vector3): number | null {
    const cam = this.ctx.engine.camera;
    cam.getWorldPosition(_w);
    cam.getWorldDirection(_f);
    let best = castSolid(this.ctx, _w, _f, 3000);
    // ground march (terrain is not always a collider that far out)
    let prev = 0;
    for (let d = 2; d <= 3000; d *= 1.12) {
      const x = _w.x + _f.x * d;
      const z = _w.z + _f.z * d;
      const y = _w.y + _f.y * d;
      if (best !== null && d > best) break;
      if (y < this.free.floor(x, z)) {
        // refine between prev and d
        let a = prev;
        let b = d;
        for (let i = 0; i < 8; i++) {
          const m = (a + b) / 2;
          if (_w.y + _f.y * m < this.free.floor(_w.x + _f.x * m, _w.z + _f.z * m)) b = m;
          else a = m;
        }
        best = best === null ? b : Math.min(best, b);
        break;
      }
      prev = d;
    }
    if (best === null) return null;
    out.copy(_w).addScaledVector(_f, best);
    return best;
  }

  /** Detonate from the camera: G04's last spawnable at the crosshair. */
  placeAtCrosshair(): string {
    const sp = this.ctx.features.spawn;
    if (!sp) return 'error: spawning is not available';
    if (!sp.last) {
      this.view.caption('Spawn something first (Tab → Spawn), then click to place it here');
      return 'error: nothing spawned yet (spawn something first)';
    }
    if (this.crosshair(_v) === null) return 'error: nothing under the crosshair';
    const r = sp.again(_v, true);
    this.view.caption(r.startsWith('error') ? r : `💥 ${r}`);
    return r;
  }

  // ─────────────────────────────── bullet-time sweep ───────────────────────────────
  sweep(): string {
    const ctx = this.ctx;
    if (ctx.game.state !== 'driving') return 'error: not playing';
    if (this.sweepCam.live) return 'sweep: already sweeping';
    const cam = ctx.engine.camera;
    const now = performance.now();
    let best: Blast | null = null;
    let bd = Infinity;
    for (const b of this.blasts) {
      if (now - b.t > PHOTO.sweep.maxAge * 1000) continue;
      const d = b.pos.distanceToSquared(cam.position);
      if (d < bd) {
        bd = d;
        best = b;
      }
    }
    let r = 0;
    let what = '';
    if (best) {
      _v.copy(best.pos);
      r = Math.max(PHOTO.sweep.minR, PHOTO.sweep.k * best.r);
      what = 'the explosion';
    } else if (this.mode === 'free' && this.crosshair(_v) !== null && _v.distanceTo(cam.position) < 400) {
      r = Math.max(PHOTO.sweep.minR, _v.distanceTo(cam.position) * 0.8);
      what = 'the crosshair';
    } else {
      const p = playerPose(ctx);
      _v.copy(p.position);
      r = PHOTO.sweep.minR;
      what = 'you';
    }
    this.sweepPrev = this.mode;
    this.sweepDone = false;
    this.sweepRampT = -1;
    ctx.game.holdTimeScale('photo.sweep', 0);
    this.sweepCam.start(_v, r, PHOTO.sweep.seconds);
    sweepSound(ctx, PHOTO.sweep.seconds);
    this.view.caption('⏱ BULLET TIME');
    return `sweep: 360° around ${what} (r ${Math.round(r)} m) in ${PHOTO.sweep.seconds} s`;
  }

  private endSweepTime(): void {
    this.ctx.game.holdTimeScale('photo.sweep', null);
    this.sweepRampT = -1;
  }

  private finishSweep(): void {
    this.sweepDone = false;
    const ctx = this.ctx;
    // resume at 10 %, then ease back (free cam: the photo time stays at 10 %)
    if (this.mode === 'free') {
      this.endSweepTime();
      this.setTime(PHOTO.sweep.after);
      this.free.resume(0.6);
    } else {
      ctx.game.holdTimeScale('photo.sweep', PHOTO.sweep.after);
      this.sweepRampT = 0;
      if (this.mode === 'drone') this.drone.start();
    }
  }

  // ─────────────────────────────── screenshot ───────────────────────────────
  async shot(o?: { ss?: boolean; save?: boolean }): Promise<string> {
    if (this.shooting) return 'shot: busy';
    const ctx = this.ctx;
    const engine = ctx.engine;
    const r = engine.renderer;
    const mobile = isMobileDevice();
    let ss = (o?.ss ?? this.opts.supersample) && !mobile;
    const { width, height } = engine.size;
    const pr = r.getPixelRatio();
    const maxTex = r.capabilities.maxTextureSize || 4096;
    if (ss && (width * pr * 2 > Math.min(8192, maxTex) || height * pr * 2 > Math.min(8192, maxTex))) ss = false;
    this.shooting = true;
    let canvas: HTMLCanvasElement | null = null;
    let w = 0;
    let h = 0;
    try {
      if (ss) {
        r.setPixelRatio(pr * 2);
        r.setSize(width, height, false);
        engine.post?.setSize(width, height, pr * 2);
      }
      engine.render(0);
      r.setRenderTarget(null);
      const gl = r.getContext();
      const W = gl.drawingBufferWidth;
      const H = gl.drawingBufferHeight;
      const px = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
      const m = this.maskRect(W, H);
      w = m.w;
      h = m.h;
      canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const c2 = canvas.getContext('2d');
      if (!c2) throw new Error('no 2d context');
      const img = c2.createImageData(w, h);
      const row = W * 4;
      for (let y = 0; y < h; y++) {
        const src = (H - 1 - (m.y + y)) * row + m.x * 4;
        img.data.set(px.subarray(src, src + w * 4), y * w * 4);
      }
      c2.putImageData(img, 0, 0);
    } catch (err) {
      reportError('[photomode] screenshot failed', err);
      this.shooting = false;
      return `error: screenshot failed (${(err as Error)?.message ?? err})`;
    } finally {
      if (ss) {
        r.setPixelRatio(pr);
        r.setSize(width, height, false);
        engine.post?.setSize(width, height, pr);
      }
    }
    shutterSound(ctx);
    this.view.flash();
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const name = `gca-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.png`;
    ctx.events.emit('photo.shot', { name, width: w, height: h, bytes: 0 });
    const blob = await new Promise<Blob | null>((res) => canvas!.toBlob(res, 'image/png'));
    this.shooting = false;
    if (!blob) return 'error: the PNG could not be encoded';
    this.lastShot = { name, width: w, height: h, bytes: blob.size, t: Date.now() };
    ctx.events.emit('photo.shot', { name, width: w, height: h, bytes: blob.size });
    if (o?.save !== false) await this.save(blob, name);
    const kb = Math.round(blob.size / 1024);
    this.view.caption(`📸 ${name} · ${w}×${h} · ${kb} KB`);
    return `shot: ${name} ${w}×${h}, ${kb} KB${ss ? ' (2× supersampled)' : ''}`;
  }

  private async save(blob: Blob, name: string): Promise<void> {
    try {
      const nav = navigator as Navigator & { canShare?: (d: unknown) => boolean };
      if (isMobileDevice() && typeof nav.share === 'function' && nav.canShare) {
        const file = new File([blob], name, { type: 'image/png' });
        if (nav.canShare({ files: [file] })) {
          await nav.share({ files: [file], title: 'Grand Crash Auto' }).catch(() => undefined);
          return;
        }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (err) {
      reportError('[photomode] saving the screenshot failed', err);
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** What the drone films (LOCAL centre into out), its size, or -1. */
  private subject(out: THREE.Vector3): number {
    const ctx = this.ctx;
    const st = ctx.game.state;
    if (st !== 'driving' && st !== 'paused') return -1;
    const m = ctx.game.mode;
    if (m === 'plane') {
      const t = ctx.planes.cameraTarget;
      if (t?.object) {
        t.object.getWorldPosition(out);
        return Math.max(6, t.size * 0.5);
      }
    }
    if (m === 'car' && ctx.vehicle.active) {
      out.copy(ctx.vehicle.state.position);
      return 4.5;
    }
    const wf = ctx.walker.focus;
    if (wf) {
      out.copy(wf);
      return 2;
    }
    const f = ctx.control.active.focus;
    if (f) {
      out.copy(f);
      return 3;
    }
    return -1;
  }

  private startSettle(): void {
    this.settleT = 0;
    this.ctx.game.holdTimeScale('photo.settle', 0);
  }

  private focusFar(): boolean {
    this.ctx.control.handoff(this.h);
    return this.focusVec.distanceToSquared(this.h.position) > (PHOTO.runLeash + 30) ** 2;
  }

  /** Streaming focus = the camera, on a leash from the player (see config). */
  private updateFocus(): void {
    const ctx = this.ctx;
    ctx.control.handoff(this.h);
    const p = this.h.position;
    const cam = this.free.live ? this.free.shown : ctx.engine.camera.position;
    _v.subVectors(cam, p);
    const leash = this.opts.leashOff ? Infinity : this.time === 0 ? PHOTO.leash : PHOTO.runLeash;
    const d = _v.length();
    if (d > leash) _v.multiplyScalar(leash / d);
    this.focusVec.copy(p).add(_v);
  }

  update(): void {
    const ctx = this.ctx;
    const dt = Math.min(0.1, ctx.engine.realDt);
    if (this.sweepDone) this.finishSweep();
    this.syncCine();
    this.syncWalkerView();
    if (this.sweepRampT >= 0) {
      this.sweepRampT += dt;
      const k = this.sweepRampT / Math.max(0.1, PHOTO.sweep.afterS);
      if (k >= 1) this.endSweepTime();
      else ctx.game.holdTimeScale('photo.sweep', PHOTO.sweep.after + (1 - PHOTO.sweep.after) * k * k);
    }
    // settle: the player's ground streams back before time runs again
    if (this.settleT >= 0) {
      this.settleT += dt;
      ctx.control.handoff(this.h);
      const p = this.h.position;
      let ready = !this.focusOn || this.focusVec.distanceToSquared(p) < (PHOTO.runLeash + 30) ** 2;
      if (ready && ctx.terrain.isReady) {
        try {
          ready = ctx.terrain.isReady(p.x, p.z, 120);
        } catch {
          ready = true;
        }
      }
      if ((ready && this.settleT > 0.15) || this.settleT > 2.5) {
        this.settleT = -1;
        ctx.game.holdTimeScale('photo.settle', null);
      }
    }
    if (this.mode !== 'free') return;
    if (!this.free.live) {
      this.updateFocus();
      return;
    }
    const t = this.tuning;
    t.speedMin = PHOTO.speed[0];
    t.speedMax = PHOTO.speed[1];
    t.smooth = PHOTO.smooth;
    t.clear = PHOTO.clear;
    t.underground = this.opts.underground;
    const s = ctx.input.state;
    const menu = !ctx.input.enabled;
    const pad = firstPad();
    // `freecam at` / look / move placed a tracking camera somewhere: a fixed shot again
    if (this.trackAngle && !this.free.tracking) this.track('off');
    if (this.free.tracking) {
      const rise = menu ? 0 : (this.keys.has('PageUp') ? 1 : 0) - (this.keys.has('PageDown') ? 1 : 0) + this.touchRise;
      const heading = this.trackHeading();
      this.free.follow(dt, this.trackPoint(_v) > 0 ? _v : null, heading, rise * 2);
      if (!menu) {
        this.touchDrive();
        this.padEdges(pad, false);
      }
      this.updateFocus();
      this.grade.params.fov = this.free.fov;
      ctx.cameraRig.lateUpdate?.();
      return;
    }
    const pb = (i: number) => (pad?.buttons[i]?.value ?? 0) > 0.5;
    const pv = (i: number) => pad?.buttons[i]?.value ?? 0;
    const k = this.keys;
    let mx = 0;
    let my = 0;
    let up = 0;
    let mul = 1;
    if (!menu) {
      // a scene's `hold moveY …` walks him, not the camera (`freecam move` does that)
      const ov = ctx.input.agentOverride;
      mx = THREE.MathUtils.clamp((ov?.moveX === undefined ? s.moveX : 0) + this.touchX, -1, 1);
      my = THREE.MathUtils.clamp((ov?.moveY === undefined ? s.moveY : 0) + this.touchY, -1, 1);
      up = (k.has('KeyE') || k.has('PageUp') ? 1 : 0) - (k.has('KeyQ') || k.has('PageDown') ? 1 : 0) + pv(7) - pv(6) + this.touchRise;
      up = THREE.MathUtils.clamp(up, -1, 1);
      if (k.has('ShiftLeft') || k.has('ShiftRight') || pb(0)) mul *= PHOTO.boostMul;
      if (k.has('ControlLeft') || k.has('ControlRight')) mul *= PHOTO.slowMul;
      // look: mouse (pointer locked; Alt steals X for the roll) + right stick + touch drag
      const alt = k.has('AltLeft') || k.has('AltRight');
      this.free.look((alt ? 0 : s.lookX) + this.touchLookX, s.lookY + this.touchLookY, PHOTO.lookSens);
      // lens: Z / V held, pad LB + D-pad ↑ / ↓; focus: pad LB + D-pad ← / →
      const lb = pb(4);
      const zoom = (k.has('KeyZ') ? 1 : 0) - (k.has('KeyV') ? 1 : 0) + (lb ? (pb(12) ? 1 : 0) - (pb(13) ? 1 : 0) : 0);
      if (zoom !== 0) this.setFov(this.free.fov * Math.exp(-zoom * dt * 1.1));
      if (lb && (pb(14) || pb(15))) {
        this.grade.params.dof = true;
        this.setFocus(this.grade.params.focus * Math.exp((pb(15) ? 1 : -1) * dt * 1.2));
      }
      this.padEdges(pad, lb);
    }
    this.touchLookX = this.touchLookY = 0;
    this.free.speed = this.speed;
    this.free.fly(dt, mx, my, up, mul);
    this.updateFocus();
    this.grade.params.fov = this.free.fov;
    // keep the rig's composed frame in step even when the director feature is off
    ctx.cameraRig.lateUpdate?.();
  }

  /** Pad buttons with an edge (standard mapping): RB shot (LB+RB place), D-pad ← time, → drone, R3 exit. */
  private padEdges(pad: Gamepad | null, lb: boolean): void {
    const prev = this.padPrev;
    if (!pad) {
      prev.fill(0);
      return;
    }
    const edge = (i: number) => {
      const down = (pad.buttons[i]?.value ?? 0) > 0.5;
      const was = prev[i] === 1;
      prev[i] = down ? 1 : 0;
      return down && !was;
    };
    const rb = edge(5);
    const dl = edge(14);
    const dr = edge(15);
    const r3 = edge(11);
    edge(4);
    if (this.free.tracking) {
      // the pad drives him; R3 = the camera stops following
      if (r3) this.trackUi('off');
      return;
    }
    if (rb) {
      if (lb) this.placeAtCrosshair();
      else void this.shot();
    }
    if (!lb && dl) this.toggleTime();
    if (!lb && dr) this.setMode('drone');
    if (r3) this.setMode('off');
  }

  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    if (ctx.input.pressed('photo.toggle')) {
      if (this.mode === 'off') this.setMode('free');
      else this.setMode('off');
    }
    // the HUD folds away in free cam (menus on top keep theirs)
    const hide = this.mode === 'free' && ctx.game.state === 'driving' && ctx.input.enabled;
    if (hide !== this.hudHidden) {
      this.hudHidden = hide;
      this.view.uiRoot()?.classList.toggle('g15-photo', hide);
    }
    this.view.update(realDt);
  }

  // ─────────────────────────────── raw input (capture phase) ───────────────────────────────
  private liveFree(): boolean {
    return this.mode === 'free' && this.ctx.game.state === 'driving' && this.ctx.input.enabled;
  }

  private key(e: KeyboardEvent, down: boolean): void {
    if (down) this.keys.add(e.code);
    else this.keys.delete(e.code);
    if (!down) {
      if (this.mode === 'free' && (e.code === 'AltLeft' || e.code === 'AltRight')) e.preventDefault();
      return;
    }
    if (this.mode === 'off' || isEditable(e.target)) return;
    if (e.code === 'Escape' && this.view.panelOpen) {
      this.view.panel(false);
      this.swallow(e);
      return;
    }
    if (!this.liveFree()) return;
    const c = e.code;
    // tracking: the keys are his; the camera keeps only these
    if (this.free.tracking && !TRACK_KEYS.has(c)) return;
    switch (c) {
      case 'Space':
        if (!e.repeat) this.toggleTime();
        break;
      case 'Minus':
      case 'NumpadSubtract':
        if (!e.repeat) this.stepTime(-1);
        break;
      case 'Equal':
      case 'NumpadAdd':
        if (!e.repeat) this.stepTime(1);
        break;
      case 'KeyH':
        if (!e.repeat) this.view.panel(!this.view.panelOpen);
        break;
      case 'Enter':
      case 'NumpadEnter':
        if (!e.repeat) void this.shot();
        break;
      case 'KeyB':
        if (!e.repeat) this.sweep();
        break;
      case 'KeyL':
        if (!e.repeat) this.cycleTrack();
        break;
      case 'KeyT':
        if (!e.repeat) this.setMode('drone');
        break;
      case 'KeyF':
        if (!e.repeat) {
          const d = this.autoFocus();
          this.view.caption(d === null ? 'Nothing to focus on' : `🎯 Focus ${fmtDist(d)}`);
        }
        break;
      case 'KeyZ':
      case 'KeyV':
      case 'KeyQ':
      case 'KeyE':
      case 'PageUp':
      case 'PageDown':
      case 'AltLeft':
      case 'AltRight':
        break; // held: read in update()
      default:
        return;
    }
    this.swallow(e);
  }

  private swallow(e: Event): void {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  private wheel(e: WheelEvent): void {
    if (!this.liveFree()) return;
    if (this.view.inPanel(e.target)) return;
    const dir = e.deltaY < 0 ? 1 : e.deltaY > 0 ? -1 : 0;
    if (dir !== 0) {
      if (this.free.tracking) this.free.dolly(dir > 0 ? 1 / 1.12 : 1.12);
      else if (this.mouseR) {
        this.grade.params.dof = true;
        this.setFocus(this.grade.params.focus * Math.pow(1.2, dir));
        this.view.caption(`🎯 Focus ${fmtDist(this.grade.params.focus)}`);
      } else {
        this.speed = THREE.MathUtils.clamp(this.speed * Math.pow(PHOTO.speedStep, dir), PHOTO.speed[0], PHOTO.speed[1]);
        this.view.caption(`Speed ${Math.round(this.speed)} m/s`);
      }
    }
    this.swallow(e);
  }

  private pointerDown(e: PointerEvent): void {
    if (!this.liveFree() || this.free.tracking || e.pointerType === 'touch') return;
    const canvas = this.ctx.engine.renderer.domElement;
    if (e.target !== canvas) return;
    if (e.button === 2) {
      this.mouseR = true;
      this.swallow(e);
      return;
    }
    if (e.button !== 0) return;
    if (!this.locked) {
      try {
        const p = canvas.requestPointerLock?.() as unknown as Promise<void> | undefined;
        p?.catch?.(() => undefined);
      } catch {
        /* not allowed here */
      }
    } else this.placeAtCrosshair();
    this.swallow(e);
  }

  // ─────────────────────────────── state ───────────────────────────────
  json(): Record<string, unknown> {
    const o = this.ctx.origin.offset;
    const p = this.mode === 'free' ? this.free.shown : this.ctx.engine.camera.position;
    return {
      on: this.mode !== 'off',
      mode: this.mode,
      fov: Math.round((this.mode === 'free' ? this.free.fov : this.ctx.engine.camera.fov) * 10) / 10,
      time: this.time,
      filter: this.grade.params.filter,
      pos: [Math.round(p.x + o.x), Math.round(p.y * 10) / 10, Math.round(p.z + o.z)],
      roll: Math.round(THREE.MathUtils.radToDeg(this.free.roll)),
      speed: Math.round(this.speed),
      mask: this.mask,
      dof: this.grade.params.dof ? { focus: Math.round(this.grade.params.focus * 10) / 10, f: this.grade.params.aperture, blur: ['off', 'tilt', 'depth'][this.grade.blurMode] } : null,
      ev: this.grade.params.ev,
      sweeping: this.sweepCam.live,
      track: this.trackAngle
        ? { angle: this.trackAngle, low: this.trackLow, dist: Math.round(this.free.trackDist * 10) / 10, aim: this.free.aim }
        : null,
      lastShot: this.lastShot,
    };
  }

  /** U03: letterbox + clean frame while the sweep films or the drone circles (free cam has its own masks). */
  private syncCine(): void {
    const want =
      (PHOTO.cineSweep && this.sweepCam.live) ||
      (PHOTO.cineDrone && this.mode === 'drone' && this.ctx.settings.values.hudDensity !== 'full');
    if (want === this.cine) return;
    this.cine = want;
    this.ctx.ui.setCinematic('G15', want);
  }

  dispose(): void {
    if (this.mode !== 'off') this.setMode('off');
    if (this.cine) this.ctx.ui.setCinematic('G15', false);
    this.cine = false;
    this.endSweepTime();
    this.ctx.game.holdTimeScale('photo.settle', null);
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    window.removeEventListener('keydown', this.onKeyDown, true);
    window.removeEventListener('keyup', this.onKeyUp, true);
    window.removeEventListener('wheel', this.onWheel, true);
    window.removeEventListener('pointerdown', this.onPointerDown, true);
    window.removeEventListener('pointerup', this.onPointerUp, true);
    window.removeEventListener('blur', this.onBlur);
    document.removeEventListener('mousemove', this.onMouseMove);
    document.removeEventListener('pointerlockchange', this.onLockChange);
    document.getElementById('ui-root')?.classList.remove('g15-photo');
    this.grade.dispose();
    this.view.dispose();
  }
}
