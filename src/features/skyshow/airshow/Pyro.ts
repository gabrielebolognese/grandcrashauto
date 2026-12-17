import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import { naturalSurfaceAbs, surfaceAt } from '../../airstrikes/util';
import { SCFG } from '../config';

/**
 * Y14 · finale pyrotechnics: a wall of fire = `pyroN` blasts (fx.explosionEx radius `pyroR`, kind 'secondary') rippling
 * `pyroGap` s apart along a line (ABSOLUTE points, fired on the game clock). Every 4th one also emits planeExplosion
 * (the boom + shake listeners); the line's far end gets a last, bigger one.
 */
const CAP = 96;
const _p = new THREE.Vector3();
const _z = new THREE.Vector3();

export class Pyro {
  private t = new Float64Array(CAP);
  private x = new Float64Array(CAP);
  private z = new Float64Array(CAP);
  private r = new Float32Array(CAP);
  private n = 0;
  private clock = 0;
  fired = 0;

  constructor(private ctx: GameContext) {}

  /** A wall of fire from (ax0, az0) to (ax1, az1) (ABSOLUTE), starting `delay` s from now. */
  wall(ax0: number, az0: number, ax1: number, az1: number, delay = 0): number {
    const P = SCFG.airshow;
    const N = Math.max(2, Math.round(P.pyroN));
    let k = 0;
    for (let i = 0; i < N && this.n < CAP; i++, k++) {
      const f = i / (N - 1);
      const j = this.n++;
      this.t[j] = this.clock + delay + i * P.pyroGap;
      this.x[j] = ax0 + (ax1 - ax0) * f;
      this.z[j] = az0 + (az1 - az0) * f;
      this.r[j] = i === N - 1 ? P.pyroR * 1.6 : P.pyroR * (0.85 + Math.random() * 0.3);
    }
    return k;
  }

  update(dt: number): void {
    this.clock += dt;
    if (!this.n) return;
    const { ctx } = this;
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    for (let i = this.n - 1; i >= 0; i--) {
      if (this.t[i] > this.clock) continue;
      const lx = this.x[i] - off.x, lz = this.z[i] - off.z;
      const near = Math.abs(lx - cam.x) + Math.abs(lz - cam.z) < 3000;
      const g = near ? surfaceAt(ctx, lx, lz) : naturalSurfaceAbs(this.x[i], this.z[i]);
      _p.set(lx, g + this.r[i] * 0.45, lz);
      ctx.fx.explosionEx?.({ position: _p, velocity: _z, radius: this.r[i], kind: 'secondary', nearSurface: 'ground', light: this.fired % 3 === 0 });
      if (this.fired % 4 === 0) ctx.events.emit('planeExplosion', { position: _p, velocity: _z, radius: this.r[i], kind: 'secondary' });
      this.fired++;
      // swap-remove
      const l = --this.n;
      this.t[i] = this.t[l];
      this.x[i] = this.x[l];
      this.z[i] = this.z[l];
      this.r[i] = this.r[l];
    }
  }

  clear(): void {
    this.n = 0;
  }
}
