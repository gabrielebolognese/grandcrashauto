import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { naturalHeightAbs } from '../../missiles/ground';
import { CONFIG } from '../../config';
import './airstrikes.css';

/** Shared X05 helpers: where you are, ground / water heights, the DANGER CLOSE flash, compass headings. */

export const DEG = Math.PI / 180;

/** Compass heading (deg, 0 = north / −Z, 90 = east / +X) of a horizontal direction. */
export function headingOf(dx: number, dz: number): number {
  return ((Math.atan2(dx, -dz) / DEG) % 360 + 360) % 360;
}

/** Unit horizontal direction of a compass heading (deg) into out (x, z). */
export function dirOf(hdg: number, out: { x: number; z: number }): void {
  out.x = Math.sin(hdg * DEG);
  out.z = -Math.cos(hdg * DEG);
}

/** You (LOCAL), in any mode. False when there is no player position. */
export function playerAt(ctx: GameContext, out: THREE.Vector3): boolean {
  try {
    if (ctx.walker.active && ctx.walker.focus) out.copy(ctx.walker.focus);
    else if (ctx.game.mode === 'car') {
      if (!ctx.vehicle.active) return false;
      out.copy(ctx.vehicle.state.position);
    } else if (ctx.game.mode === 'plane') {
      const o = ctx.planes.cameraTarget?.object;
      if (!o) return false;
      o.getWorldPosition(out);
    } else {
      const p = ctx.control.active?.focus;
      if (!p) return false;
      out.copy(p);
    }
    return Number.isFinite(out.x) && Number.isFinite(out.z);
  } catch {
    return false;
  }
}

/** The object you control (camera subject of the DANGER CLOSE shot), or null. */
export function playerObject(ctx: GameContext): THREE.Object3D | null {
  try {
    if (ctx.walker.active) return null;
    if (ctx.game.mode === 'car') return ctx.vehicle.active ? ctx.vehicle.object : null;
    if (ctx.game.mode === 'plane') return ctx.planes.cameraTarget?.object ?? null;
  } catch {
    /* none */
  }
  return null;
}

/** Exact ground height at LOCAL x, z (one-off queries: strike set-up, impact points). */
export function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const h = ctx.world.groundHeightAt(x, z);
    if (Number.isFinite(h)) return h;
  } catch {
    /* terrain not ready */
  }
  const o = ctx.origin.offset;
  return naturalHeightAbs(x + o.x, z + o.z);
}

/** Exact ground or water surface at LOCAL x, z. */
export function surfaceAt(ctx: GameContext, x: number, z: number): number {
  let h = groundAt(ctx, x, z);
  try {
    const w = ctx.terrain?.waterAt?.(x, z);
    if (w != null && w > h) h = w;
  } catch {
    /* terrain not ready */
  }
  return h;
}

/** Cheap surface far away (natural terrain, the sea level counts): ABSOLUTE x, z. */
export function naturalSurfaceAbs(ax: number, az: number): number {
  return Math.max(naturalHeightAbs(ax, az), CONFIG.world.waterLevel);
}

/** The red DANGER CLOSE edge flash + stamped word (one DOM node, made on first use) and a phone buzz. */
export class DangerFlash {
  private el: HTMLDivElement | null = null;
  private last = -1e9;

  constructor(private ctx: GameContext) {}

  /** Flash (at most once per `gap` real seconds). */
  flash(gap = 1.2): void {
    const now = performance.now() / 1000;
    if (now - this.last < gap) return;
    this.last = now;
    let el = this.el;
    if (!el) {
      el = document.createElement('div');
      el.className = 'as-danger';
      const t = document.createElement('div');
      t.className = 'as-danger-text';
      t.textContent = '⚠ DANGER CLOSE';
      el.appendChild(t);
      (document.getElementById('ui-root') ?? document.body).appendChild(el);
      this.el = el;
    }
    el.classList.remove('on');
    void el.offsetWidth; // restart the animation
    el.classList.add('on');
    this.ctx.events.emit('vibrate', { pattern: [60, 40, 60, 40, 120] });
  }

  dispose(): void {
    this.el?.remove();
    this.el = null;
  }
}

/** A white full-screen flash (the Sky Lance's light reaching the camera). */
export class WhiteFlash {
  private el: HTMLDivElement | null = null;

  flash(strength = 1): void {
    let el = this.el;
    if (!el) {
      el = document.createElement('div');
      el.className = 'as-white';
      (document.getElementById('ui-root') ?? document.body).appendChild(el);
      this.el = el;
    }
    el.style.setProperty('--as-white', String(Math.max(0.1, Math.min(1, strength))));
    el.classList.remove('on');
    void el.offsetWidth;
    el.classList.add('on');
  }

  dispose(): void {
    this.el?.remove();
    this.el = null;
  }
}
