import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { len2 } from '../../core/math';

const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _t = new THREE.Vector3();

/**
 * T7-N05 · the low side shot (F03 camera override): a camera planted 1.6 m above the ground, ahead of the slide and
 * 45 m to one side, panning as the comet of sparks goes by; when the subject is well past it hops ahead again. Ends by
 * itself `hold` s after the subject stops, or with C. Floating-origin safe (shift()).
 */
export class LowCam implements CameraOverride {
  readonly owner = 'mayday';
  blendIn = 0.5;
  blendOut = 0.9;
  shake = true;
  cancellable = true;
  private eye = new THREE.Vector3();
  private prev = new THREE.Vector3();
  private dir = new THREE.Vector3(0, 0, 1);
  private placed = false;
  private stillT = 0;
  private side = 1;
  done = false;
  live = false;

  constructor(private ctx: GameContext, private subject: () => THREE.Object3D | null, private hold = 4) {}

  start(): void {
    this.placed = false;
    this.stillT = 0;
    this.done = false;
    this.live = true;
    this.side = Math.random() < 0.5 ? 1 : -1;
    this.ctx.cameraRig.setOverride?.(this);
  }

  stop(): void {
    if (this.live && this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null);
    this.live = false;
  }

  private place(p: THREE.Vector3, ahead: number): void {
    const dx = this.dir.x, dz = this.dir.z;
    const sx = -dz * this.side, sz = dx * this.side;
    const x = p.x + dx * ahead + sx * 45, z = p.z + dz * ahead + sz * 45;
    let g = p.y - 2;
    try {
      const gg = this.ctx.world.groundHeightAt(x, z);
      if (Number.isFinite(gg)) g = gg;
    } catch {
      /* keep */
    }
    let w: number | null = null;
    try {
      w = this.ctx.terrain?.waterAt?.(x, z) ?? null;
    } catch {
      w = null;
    }
    this.eye.set(x, Math.max(g, w ?? -1e9) + 1.6, z);
    this.placed = true;
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    const s = this.subject();
    if (!s || this.done) return false;
    s.getWorldPosition(_t);
    if (this.placed) {
      const mx = _t.x - this.prev.x, mz = _t.z - this.prev.z;
      const ml = len2(mx, mz);
      if (ml > 0.02) {
        this.dir.set(mx / ml, 0, mz / ml);
        this.stillT = 0;
      } else this.stillT += dt;
    }
    this.prev.copy(_t);
    if (!this.placed) this.place(_t, 140);
    else {
      // well past the camera: hop ahead again
      const rx = _t.x - this.eye.x, rz = _t.z - this.eye.z;
      if (rx * this.dir.x + rz * this.dir.z > 90) this.place(_t, 120);
    }
    if (this.stillT > this.hold) {
      this.live = false;
      return false;
    }
    _t.y += 2;
    _m.lookAt(this.eye, _t, _up);
    out.pos.copy(this.eye);
    out.quat.setFromRotationMatrix(_m);
    out.fov = 40;
    return true;
  }

  onEnd(): void {
    this.live = false;
  }

  shift(dx: number, dz: number): void {
    this.eye.x -= dx;
    this.eye.z -= dz;
    this.prev.x -= dx;
    this.prev.z -= dz;
  }
}
