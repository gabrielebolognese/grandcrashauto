import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { Craft } from './Leviathan';
import { DIMS } from './model';
import type { LevCamMode } from './types';

/**
 * T7-N07 · the Leviathan cameras (helper feature `leviathancam`, postCamera −2): CHASE low (behind, a few metres over
 * the waves, the spray tunnel boiling between you and the hull; mouse / drag orbits), COCKPIT (the glazed nose),
 * WINGTIP (on the left float looking along the wing at the hull and the wall of water), SIDE tracking (a boat pacing
 * it 90 m abeam, low over the water), BEACH (a ground camera planted ahead on the shore that tracks it in, zooming;
 * re-planted ahead once it has passed). After a breakup the camera orbits the hull wreck. REAL seconds.
 */

const DEG = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _f = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');

export class LevCam {
  mode: LevCamMode = 'chase';
  private yaw = 0;
  private yawOff = 0;
  private pitchOff = 0.1;
  private idleT = 0;
  private dist = 130;
  private snapNext = true;
  private trauma = 0;
  private t = 0;
  private fov = 58;
  private readonly beach = new THREE.Vector3(NaN, 0, 0);
  private readonly side = new THREE.Vector3();
  private wreckA = 0;
  /** where the camera looks (LOCAL): X01 aim follows the camera ray */
  readonly look = new THREE.Vector3();

  constructor(private ctx: GameContext) {}

  set(m: LevCamMode): void {
    this.mode = m;
    this.snapNext = true;
    if (m === 'beach') this.beach.x = NaN;
  }

  snap(): void {
    this.snapNext = true;
  }

  shake(k: number): void {
    this.trauma = Math.min(1, this.trauma + k);
  }

  shift(dx: number, dz: number): void {
    this.beach.x -= dx;
    this.beach.z -= dz;
    this.side.x -= dx;
    this.side.z -= dz;
  }

