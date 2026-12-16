import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { RAILS } from './config';

const DEG = Math.PI / 180;
const _f = new THREE.Vector3();
const _l = new THREE.Vector3();
const _u = new THREE.Vector3();
const _want = new THREE.Vector3();
const _look = new THREE.Vector3();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();

const wrap = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

export type TrainView = 'chase' | 'cab' | 'wheel';

/**
 * R03 · Locomotive camera (mode 'train'): C cycles the core rig's chase / hood / orbit, read here as CHASE (orbit
 * behind the loco, look input turns it, eases back while you drive), CAB (driver's seat behind the windshield, look
 * pans) and WHEEL-SIDE (low beside the front bogie, the train thundering past). It overwrites the camera after the rig
 * ran (feature slot postCamera), so director / F03 overrides still compose on top.
 */
export class TrainCam {
  yaw = 0;
  pitch = 0.18;
  private dist = 24;
  private idle = 0;
  private trauma = 0;
  private t = 0;
  private snapNext = true;
  private pivot = new THREE.Vector3();
  private fov = 58;
  view: TrainView = 'chase';

  constructor(private ctx: GameContext) {}

  snap(heading: number): void {
    this.yaw = heading;
    this.pitch = 0.18;
    this.snapNext = true;
  }

  shift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
  }

  shake(k: number): void {
    this.trauma = Math.min(1, this.trauma + k);
  }

  /** pos/quat: the loco's render pose (LOCAL; model +Z forward, +X left), len its length, speed m/s, consist length. */
  update(realDt: number, pos: THREE.Vector3, quat: THREE.Quaternion, len: number, speed: number, trainLen: number, flip: boolean): void {
    const ctx = this.ctx;
    const C = RAILS.cam;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.t += dt;
    const rigMode = ctx.cameraRig.mode;
    const view: TrainView = rigMode === 'hood' ? 'cab' : rigMode === 'orbit' ? 'wheel' : 'chase';
    if (view !== this.view) {
      this.view = view;
      this.snapNext = true;
    }
    _f.set(0, 0, flip ? -1 : 1).applyQuaternion(quat);
    _l.set(flip ? -1 : 1, 0, 0).applyQuaternion(quat);
    _u.set(0, 1, 0).applyQuaternion(quat);
    const heading = Math.atan2(_f.x, _f.z);
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    const looking = Math.abs(lx) + Math.abs(ly) > 0.01;
    let fovWant = C.fov;
    if (view === 'cab') {
      // the driver's seat (right-hand side of the cab, behind the windshield), look pans around the cab
      if (this.snapNext) {
        this.yaw = 0;
        this.pitch = 0.04;
      }
      if (looking) {
        this.yaw = THREE.MathUtils.clamp(this.yaw - lx * C.sens, -2.2, 2.2);
        this.pitch = THREE.MathUtils.clamp(this.pitch + ly * C.sens, -0.6, 0.7);
        this.idle = 0;
      } else if ((this.idle += dt) > C.recentre) {
        const k = 1 - Math.exp(-dt * 1.5);
        this.yaw += (0 - this.yaw) * k;
        this.pitch += (0.04 - this.pitch) * k;
      }
      cam.position.copy(pos).addScaledVector(_f, len / 2 - 3.1).addScaledVector(_l, -0.55).addScaledVector(_u, 3.65);
      _m.makeBasis(_l.negate(), _u, _f.negate()); // camera looks down its −Z: −Z = forward
      _l.negate();
      _f.negate();
      cam.quaternion.setFromRotationMatrix(_m);
      _e.set(-this.pitch, this.yaw, 0, 'YXZ');
      cam.quaternion.multiply(_q.setFromEuler(_e));
      fovWant = 66 + Math.min(8, speed * 0.12);
    } else if (view === 'wheel') {
      // low beside the front bogie, a little ahead, looking back along the train
      _want.copy(pos).addScaledVector(_f, len / 2 + 6).addScaledVector(_l, 2.9).addScaledVector(_u, 0.75);
      if (this.snapNext) this.pivot.copy(_want);
      else this.pivot.lerp(_want, 1 - Math.exp(-dt * 20));
      cam.position.copy(this.pivot);
      const g = this.groundAt(cam.position.x, cam.position.z) + 0.4;
      if (cam.position.y < g) cam.position.y = g;
      _look.copy(pos).addScaledVector(_f, -Math.min(trainLen, 120) * 0.5).addScaledVector(_u, 1.6);
      cam.lookAt(_look);
      fovWant = 54;
    } else {
      // chase orbit
      if (looking) {
        this.yaw -= lx * C.sens;
        this.pitch = THREE.MathUtils.clamp(this.pitch + ly * C.sens, -0.3, 1.25);
        this.idle = 0;
      } else {
        this.idle += dt;
        if (this.idle > C.recentre && speed > 1) {
          const k = 1 - Math.exp(-dt * 1.2);
          this.yaw += wrap(heading - this.yaw) * k;
          this.pitch += (0.18 - this.pitch) * k;
        }
      }
      if (this.snapNext) this.yaw = heading;
      this.yaw = wrap(this.yaw);
      _want.copy(pos).addScaledVector(_u, C.height);
      if (this.snapNext) this.pivot.copy(_want);
      else this.pivot.lerp(_want, 1 - Math.exp(-dt * 12));
      const d = C.dist * (1 + Math.min(0.4, speed / 80));
      this.dist = this.snapNext ? d : this.dist + (d - this.dist) * (1 - Math.exp(-dt * 2));
      const cp = Math.cos(this.pitch);
      _look.set(Math.sin(this.yaw) * cp, -Math.sin(this.pitch), Math.cos(this.yaw) * cp);
      cam.position.copy(this.pivot).addScaledVector(_look, -this.dist);
      const g = this.groundAt(cam.position.x, cam.position.z) + 1.2;
      if (cam.position.y < g) cam.position.y = g;
      _e.set(-this.pitch, this.yaw + Math.PI, 0, 'YXZ');
      cam.quaternion.setFromEuler(_e);
      fovWant = C.fov + Math.min(14, speed * 0.16);
    }
    // shake (squared trauma) + rail judder at speed
    this.trauma = Math.max(0, this.trauma - dt * 0.9);
    const tr = this.trauma * this.trauma + (view === 'cab' ? Math.min(0.08, speed * 0.0012) : 0);
    if (tr > 1e-4) {
      const t = this.t;
      const a = tr * 0.035;
      _e.set(a * Math.sin(t * 37.1), a * Math.sin(t * 29.3 + 1.7), a * 0.6 * Math.sin(t * 23.9 + 3.1), 'YXZ');
      cam.quaternion.multiply(_q.setFromEuler(_e));
    }
    this.fov = this.snapNext ? fovWant : this.fov + (fovWant - this.fov) * (1 - Math.exp(-dt * 3));
    this.snapNext = false;
    this.writeLens(cam, this.fov);
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : -1e9;
    } catch {
      return -1e9;
    }
  }

  private writeLens(cam: THREE.PerspectiveCamera, vfov: number): void {
    const c = CONFIG.camera;
    const ref = c.aspectRef > 0 ? c.aspectRef : 16 / 9;
    const aspect = cam.aspect > 0 ? cam.aspect : ref;
    const k = aspect > ref ? c.aspectWideK : c.aspectNarrowK;
    const t = Math.tan((vfov * DEG) / 2) * Math.pow(ref / aspect, k);
    const fov = THREE.MathUtils.clamp((2 * Math.atan(t)) / DEG, 8, 110);
    const q = (this.ctx.quality?.current ?? {}) as { terrainViewDistance?: number; viewDistance?: number };
    const far = Math.max(c.far, Math.max(q.terrainViewDistance ?? 0, q.viewDistance ?? 0) * 1.2 + 150);
    let dirty = false;
    if (Math.abs(fov - cam.fov) > 1e-3) {
      cam.fov = fov;
      dirty = true;
    }
    if (Math.abs(far - cam.far) > far * 0.02 || Math.abs(cam.near - c.near) > 1e-4) {
      cam.far = far;
      cam.near = c.near;
      dirty = true;
    }
    if (dirty) cam.updateProjectionMatrix();
  }
}
