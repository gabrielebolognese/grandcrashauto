import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { len2 } from '../../core/math';

/**
 * P07 · a chase camera for the airship and the paraglider (their modes have no rig of their own): trails the heading
 * with a lag, mouse / touch drag (input.state.lookX / lookY) orbits around and eases back after 2 s, FOV + far plane
 * set like the rig (aspect-corrected). Runs in the `aircraftcam` feature (postCamera, after the rig).
 */

const DEG = Math.PI / 180;
const _f = new THREE.Vector3();
const _c = new THREE.Vector3();
const _l = new THREE.Vector3();

const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));

export class ChaseCam {
  private yaw = 0;
  private yawOff = 0;
  private pitchOff = 0;
  private idleT = 0;
  private snapNext = true;
  private pos = new THREE.Vector3();
  private trauma = 0;
  private t = 0;

  constructor(private ctx: GameContext) {
    // the smoothed camera position is cached world state: move it with the floating origin
    ctx.events.on('originShift', (e) => {
      this.pos.x -= e.delta.x;
      this.pos.z -= e.delta.z;
    });
  }

  snap(): void {
    this.snapNext = true;
  }

  shake(k: number): void {
    this.trauma = Math.min(1, this.trauma + k);
  }

  /**
   * Follow `root` (LOCAL pose): `dist` m behind, `height` m above, looking at root + lookUp; vfov deg. realDt seconds.
   */
  update(realDt: number, root: THREE.Object3D, dist: number, height: number, lookUp: number, vfov: number, agl: number): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.t += dt;
    _f.set(0, 0, 1).applyQuaternion(root.quaternion);
    const hyaw = Math.abs(_f.y) < 0.97 ? Math.atan2(_f.x, _f.z) : this.yaw;
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.yawOff -= lx * 0.0045;
      this.pitchOff = Math.max(-0.5, Math.min(0.9, this.pitchOff + ly * 0.003));
      this.idleT = 0;
    } else if (ctx.cameraRig.mode === 'orbit') {
      // C → orbit (`cam orbit`): a slow circle around it
      this.yawOff += dt * 0.22;
    } else {
      this.idleT += dt;
      if (this.idleT > 2.2) {
        const k = 1 - Math.exp(-dt * 1.2);
        this.yawOff -= wrap(this.yawOff) * k;
        this.pitchOff -= this.pitchOff * k;
      }
    }
    if (this.snapNext) this.yaw = hyaw;
    this.yaw += wrap(hyaw - this.yaw) * (1 - Math.exp(-dt / 0.8));
    const yaw = this.yaw + this.yawOff;
    const el = Math.atan2(height, dist) + this.pitchOff;
    const r = len2(dist, height);
    _l.copy(root.position);
    _l.y += lookUp;
    _c.set(_l.x - Math.sin(yaw) * Math.cos(el) * r, _l.y + Math.sin(el) * r, _l.z - Math.cos(yaw) * Math.cos(el) * r);
    // keep above the ground
    try {
      const g = ctx.world.groundHeightAt(_c.x, _c.z);
      if (Number.isFinite(g) && _c.y < g + 3) _c.y = g + 3;
    } catch {
      /* ground unknown */
    }
    if (this.snapNext) this.pos.copy(_c);
    else this.pos.lerp(_c, 1 - Math.exp(-dt * 6));
    this.snapNext = false;
    cam.position.copy(this.pos);
    if (this.trauma > 0) {
      const s = this.trauma * this.trauma * 0.9;
      cam.position.x += Math.sin(this.t * 37) * s;
      cam.position.y += Math.sin(this.t * 43 + 1) * s;
      this.trauma = Math.max(0, this.trauma - dt * 0.9);
    }
    cam.lookAt(_l);
    this.lens(cam, vfov, agl, dist);
  }

  /** FOV (aspect-corrected), far and near planes like the rig's (cockpit views call it with dist 0). */
  lens(cam: THREE.PerspectiveCamera, vfov: number, height: number, dist: number): void {
    const c = CONFIG.camera;
    const ref = c.aspectRef > 0 ? c.aspectRef : 16 / 9;
    const aspect = cam.aspect > 0 ? cam.aspect : ref;
    const k = aspect > ref ? c.aspectWideK : c.aspectNarrowK;
    const t = Math.tan((vfov * DEG) / 2) * Math.pow(ref / aspect, k);
    const fov = THREE.MathUtils.clamp((2 * Math.atan(t)) / DEG, 12, 110);
    const q = (this.ctx.quality?.current ?? {}) as { terrainViewDistance?: number; viewDistance?: number };
    const view = Math.max(q.terrainViewDistance ?? 0, q.viewDistance ?? 0);
    const far = THREE.MathUtils.clamp(Math.max(c.far, view * 1.2 + Math.max(0, height) * 3.5 + 150), c.far, c.planeFar);
    const near = Math.max(c.near, Math.min(1.5, dist * 0.01));
    if (Math.abs(fov - cam.fov) > 1e-3 || Math.abs(far - cam.far) > far * 0.02 || Math.abs(cam.near - near) > 1e-4) {
      cam.fov = fov;
      cam.far = far;
      cam.near = near;
      cam.updateProjectionMatrix();
    }
  }
}
