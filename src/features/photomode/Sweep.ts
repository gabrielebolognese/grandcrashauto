import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';

const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _look = new THREE.Vector3();

/**
 * G15 · Bullet-time sweep: a 360° arc around a frozen moment in `seconds` real seconds (Matrix-style), starting from
 * where the camera is, ease-in-out, a slight rise and a lens that breathes. pose() returns false at the end (the
 * owner then hands the camera back and lets time run again at 10 %). LOCAL coordinates (`originShift`).
 */
export class SweepCam implements CameraOverride {
  readonly owner = 'photo.sweep';
  blendIn = 0.45;
  blendOut = 0.8;
  shake = false;
  cancellable = false;
  rawFov = true;
  live = false;
  readonly centre = new THREE.Vector3();
  private radius = 20;
  private a0 = 0;
  private h0 = 6;
  private t = 0;
  private dur = 4;
  private fov0 = 50;
  onEndCb: ((reason: 'done' | 'cancel' | 'replaced') => void) | null = null;

  constructor(private readonly ctx: GameContext) {}

  start(centre: THREE.Vector3, radius: number, seconds: number): void {
    const cam = this.ctx.engine.camera;
    this.centre.copy(centre);
    this.radius = Math.max(4, radius);
    this.dur = Math.max(1, seconds);
    this.a0 = Math.atan2(cam.position.z - centre.z, cam.position.x - centre.x);
    this.h0 = THREE.MathUtils.clamp(cam.position.y - centre.y, this.radius * 0.08, this.radius * 0.45);
    this.fov0 = THREE.MathUtils.clamp(cam.fov, 30, 70);
    this.t = 0;
    this.live = true;
    this.ctx.cameraRig.setOverride?.(this);
  }

  stop(blend?: number): void {
    if (!this.live) return;
    this.live = false;
    if (this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, blend ?? this.blendOut);
  }

  /** 0..1 progress (−1 when idle). */
  get progress(): number {
    return this.live ? Math.min(1, this.t / this.dur) : -1;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    if (!this.live) return false;
    this.t += dt;
    const k = Math.min(1, this.t / this.dur);
    const s = k * k * (3 - 2 * k);
    const a = this.a0 + s * Math.PI * 2;
    const rise = Math.sin(Math.PI * k);
    const r = this.radius * (1 - 0.12 * rise);
    out.pos.set(this.centre.x + Math.cos(a) * r, this.centre.y + this.h0 + this.radius * 0.18 * rise, this.centre.z + Math.sin(a) * r);
    let g = 0;
    try {
      g = this.ctx.world.groundHeightAt(out.pos.x, out.pos.z);
    } catch {
      g = 0;
    }
    if (!Number.isFinite(g)) g = 0;
    const floor = Math.max(g, CONFIG.world.waterLevel) + 1;
    if (out.pos.y < floor) out.pos.y = floor;
    _look.copy(this.centre);
    _look.y += this.radius * 0.08;
    _m.lookAt(out.pos, _look, _up);
    out.quat.setFromRotationMatrix(_m);
    out.fov = this.fov0 - 6 * rise;
    if (k >= 1) {
      this.live = false;
      return false;
    }
    return true;
  }

  pivot(): THREE.Vector3 | null {
    return this.centre;
  }

  onEnd(reason: 'done' | 'cancel' | 'replaced'): void {
    this.live = false;
    this.onEndCb?.(reason);
  }

  originShift(dx: number, dz: number): void {
    this.centre.x -= dx;
    this.centre.z -= dz;
  }
}
