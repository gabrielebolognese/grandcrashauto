import * as THREE from 'three';
import { CONFIG } from '../../config';
import { clamp, DEG, len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import { CamPose, camGround, smoothDampAngle, type SpringState } from '../../camera/camMath';
import { CarFrame } from '../../camera/CarFrame';
import { ChaseCam } from '../../camera/ChaseCam';
import { FreeCam, type FreeCamTuning } from '../../camera/FreeCam';
import { HoodCam } from '../../camera/HoodCam';
import { UP_FRAME, upToReal } from '../../camera/UpFrame';
import { cmdFreecam } from '../photomode/commands';
import { PHOTO } from '../photomode/config';
import type { Photo, TrackOptions } from '../photomode/Photo';
import { TRACK_ANGLE, type TrackAngle } from '../photomode/types';
import { SkyFrame } from '../skyframe/Frame';

/**
 * FR-0028 · one EXTRA film camera: a pose of its own (LOCAL), solved once per tick by a solver of its own, so nothing
 * the game camera does (director, crash shots, shake, slow-motion lens, free cam) ever moves it. Three kinds, each
 * with the scene language of the game camera:
 *   free  = `freecam at … look … fov …` / `freecam move … over S` / `freecam track me …` (a FreeCam of its own, parsed
 *           by photo mode's own `cmdFreecam` through a small stand-in for the Photo object)
 *   view  = `cam hood | chase | orbit | cockpit | wing` (HoodCam / ChaseCam of its own, mounted plane views)
 *   frame = `camera frame jets me …` (a SkyFrame of its own, parsed by the skyframe command)
 */
export type CamKind = 'free' | 'view' | 'frame';
export type ViewName = 'chase' | 'hood' | 'orbit' | 'cockpit' | 'wing';

const VIEW_WORDS: Record<string, ViewName> = {
  chase: 'chase', behind: 'chase', follow: 'chase', hood: 'hood', bonnet: 'hood', orbit: 'orbit', cockpit: 'cockpit', pit: 'cockpit', wing: 'wing',
};
export const isViewWord = (w: string | undefined): boolean => !!w && w in VIEW_WORDS;

const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _off = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _s = new THREE.Vector3();
const AXIS_Y = new THREE.Vector3(0, 1, 0);
const UP = new THREE.Vector3(0, 1, 0);

const TUNE: FreeCamTuning = { speedMin: 2, speedMax: 400, smooth: 0.12, clear: 0.3, underground: false };
const tune = (): FreeCamTuning => {
  TUNE.speedMin = PHOTO.speed[0];
  TUNE.speedMax = PHOTO.speed[1];
  TUNE.smooth = PHOTO.smooth;
  TUNE.clear = PHOTO.clear;
  return TUNE;
};

/** What the player controls: its aim point (LOCAL, chest height on foot) into out; its size (m), or -1. */
function aimPoint(ctx: GameContext, out: THREE.Vector3): number {
  const st = ctx.game.state;
  if (st !== 'driving' && st !== 'paused') return -1;
  const w = ctx.walker;
  if (w?.active && w.focus) {
    out.copy(w.focus);
    out.y += 1.1;
    return 2;
  }
  const m = ctx.game.mode;
  if (m === 'plane') {
    const t = ctx.planes?.cameraTarget;
    if (t?.object) {
      t.object.getWorldPosition(out);
      return Math.max(6, t.size * 0.5);
    }
  }
  if (m === 'car' && ctx.vehicle?.active) {
    out.copy(ctx.vehicle.state.position);
    out.y += 0.4;
    return 4.5;
  }
  const f = ctx.control?.active?.focus;
  if (f) {
    out.copy(f);
    out.y += 1.1;
    return 3;
  }
  return -1;
}

/** Stands in for photo mode's `Photo` in `cmdFreecam`: the same words, on a FreeCam that is not on the rig. */
class FreeRig {
  readonly free: FreeCam;
  readonly mode = 'free';
  readonly time = 1;
  trackAngle: TrackAngle | null = null;
  trackGoal = 0;
  /** `freecam off` was sent to this camera. */
  ended = false;
  private trackLow = false;
  private trackYaw = 0;
  private readonly h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

  constructor(readonly ctx: GameContext) {
    this.free = new FreeCam(ctx, tune);
    this.free.live = true; // never start(): that would put it on the rig
  }

  /** Start where a pose is (the camera it replaces, or the game camera). */
  takeFrom(pos: THREE.Vector3, quat: THREE.Quaternion, fov: number): void {
    const fr = this.free;
    fr.pos.copy(pos);
    _f.set(0, 0, -1).applyQuaternion(quat);
    fr.yaw = Math.atan2(_f.x, _f.z);
    fr.pitch = Math.asin(clamp(_f.y, -1, 1));
    fr.roll = 0;
    fr.setFov(fov);
    fr.snapShown();
  }

  setMode(m: string): void {
    if (m === 'off') this.ended = true;
  }
  get tracksLow(): boolean {
    return this.trackLow;
  }
  setSpeed(v: number): void {
    this.free.speed = clamp(v, PHOTO.speed[0], PHOTO.speed[1]);
  }
  setFov(f: number): void {
    this.free.setFov(clamp(f, PHOTO.fov[0], PHOTO.fov[1]));
  }
  setRollDeg(d: number): void {
    this.free.roll = clamp(d, -PHOTO.rollMax, PHOTO.rollMax) * DEG;
  }

  private heading(): number {
    const ctx = this.ctx;
    const h = ctx.control.handoff(this.h);
    if (ctx.walker?.active && ctx.game.mode !== 'plane') {
      const v = h.velocity;
      if (v.x * v.x + v.z * v.z > 0.16) this.trackYaw = Math.atan2(v.x, v.z);
    } else this.trackYaw = h.yaw;
    return this.trackYaw;
  }

  /** Photo.track without the photo mode around it (time, input mode, HUD). */
  track(angle: TrackAngle | 'off', o: TrackOptions = {}): string | null {
    if (angle === 'off') {
      this.endTrack();
      return null;
    }
    const size = aimPoint(this.ctx, _v);
    if (size <= 0) return 'nothing to track (the game is not running)';
    const T = PHOTO.track;
    const aimUp = size <= 3 ? 1.1 : size < 6 ? 0.4 : 0;
    const low = angle === 'low' || o.low === true;
    const dist = clamp(o.dist ?? Math.max(T.dist, T.sizeK * size), 1, 200);
    const up = clamp(o.up ?? (low ? T.lowUp : Math.max(T.up, 0.3 * size)), -50, 100);
    if (o.fov !== undefined || !this.free.tracking) this.setFov(o.fov ?? T.fov);
    if (!this.free.tracking) this.trackYaw = this.ctx.control.handoff(this.h).yaw;
    const a = TRACK_ANGLE[angle];
    _off.set(Math.sin(a) * dist, up - aimUp, Math.cos(a) * dist);
    const far = this.free.shown.distanceTo(_v) > 80;
    this.free.startTrack(_v, this.heading(), _off, clamp(o.smooth ?? T.smooth, 0, 3), T.turn, far ? 0 : Math.max(0, o.over ?? 0));
    this.trackAngle = angle;
    this.trackLow = low;
    this.trackGoal = dist;
    return null;
  }

  private endTrack(): void {
    this.trackAngle = null;
    this.trackLow = false;
    this.free.stopTrack();
  }

  step(dt: number): void {
    const fr = this.free;
    // `freecam at` / look / move placed a tracking camera somewhere: a fixed shot again
    if (this.trackAngle && !fr.tracking) this.endTrack();
    if (fr.tracking) fr.follow(dt, aimPoint(this.ctx, _v) > 0 ? _v : null, this.heading(), 0);
    else fr.fly(dt, 0, 0, 0, 1);
  }
}

/** `cam hood | chase | orbit | cockpit | wing` on whatever the player controls this tick. */
class ViewRig {
  view: ViewName = 'chase';
  /** Lens / distance / height / orbit speed the scene gave (NaN = the view's own). */
  fov = NaN;
  dist = NaN;
  up = NaN;
  spin = 8;
  /** What it showed last tick ('' = nothing to show yet). */
  shows = '';
  near = 0.1;
  /** The lens is the view's design lens (16:9): the owner corrects it for the frame's shape. */
  designFov = true;
  private readonly hood = new HoodCam();
  private readonly chase = new ChaseCam();
  private carOn = false;
  private yaw = 0;
  private readonly yawS: SpringState = { v: 0 };
  private pitch = 0;
  private orbitA = 0.6;
  private first = true;
  private readonly h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };

  /** Cut: no easing from the old subject. */
  reset(): void {
    this.first = true;
    this.carOn = false;
    this.hood.snap();
  }

  shift(dx: number, dz: number): void {
    this.hood.shift(dx, dz);
    this.chase.shift(dx, dz);
  }

  /** Solve this tick into `out`. False = nothing to film yet (the pose stays). */
  step(ctx: GameContext, dt: number, car: CarFrame, carOk: boolean, out: CamPose): boolean {
    const mode = ctx.game.mode;
    const c = CONFIG.camera;
    this.designFov = true;
    if (mode === 'car' && carOk && !ctx.walker?.active) {
      if (!this.carOn || car.fresh) {
        this.chase.snap(car);
        this.hood.snap();
        this.carOn = true;
      }
      this.first = true;
      const v = this.view === 'cockpit' ? 'hood' : this.view === 'wing' ? 'chase' : this.view;
      if (v === 'orbit') {
        this.around(ctx, dt, car.pivot, 4.5, out);
        this.shows = 'orbit (car)';
        return true;
      }
      if (v === 'hood' && !car.exploded) {
        this.hood.update(car, dt, false);
        out.copy(this.hood.pose);
        this.near = c.nearHood;
        this.shows = 'hood';
      } else {
        this.chase.update(ctx, car, dt, 0);
        out.copy(this.chase.pose);
        this.near = c.near;
        this.shows = v === 'hood' ? 'chase (the car is a wreck)' : 'chase (car)';
      }
      if (UP_FRAME.on) {
        // pocket planets: the car views are composed upright in the planet's virtual frame
        upToReal(out.pos);
        out.quat.premultiply(UP_FRAME.q);
      }
      if (Number.isFinite(this.fov)) {
        out.fov = this.fov;
        this.designFov = false;
      }
      return true;
    }
    this.carOn = false;
    const t = mode === 'plane' ? ctx.planes?.cameraTarget ?? null : null;
    if (t?.object) {
      const obj = t.object;
      obj.updateWorldMatrix(true, false);
      obj.matrixWorld.decompose(_p, _q, _s);
      const own = t.kind !== 'wreck';
      if (this.view === 'cockpit' && own && t.cockpitEye) {
        out.pos.copy(t.cockpitEye).applyMatrix4(obj.matrixWorld);
        out.quat.copy(_q).multiply(_q2.setFromAxisAngle(AXIS_Y, Math.PI)); // the camera looks down -Z, the nose is +Z
        out.fov = Number.isFinite(this.fov) ? this.fov : c.planeCockpitFov;
        this.near = 0.08;
        this.shows = 'cockpit';
        this.first = true;
        return true;
      }
      if (this.view === 'wing' && own && t.wingCam) {
        out.pos.copy(t.wingCam.position).applyMatrix4(obj.matrixWorld);
        _v.copy(t.wingCam.target).applyMatrix4(obj.matrixWorld);
        out.lookAt(_v, 0, _f.set(0, 1, 0).applyQuaternion(_q));
        out.fov = Number.isFinite(this.fov) ? this.fov : c.planeWingFov;
        this.near = 0.08;
        this.shows = 'wing';
        this.first = true;
        return true;
      }
      const size = Math.max(6, t.size);
      if (this.view === 'orbit') {
        this.around(ctx, dt, _p, size, out);
        this.shows = 'orbit (plane)';
        return true;
      }
      _f.set(0, 0, 1).applyQuaternion(_q);
      this.behind(ctx, dt, _p, _f, size, size * 1.15 + 8, size * 0.22 + 2, c.planeFov, out);
      this.shows = this.view === 'chase' ? 'chase (plane)' : `chase (no ${this.view} view on this aircraft)`;
      return true;
    }
    // on foot, a hero, a ship, anything else that is controlled
    const size = aimPoint(ctx, _p);
    if (size <= 0) return false;
    if (this.view === 'orbit') {
      this.around(ctx, dt, _p, size, out);
      this.shows = 'orbit';
      return true;
    }
    const h = ctx.control.handoff(this.h);
    _f.set(Math.sin(h.yaw), 0, Math.cos(h.yaw));
    this.behind(ctx, dt, _p, _f, size, size * 1.6 + 2.5, size * 0.35 + 0.6, c.fov, out);
    this.shows = this.view === 'chase' ? 'chase' : `chase (no ${this.view} view here)`;
    return true;
  }

  /** Rigid position behind the subject (no lag at any speed), eased heading and climb angle. */
  private behind(ctx: GameContext, dt: number, p: THREE.Vector3, fwd: THREE.Vector3, size: number, dist: number, up: number, fov: number, out: CamPose): void {
    const fh = len2(fwd.x, fwd.z);
    const yawT = fh > 0.25 ? Math.atan2(fwd.x, fwd.z) : this.yaw;
    const pitchT = clamp(Math.asin(clamp(fwd.y, -1, 1)) * 0.6, -0.9, 0.9);
    if (this.first) {
      this.yaw = yawT;
      this.yawS.v = 0;
      this.pitch = pitchT;
      this.first = false;
    } else {
      this.yaw = smoothDampAngle(this.yaw, yawT, this.yawS, 0.35, dt);
      this.pitch += (pitchT - this.pitch) * (1 - Math.exp(-dt * 3));
    }
    const d = Number.isFinite(this.dist) ? this.dist : dist;
    const u = Number.isFinite(this.up) ? this.up : up;
    const cp = Math.cos(this.pitch);
    _v.set(Math.sin(this.yaw) * cp, Math.sin(this.pitch), Math.cos(this.yaw) * cp);
    out.pos.copy(p).addScaledVector(_v, -d);
    out.pos.y += u;
    this.clear(ctx, out.pos);
    _v.multiplyScalar(size * 0.4).add(p);
    out.lookAt(_v, 0, UP);
    this.lens(out, fov);
    this.near = CONFIG.camera.near;
  }

  /** A slow orbit around the subject. */
  private around(ctx: GameContext, dt: number, p: THREE.Vector3, size: number, out: CamPose): void {
    this.orbitA += this.spin * DEG * dt;
    if (this.orbitA > Math.PI * 2) this.orbitA -= Math.PI * 2;
    const d = Number.isFinite(this.dist) ? this.dist : size * 1.5 + 5;
    const u = Number.isFinite(this.up) ? this.up : d * 0.3;
    out.pos.set(p.x + Math.sin(this.orbitA) * d, p.y + u, p.z + Math.cos(this.orbitA) * d);
    this.clear(ctx, out.pos);
    out.lookAt(p, 0, UP);
    this.lens(out, 50);
    this.near = CONFIG.camera.near;
    this.first = true;
  }

  private lens(out: CamPose, fov: number): void {
    if (Number.isFinite(this.fov)) {
      out.fov = this.fov;
      this.designFov = false;
    } else out.fov = fov;
  }

  private clear(ctx: GameContext, pos: THREE.Vector3): void {
    let g = CONFIG.world.waterLevel;
    try {
      const y = camGround(ctx, pos.x, pos.z);
      if (Number.isFinite(y)) g = Math.max(g, y);
    } catch {
      /* no ground there yet */
    }
    if (pos.y < g + 0.6) pos.y = g + 0.6;
  }
}