  update(realDt: number, c: Craft): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.t += dt;
    const s = c.sim;
    const root = c.model.root;
    const st = ctx.input.state;
    const lx = st.lookX || 0;
    const ly = st.lookY || 0;
    const looking = Math.abs(lx) + Math.abs(ly) > 0.01;
    if (looking) {
      this.yawOff -= lx * 0.0042;
      this.pitchOff = THREE.MathUtils.clamp(this.pitchOff + ly * 0.003, -0.5, 1.1);
      this.idleT = 0;
    } else {
      this.idleT += dt;
      if (this.idleT > 2.5) {
        const k = 1 - Math.exp(-dt * 0.8);
        this.yawOff -= wrap(this.yawOff) * k;
        this.pitchOff += (0.1 - this.pitchOff) * k;
      }
    }
    if (this.snapNext) this.yaw = s.yaw;
    this.yaw += wrap(s.yaw - this.yaw) * (1 - Math.exp(-dt / 0.7));
    const V = s.speed;
    const sp = Math.min(1.2, V / 125);
    let fovWant = 58;
    const surf = s.surfY;
    // ── the wreck: orbit the forward hull piece ──
    if (c.wrecked) {
      const hull = c.pieces.list[0]?.obj;
      const p = hull ? hull.position : root.position;
      this.wreckA += dt * 0.15;
      const a = this.wreckA + this.yawOff;
      const d = 150;
      cam.position.set(p.x + Math.sin(a) * d, p.y + 30 + this.pitchOff * 60, p.z + Math.cos(a) * d);
      this.lookAt(cam, p);
      this.look.copy(p);
      this.finish(cam, dt, 55, surf);
      return;
    }
    root.updateMatrixWorld();
    _f.set(0, 0, 1).applyQuaternion(root.quaternion);
    switch (this.mode) {
      case 'cockpit': {
        cam.position.copy(DIMS.eye).applyMatrix4(root.matrixWorld);
        _e.set(-s.pitch * 0.6 + this.pitchOff * 0.6 - 0.06, s.yaw + Math.PI + this.yawOff, s.roll * 0.5, 'YXZ');
        cam.quaternion.setFromEuler(_e);
        this.look.copy(cam.position).addScaledVector(_v.set(0, 0, -1).applyQuaternion(cam.quaternion), 400);
        fovWant = 66 + 8 * sp;
        break;
      }
      case 'wingtip': {
        _v.set(DIMS.tipL.x + 1.5, DIMS.tipL.y + 4.2, DIMS.tipL.z - 9).applyMatrix4(root.matrixWorld);
        cam.position.copy(_v);
        _w.set(4, 0, 34).applyMatrix4(root.matrixWorld);
        this.lookAt(cam, _w);
        // a little free look
        _e.set(this.pitchOff * 0.4 - 0.04, this.yawOff * 0.5, 0, 'YXZ');
        cam.quaternion.multiply(_q.setFromEuler(_e));
        this.look.copy(_w);
        fovWant = 72;
        break;
      }
      case 'side': {
        // a chase boat 90 m to the right, low over the water, pacing it
        const rx = -Math.cos(this.yaw), rz = Math.sin(this.yaw);
        const want = _v.set(root.position.x + rx * 95 - _f.x * 25, Math.max(surf + 5, root.position.y - 2), root.position.z + rz * 95 - _f.z * 25);
        if (this.snapNext) this.side.copy(want);
        else this.side.lerp(want, 1 - Math.exp(-dt * 3));
        cam.position.copy(this.side);
        _w.copy(root.position).addScaledVector(_f, 10);
        this.lookAt(cam, _w);
        this.look.copy(_w);
        fovWant = 46;
        break;
      }
      case 'beach': {
        // planted ahead (600 m, 70 m to the side) on the surface, tracks the hull in, zooming with the distance
        const B = this.beach;
        const dx = B.x - root.position.x, dz = B.z - root.position.z;
        const ahead = dx * _f.x + dz * _f.z;
        if (!(B.x === B.x) || ahead < -160 || dx * dx + dz * dz > 1600 * 1600) {
          const lead = Math.max(350, Math.min(900, V * 6));
          const rx = -Math.cos(s.yaw), rz = Math.sin(s.yaw);
          const px = root.position.x + _f.x * lead + rx * 70, pz = root.position.z + _f.z * lead + rz * 70;
          let g = surf;
          try {
            g = Math.max(ctx.world.groundHeightAt(px, pz), c.sampler.level === c.sampler.level ? c.sampler.level : -1e4);
          } catch {
            /* world not ready */
          }
          B.set(px, g + 2.2, pz);
        }
        cam.position.copy(B);
        _w.copy(root.position);
        _w.y += 3;
        this.lookAt(cam, _w);
        this.look.copy(_w);
        const d = cam.position.distanceTo(root.position);
        fovWant = THREE.MathUtils.clamp(2 * Math.atan((60 / Math.max(60, d)) * 0.9) / DEG, 12, 70);
        break;
      }
      default: {
        // chase low: behind, a few metres over the waves, longer at speed
        const want = 118 + 34 * sp;
        this.dist = this.snapNext ? want : this.dist + (want - this.dist) * (1 - Math.exp(-dt * 1.2));
        const a = this.yaw + Math.PI + this.yawOff;
        const cp = Math.cos(this.pitchOff);
        const h = 9 + 6 * sp + Math.sin(this.pitchOff) * this.dist;
        const piv = root.position;
        cam.position.set(piv.x + Math.sin(a) * this.dist * cp, Math.max(piv.y, surf) + h, piv.z + Math.cos(a) * this.dist * cp);
        _w.copy(piv).addScaledVector(_f, 28);
        _w.y += 6;
        this.lookAt(cam, _w);
        this.look.copy(_w).addScaledVector(_f, 200);
        fovWant = 58 + 9 * Math.max(0, sp - 0.5);
      }
    }
    this.finish(cam, dt, fovWant, surf);
  }

  private finish(cam: THREE.PerspectiveCamera, dt: number, fovWant: number, surf: number): void {
    // never under the water / ground
    let g = surf;
    try {
      g = Math.max(g, this.ctx.world.groundHeightAt(cam.position.x, cam.position.z));
    } catch {
      /* world not ready */
    }
    if (cam.position.y < g + 1.2) cam.position.y = g + 1.2;
    this.trauma = Math.max(0, this.trauma - dt * 0.8);
    const tr = this.trauma * this.trauma;
    if (tr > 1e-4) {
      const t = this.t;
      const a = tr * 0.05;
      _e.set(a * Math.sin(t * 37.1), a * Math.sin(t * 29.3 + 1.7), a * 0.6 * Math.sin(t * 23.9 + 3.1), 'YXZ');
      cam.quaternion.multiply(_q.setFromEuler(_e));
    }
    this.fov = this.snapNext ? fovWant : this.fov + (fovWant - this.fov) * (1 - Math.exp(-dt * 2.5));
    this.snapNext = false;
    const c = CONFIG.camera;
    const far = Math.max(c.far, 6000);
    let dirty = false;
    if (Math.abs(this.fov - cam.fov) > 1e-3) {
      cam.fov = this.fov;
      dirty = true;
    }
    if (Math.abs(far - cam.far) > far * 0.02 || Math.abs(cam.near - c.near) > 1e-4) {
      cam.far = far;
      cam.near = c.near;
      dirty = true;
    }
    if (dirty) cam.updateProjectionMatrix();
  }

  private lookAt(cam: THREE.PerspectiveCamera, at: THREE.Vector3): void {
    _m.lookAt(cam.position, at, UP);
    cam.quaternion.setFromRotationMatrix(_m);
  }
}

function wrap(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}
