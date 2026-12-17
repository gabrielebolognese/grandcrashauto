import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { INVERT_Y } from './geo';
import type { MolePath, PathSample } from './Path';
import { newSample } from './Path';
import { MOLE_CAMS, type MoleCam } from './types';

const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _t = new THREE.Vector3();
const _m = new THREE.Matrix4();
const S1: PathSample = newSample();
const S2: PathSample = newSample();

export interface CamIn {
  /** Nose (cutter face centre) LOCAL, heading, pitch, the machine root matrix. */
  nose: THREE.Vector3;
  yaw: number;
  pitch: number;
  root: THREE.Matrix4;
  /** Arc length of the nose on the path. */
  s: number;
  path: MolePath;
  surfaced: boolean;
  /** The breakout shot (LOCAL portal centre) while > 0 s left. */
  shotT: number;
  shot: THREE.Vector3;
  shotYaw: number;
}

/**
 * T6-N08 · the Mole camera (written after the rig, slot postCamera; lateUpdate composes director shots over it).
 * BORE: on the walkway beside the gantry train, looking down the tunnel at the shield. X-RAY: high above, the city
 * with the tunnel glowing through it. SURFACE: a low chase over the ground above the nose (the bump and the crack
 * line racing ahead). HEAD: inside the rock chamber looking back at the spinning cutter. C cycles (every change of
 * the core rig's mode = the next view). Surfaced: bore / head become outside chases of the machine.
 */
export class MoleCamera {
  view: MoleCam = 'xray';
  private lastRig = '';
  private readonly pos = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private snapNext = true;
  private orbit = 0;
  private tilt = 0;
  private trauma = 0;
  /** Set when the view changed this frame (the system swaps x-ray materials). */
  changed = true;

  constructor(private ctx: GameContext) {}

  setView(v: MoleCam): void {
    if (this.view !== v) this.changed = true;
    this.view = v;
    this.snapNext = true;
    this.orbit = this.tilt = 0;
  }

  next(): void {
    this.setView(MOLE_CAMS[(MOLE_CAMS.indexOf(this.view) + 1) % MOLE_CAMS.length]);
  }

  snap(): void {
    this.snapNext = true;
    this.lastRig = this.ctx.cameraRig.mode;
  }

  shake(k: number): void {
    this.trauma = Math.min(1, Math.max(this.trauma, k));
  }

  originShift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.look.x -= dx;
    this.look.z -= dz;
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Underground and in a tunnel view (the outside world is hidden behind the tube). */
  get inside(): boolean {
    return this.view === 'bore' || this.view === 'head';
  }