/** The car as the camera code sees it, measured once per tick for every extra camera that rides on it. */
export class SharedCar {
  readonly frame = new CarFrame();
  ok = false;
  constructor(private readonly ctx: GameContext) {}
  refresh(dt: number): void {
    this.ok = this.frame.update(this.ctx, dt);
  }
}

/** The design lens (16:9) → the lens for this frame's shape (the rig's aspectFov). */
function aspectFov(vfov: number, aspect: number): number {
  const c = CONFIG.camera;
  if (!(aspect > 0)) return vfov;
  const ref = c.aspectRef > 0 ? c.aspectRef : 16 / 9;
  const k = aspect > ref ? c.aspectWideK : c.aspectNarrowK;
  return clamp((2 * Math.atan(Math.tan((vfov * DEG) / 2) * Math.pow(ref / aspect, k))) / DEG, 20, 100);
}

/** Run fn while the rig takes no override (a SkyFrame of ours starts: it must not land on the game camera). */
function offRig<T>(ctx: GameContext, fn: () => T): T {
  const rig = ctx.cameraRig as unknown as Record<string, unknown>;
  const had = Object.prototype.hasOwnProperty.call(rig, 'setOverride');
  const own = rig.setOverride;
  rig.setOverride = () => {};
  try {
    return fn();
  } finally {
    if (had) rig.setOverride = own;
    else delete rig.setOverride;
  }
}

