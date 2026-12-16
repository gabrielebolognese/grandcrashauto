import * as THREE from 'three';
import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';
import { fxKit } from '../meteors/util';
import { rr } from './place';

const _f = new THREE.Vector3();
const _r = new THREE.Vector3();

/**
 * F06 Apocalypse mood on top of the red sky: glowing embers and grey ash drifting down around the camera (the fx
 * kit's GPU particle pools: 0 extra draw calls, no allocation; quality-scaled), and a one-shot emergency alert
 * (DOM) when the level reaches Apocalypse.
 */
export class ApocalypseMood {
  private emberAcc = 0;
  private ashAcc = 0;
  private alertEl: HTMLDivElement | null = null;
  private alertT = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    const host = document.getElementById('ui-root') ?? document.body;
    const el = document.createElement('div');
    el.className = 'f06-alert';
    el.innerHTML = '<div class="f06-alert-bar"><b>⚠ EMERGENCY ALERT</b><span>THIS IS NOT A DRILL · SEEK SHELTER · THE SKY IS FALLING</span></div>';
    host.appendChild(el);
    this.alertEl = el;
  }

  /** The level just became Apocalypse (not on a silent restore). */
  alert(): void {
    if (!this.alertEl || this.ctx.ui.recMode) return;
    this.alertEl.classList.remove('show');
    void this.alertEl.offsetWidth;
    this.alertEl.classList.add('show');
    this.alertT = 4.5;
  }

  /** Every frame while simulating: k = the red sky's weight (0..1), dt = game time. */
  update(k: number, dt: number, realDt: number): void {
    if (this.alertT > 0) {
      this.alertT -= realDt;
      if (this.alertT <= 0) this.alertEl?.classList.remove('show');
    }
    if (k < 0.25 || dt <= 0) {
      this.emberAcc = this.ashAcc = 0;
      return;
    }
    const kit = fxKit(this.ctx);
    if (!kit) return;
    const q = kit.q * (this.ctx.quality.isMobile ? 0.5 : 1);
    this.emberAcc += dt * 34 * q * k;
    this.ashAcc += dt * 26 * q * k;
    if (this.emberAcc < 1 && this.ashAcc < 1) return;
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_f);
    _r.set(-_f.z, 0, _f.x);
    if (_r.lengthSq() < 1e-6) _r.set(1, 0, 0);
    _r.normalize();
    const w = kit.wind;
    let n = 0;
    while (this.emberAcc >= 1 && n++ < 8) {
      this.emberAcc -= 1;
      const s = kit.s.reset();
      const ahead = rr(6, 70);
      s.x = cam.position.x + _f.x * ahead + _r.x * rr(-35, 35);
      s.y = cam.position.y + _f.y * ahead + rr(-4, 26);
      s.z = cam.position.z + _f.z * ahead + _r.z * rr(-35, 35);
      s.vx = w.x * 0.6 + rr(-0.8, 0.8);
      s.vy = rr(-1.6, -0.3);
      s.vz = w.z * 0.6 + rr(-0.8, 0.8);
      s.turb = 1.2;
      s.life = rr(3.5, 6.5);
      s.size0 = rr(0.1, 0.22);
      s.size1 = s.size0 * 0.4;
      s.cell = CELL.SPARK;
      s.ramp = RAMP.EMBER;
      s.heat = 2.2;
      s.tint(1, rr(0.35, 0.6), 0.12, 1);
      kit.glow.emit(s, kit.time);
    }
    n = 0;
    while (this.ashAcc >= 1 && n++ < 8) {
      this.ashAcc -= 1;
      const s = kit.s.reset();
      const ahead = rr(4, 50);
      s.x = cam.position.x + _f.x * ahead + _r.x * rr(-30, 30);
      s.y = cam.position.y + _f.y * ahead + rr(-2, 22);
      s.z = cam.position.z + _f.z * ahead + _r.z * rr(-30, 30);
      s.vx = w.x * 0.8 + rr(-0.4, 0.4);
      s.vy = rr(-1.1, -0.4);
      s.vz = w.z * 0.8 + rr(-0.4, 0.4);
      s.turb = 0.8;
      s.life = rr(5, 8);
      s.size0 = rr(0.18, 0.4);
      s.size1 = s.size0;
      s.rot = rr(0, Math.PI * 2);
      s.spin = rr(-3, 3);
      s.cell = CELL.CHIP;
      s.ramp = RAMP.SOLID;
      const g = rr(0.18, 0.34);
      s.tint(g, g * 0.95, g * 0.92, 0.9);
      kit.main.emit(s, kit.time);
    }
  }

  dispose(): void {
    this.alertEl?.remove();
    this.alertEl = null;
  }
}
