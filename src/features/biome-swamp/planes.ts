import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo } from '../../terrain/gen/water';
import { wetlandAt } from '../../terrain/gen/wetland';
import '../../terrain/api';
import { CFG } from './config';

/**
 * B10 · Planes on the swamp water (the B10 parameters on top of O01 / P03): the player's plane low and fast over swamp
 * water skates on it. While its belly / gear are in the water: shallow-water drag (`shallowDrag` 3.5 → a jumbo touching
 * down at 85 m/s skids ~400 m, 200–600 m by speed), a slow SLEW (it turns sideways as it skates), a NOSE-DOWN moment
 * from the wetted gear / fuselage (gear down = twice: it digs in and goes over), a spray wall behind it and sheets off
 * the wingtips. Banked past ~25° a wingtip digs in: a violent yaw + roll kick, the wing slams the bed (the breakup's own
 * wing damage) and it CARTWHEELS. Wrecks are left to the breakup. Fixed step; the intact body only.
 */

const _t = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _lv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _av = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _r = { x: 0, y: 0, z: 0, w: 1 } as RAPIER.Rotation;
const _q = new THREE.Quaternion();
const _ax = new THREE.Vector3();
const _az = new THREE.Vector3();
const _ay = new THREE.Vector3();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };
const WI = newWaterInfo();

export class SwampSkid {
  /** Skating on the water right now / seconds of the current skid / metres skated. */
  active = false;
  t = 0;
  dist = 0;
  lastDist = 0;
  cartwheels = 0;
  private dug = false;
  private sprayT = 0;
  private slewSign = 1;

  constructor(private ctx: GameContext) {}

  fixedUpdate(dt: number, near: boolean): void {
    const ctx = this.ctx;
    const S = CFG.skid;
    const body = near && ctx.game.mode === 'plane' ? (ctx.planes?.currentTracked?.body ?? null) : null;
    if (!body || !S.enabled) {
      this.end();
      return;
    }
    const tr = ctx.planes.currentTracked;
    if (tr?.floating) {
      this.end();
      return;
    }
    const p = body.translation(_t);
    const wl = CONFIG.world.waterLevel;
    const lv = body.linvel(_lv);
    const vh = Math.sqrt(lv.x * lv.x + lv.z * lv.z);
    // low over the water (belly within ~reach m of the surface) and fast enough to skate
    const h = p.y - wl;
    if (h > S.reach || vh < S.minSpeed) {
      this.end();
      return;
    }
    const I = ctx.terrain?.waterInfo?.(p.x, p.z, WI);
    const o = ctx.origin.offset;
    if (!I || I.kind === 'none' || !wetlandAt(p.x + o.x, p.z + o.z)) {
      this.end();
      return;
    }
    if (!this.active) {
      this.active = true;
      this.t = 0;
      this.dist = 0;
      this.dug = false;
      this.slewSign = Math.random() < 0.5 ? -1 : 1;
      ctx.events.emit('swamp.skid', { phase: 'start', speed: vh });
    }
    this.t += dt;
    this.dist += vh * dt;
    const m = body.mass();
    // how wet: 1 when the belly is at the surface, 0 at `reach` m above it
    const wet = Math.max(0, Math.min(1, 1 - h / S.reach));
    // shallow-water drag (horizontal, ∝ speed)
    const k = S.shallowDrag * S.dragK * wet;
    _imp.x = -lv.x * k * m * dt;
    _imp.y = 0;
    _imp.z = -lv.z * k * m * dt;
    body.applyImpulse(_imp, true);
    // the body's axes (nose +Z, left +X)
    const r = body.rotation(_r);
    _q.set(r.x, r.y, r.z, r.w);
    _ax.set(1, 0, 0).applyQuaternion(_q);
    _ay.set(0, 1, 0).applyQuaternion(_q);
    _az.set(0, 0, 1).applyQuaternion(_q);
    const gearDown = tr?.isGearDown() ? 1 : 0;
    const av = body.angvel(_av);
    // nose-down moment (positive about local +X tips the nose down), slew about world Y
    const nd = S.noseDown * wet * (1 + gearDown) * Math.min(1, vh / 60);
    const slew = S.slew * wet * this.slewSign * Math.sin(this.t * 0.9 + 0.4) * Math.min(1, vh / 50);
    let wx = av.x + _ax.x * nd * dt;
    let wy = av.y + _ax.y * nd * dt + slew * dt;
    let wz = av.z + _ax.z * nd * dt;
    // bank: the roll angle from the left axis' height
    const roll = Math.asin(Math.max(-1, Math.min(1, _ax.y)));
    if (!this.dug && Math.abs(roll) > S.digRoll && vh > S.digSpeed) {
      // a wingtip digs in: violent yaw + roll toward the low wing → cartwheel
      this.dug = true;
      this.cartwheels++;
      const side = roll > 0 ? -1 : 1; // left wing up (roll > 0) → the right (−X) tip is down
      wy += side * S.digYaw;
      wx += _az.x * S.digRoll2 * -side;
      wy += _az.y * S.digRoll2 * -side;
      wz += _az.z * S.digRoll2 * -side;
      _p.set(p.x - _ax.x * side * 20, wl, p.z - _ax.z * side * 20);
      ctx.fx.splash?.({ position: _p, velocity: _v.set(lv.x, 0, lv.z), size: 10 });
      ctx.cameraRig.shake(0.9, 1.2);
      ctx.game.slowMo(0.3, 1.6);
      ctx.events.emit('swamp.skid', { phase: 'dig', speed: vh });
    }
    _av.x = wx;
    _av.y = wy;
    _av.z = wz;
    body.setAngvel(_av, true);
    // the spray wall behind it, sheets off the wingtips
    _p.set(p.x, wl, p.z);
    _v.set(lv.x, lv.y, lv.z);
    ctx.fx.spraySheet?.(_p, _v, Math.min(2.5, (vh / 40) * (0.6 + wet)));
    this.sprayT -= dt;
    if (this.sprayT <= 0 && wet > 0.4) {
      this.sprayT = 0.16;
      for (const s of [-1, 1]) {
        _p.set(p.x + _ax.x * s * 18, wl, p.z + _ax.z * s * 18);
        ctx.fx.splash?.({ position: _p, velocity: _v, size: 2.5 + vh * 0.04 });
      }
    }
  }

  private end(): void {
    if (!this.active) return;
    this.active = false;
    this.lastDist = this.dist;
    this.ctx.events.emit('swamp.skid', { phase: 'end', speed: 0 });
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** B10: the player's plane skates on the swamp water (start / a wingtip digs in / end). */
    'swamp.skid': { phase: 'start' | 'dig' | 'end'; speed: number };
  }
}