export class ExtraCam {
  /** LOCAL pose, the exact vertical lens (deg) and the near plane this tick. */
  readonly pose = new CamPose();
  near = 0.1;
  kind: CamKind = 'free';
  /** The words that made it what it is, and the moves sent to it since. */
  spec = '';
  moves: string[] = [];
  /** It has a pose to film. */
  ok = false;
  private free: FreeRig | null = null;
  private view: ViewRig | null = null;
  private frame: SkyFrame | null = null;

  constructor(private readonly ctx: GameContext, readonly name: string, private readonly car: SharedCar) {}

  /** What it shows now (list / agent state). */
  get shows(): string {
    if (this.kind === 'view') return this.view?.shows || 'waiting for something to film';
    if (this.kind === 'frame') return this.frame?.active ? `frame ${this.frame.angle}, ${this.frame.mine ? 'your plane' : `${this.frame.count} aircraft`}` : 'frame (ended)';
    const f = this.free?.free;
    return f?.tracking ? `tracking you${f.tweening ? ', moving' : ''}` : f?.tweening ? 'moving' : 'fixed';
  }

  /** A camera spec in the scene language. The reply ("error: …" = nothing changed). */
  apply(words: string[]): string {
    const { ctx } = this;
    const w = words.map((x) => x.toLowerCase());
    let w0 = w[0] ?? '';
    const text = words.join(' ');
    if (!w0) return 'error: a camera needs a spec: freecam at X Z up H look X Z · cam hood | chase | orbit | cockpit | wing · camera frame jets me side · here';
    if (isViewWord(w0) || w0 === 'frame') {
      w.unshift('cam');
      w0 = 'cam';
    }
    const cam = ctx.engine.camera;
    // ── only the lens of the camera it is ──
    if (w0 === 'fov' || w0 === 'lens') {
      const f = parseFloat(w[1] ?? '');
      if (!Number.isFinite(f)) return 'error: fov <8..120>';
      if (this.kind === 'free' && this.free) this.free.setFov(f);
      else if (this.kind === 'view' && this.view) this.view.fov = clamp(f, 8, 120);
      else if (this.kind === 'frame' && this.frame) {
        const fr = this.frame;
        const reply = offRig(ctx, () => ctx.features.skyframe?.command(['fov', String(f)], fr) ?? 'error: the framing camera is off');
        if (/^\s*error\b/i.test(reply)) return reply;
      } else return 'error: this camera has no picture yet';
      this.moves.push(text);
      return `fov ${Math.round(clamp(f, 8, 120))}°`;
    }
    // ── a copy of the game camera as it is now ──
    if (w0 === 'here' || w0 === 'main' || w0 === 'copy') {
      const rig = new FreeRig(ctx);
      rig.takeFrom(cam.position, cam.quaternion, cam.fov);
      const fi = w.indexOf('fov');
      const fv = fi >= 0 ? parseFloat(w[fi + 1] ?? '') : NaN;
      if (Number.isFinite(fv)) rig.setFov(fv);
      rig.free.snapShown();
      this.become('free', text);
      this.free = rig;
      this.solve(0);
      return `fixed where the game camera is now, fov ${Math.round(rig.free.fov)}°`;
    }
    // ── freecam … ──
    if (w0 === 'freecam' || w0 === 'free' || w0 === 'at' || w0 === 'look' || w0 === 'move' || w0 === 'track' || w0 === 'follow') {
      const args = w0 === 'freecam' || w0 === 'free' ? w.slice(1) : w;
      const a0 = args[0] ?? '';
      if (a0 !== 'at' && a0 !== 'look' && a0 !== 'move' && a0 !== 'track' && a0 !== 'follow') return 'error: an extra camera takes freecam at | look | move | track (cams remove <name> takes it away)';
      const fresh = !this.free;
      const rig = this.free ?? new FreeRig(ctx);
      // from where this camera is (a hood camera that becomes a fixed one stays put), else from the game camera
      if (fresh) rig.takeFrom(this.ok ? this.pose.pos : cam.position, this.ok ? this.pose.quat : cam.quaternion, this.ok ? this.pose.fov : cam.fov);
      const reply = cmdFreecam(rig as unknown as Photo, args);
      if (/^\s*error\b/i.test(reply)) return reply;
      if (rig.ended) {
        rig.ended = false;
        return 'error: cams remove <name> takes an extra camera away';
      }
      // a new camera cuts to its place: no glide from where it was born
      if (fresh && !rig.free.tracking && !rig.free.tweening) rig.free.snapShown();
      if (fresh) this.become('free', text);
      else this.moves.push(text);
      this.free = rig;
      this.solve(0);
      return reply.replace(/^freecam:\s*/, '');
    }
    if (w0 !== 'cam' && w0 !== 'camera') return `error: "${words[0]}" is not a camera spec (freecam at … look … · cam hood | chase | orbit | cockpit | wing · camera frame jets me … · here)`;
    const w1 = w[1] ?? '';
    // ── camera frame … ──
    if (w1 === 'frame') {
      const sf = ctx.features.skyframe;
      if (!sf) return 'error: the framing camera is off';
      if (w[2] === 'off' || w[2] === 'stop') return 'error: cams remove <name> takes an extra camera away';
      const fresh = !this.frame;
      const fr = this.frame ?? new SkyFrame(ctx);
      const reply = offRig(ctx, () => sf.command(w.slice(2), fr));
      if (/^\s*error\b/i.test(reply)) return reply;
      if (fresh) this.become('frame', text);
      else this.moves.push(text);
      this.frame = fr;
      this.solve(0);
      return reply.replace(/^camera frame:\s*/, 'frame ');
    }
    // ── cam <view> [fov F] [dist D] [up H] [spin deg/s] ──
    if (!isViewWord(w1)) return `error: no "${w1}" camera (cam hood | chase | orbit | cockpit | wing · camera frame …)`;
    const vr = this.kind === 'view' && this.view ? this.view : new ViewRig();
    const fresh = vr !== this.view;
    const opt = (k: string) => {
      const i = w.indexOf(k, 2);
      return i >= 0 ? parseFloat(w[i + 1] ?? '') : NaN;
    };
    if (vr.view !== VIEW_WORDS[w1]) vr.reset();
    vr.view = VIEW_WORDS[w1];
    const fov = opt('fov'), dist = opt('dist'), up = opt('up'), spin = opt('spin');
    if (Number.isFinite(fov)) vr.fov = clamp(fov, 8, 120);
    if (Number.isFinite(dist)) vr.dist = clamp(dist, 1, 2000);
    if (Number.isFinite(up)) vr.up = clamp(up, -200, 1000);
    if (Number.isFinite(spin)) vr.spin = clamp(spin, -90, 90);
    if (fresh) this.become('view', text);
    else this.moves.push(text);
    this.view = vr;
    this.car.refresh(0);
    this.solve(0);
    return this.ok ? `${vr.shows}, fov ${Math.round(this.pose.fov)}°` : `${vr.view}: nothing to film yet, it starts as soon as you drive or fly`;
  }

