import * as THREE from 'three';
import { CONFIG } from '../config';
import type { CameraOverride, CameraOverridePose, GameContext } from '../game/contracts';
import { camGround } from './camMath';
import { castSolid } from './Occluder';

const _d = new THREE.Vector3();
const _want = new THREE.Vector3();
const _look = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);

/** What the drone films: fills `out` (LOCAL centre) and returns the subject size (m), or -1 when there is none. */
export type DroneSubject = (out: THREE.Vector3) => number;

export interface DroneTuning {
  /** Orbit radius = radiusK × subject size, clamped to [radiusMin, radiusMax] × size (and ≥ minRadius m). */
  radiusK: number;
  radiusMin: number;
  radiusMax: number;
  minRadius: number;
  /** Height = heightK × radius. */
  heightK: number;
  /** Orbit speed (rad/s). */
  spin: number;
  /** Lens (vertical °). */
  fov: number;
  /** Push-in on a big moment: seconds, radius factor at the peak. */
  pushS: number;
  pushK: number;
  /** Camera position smoothing (s). */
  smooth: number;
  /** Ground clearance (m). */
  clear: number;
}

/**
 * G15 · Drone: an autonomous orbit around the subject (your car / plane / hero, or the last big moment when there is
 * none), radius 3–6 × its size, height 0.3–0.8 × radius, 0.25 rad/s. It keeps line of sight (castSolid: walls pull it
 * in), clears the ground, snaps on teleports and pushes in for 1.5 s when a big moment happens nearby (the look leans
 * toward the moment). Real time; the player keeps full control of the vehicle. LOCAL coordinates (`originShift`).
 */
export class DroneCam implements CameraOverride {
  readonly owner = 'photo.drone';
  blendIn = 1.2;
  blendOut = 0.9;
  shake = true;
  cancellable = true;
  rawFov = false;
  live = false;
  /** Overrides from `drone radius R height H` (m, ≤ 0 = auto). */
  radius = 0;
  height = 0;
  angle = 0;
  private readonly centre = new THREE.Vector3();
  private readonly cam = new THREE.Vector3();
  private readonly lookAt = new THREE.Vector3();
  private readonly moment = new THREE.Vector3();
  private hasMoment = false;
  private pushT = -1;
  private readonly momentAt = new THREE.Vector3();
  private sightR = 0;
  private sightT = 0;
  private first = true;
  private size = 4;
  onEndCb: ((reason: 'done' | 'cancel' | 'replaced') => void) | null = null;

  constructor(private readonly ctx: GameContext, private readonly subject: DroneSubject, private readonly tune: () => DroneTuning) {}

  start(): void {
    const cam = this.ctx.engine.camera;
    // start the orbit where the camera already is (no swing across the subject)
    const s = this.subject(this.centre);
    if (s > 0) {
      _d.subVectors(cam.position, this.centre);
      this.angle = Math.atan2(_d.z, _d.x);
    }
    this.first = true;
    this.pushT = -1;
    this.sightR = 0;
    this.live = true;
    this.ctx.cameraRig.setOverride?.(this);
  }

  stop(blend?: number): void {
    if (!this.live) return;
    this.live = false;
    if (this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, blend ?? this.blendOut);
  }

  /** A big moment (LOCAL): remembered as the fallback subject; nearby ones trigger a push-in. */
  bigMoment(p: THREE.Vector3): void {
    this.moment.copy(p);
    this.hasMoment = true;
    if (!this.live) return;
    const r = this.orbitRadius();
    if (p.distanceToSquared(this.centre) < (r * 8 + 150) ** 2) {
      this.momentAt.copy(p);
      this.pushT = 0;
    }
  }

  private orbitRadius(): number {
    const t = this.tune();
    if (this.radius > 0) return this.radius;
    const sz = Math.max(1, this.size);
    return Math.max(t.minRadius, THREE.MathUtils.clamp(t.radiusK * sz, t.radiusMin * sz, t.radiusMax * sz));
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    if (!this.live) return false;
    const t = this.tune();
    let size = this.subject(_want);
    if (size <= 0) {
      if (!this.hasMoment) return false;
      _want.copy(this.moment);
      size = 12;
    }
    this.size = size;
    // teleports / respawns: cut instead of a 2 km swoop
    if (this.first || _want.distanceToSquared(this.centre) > 200 * 200) this.first = true;
    this.centre.copy(_want);
    let r = this.orbitRadius();
    let h = this.height > 0 ? this.height : r * THREE.MathUtils.clamp(t.heightK, 0.3, 0.8);
    // push-in: radius dips and the look leans toward the moment for pushS seconds
    let lean = 0;
    if (this.pushT >= 0) {
      this.pushT += dt;
      const k = this.pushT / Math.max(0.1, t.pushS);
      if (k >= 1) this.pushT = -1;
      else {
        const s = Math.sin(Math.PI * k);
        r *= 1 - (1 - t.pushK) * s;
        h *= 1 - 0.35 * s;
        lean = 0.5 * s;
      }
    }
    this.angle += t.spin * dt;
    _d.set(Math.cos(this.angle), 0, Math.sin(this.angle));
    _want.copy(this.centre).addScaledVector(_d, r);
    _want.y = this.centre.y + h;
    // line of sight from the subject (4 Hz): a wall in between pulls the drone in front of it
    this.sightT -= dt;
    if (this.sightT <= 0) {
      this.sightT = 0.25;
      _look.copy(this.centre);
      _look.y += size * 0.3;
      _d.subVectors(_want, _look);
      const len = _d.length();
      if (len > 0.5) {
        _d.multiplyScalar(1 / len);
        const hit = castSolid(this.ctx, _look, _d, len);
        this.sightR = hit !== null ? Math.max(2, hit - 1) / len : 0;
      }
    }
    if (this.sightR > 0 && this.sightR < 1) {
      _look.copy(this.centre);
      _look.y += size * 0.3;
      _want.sub(_look).multiplyScalar(this.sightR).add(_look);
    }
    // ground / water clearance
    let g = 0;
    try {
      g = camGround(this.ctx, _want.x, _want.z);
    } catch {
      g = 0;
    }
    if (!Number.isFinite(g)) g = 0;
    g = Math.max(g, CONFIG.world.waterLevel) + t.clear;
    if (_want.y < g) _want.y = g;
    if (this.first) {
      this.cam.copy(_want);
      this.lookAt.copy(this.centre);
      this.first = false;
    } else {
      const a = t.smooth > 0 ? 1 - Math.exp(-dt / t.smooth) : 1;
      this.cam.lerp(_want, a);
    }
    _look.copy(this.centre);
    _look.y += size * 0.25;
    if (lean > 0) _look.lerp(this.momentAt, lean);
    this.lookAt.lerp(_look, 1 - Math.exp(-dt * 8));
    out.pos.copy(this.cam);
    _m.lookAt(this.cam, this.lookAt, _up);
    out.quat.setFromRotationMatrix(_m);
    out.fov = t.fov;
    return true;
  }

  pivot(): THREE.Vector3 | null {
    return this.centre;
  }

  onEnd(reason: 'done' | 'cancel' | 'replaced'): void {
    this.live = false;
    this.onEndCb?.(reason);
  }

  /** Floating origin (the owner calls it). */
  originShift(dx: number, dz: number): void {
    for (const v of [this.centre, this.cam, this.lookAt, this.moment, this.momentAt]) {
      v.x -= dx;
      v.z -= dz;
    }
  }
}
