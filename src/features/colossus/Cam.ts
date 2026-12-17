import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { COLOSSUS } from './config';
import type { Conveyor } from './Conveyor';
import { DIM } from './geo';
import type { ColossusCam } from './types';

const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _l = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
export const VIEWS: ColossusCam[] = ['chase', 'cab', 'wheel', 'belt'];

/**
 * T6-N03 · the Colossus camera (written after the rig, feature slot postCamera): CHASE (an orbit 300 m out, drag /
 * right stick turns it and the boom slews to where it looks), CAB (the operator's seat on the boom, looking down at
 * the wheel), WHEEL (beside the wheel, the bites up close), BELT (ride the conveyor from the wheel to the discharge
 * end, then again). C cycles them: every change of the core rig's mode = the next view.
 */
export class ColossusCamera {
  view: ColossusCam = 'chase';
  yaw = 0;
  pitch = COLOSSUS.cam.pitch;
  zoom = 1;
  /** Cab / wheel / belt look offsets. */
  private lookYaw = 0;
  private lookPitch = 0;
  private readonly pivot = new THREE.Vector3();
  private snap = true;
  private lastRig = '';
  private beltS = 0;
  private trauma = 0;
  /** Player moved the look this frame (the boom follows in chase). */
  looked = false;

  constructor(private ctx: GameContext) {}

  setView(v: ColossusCam): void {
    this.view = v;
    this.snap = true;
    this.lookYaw = this.lookPitch = 0;
    this.beltS = 0;
  }

  reset(heading: number): void {
    this.yaw = heading;
    this.pitch = COLOSSUS.cam.pitch;
    this.snap = true;
    this.lastRig = this.ctx.cameraRig.mode;
  }

  shake(k: number): void {
    this.trauma = Math.min(1, Math.max(this.trauma, k));
  }

  originShift(dx: number, dz: number): void {
    this.pivot.x -= dx;
    this.pivot.z -= dz;
  }

  /** root / boom / wheel: the drawn groups (matrixWorld current). */
  update(realDt: number, root: THREE.Object3D, boom: THREE.Object3D, wheel: THREE.Object3D, belt: Conveyor): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    // C (the core camera action) cycles the rig: every change = our next view
    const rig = ctx.cameraRig.mode;
    if (rig !== this.lastRig) {
      if (this.lastRig) this.setView(VIEWS[(VIEWS.indexOf(this.view) + 1) % VIEWS.length]);
      this.lastRig = rig;
    }
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    this.looked = Math.abs(lx) + Math.abs(ly) > 0.01;
    let fov = COLOSSUS.cam.fov;
    if (this.view === 'chase') {
      if (this.looked) {
        this.yaw = wrap(this.yaw - lx * 0.0045);
        this.pitch = THREE.MathUtils.clamp(this.pitch + ly * 0.0035, -0.05, 1.35);
      }
      _p.set(0, 34, -10).applyMatrix4(root.matrixWorld);
      if (this.snap) this.pivot.copy(_p);
      else this.pivot.lerp(_p, 1 - Math.exp(-dt * 4));
      const dist = COLOSSUS.cam.dist * this.zoom;
      const cp = Math.cos(this.pitch);
      _d.set(Math.sin(this.yaw) * cp, -Math.sin(this.pitch), Math.cos(this.yaw) * cp);
      cam.position.copy(this.pivot).addScaledVector(_d, -dist);
      const g = this.groundAt(cam.position.x, cam.position.z);
      if (cam.position.y < g + 3) cam.position.y = g + 3;
      _m.lookAt(cam.position, this.pivot, UP);
      cam.quaternion.setFromRotationMatrix(_m);
    } else if (this.view === 'cab') {
      if (this.looked) {
        this.lookYaw = THREE.MathUtils.clamp(this.lookYaw - lx * 0.004, -1.6, 1.6);
        this.lookPitch = THREE.MathUtils.clamp(this.lookPitch + ly * 0.004, -1.1, 0.6);
      }
      _p.set(DIM.cabX, 0.4, DIM.cabZ + 2.2).applyMatrix4(boom.matrixWorld);
      cam.position.copy(_p);
      // look down the boom toward the wheel, plus the player's offsets
      _p.set(DIM.wheelX * 0.5, -6, DIM.wheelZ).applyMatrix4(boom.matrixWorld);
      _m.lookAt(cam.position, _p, UP);
      cam.quaternion.setFromRotationMatrix(_m);
      _e.set(this.lookPitch, this.lookYaw, 0);
      cam.quaternion.multiply(_q.setFromEuler(_e));
      fov = 66;
    } else if (this.view === 'wheel') {
      if (this.looked) {
        this.lookYaw = THREE.MathUtils.clamp(this.lookYaw - lx * 0.004, -1.2, 1.2);
        this.lookPitch = THREE.MathUtils.clamp(this.lookPitch + ly * 0.004, -0.8, 0.8);
      }
      _p.set(DIM.wheelX + 22 + this.lookYaw * 10, 7 + this.lookPitch * 10, DIM.wheelZ - 26).applyMatrix4(boom.matrixWorld);
      if (this.snap) this.pivot.copy(_p);
      else this.pivot.lerp(_p, 1 - Math.exp(-dt * 8));
      cam.position.copy(this.pivot);
      const g = this.groundAt(cam.position.x, cam.position.z);
      if (cam.position.y < g + 1.5) cam.position.y = g + 1.5;
      _p.set(0, -2, 6).applyMatrix4(wheel.matrixWorld);
      _l.setFromMatrixPosition(wheel.matrixWorld);
      _l.y -= 2;
      _m.lookAt(cam.position, _l, UP);
      cam.quaternion.setFromRotationMatrix(_m);
      fov = 62;
    } else {
      // ride the belt
      this.beltS += COLOSSUS.belt.speed * 1.6 * dt;
      if (this.beltS > belt.total - 4) this.beltS = 0;
      belt.pointAt(this.beltS, _p, _d);
      _p.y += 3.2;
      if (this.snap) this.pivot.copy(_p);
      else this.pivot.lerp(_p, 1 - Math.exp(-dt * 10));
      cam.position.copy(this.pivot);
      if (this.looked) {
        this.lookYaw = THREE.MathUtils.clamp(this.lookYaw - lx * 0.004, -2.4, 2.4);
        this.lookPitch = THREE.MathUtils.clamp(this.lookPitch + ly * 0.004, -0.9, 0.9);
      }
      belt.pointAt(this.beltS + 14, _l, _d);
      _l.y += 1.5;
      _m.lookAt(cam.position, _l, UP);
      cam.quaternion.setFromRotationMatrix(_m);
      _e.set(this.lookPitch, this.lookYaw, 0);
      cam.quaternion.multiply(_q.setFromEuler(_e));
      fov = 72;
    }
    if (this.trauma > 0.002) {
      const a = this.trauma * this.trauma * (this.view === 'chase' ? 3 : 0.8);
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

  /** The world heading the camera looks along (the boom's slew aim in chase). */
  heading(): number {
    return this.yaw;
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