  update(realDt: number, o: CamIn): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    const rig = ctx.cameraRig.mode;
    if (rig !== this.lastRig) {
      if (this.lastRig) this.next();
      this.lastRig = rig;
    }
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.orbit = THREE.MathUtils.clamp(this.orbit - lx * 0.004, -Math.PI, Math.PI);
      this.tilt = THREE.MathUtils.clamp(this.tilt + ly * 0.003, -0.5, 0.7);
    }
    const off = ctx.origin.offset;
    let fov = 60;
    let k = 4; // smoothing rate
    const yaw = o.yaw + this.orbit;
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    if (o.shotT > 0) {
      // the breakout: a low angle beside the portal, looking up at the head coming out
      const a = o.shotYaw + 1.15;
      _p.set(o.shot.x + Math.sin(a) * 34, 0, o.shot.z + Math.cos(a) * 34);
      _p.y = this.groundAt(_p.x, _p.z) + 1.6;
      _t.copy(o.nose);
      _t.y = Math.max(_t.y, o.shot.y + 3);
      fov = 58;
      k = 3;
    } else if (o.surfaced || this.view === 'surface' || this.view === 'xray') {
      if (this.view === 'xray' && !o.surfaced) {
        // high and behind: the city with the glowing bore under it
        const back = 75, up = 60 + this.tilt * 60;
        _p.set(o.nose.x - fx * back, 0, o.nose.z - fz * back);
        _p.y = Math.max(this.groundAt(_p.x, _p.z), this.groundAt(o.nose.x, o.nose.z)) + up;
        _t.set(o.nose.x + Math.sin(o.yaw) * 20, 0, o.nose.z + Math.cos(o.yaw) * 20);
        _t.y = Math.min(this.groundAt(_t.x, _t.z), o.nose.y + 10);
        fov = 62;
      } else if (this.view === 'surface' && !o.surfaced) {
        // low over the ground above the nose: the bump racing ahead
        const back = 32;
        _p.set(o.nose.x - fx * back, 0, o.nose.z - fz * back);
        _p.y = this.groundAt(_p.x, _p.z) + 11 + this.tilt * 20;
        _t.set(o.nose.x + Math.sin(o.yaw) * 26, 0, o.nose.z + Math.cos(o.yaw) * 26);
        _t.y = this.groundAt(_t.x, _t.z) + 1;
        fov = 64;
      } else if (this.view === 'head') {
        // surfaced: in front of the cutter, looking back at it and the train
        _p.set(o.nose.x + Math.sin(o.yaw + 0.5 + this.orbit) * 22, 0, o.nose.z + Math.cos(o.yaw + 0.5 + this.orbit) * 22);
        _p.y = Math.max(this.groundAt(_p.x, _p.z) + 2, o.nose.y + 1);
        _t.copy(o.nose);
        fov = 58;
      } else {
        // surfaced chase (bore / surface / x-ray)
        const back = this.view === 'xray' ? 70 : 42;
        _p.set(o.nose.x - fx * back, 0, o.nose.z - fz * back);
        _p.y = this.groundAt(_p.x, _p.z) + (this.view === 'xray' ? 45 : 16) + this.tilt * 30;
        _t.copy(o.nose);
        _t.y += 2;
        fov = 62;
      }
    } else if (this.view === 'bore') {
      // the walkway beside the gantry train, 34 m back, looking at the shield
      const s0 = o.s - 34;
      o.path.sample(s0, S1);
      o.path.sample(o.s - 6, S2);
      const c1 = Math.cos(S1.yaw), s1 = Math.sin(S1.yaw);
      // left of the bore (+X of the machine frame = left), on the walkway height
      const side = 4.4 + this.orbit * 0.4;
      _p.set(S1.x - off.x + c1 * side, S1.y + INVERT_Y + 3.9 + this.tilt * 2, S1.z - off.z - s1 * side);
      _t.set(S2.x - off.x + Math.cos(S2.yaw) * 1.2, S2.y + 0.5 - this.tilt * 3, S2.z - off.z - Math.sin(S2.yaw) * 1.2);
      // keep the eye inside the lining
      fov = 74;
      k = 9;
    } else {
      // head: inside the rock chamber in front of the cutter, looking back at the face
      _p.set(2.6 + this.orbit * 1.5, 1.4 - this.tilt * 2, 7.2).applyMatrix4(o.root);
      _t.set(0, -0.3, 0.2).applyMatrix4(o.root);
      fov = 70;
      k = 12;
    }
    if (this.snapNext) {
      this.pos.copy(_p);
      this.look.copy(_t);
      this.snapNext = false;
    } else {
      const a = 1 - Math.exp(-dt * k);
      this.pos.lerp(_p, a);
      this.look.lerp(_t, Math.min(1, a * 1.5));
    }
    cam.position.copy(this.pos);
    if (this.trauma > 0.002) {
      const s = this.trauma * this.trauma * (this.inside ? 0.35 : 1.2);
      cam.position.x += (Math.random() - 0.5) * s;
      cam.position.y += (Math.random() - 0.5) * s;
      cam.position.z += (Math.random() - 0.5) * s;
      this.trauma *= Math.exp(-dt * 2.5);
    }
    _m.lookAt(cam.position, this.look, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    if (Math.abs(cam.fov - fov) > 0.05 || cam.far < CONFIG.camera.far) {
      cam.fov += (fov - cam.fov) * Math.min(1, dt * 4);
      cam.far = Math.max(cam.far, CONFIG.camera.far);
      cam.updateProjectionMatrix();
    }
    ctx.cameraRig.lateUpdate?.();
  }
}
