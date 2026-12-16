import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';

const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _t = new THREE.Vector3();
const _e = new THREE.Vector3();

/**
 * G05 · The brush camera: an orbit over the paint focus, driven through the camera rig's override (F03), so it works
 * the same over a car, a plane, the hero or on foot. TODO(G06/G15): use their free camera when they land.
 * Targets (yaw, pitch, distance, focus) ease in real time; the focus follows the ground under it. LOCAL coordinates
 * (shift() on origin shifts).
 */
export class BrushCam implements CameraOverride {
  blendIn = 0.55;
  blendOut = 0.6;
  shake = false;
  cancellable = false;
  live = false;
  // targets
  yaw = 0;
  pitch = 0.9;
  dist = 70;
  readonly focus = new THREE.Vector3();
  // smoothed
  private cy = 0;
  private cp = 0.9;
  private cd = 70;
  private readonly cf = new THREE.Vector3();
  private fy = 0;

  /** owner: 'crowdbrush' (G05) or 'wrath' (T2-N01 reuses the same orbit cam). */
  constructor(private readonly ctx: GameContext, readonly owner: string = 'crowdbrush') {}

  /** Start over (x, z) LOCAL, looking the way the camera looks now, from about `dist` m. */
  start(x: number, z: number, dist: number): void {
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_e);
    this.yaw = Math.atan2(_e.x, _e.z);
    const pitchNow = Math.asin(Math.max(-1, Math.min(1, -_e.y)));
    this.pitch = Math.max(0.55, Math.min(1.25, pitchNow + 0.35));
    this.dist = Math.max(12, Math.min(900, dist));
    const g = this.ground(x, z);
    this.focus.set(x, g, z);
    this.cy = this.yaw;
    this.cp = this.pitch;
    this.cd = this.dist;
    this.cf.copy(this.focus);
    this.fy = g;
    this.live = true;
    this.ctx.cameraRig.setOverride?.(this);
  }

  stop(): void {
    if (!this.live) return;
    this.live = false;
    this.ctx.cameraRig.setOverride?.(null, this.blendOut);
  }

  private ground(x: number, z: number): number {
    const g = this.ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  }

  orbit(dYaw: number, dPitch: number): void {
    this.yaw += dYaw;
    this.pitch = Math.max(0.12, Math.min(1.52, this.pitch + dPitch));
  }

  zoom(factor: number): void {
    this.dist = Math.max(6, Math.min(1800, this.dist * factor));
  }

  /** Pan by (right, forward) metres in the view's ground frame. */
  pan(right: number, fwd: number): void {
    const fx = Math.sin(this.yaw);
    const fz = Math.cos(this.yaw);
    // right of a view looking along (fx, fz) = (-fz, fx)
    this.focus.x += -fz * right + fx * fwd;
    this.focus.z += fx * right + fz * fwd;
  }

  /** Metres per screen pixel at the focus (pan / cursor speeds). */
  metersPerPixel(): number {
    const cam = this.ctx.engine.camera as THREE.PerspectiveCamera;
    const h = this.ctx.engine.renderer.domElement.clientHeight || 720;
    const fov = ((cam.fov || 55) * Math.PI) / 180;
    return (2 * this.cd * Math.tan(fov / 2)) / h;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    if (!this.live) return false;
    const k = 1 - Math.exp(-dt * 10);
    let dy = this.yaw - this.cy;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    this.cy += dy * k;
    this.cp += (this.pitch - this.cp) * k;
    this.cd += (this.dist - this.cd) * k;
    this.cf.x += (this.focus.x - this.cf.x) * k;
    this.cf.z += (this.focus.z - this.cf.z) * k;
    const g = this.ground(this.cf.x, this.cf.z);
    this.fy += (g - this.fy) * Math.min(1, dt * 4);
    this.focus.y = g;
    this.cf.y = this.fy;
    const cp = Math.cos(this.cp);
    const sp = Math.sin(this.cp);
    out.pos.set(this.cf.x - Math.sin(this.cy) * cp * this.cd, this.cf.y + sp * this.cd + 1.5, this.cf.z - Math.cos(this.cy) * cp * this.cd);
    // never under the ground near the camera (low pitch over hills)
    const gc = this.ground(out.pos.x, out.pos.z);
    if (out.pos.y < gc + 2) out.pos.y = gc + 2;
    _t.set(this.cf.x, this.cf.y + 1.5, this.cf.z);
    _m.lookAt(out.pos, _t, _up);
    out.quat.setFromRotationMatrix(_m);
    out.fov = 55;
    return true;
  }

  pivot(): THREE.Vector3 {
    return this.cf;
  }

  onEnd(): void {
    this.live = false;
  }

  shift(dx: number, dz: number): void {
    this.focus.x -= dx;
    this.focus.z -= dz;
    this.cf.x -= dx;
    this.cf.z -= dz;
  }
}
