import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { HyperloopSystem } from './HyperloopSystem';
import type { Pod } from './track';

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _l = new THREE.Vector3();
const _want = new THREE.Vector3();
const _look = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);
const _tp = { x: 0, y: 0, z: 0 };

/**
 * Y09 · `watch pod N`: a tracking camera beside and behind a pod. In the tube it is locked rigidly to the pod (280 m/s:
 * any smoothing would lose it), 18 m to the side and 45 m back; once the pod escapes it hangs behind and above the
 * ballistic arc (smoothed, heading from the horizontal velocity) and ends 6 s after the wreck stops. C / pad CAM ends it.
 */
export class PodWatchCam implements CameraOverride {
  readonly owner = 'hyperloop';
  blendIn = 0.8;
  blendOut = 1;
  shake = true;
  cancellable = true;
  live = false;
  pod: Pod | null = null;
  private readonly pos = new THREE.Vector3();
  private side = 1;
  private still = 0;
  private first = true;

  constructor(
    private ctx: GameContext,
    private sys: HyperloopSystem,
  ) {}

  start(p: Pod): void {
    this.pod = p;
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
    const p = this.pod;
    if (!this.live || !p) return false;
    this.sys.podLocal(p, _p);
    this.sys.podVel(p, _v);
    if (p.mode === 'wreck' || p.mode === 'sunk') {
      if ((this.still += dt) > 6) {
        this.live = false;
        return false;
      }
    }
    if (!p.free) {
      _f.copy(_v);
      if (_f.lengthSq() < 0.5) _f.set(0, 0, 1).applyQuaternion(this.podQ(p));
      _f.normalize();
      _l.crossVectors(UP, _f).normalize();
      _want.copy(_p).addScaledVector(_f, -45).addScaledVector(_l, this.side * 18).addScaledVector(UP, 6);
      this.pos.copy(_want);
      _look.copy(_p).addScaledVector(_f, 40);
    } else {
      _f.set(_v.x, 0, _v.z);
      if (_f.lengthSq() < 1) _f.set(0, 0, 1).applyQuaternion(this.podQ(p)).setY(0);
      _f.normalize();
      _l.crossVectors(UP, _f).normalize();
      const sp = Math.sqrt(_v.x * _v.x + _v.z * _v.z);
      const back = 40 + Math.min(60, sp * 0.15);
      _want.copy(_p).addScaledVector(_f, -back).addScaledVector(_l, this.side * 14).addScaledVector(UP, 14);
      if (this.first) this.pos.copy(_want);
      else this.pos.lerp(_want, 1 - Math.exp(-dt * 4));
      try {
        const g = this.ctx.world.groundHeightAt(this.pos.x, this.pos.z) + 2;
        if (this.pos.y < g) this.pos.y = g;
      } catch {
        /* keep */
      }
      _look.copy(_p).addScaledVector(_f, Math.min(40, sp * 0.1));
    }
    this.first = false;
    out.pos.copy(this.pos);
    _m.lookAt(this.pos, _look, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = p.free ? 58 : 50;
    return true;
  }

  private podQ(p: Pod): THREE.Quaternion {
    this.sys.podPose(p, _tp, _q);
    return _q;
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
  }

  onEnd(): void {
    this.live = false;
  }
}
