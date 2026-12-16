import * as THREE from 'three';
import { HEAVY } from './config';

const DEG = Math.PI / 180;
const _qi = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const Y = new THREE.Vector3(0, 1, 0);
const X = new THREE.Vector3(1, 0, 0);

const wrap = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

/**
 * V04 · Turret + gun: yaw about the ring, pitch about the trunnion (model space of the hull), driven toward an aim
 * point at the turret's rates and inside the gun's limits. Matrices for the show-only turret / gun slots are composed
 * from the hull's interpolated pose every frame; nothing here holds world positions across frames (aim points are
 * re-derived from the camera each frame, so the floating origin never touches it).
 */
export class Turret {
  /** Turret yaw relative to the hull (rad, + = toward the left / +X), gun pitch (rad, + = up). */
  yaw = 0;
  pitch = 0;
  /** Wanted yaw / pitch this frame (for the HUD: how far the gun lags the crosshair). */
  wantYaw = 0;
  wantPitch = 0;
  /** A destroyed turret stops turning and firing. */
  dead = false;
  /** Gun recoil travel (m, decays) and its kick. */
  recoil = 0;
  readonly turretM = new THREE.Matrix4();
  readonly gunM = new THREE.Matrix4();
  /** World muzzle point + gun direction (unit), refreshed by compose(). */
  readonly muzzle = new THREE.Vector3();
  readonly dir = new THREE.Vector3(0, 0, 1);

  constructor(
    /** Ring centre (model y, z), trunnion (model y, z), muzzle z (model). */
    private ring: { y: number; z: number },
    private trunnion: { y: number; z: number },
    private muzzleZ: number,
    private scale = 1,
  ) {}

  /** Turn toward `aim` (LOCAL world point) from the hull pose (position + quaternion), dt in game seconds. */
  aimAt(aim: THREE.Vector3, hullPos: THREE.Vector3, hullQ: THREE.Quaternion, dt: number): void {
    if (this.dead) return;
    const T = HEAVY.turret;
    const s = this.scale;
    // aim point in hull model space (unscaled)
    _qi.copy(hullQ).invert();
    _p.copy(aim).sub(hullPos).applyQuaternion(_qi).multiplyScalar(1 / s);
    const dx = _p.x, dz = _p.z - this.ring.z;
    if (dx * dx + dz * dz > 0.25) this.wantYaw = Math.atan2(dx, dz);
    // pitch from the trunnion in the turret frame (after the WANTED yaw: the gun leads while the turret swings)
    const h = Math.sqrt(dx * dx + dz * dz) - (this.trunnion.z - this.ring.z);
    const dy = _p.y - this.trunnion.y;
    this.wantPitch = THREE.MathUtils.clamp(Math.atan2(dy, Math.max(0.5, h)), T.minPitch * DEG, T.maxPitch * DEG);
    const dyaw = wrap(this.wantYaw - this.yaw);
    const ry = T.yawRate * DEG * dt;
    this.yaw = wrap(this.yaw + THREE.MathUtils.clamp(dyaw, -ry, ry));
    const rp = T.pitchRate * DEG * dt;
    this.pitch += THREE.MathUtils.clamp(this.wantPitch - this.pitch, -rp, rp);
  }

  /** Off target by (rad): the gun's lag behind the crosshair. */
  get lag(): number {
    return Math.abs(wrap(this.wantYaw - this.yaw)) + Math.abs(this.wantPitch - this.pitch);
  }

  /** Slot matrices + muzzle from the hull's matrix (root × scale). */
  compose(hullM: THREE.Matrix4, dt: number): void {
    const s = this.scale;
    // recoil: the gun slams back at once, then runs out again over ~0.7 s
    this.recoil = Math.max(0, this.recoil - dt * 1.4);
    const back = 0.5 * this.recoil * this.recoil;
    // turret = hull × T(ring) × Ry(yaw) × T(−ring)
    _q.setFromAxisAngle(Y, this.yaw);
    _m.compose(_p.set(0, this.ring.y, this.ring.z), _q, _s);
    this.turretM.copy(hullM).multiply(_m);
    _m.makeTranslation(0, -this.ring.y, -this.ring.z);
    this.turretM.multiply(_m);
    // gun = turret × T(trunnion) × Rx(−pitch) × T(−trunnion − recoil)
    _q.setFromAxisAngle(X, -this.pitch);
    _m.compose(_p.set(0, this.trunnion.y, this.trunnion.z), _q, _s);
    this.gunM.copy(this.turretM).multiply(_m);
    _m.makeTranslation(0, -this.trunnion.y, -this.trunnion.z - back);
    this.gunM.multiply(_m);
    // muzzle + direction (world)
    this.muzzle.set(0, this.trunnion.y, this.muzzleZ).applyMatrix4(this.gunM);
    this.dir.set(this.gunM.elements[8], this.gunM.elements[9], this.gunM.elements[10]).multiplyScalar(1 / s).normalize();
  }

  /** The shot kicks the gun back into the turret (0..1 travel). */
  kick(): void {
    this.recoil = 1;
  }
}
