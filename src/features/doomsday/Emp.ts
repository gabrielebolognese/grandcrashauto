import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { playerAt } from '../airstrikes/util';
import { DCFG } from './config';
import { len2 } from '../../core/math';

/**
 * X06 · EMP: an electromagnetic pulse from a nuke kills lights and engines within its radius for `seconds`.
 *  - event `emp { position, radius, seconds }` (consumers: props streetlights via `empDim`, any lane's own lights).
 *  - the player: car engine stall (T6 `vehicle.stall`, lamps flicker / die with it), plane avionics blackout (P01).
 *  - HUD static: a DOM overlay of scanlines + jitter (no backdrop-filter), strongest at the centre, fading at the end.
 * Fields keep ABSOLUTE centres (floating-origin safe); empDim takes LOCAL x, z.
 */

interface Field {
  ax: number;
  az: number;
  r: number;
  left: number;
  total: number;
}

const _me = new THREE.Vector3();

export class Emp {
  private fields: Field[] = [];
  private el: HTMLDivElement | null = null;
  private level = 0;
  private shown = -1;
  /** Pulses since boot (agent state / log). */
  fired = 0;

  constructor(private ctx: GameContext) {}

  get live(): number {
    return this.fields.length;
  }

  /** A pulse at a LOCAL point. */
  pulse(pos: THREE.Vector3, radius: number, seconds: number): void {
    const { ctx } = this;
    const off = ctx.origin.offset;
    this.fields.push({ ax: pos.x + off.x, az: pos.z + off.z, r: radius, left: seconds, total: seconds });
    if (this.fields.length > 6) this.fields.shift();
    this.fired++;
    ctx.events.emit('emp', { position: pos.clone(), radius, seconds });
    // the player inside: the engine dies, the cockpit glass goes dark
    if (playerAt(ctx, _me)) {
      const d = len2(_me.x - pos.x, _me.z - pos.z);
      if (d < radius) {
        const E = DCFG.emp;
        try {
          if (ctx.game.mode === 'car' && ctx.vehicle.active) ctx.vehicle.stall?.(E.engineS);
          else if (ctx.game.mode === 'plane') ctx.planes.blackout?.(Math.min(seconds, 12));
        } catch {
          /* vehicle gone */
        }
        ctx.events.emit('vibrate', { pattern: [30, 20, 30, 20, 30, 60, 200] });
      }
    }
  }

  /** Streetlights / lamps: 0 inside a live EMP (blinking back on over its last 2 s), 1 outside. LOCAL x, z. */
  dim(x: number, z: number): number {
    const f = this.fields;
    if (!f.length) return 1;
    const off = this.ctx.origin.offset;
    const ax = x + off.x, az = z + off.z;
    let k = 1;
    for (let i = 0; i < f.length; i++) {
      const e = f[i];
      const dx = ax - e.ax, dz = az - e.az;
      if (dx * dx + dz * dz > e.r * e.r) continue;
      // the end: lamps stutter back on, the outer ones first
      if (e.left < 2) {
        const d = Math.sqrt(dx * dx + dz * dz) / e.r;
        const back = THREE.MathUtils.clamp((2 - e.left) * 0.8 - (1 - d) * 0.6, 0, 1);
        const flick = Math.sin((ax * 0.13 + az * 0.07) + e.left * 37) > 0.2 ? 1 : 0.15;
        k = Math.min(k, back * flick);
      } else return 0;
    }
    return k;
  }

  /** Game dt: fields tick down; the HUD static follows the strongest field around the player (real-time jitter). */
  update(dt: number): void {
    const f = this.fields;
    let lvl = 0;
    if (f.length) {
      const has = playerAt(this.ctx, _me);
      const off = this.ctx.origin.offset;
      const E = DCFG.emp;
      for (let i = f.length - 1; i >= 0; i--) {
        const e = f[i];
        e.left -= dt;
        if (e.left <= 0) {
          f.splice(i, 1);
          continue;
        }
        if (!has) continue;
        const d = len2(_me.x + off.x - e.ax, _me.z + off.z - e.az) / e.r;
        if (d >= 1) continue;
        const edge = E.staticMin + (E.staticMax - E.staticMin) * (1 - d);
        const tail = Math.min(1, e.left / Math.max(0.1, E.fadeS));
        const head = Math.min(1, (e.total - e.left) / 0.4);
        lvl = Math.max(lvl, edge * tail * head);
      }
    }
    this.level += (lvl - this.level) * Math.min(1, dt * 8);
    this.show(this.level < 0.02 ? 0 : this.level);
  }

  private show(v: number): void {
    const q = Math.round(v * 40) / 40;
    if (q === this.shown) return;
    this.shown = q;
    if (q <= 0) {
      if (this.el) this.el.classList.remove('on');
      return;
    }
    let el = this.el;
    if (!el) {
      el = document.createElement('div');
      el.className = 'dd-static';
      el.innerHTML = '<div class="dd-static-n"></div><div class="dd-static-t">⚡ EMP · NO SIGNAL</div>';
      (document.getElementById('ui-root') ?? document.body).appendChild(el);
      this.el = el;
    }
    el.classList.add('on');
    el.style.setProperty('--dd-static', String(q));
  }

  clear(): void {
    this.fields.length = 0;
    this.level = 0;
    this.show(0);
  }

  dispose(): void {
    this.el?.remove();
    this.el = null;
    this.fields.length = 0;
  }
}
