import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { FLAT } from './config';
import type { RollerCam } from './types';

const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _t = new THREE.Vector3();
const _m = new THREE.Matrix4();
export const VIEWS: RollerCam[] = ['chase', 'drum', 'rear', 'top'];

/**
 * T6-N10 · Roller camera (written after the rig, slot postCamera): CHASE (orbit behind, drag / right stick turns it,
 * eases back behind while driving), DRUM (low beside the drum: the crush up close), REAR (low behind the machine
 * looking back down the ironed strip: the stickers come out of the drum), TOP (overhead, the strip pattern).
 * C (the core camera action) cycles them: every change of the core rig's mode = the next view.
 */
export class RollerCamera {
  view: RollerCam = 'chase';
  yaw = 0;
  pitch = FLAT.cam.pitch;
  private readonly pivot = new THREE.Vector3();
  private readonly eye = new THREE.Vector3();
  private snap = true;
  private lastRig = '';
  private trauma = 0;
  private idle = 0;

  constructor(private ctx: GameContext) {}

  setView(v: RollerCam): void {
    this.view = v;
    this.snap = true;
  }

  reset(heading: number): void {
    this.yaw = heading;
    this.pitch = FLAT.cam.pitch;
    this.snap = true;
    this.lastRig = this.ctx.cameraRig.mode;
  }

  shake(k: number): void {
    this.trauma = Math.min(1, Math.max(this.trauma, k));
  }

  originShift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
    this.eye.x -= dx;
    this.eye.z -= dz;
  }

  /**
   * target = the thing to watch (machine contact point or the loose drum), heading = its yaw, size = drum radius,
   * height / length = the machine's size (m).
   */
  update(realDt: number, target: THREE.Vector3, heading: number, R: number, height: number, length: number, mega: boolean): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    const rig = ctx.cameraRig.mode;
    if (rig !== this.lastRig) {
      if (this.lastRig) this.setView(VIEWS[(VIEWS.indexOf(this.view) + 1) % VIEWS.length]);
      this.lastRig = rig;
    }
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    const looked = Math.abs(lx) + Math.abs(ly) > 0.01;
    const k = 1 - Math.exp(-dt * 5);
    const fx = Math.sin(heading), fz = Math.cos(heading);
    let fov = FLAT.cam.fov;
    if (this.view === 'chase') {
      if (looked) {
        this.yaw = wrap(this.yaw - lx * 0.0045);
        this.pitch = THREE.MathUtils.clamp(this.pitch + ly * 0.0035, -0.05, 1.35);
        this.idle = 0;
      } else if ((this.idle += dt) > 2.5) this.yaw += wrap(heading - this.yaw) * (1 - Math.exp(-dt * 0.8));
      _p.copy(target).addScaledVector(UP, height * 0.55);
      if (this.snap) this.pivot.copy(_p);
      else this.pivot.lerp(_p, k);
      const dist = mega ? FLAT.cam.dist : FLAT.cam.distTamper;
      const cp = Math.cos(this.pitch);
      _d.set(Math.sin(this.yaw) * cp, -Math.sin(this.pitch), Math.cos(this.yaw) * cp);
      cam.position.copy(this.pivot).addScaledVector(_d, -dist);
      _t.copy(this.pivot);
    } else if (this.view === 'drum') {
      // low beside the drum, a little ahead: cars go under in profile
      const side = R * 2.4 + (mega ? 18 : 2.5);
      _p.set(target.x - fz * side + fx * R * 1.6, target.y + Math.max(1.4, R * 0.35), target.z + fx * side + fz * R * 1.6);
      if (this.snap) this.eye.copy(_p);
      else this.eye.lerp(_p, k);
      cam.position.copy(this.eye);
      _t.set(target.x + fx * R * 0.6, target.y + R * 0.6, target.z + fz * R * 0.6);
      fov = 64;
    } else if (this.view === 'rear') {
      // behind, low, looking back down the strip and up at the machine
      const back = length + (mega ? 40 : 6);
      _p.set(target.x - fx * back - fz * R * 0.8, target.y + (mega ? 6 : 1.2), target.z - fz * back + fx * R * 0.8);
      if (this.snap) this.eye.copy(_p);
      else this.eye.lerp(_p, k);
      cam.position.copy(this.eye);
      _t.set(target.x - fx * length * 0.5, target.y + height * 0.45, target.z - fz * length * 0.5);
      fov = 60;
    } else {
      // overhead, slightly behind: the ironed pattern
      const up = mega ? 260 : 26;
      _p.set(target.x - fx * up * 0.25, target.y + up, target.z - fz * up * 0.25);
      if (this.snap) this.eye.copy(_p);
      else this.eye.lerp(_p, k);
      cam.position.copy(this.eye);
      _t.set(target.x - fx * up * 0.25, target.y, target.z - fz * up * 0.25);
      fov = 55;
    }
    const g = this.groundAt(cam.position.x, cam.position.z);
    if (cam.position.y < g + 1.2) cam.position.y = g + 1.2;
    _m.lookAt(cam.position, _t, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    if (this.trauma > 0.002) {
      const a = this.trauma * this.trauma * (mega ? 2.2 : 0.35);
      cam.position.x += (Math.random() - 0.5) * a;
      cam.position.y += (Math.random() - 0.5) * a;
      cam.position.z += (Math.random() - 0.5) * a;
      this.trauma *= Math.exp(-dt * 3);
    }
    if (Math.abs(cam.fov - fov) > 0.05 || cam.far < CONFIG.camera.far) {
      cam.fov += (fov - cam.fov) * Math.min(1, dt * 4);
      cam.far = Math.max(cam.far, CONFIG.camera.far);
      cam.updateProjectionMatrix();
    }
    this.snap = false;
    ctx.cameraRig.lateUpdate?.();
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

function wrap(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}
