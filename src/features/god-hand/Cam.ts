import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GH } from './config';

export type HandCamMode = 'high' | 'low' | 'orbit';
export const HAND_CAMS: readonly HandCamMode[] = ['high', 'low', 'orbit'];

const _look = new THREE.Vector3();
const _want = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const DEG = Math.PI / 180;

/**
 * T2-N04 · the god camera (written straight into engine.camera from a postCamera feature, before the director
 * composes its overrides on top, like the heli / hero cameras; the rig yields while the hand is active).
 *  - high: 300 m over a pivot you pan (WASD / left stick / two fingers), 50° down; the pivot drifts after the hand
 *    when it nears the screen edge (edge scroll).
 *  - low: over the wrist, behind the hand, looking where it points (steering view).
 *  - orbit: a slow circle around the pivot.
 * LOCAL coordinates, REAL seconds; `shift()` on origin shifts.
 */
export class HandCam {
  mode: HandCamMode = 'high';
  /** Ground point the high / orbit views look at. */
  readonly pivot = new THREE.Vector3();
  yaw = 0;
  pitchAdd = 0;
  private readonly pos = new THREE.Vector3();
  private readonly at = new THREE.Vector3();
  private snapNext = true;
  private orbitA = 0;
  private trauma = 0;
  private t = 0;

  constructor(private readonly ctx: GameContext) {}

  snap(): void {
    this.snapNext = true;
  }

  cycle(): HandCamMode {
    this.mode = HAND_CAMS[(HAND_CAMS.indexOf(this.mode) + 1) % HAND_CAMS.length];
    if (this.mode === 'orbit') this.orbitA = this.yaw + Math.PI;
    return this.mode;
  }

  set(m: HandCamMode): void {
    this.mode = m;
    if (m === 'orbit') this.orbitA = this.yaw + Math.PI;
  }

  shake(a: number): void {
    this.trauma = Math.min(1.4, Math.max(this.trauma, a));
  }

  shift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.at.x -= dx;
    this.at.z -= dz;
  }

  /** Pan the pivot by (right, forward) metres in the camera's yaw frame. */
  pan(right: number, fwd: number): void {
    const s = Math.sin(this.yaw);
    const c = Math.cos(this.yaw);
    // forward = (sin yaw, 0, cos yaw), right = (-cos yaw, 0, sin yaw)
    this.pivot.x += s * fwd - c * right;
    this.pivot.z += c * fwd + s * right;
  }

  /** Current view height scale (m): pans and pad aim speeds follow it. */
  height(size: number, reach: number): number {
    return GH.camHigh * (size / 120) + reach * 0.8;
  }

  /**
   * Write the camera. palm = the hand (LOCAL), ground = the ground point under it, size / reach = the hand's.
   */
  update(dt: number, palm: THREE.Vector3, ground: THREE.Vector3, size: number, reach: number): void {
    const cam = this.ctx.engine.camera as THREE.PerspectiveCamera;
    this.t += dt;
    const H = this.height(size, reach);
    // edge follow: keep the hand's ground point within ~0.45 of the view radius of the pivot
    if (this.mode !== 'low') {
      const dx = ground.x - this.pivot.x;
      const dz = ground.z - this.pivot.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      const lim = H * 1.1;
      if (d > lim) {
        const k = Math.min(1, dt * 1.6) * (d - lim) / d;
        this.pivot.x += dx * k;
        this.pivot.z += dz * k;
      }
      this.pivot.y += (ground.y - this.pivot.y) * Math.min(1, dt * 2);
    }
    const fwdX = Math.sin(this.yaw);
    const fwdZ = Math.cos(this.yaw);
    if (this.mode === 'high') {
      const pitch = THREE.MathUtils.clamp(GH.camHighPitch * DEG + this.pitchAdd, 20 * DEG, 85 * DEG);
      const back = H / Math.tan(pitch);
      _want.set(this.pivot.x - fwdX * back, this.pivot.y + H, this.pivot.z - fwdZ * back);
      _look.copy(this.pivot);
      // a hand far above its working height (arriving from / rising into the clouds): tilt up to keep it in frame
      const lift = Math.max(0, palm.y - ground.y - (reach + size));
      _look.y += lift * 0.9;
    } else if (this.mode === 'low') {
      const back = size * 0.95 + reach * 0.35;
      const up = size * 0.55 + reach * 0.25;
      _want.set(palm.x - fwdX * back, palm.y + up, palm.z - fwdZ * back);
      _look.set(palm.x + fwdX * size * 0.9, ground.y + (palm.y - ground.y) * 0.35, palm.z + fwdZ * size * 0.9);
      this.pivot.copy(ground);
    } else {
      this.orbitA += dt * 0.12;
      const R = GH.camOrbit * (size / 120) + reach * 0.6;
      _want.set(this.pivot.x + Math.sin(this.orbitA) * R, this.pivot.y + R * 0.62, this.pivot.z + Math.cos(this.orbitA) * R);
      _look.set(this.pivot.x, this.pivot.y + size * 0.25, this.pivot.z);
      this.yaw = this.orbitA + Math.PI;
    }
    // never under the ground
    const gy = this.groundAt(_want.x, _want.z);
    if (_want.y < gy + 8) _want.y = gy + 8;
    if (this.snapNext) {
      this.pos.copy(_want);
      this.at.copy(_look);
      this.snapNext = false;
    } else {
      const k = 1 - Math.exp(-dt * (this.mode === 'low' ? 5 : 4));
      this.pos.lerp(_want, k);
      this.at.lerp(_look, 1 - Math.exp(-dt * 6));
    }
    cam.position.copy(this.pos);
    // shake (real time, decays)
    if (this.trauma > 0.001) {
      const a = this.trauma * this.trauma * size * 0.02;
      cam.position.x += Math.sin(this.t * 37.1) * a;
      cam.position.y += Math.sin(this.t * 41.7 + 1.3) * a;
      cam.position.z += Math.sin(this.t * 33.3 + 2.1) * a;
      this.trauma = Math.max(0, this.trauma - dt * 1.4);
    }
    _m.lookAt(cam.position, this.at, _up);
    cam.quaternion.setFromRotationMatrix(_m);
    if (Math.abs(cam.fov - 55) > 0.01) {
      cam.fov = 55;
      cam.updateProjectionMatrix();
    }
    cam.updateMatrixWorld();
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }
}