  private become(kind: CamKind, spec: string): void {
    if (this.frame && kind !== 'frame') offRig(this.ctx, () => this.frame?.stop());
    this.free = null;
    this.view = null;
    if (kind !== 'frame') this.frame = null;
    this.kind = kind;
    this.spec = spec;
    this.moves.length = 0;
  }

  /** One tick (dt = REAL seconds, like the game camera: a move "over 4" lasts 4 s of film). */
  solve(dt: number): void {
    const out = this.pose;
    if (this.kind === 'free' && this.free) {
      this.free.step(dt);
      if (this.free.free.pose(dt, out)) this.ok = true;
      this.near = CONFIG.camera.near;
    } else if (this.kind === 'frame' && this.frame) {
      // an ended frame (every plane gone) holds its last picture
      if (this.frame.active && this.frame.pose(dt, out)) this.ok = true;
      this.near = 0.4;
    } else if (this.kind === 'view' && this.view) {
      if (this.view.step(this.ctx, dt, this.car.frame, this.car.ok, out)) {
        if (this.view.designFov) out.fov = aspectFov(out.fov, this.ctx.engine.camera.aspect);
        this.near = this.view.near;
        this.ok = true;
      }
    }
    if (!Number.isFinite(out.pos.x + out.pos.y + out.pos.z + out.quat.w + out.fov)) this.ok = false;
  }

  /** A view camera needs the shared car frame. */
  get needsCar(): boolean {
    return this.kind === 'view';
  }

  shift(dx: number, dz: number): void {
    this.pose.pos.x -= dx;
    this.pose.pos.z -= dz;
    this.free?.free.originShift(dx, dz);
    this.view?.shift(dx, dz);
    this.frame?.shift(dx, dz);
  }

  dispose(): void {
    if (this.frame) offRig(this.ctx, () => this.frame?.stop());
    this.free = null;
    this.view = null;
    this.frame = null;
    this.ok = false;
  }

  /** World yaw of the lens (deg, 0 = north) for the list. */
  headingDeg(): number {
    _f.set(0, 0, -1).applyQuaternion(this.pose.quat);
    return Math.round(((Math.atan2(_f.x, -_f.z) / DEG) % 360 + 360) % 360);
  }
}
