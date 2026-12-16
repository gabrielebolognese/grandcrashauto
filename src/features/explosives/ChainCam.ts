import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { Charges } from './Charges';
import { XCFG } from './config';

const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _side = new THREE.Vector3();
const MAXN = 24;

/**
 * X04 CHAIN CAM (the spectacular touch): detonating ≥ 5 charges at once drops the game to 0.3× and the camera CUTS
 * from charge to charge as each one fires (a low side shot just off its surface, a slow push-in), then a wide hold
 * on the whole line while the last fireballs bloom, then blends home. F03 camera override (C / a camera drag skips
 * it), `chaincam off` turns it off. Positions LOCAL (shift()), real seconds, no allocation per frame.
 */
export class ChainCam implements CameraOverride {
  readonly owner = 'explosives.chaincam';
  blendIn = 0;
  blendOut = 0.7;
  readonly shake = true;
  readonly cancellable = true;
  active = false;
  /** Charges in firing order (pool index + seq) and their positions / normals at the start. */
  private idx = new Int32Array(MAXN);
  private seqs = new Float64Array(MAXN);
  private pos = new Float32Array(MAXN * 3);
  private nrm = new Float32Array(MAXN * 3);
  private n = 0;
  private k = -1;
  private shotT = 0;
  private wideT = -1;
  private eye = new THREE.Vector3();
  private look = new THREE.Vector3();
  private centre = new THREE.Vector3();
  private span = 10;
  private label: HTMLDivElement | null = null;
  private labelK = -2;

  constructor(private ctx: GameContext, private charges: Charges) {}

  start(list: readonly number[], seqs: readonly number[]): void {
    const rig = this.ctx.cameraRig;
    if (!XCFG.chainCam || !rig.setOverride || list.length < XCFG.chainCamMin) return;
    const C = this.charges;
    this.n = Math.min(MAXN, list.length);
    this.centre.set(0, 0, 0);
    for (let j = 0; j < this.n; j++) {
      const i = list[j];
      this.idx[j] = i;
      this.seqs[j] = seqs[j];
      this.pos[j * 3] = C.px[i];
      this.pos[j * 3 + 1] = C.py[i];
      this.pos[j * 3 + 2] = C.pz[i];
      this.nrm[j * 3] = C.nx[i];
      this.nrm[j * 3 + 1] = C.ny[i];
      this.nrm[j * 3 + 2] = C.nz[i];
      this.centre.x += C.px[i];
      this.centre.y += C.py[i];
      this.centre.z += C.pz[i];
    }
    this.centre.multiplyScalar(1 / this.n);
    this.span = 6;
    for (let j = 0; j < this.n; j++) {
      const dx = this.pos[j * 3] - this.centre.x, dz = this.pos[j * 3 + 2] - this.centre.z;
      this.span = Math.max(this.span, Math.sqrt(dx * dx + dz * dz));
    }
    this.k = -1;
    this.shotT = 0;
    this.wideT = -1;
    this.ctx.game.holdTimeScale(this.owner, XCFG.chainCamScale);
    if (!this.active) {
      this.active = true;
      rig.setOverride(this);
    }
    this.showLabel(true);
  }

  stop(): void {
    const was = this.active;
    this.end();
    if (was && this.ctx.cameraRig.override === this) this.ctx.cameraRig.setOverride?.(null, this.blendOut);
  }

  private end(): void {
    this.active = false;
    this.ctx.game.holdTimeScale(this.owner, null);
    this.showLabel(false);
  }

