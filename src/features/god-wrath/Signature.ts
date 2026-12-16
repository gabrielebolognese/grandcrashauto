import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import { WRATH } from './config';
import type { Batch } from './powers';

const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _e = new THREE.Vector3();

/**
 * T2-N01 · The Signature: after an unleash the camera pulls back high over the whole drawn shape for `signS`
 * seconds (a land-art photograph of the scar: fire glow, trench, craters) with a tiny caption, then blends home.
 * A rig override (F03 contract), real time; time holds at 0.3 meanwhile so nobody crashes blind. LOCAL centre,
 * shifted with the floating origin (`shift`).
 */
export class Signature implements CameraOverride {
  readonly owner = 'wrath.sign';
  blendIn = 0.9;
  blendOut = 0.9;
  shake = false;
  cancellable = true;
  private live = false;
  private t = 0;
  private readonly c = new THREE.Vector3();
  private h = 300;
  private yaw = 0;
  private back = 300;
  private el: HTMLDivElement | null = null;
  private holding = false;

  constructor(private readonly ctx: GameContext) {}

  start(b: Batch, mode: string): void {
    const ctx = this.ctx;
    if (ctx.game.state !== 'driving' || !ctx.cameraRig.setOverride) return;
    const off = ctx.origin.offset;
    const cx = (b.minX + b.maxX) / 2 - off.x;
    const cz = (b.minZ + b.maxZ) / 2 - off.z;
    const ext = Math.max(60, Math.max(b.maxX - b.minX, b.maxZ - b.minZ));
    const g = ctx.world.groundHeightAt(cx, cz);
    this.c.set(cx, Number.isFinite(g) ? g : 0, cz);
    ctx.engine.camera.getWorldDirection(_e);
    this.yaw = Math.atan2(_e.x, _e.z);
    // fov 50: the shape fills ~70 % of the view from a steep 62° look-down
    this.h = ext * 1.05 + 60;
    this.back = this.h * 0.53;
    this.t = 0;
    this.live = true;
    ctx.cameraRig.setOverride(this);
    if (!this.holding) {
      ctx.game.holdTimeScale('wrath.sign', 0.3);
      this.holding = true;
    }
    const who = mode === 'plane' ? 'the pilot' : mode === 'car' ? 'the driver' : mode === 'hero' ? 'the hero' : 'you';
    this.caption(`Wrath of ${who}`);
  }

  private caption(text: string): void {
    if (!this.el) {
      const el = document.createElement('div');
      el.className = 'feat-wrath-sign';
      el.dataset.feature = 'wrath';
      (document.getElementById('ui-root') ?? document.body).appendChild(el);
      this.el = el;
    }
    this.el.textContent = text;
    this.el.classList.remove('on');
    void this.el.offsetWidth;
    this.el.classList.add('on');
  }

  pose(dt: number, out: CameraOverridePose): boolean {
    if (!this.live) return false;
    this.t += dt;
    const S = Math.max(0.5, WRATH.signS);
    if (this.t >= S) return false;
    const k = this.t / S;
    // a slow rise + a few degrees of drift: a still photograph that breathes
    const h = this.h * (0.92 + 0.12 * k);
    const yaw = this.yaw + 0.08 * k;
    out.pos.set(this.c.x - Math.sin(yaw) * this.back, this.c.y + h, this.c.z - Math.cos(yaw) * this.back);
    _m.lookAt(out.pos, this.c, _up);
    out.quat.setFromRotationMatrix(_m);
    out.fov = 50;
    return true;
  }

  pivot(): THREE.Vector3 | null {
    return null;
  }

  onEnd(): void {
    this.live = false;
    this.release();
  }

  shift(dx: number, dz: number): void {
    this.c.x -= dx;
    this.c.z -= dz;
  }

  private release(): void {
    if (this.holding) {
      this.ctx.game.holdTimeScale('wrath.sign', null);
      this.holding = false;
    }
    this.el?.classList.remove('on');
  }

  uiUpdate(_realDt: number): void {
    if (!this.live && this.holding) this.release();
  }

  stop(): void {
    if (this.live) {
      this.live = false;
      this.ctx.cameraRig.setOverride?.(null);
    }
    this.release();
    this.el?.remove();
    this.el = null;
  }
}
