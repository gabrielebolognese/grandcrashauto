import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { BOULDER } from './config';

const _t = new THREE.Vector3();
const _want = new THREE.Vector3();
const _m = new THREE.Matrix4();
const UP = new THREE.Vector3(0, 1, 0);

/** What the camera follows: LOCAL centre into out, returns the radius (≤ 0 = gone) and the velocity into vel. */
export type BoulderSubject = (out: THREE.Vector3, vel: THREE.Vector3) => number;

/**
 * Y03 · "watch boulder": a low tracking camera from the side and behind (120 m × R/50), smoothed, looking a little
 * ahead of the rock. C / pad CAM / a drag hands the camera back; it ends by itself a few seconds after the boulder rests.
 */
export class BoulderCam implements CameraOverride {
  readonly owner = 'boulder';
  blendIn = 1.2;
  blendOut = 1;
  shake = true;
  cancellable = true;
  live = false;
  private readonly pos = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private readonly dir = new THREE.Vector3(0, 0, 1);
  private readonly vel = new THREE.Vector3();
  private first = true;
  private side = 1;
  private still = 0;

  constructor(
    private ctx: GameContext,
    private subject: BoulderSubject,
  ) {}

  start(): void {
    this.first = true;
    this.still = 0;
    this.side = Math.random() < 0.5 ? 1 : -1;
    this.live = true;
    this.ctx.cameraRig.setOverride?.(this);
  }

  stop(): void {
    if (!this.live) return;
    this.live = false;
    if (this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, this.blendOut);
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    if (!this.live) return false;
    const R = this.subject(_t, this.vel);
    if (!(R > 0)) {
      this.live = false;
      return false;
    }
    const k = R / 50;
    const vh = Math.sqrt(this.vel.x * this.vel.x + this.vel.z * this.vel.z);
    if (vh > 0.8) {
      // heading turns smoothly (bounces don't whip the camera around)
      const a = 1 - Math.exp(-dt * 1.4);
      this.dir.x += (this.vel.x / vh - this.dir.x) * a;
      this.dir.z += (this.vel.z / vh - this.dir.z) * a;
      this.dir.y = 0;
      this.dir.normalize();
      this.still = 0;
    } else if ((this.still += dt) > 8) {
      this.live = false;
      return false;
    }
    const C = BOULDER;
    // behind + beside + up; closer in while slow, pulled back with speed
    const back = C.camBack * k * (0.8 + Math.min(0.5, vh / 120));
    const sx = -this.dir.z * this.side, sz = this.dir.x * this.side;
    _want.set(_t.x - this.dir.x * back + sx * C.camSide * k, _t.y + C.camUp * k, _t.z - this.dir.z * back + sz * C.camSide * k);
    const gy = this.ctx.world.groundHeightAt(_want.x, _want.z) + 6;
    if (_want.y < gy) _want.y = gy;
    if (this.first || _want.distanceToSquared(this.pos) > 2000 * 2000) {
      this.pos.copy(_want);
      this.look.copy(_t);
      this.first = false;
    } else {
      const a = 1 - Math.exp(-dt * 2.2);
      this.pos.lerp(_want, a);
      const gy2 = this.ctx.world.groundHeightAt(this.pos.x, this.pos.z) + 4;
      if (this.pos.y < gy2) this.pos.y = gy2;
      // look a little ahead of the rock
      _want.set(_t.x + this.vel.x * 0.6, _t.y - R * 0.1, _t.z + this.vel.z * 0.6);
      this.look.lerp(_want, 1 - Math.exp(-dt * 5));
    }
    out.pos.copy(this.pos);
    _m.lookAt(this.pos, this.look, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = 58;
    return true;
  }

  pivot(): THREE.Vector3 | null {
    return this.look;
  }

  onEnd(): void {
    this.live = false;
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.look.x -= dx;
    this.look.z -= dz;
  }
}