  /** Has charge j of the ripple gone off (its slot freed or reused)? */
  private fired(j: number): boolean {
    const i = this.idx[j];
    return !this.charges.alive[i] || this.charges.seq[i] !== this.seqs[j];
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    if (this.n === 0) return this.finish();
    // the shot follows the next charge to fire; it cuts once the previous one has gone
    let next = 0;
    while (next < this.n && this.fired(next)) next++;
    if (next < this.n) {
      if (next !== this.k) {
        this.k = next;
        this.shotT = 0;
        this.cutTo(next);
      }
      this.shotT += dt;
      // live position (charges ride their bodies until they go)
      const i = this.idx[next];
      _v.set(this.charges.px[i], this.charges.py[i], this.charges.pz[i]);
      this.look.lerp(_v, 1 - Math.exp(-dt / 0.05));
      // slow push-in along the view line
      _side.copy(this.look).sub(this.eye);
      const d = _side.length();
      if (d > 3.5) this.eye.addScaledVector(_side, (dt * 0.35) / Math.max(1, d / 4));
      this.updateLabel(next);
    } else {
      // all gone: a wide hold on the whole line, rising
      if (this.wideT < 0) {
        this.wideT = 0;
        const back = Math.max(18, this.span * 2.2);
        _v.copy(this.eye).sub(this.centre);
        _v.y = 0;
        if (_v.lengthSq() < 1e-3) _v.set(1, 0, 0);
        _v.normalize();
        this.eye.copy(this.centre).addScaledVector(_v, back).addScaledVector(UP, back * 0.45);
        this.look.copy(this.centre).addScaledVector(UP, 3);
        this.ctx.game.holdTimeScale(this.owner, Math.min(0.6, XCFG.chainCamScale * 1.6));
        this.updateLabel(-1);
      }
      this.wideT += dt;
      this.eye.addScaledVector(UP, dt * 2.5);
      if (this.wideT > 1.6) return this.finish();
    }
    out.pos.copy(this.eye);
    _m.lookAt(this.eye, this.look, UP);
    out.quat.setFromRotationMatrix(_m);
    out.fov = next < this.n ? 58 : 66;
    return true;
  }

  /** A low shot just off charge j's surface, alternating sides, the next charge in the background when possible. */
  private cutTo(j: number): void {
    const x = this.pos[j * 3], y = this.pos[j * 3 + 1], z = this.pos[j * 3 + 2];
    const i = this.idx[j];
    const cx = this.charges.px[i], cy = this.charges.py[i], cz = this.charges.pz[i];
    let nx = this.nrm[j * 3], nz = this.nrm[j * 3 + 2];
    const hl = Math.sqrt(nx * nx + nz * nz);
    if (hl < 0.3) {
      // on the ground / a roof: look along the line toward the next charge (or away from the centre)
      const k = Math.min(this.n - 1, j + 1);
      nx = x - this.pos[k * 3];
      nz = z - this.pos[k * 3 + 2];
      if (k === j || nx * nx + nz * nz < 0.5) {
        nx = x - this.centre.x;
        nz = z - this.centre.z;
      }
      if (nx * nx + nz * nz < 1e-3) nx = 1;
    }
    const l = Math.sqrt(nx * nx + nz * nz) || 1;
    nx /= l;
    nz /= l;
    // swing 35° to alternating sides of the surface normal, 8 m out, 2.2 m up
    const a = (j % 2 ? 1 : -1) * 0.6;
    const ca = Math.cos(a), sa = Math.sin(a);
    const ex = nx * ca - nz * sa, ez = nx * sa + nz * ca;
    const dist = 8;
    this.eye.set(cx + ex * dist, cy + 2.2, cz + ez * dist);
    try {
      const g = this.ctx.world.groundHeightAt(this.eye.x, this.eye.z);
      if (this.eye.y < g + 1.2) this.eye.y = g + 1.2;
    } catch {
      /* world */
    }
    this.look.set(cx, cy + 0.4, cz);
  }

  private finish(): boolean {
    this.end();
    return false;
  }

  onEnd(): void {
    this.end();
  }

  shift(dx: number, dz: number): void {
    this.eye.x -= dx;
    this.eye.z -= dz;
    this.look.x -= dx;
    this.look.z -= dz;
    this.centre.x -= dx;
    this.centre.z -= dz;
    for (let j = 0; j < this.n; j++) {
      this.pos[j * 3] -= dx;
      this.pos[j * 3 + 2] -= dz;
    }
  }

  private showLabel(on: boolean): void {
    if (on && !this.label) {
      const el = document.createElement('div');
      el.className = 'xp-cam';
      el.innerHTML = '<i></i><b>CHAIN CAM</b><span></span>';
      (document.getElementById('ui-root') ?? document.body).append(el);
      this.label = el;
    }
    this.label?.classList.toggle('on', on && !this.ctx.ui.recMode);
    if (!on) this.labelK = -2;
  }

  private updateLabel(k: number): void {
    if (!this.label || k === this.labelK) return;
    this.labelK = k;
    const s = this.label.querySelector('span');
    if (s) s.textContent = k < 0 ? `${this.n} / ${this.n}` : `${k + 1} / ${this.n}`;
  }

  dispose(): void {
    this.stop();
    this.label?.remove();
    this.label = null;
  }
}
