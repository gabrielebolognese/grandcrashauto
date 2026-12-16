import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../../config';
import type { GameContext } from '../../../game/contracts';
import { KIT } from '../config';
import type { Kit, Prefab, PrefabPart } from '../Kit';
import { loopShape } from '../Statics';

const TAU = Math.PI * 2;
const _rv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _qi = new THREE.Quaternion();

/**
 * G08 · Loop grip assist (the part of `kit.loop`). Every fixed step, when the player's car is on the upper part of a
 * kit loop (angle 0.6 rad past the entry to 0.6 before the exit, within the band) and moving forward along it faster
 * than `minSpeed`, it (1) presses the car onto the track with `assist × g` plus whatever gravity pulls it off,
 * (2) tops the speed along the track up to what the top needs (√(g r) × 1.1, ≥ entrySpeed), (3) steers the car's
 * sideways drift so it follows the helix into the exit lane. Too slow = no help: you fall off (as you should).
 */
export class LoopAssist {
  constructor(private readonly kit: Kit) {}

  private get ctx(): GameContext {
    return this.kit.ctx;
  }

  make(pf: Prefab): PrefabPart | null {
    let rides = 0;
    let on = false;
    return {
      alive: () => !!pf.sb?.alive,
      setFrozen: () => {
        on = false;
      },
      position: (out: THREE.Vector3) => out.copy(pf.p),
      fixedUpdate: (dt: number) => {
        const now = this.assist(pf, dt);
        if (now && !on) rides++;
        on = now;
      },
      remove: () => {
        on = false;
      },
      stats: () => ({ rides, riding: on ? 'yes' : 'no' }),
    };
  }

  /** True while it is holding the car on the loop. */
  private assist(pf: Prefab, dt: number): boolean {
    const { ctx } = this;
    const b = ctx.vehicle.chassis;
    if (!b || ctx.game.mode !== 'car' || !pf.sb?.alive) return false;
    const sh = loopShape(pf.params, pf.scale);
    const r = sh.radius;
    const t = b.translation(_rv);
    _qi.copy(pf.q).invert();
    _p.set(t.x - pf.p.x, t.y - (pf.p.y - 0.03), t.z - pf.p.z).applyQuaternion(_qi);
    const dy = _p.y - r;
    const dz = _p.z;
    const d = Math.sqrt(dy * dy + dz * dz);
    if (d < r - 4.5 || d > r + 1.5) return false;
    let a = Math.atan2(dz, r - _p.y);
    if (a < 0) a += TAU;
    if (a < 0.6 || a > TAU - 0.6) return false;
    const xd = (a / TAU) * sh.shift;
    if (Math.abs(_p.x - xd) > sh.width / 2 + 2) return false;
    const lv = b.linvel(_rv);
    _v.set(lv.x, lv.y, lv.z).applyQuaternion(_qi);
    const sa = Math.sin(a);
    const ca = Math.cos(a);
    // tangent (increasing angle) = (0, sin a, cos a); outward (onto the track) = (0, −cos a, sin a)
    let vt = _v.y * sa + _v.z * ca;
    if (vt < KIT.loop.minSpeed) return false;
    const g = Math.max(0.5, -CONFIG.physics.gravity);
    const need = Math.max(KIT.loop.entrySpeed * Math.sqrt(r / 12), Math.sqrt(g * r) * 1.1);
    const vo0 = -_v.y * ca + _v.z * sa;
    if (vt < need) vt += (need - vt) * Math.min(1, 3 * dt);
    const press = g * (KIT.loop.assist + Math.max(0, -ca));
    const vo = vo0 + press * dt;
    // rebuild from tangent + outward components (the in-plane velocity), sideways toward the helix drift
    const vxWant = (sh.shift / (TAU * r)) * vt;
    const vx = _v.x + (vxWant - _v.x + (xd - _p.x) * 1.5) * Math.min(1, 4 * dt);
    _v.set(vx, vt * sa - vo * ca, vt * ca + vo * sa).applyQuaternion(pf.q);
    b.setLinvel({ x: _v.x, y: _v.y, z: _v.z }, true);
    return true;
  }
}
