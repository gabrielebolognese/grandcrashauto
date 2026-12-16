import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { ED } from './config';

const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _t = new THREE.Vector3();

/**
 * G06 · Free-fly camera (noclip), driven through the camera rig's override (F03), so it works over any mode. Exported
 * for reuse (G05's brush, G15's photo cam): `start()`, then every frame `fly()` + `look()`; the rig composes `pose()`.
 * Times are REAL seconds. LOCAL coordinates: the owner calls `shift()` on origin shifts (or lets the rig do it).
 * Angles: yaw = game convention (0 = +Z, forward (sin yaw, 0, cos yaw)), pitch = elevation (+ = looking up).
 */
export class EditorCamera implements CameraOverride {
  blendIn = 0.45;
  blendOut = 0.45;
  shake = false;
  cancellable = false;
  live = false;
  readonly pos = new THREE.Vector3();
  yaw = 0;
  pitch = -0.4;
  fov = 62;
  /** Base speed (m/s), the wheel scales it. */
  speed = 24;
  private readonly vel = new THREE.Vector3();
  private speedShown = 0;

  constructor(private readonly ctx: GameContext, readonly owner = 'editor') {}

  /** Take over from the camera on screen (or from a pose). */
  start(from?: { pos: THREE.Vector3; yaw: number; pitch: number }): void {
    const cam = this.ctx.engine.camera;
    if (from) {
      this.pos.copy(from.pos);
      this.yaw = from.yaw;
      this.pitch = from.pitch;
    } else {
      cam.getWorldPosition(this.pos);
      cam.getWorldDirection(_f);
      this.yaw = Math.atan2(_f.x, _f.z);
      this.pitch = Math.asin(Math.max(-1, Math.min(1, _f.y)));
    }
    this.fov = ED.fov;
    this.vel.set(0, 0, 0);
    this.live = true;
    this.ctx.cameraRig.setOverride?.(this);
  }

  stop(blend?: number): void {
    if (!this.live) return;
    this.live = false;
    this.ctx.cameraRig.setOverride?.(null, blend ?? this.blendOut);
  }

  /** Forward (view direction) into out. */
  forward(out: THREE.Vector3): THREE.Vector3 {
    const cp = Math.cos(this.pitch);
    return out.set(Math.sin(this.yaw) * cp, Math.sin(this.pitch), Math.cos(this.yaw) * cp);
  }

  /** Mouse / touch / stick look in pixels (+x = turn right, +y = look down). */
  look(dx: number, dy: number, sens = ED.lookSens): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    this.yaw -= dx * sens;
    this.pitch = Math.max(-1.53, Math.min(1.53, this.pitch - dy * sens));
  }

  /** Ground height under (x, z) (LOCAL), finite. */
  ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Effective speed now (m/s): base × height factor × boost. */
  speedNow(boost: boolean): number {
    const agl = Math.max(0, this.pos.y - this.ground(this.pos.x, this.pos.z));
    const k = Math.max(1, Math.min(ED.flyAglMax, agl / Math.max(1, ED.flyAglRef)));
    return this.speed * k * (boost ? ED.boostMul : 1);
  }

  /**
   * Fly one frame: mx / my = strafe right / forward (-1..1, along the view), up / down = 0..1 (world up), boost.
   * dt = real seconds.
   */
  fly(dt: number, mx: number, my: number, up: number, down: number, boost: boolean): void {
    if (!this.live || dt <= 0) return;
    const v = this.speedNow(boost);
    this.forward(_f);
    _r.set(-Math.cos(this.yaw), 0, Math.sin(this.yaw)); // right (conventions)
    _t.set(0, 0, 0)
      .addScaledVector(_f, my)
      .addScaledVector(_r, mx);
    _t.y += up - down;
    const n = _t.length();
    if (n > 1) _t.multiplyScalar(1 / n);
    _t.multiplyScalar(v);
    const k = 1 - Math.exp(-dt * ED.flyAccel);
    this.vel.lerp(_t, k);
    this.pos.addScaledVector(this.vel, dt);
    const g = this.ground(this.pos.x, this.pos.z) + ED.minClear;
    if (this.pos.y < g) {
      this.pos.y = g;
      if (this.vel.y < 0) this.vel.y = 0;
    }
    this.speedShown = this.vel.length();
  }

  /** Pinch / dolly: move along the view (m). */
  dolly(m: number): void {
    this.forward(_f);
    this.pos.addScaledVector(_f, m);
  }

  /** Two-finger / middle drag: move in the view plane (right, up) in metres. */
  pan(right: number, upm: number): void {
    _r.set(-Math.cos(this.yaw), 0, Math.sin(this.yaw));
    this.pos.addScaledVector(_r, right);
    this.pos.y += upm;
  }

  /** Metres per screen pixel at distance d (pan speeds). */
  metersPerPixel(d: number): number {
    const h = this.ctx.engine.renderer.domElement.clientHeight || 720;
    return (2 * Math.max(1, d) * Math.tan(((this.fov || 60) * Math.PI) / 360)) / h;
  }

  /** Look at a LOCAL point from where we are. */
  lookAt(p: THREE.Vector3): void {
    _t.subVectors(p, this.pos);
    if (_t.lengthSq() < 1e-6) return;
    _t.normalize();
    this.yaw = Math.atan2(_t.x, _t.z);
    this.pitch = Math.asin(Math.max(-1, Math.min(1, _t.y)));
  }

  get movingSpeed(): number {
    return this.speedShown;
  }

  pose(_dt: number, out: CameraOverridePose): boolean {
    if (!this.live) return false;
    out.pos.copy(this.pos);
    _e.set(this.pitch, this.yaw + Math.PI, 0, 'YXZ');
    out.quat.setFromEuler(_e);
    out.fov = this.fov;
    return true;
  }

  onEnd(): void {
    this.live = false;
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
  }
}
