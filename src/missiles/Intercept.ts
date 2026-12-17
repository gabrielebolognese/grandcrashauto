import * as THREE from 'three';
import { CONFIG } from '../config';
import { clamp, DEG, smoothstep, len2 } from '../core/math';
import type { GameContext } from '../game/contracts';
import { planeCfg } from '../plane/FlightModel';
import { isJet, type AutopilotCmd } from '../plane/types';
import type { WeaponTarget } from '../features/weapons/types';
import { skyScale, type SkyPlane } from './AirTraffic';
import type { MissileSystem } from './MissileSystem';
import { skySurface } from './ground';

/**
 * P02 · SHOOT DOWN (docs/part4/P02.md). In a fighter jet, pick any sky plane: the autopilot takes the stick — full
 * afterburner, a wide conversion turn onto its tail, a hard braking run (speed brake out) into a firing slot 250 m
 * behind and 12 m above it at its exact speed — then a slow over-the-shoulder CINE shot (letterbox, the target growing
 * in the lens) and the HANDOVER: the stick is yours, the target locked, the right gun selected.
 *
 * Phases: pursue → close → slot → cine → yours (then off). Everything is recomputed every fixed step from live
 * positions, so the floating origin needs nothing extra. PlaneSystem calls `fly()` through its `autopilot` hook (bank,
 * flight path, speed, speed brake); MissileSystem owns the camera during CINE (`viewing`) and calls `update()`.
 * Decision: in CLOSE the lateral steering is a PD law on the slot line (offset → wanted sideways speed → bank), not the
 * spec's pure bearing-to-carrot law, which is underdamped at slot distances (it weaved ±40 % through the 70 m window);
 * the carrot (2 s of flight ahead on the slot line) still sets the height, the braking curve the speed.
 */

export type InterceptPhase = 'pursue' | 'close' | 'slot' | 'cine' | 'yours';

/** What SHOOT DOWN chases: a sky plane (id ≥ 0) or an external target (negative ids: the Halcyon, T7-N02-b). */
export interface InterceptTarget {
  readonly id: number;
  readonly name: string;
  /** LOCAL point the firing slot is measured from (a sky plane's CoM; the Halcyon: a point behind its stern). */
  readonly pos: THREE.Vector3;
  readonly vel: THREE.Vector3;
  readonly yaw: number;
  /** Going down (= the kill when it happens after the handover). */
  readonly hit: boolean;
}

/** A non-sky target (N02-b): its own aim point, size and the X01 target key locked at the handover. */
export interface InterceptExternal extends InterceptTarget {
  /** What the diamond, the CINE lens and the pipper look at (LOCAL). */
  readonly look: THREE.Vector3;
  /** Lens fit size (m). */
  readonly span: number;
  /** X01 WeaponTarget key to lock at the handover. */
  readonly lockKey: string;
  /** Refresh pos / vel / look / hit from the live object; false = it is gone. */
  refresh(): boolean;
}

/** Registered by features that offer SHOOT DOWN targets (negative ids). */
export interface InterceptSource {
  get(id: number): InterceptExternal | null;
  /** Every candidate now (for the diamond / V cycle). */
  list(out: InterceptExternal[]): void;
}

const isExt = (t: InterceptTarget): t is InterceptExternal => 'lockKey' in t;

declare module '../core/events' {
  interface GameEvents {
    /** P02: the SHOOT DOWN intercept changed phase ('off' = ended; reason = the toast shown, '' = silent). */
    'shootdown.phase': { phase: InterceptPhase | 'off'; targetId: number; name: string; reason: string };
    /** P02: the intercepted plane went down within `killWindow` s of the handover (F12 replay pass hooks here). */
    'shootdown.kill': { targetId: number; name: string; sinceHandover: number };
    /** P02: the "breath" beat — the pipper settled on the target for the first time after the handover. */
    'shootdown.breath': { targetId: number };
  }
}

const UP = new THREE.Vector3(0, 1, 0);
const _pT = new THREE.Vector3();
const _vT = new THREE.Vector3();
const _fT = new THREE.Vector3();
const _me = new THREE.Vector3();
const _vm = new THREE.Vector3();
const _ps = new THREE.Vector3();
const _rel = new THREE.Vector3();
const _aim = new THREE.Vector3();
const _k = new THREE.Vector3();
const _a = new THREE.Vector3();
const _f = new THREE.Vector3();
const _side = new THREE.Vector3();
const _eye = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _targets: WeaponTarget[] = [];

// ─────────────────────────────── pure maths (unit-style checks) ───────────────────────────────
/** The firing slot: S m behind the target along its flight path fT (unit), `up` m above it. */
export function slotPoint(pT: THREE.Vector3, fT: THREE.Vector3, S: number, up: number, out: THREE.Vector3): THREE.Vector3 {
  out.copy(pT).addScaledVector(fT, -S);
  out.y += up;
  return out;
}

/** Carrot on the slot line: my projection N = Ps − fT·e, then L m further along (K = N + fT·L). */
export function carrot(ps: THREE.Vector3, fT: THREE.Vector3, e: number, L: number, out: THREE.Vector3): THREE.Vector3 {
  return out.copy(ps).addScaledVector(fT, L - e);
}

/**
 * Along-track closing speed (m/s, + = faster than the target) onto a slot `e` m ahead (− = behind): the braking curve
 * √(2·aDec·(|e| − 20)) that just stops on it, never more than 0.35·|e| (a soft final approach).
 */
export function profileSpeed(e: number, aDec: number): number {
  const a = Math.abs(e);
  return Math.sign(e) * Math.min(Math.sqrt(2 * aDec * Math.max(0, a - 20)), 0.35 * a);
}

/** Shortest signed angle a − b (rad). */
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

export interface InterceptInfo {
  phase: InterceptPhase;
  targetId: number;
  name: string;
  /** m from you to the target. */
  range: number;
  /** m from you to the slot point. */
  slotErr: number;
  /** your speed − its speed (m/s). */
  dv: number;
  /** along-track error to the slot (m, + = slot ahead). */
  e: number;
  /** s in this phase. */
  t: number;
}

export class Intercept {
  /** The sky plane being intercepted (null = off). */
  id: number | null = null;
  phase: InterceptPhase = 'pursue';
  /** Game seconds in the phase (close + slot share one clock for the timeout). */
  t = 0;
  range = 0;
  slotErr = 0;
  dv = 0;
  lastE = 0;
  name = '';
  /** Slot distance in use (m). */
  S = 250;
  /** The target is slower than your jet can fly (relaxed slot, flaps, weave). */
  slow = false;
  /** Seconds since the handover (game time). */
  handT = 0;
  /** Real seconds into the CINE shot. */
  cineT = 0;
  /** Last designated target (L resumes it, the HUD keeps the diamond on it for a while). */
  designated: number | null = null;
  designatedT = 0;
  /** Set while SHOOT DOWN itself swaps / spawns your jet (its planeSpawned must not cancel the intercept). */
  switching = false;
  private slotOverride: number | null = null;
  private slotT = 0;
  private gapT = 0;
  private weaveT = 0;
  private weaveClock = 0;
  private vInt = 0;
  private pilotT = 0;
  private assistT = 0;
  private thrSet0 = -1;
  private breathDone = false;
  private breathT = -1;
  private flapsSet = false;
  private terrainToastT = -9;
  private breakToastT = -9;
  private clock = 0;
  private camSet = false;
  private readonly camDir = new THREE.Vector3(0, 0, 1);

  /** External target sources (the Halcyon); `target()` asks them for negative ids. */
  readonly sources: InterceptSource[] = [];

  constructor(private ctx: GameContext, private ms: MissileSystem) {}

  /** A sky plane (id ≥ 0) or an external target (id < 0), refreshed; null = gone. */
  target(id: number | null): InterceptTarget | null {
    if (id === null) return null;
    if (id >= 0) return this.find(id);
    for (const s of this.sources) {
      const t = s.get(id);
      if (t) return t.refresh() ? t : null;
    }
    return null;
  }

  /** Every external candidate (refreshed) into `out`. */
  externals(out: InterceptExternal[]): InterceptExternal[] {
    out.length = 0;
    for (const s of this.sources) s.list(out);
    for (let i = out.length - 1; i >= 0; i--) if (!out[i].refresh()) out.splice(i, 1);
    return out;
  }

  /** Where the diamond / lens look (the pod of a Halcyon, a sky plane's CoM). */
  lookOf(t: InterceptTarget): THREE.Vector3 {
    return isExt(t) ? t.look : t.pos;
  }

  private spanOf(t: InterceptTarget): number {
    return isExt(t) ? t.span : (t as SkyPlane).visual.dims.span * skyScale(t as SkyPlane);
  }

  init(): void {
    const { ctx } = this;
    ctx.events.on('carReset', () => this.stop('', true));
    ctx.events.on('planeSpawned', () => {
      if (!this.switching) this.stop('', true);
    });
  }

  get active(): boolean {
    return this.id !== null;
  }

  /** The CINE shot owns the camera (MissileSystem.viewing). */
  get cine(): boolean {
    return this.id !== null && this.phase === 'cine';
  }

  /** The autopilot has the stick (every phase before the handover, then the 2 s slot assist). */
  get flying(): boolean {
    return this.id !== null && (this.phase !== 'yours' || this.assistT > 0);
  }

  /** Contract / agent view of the running intercept (allocates: for rare reads). */
  info(): InterceptInfo | null {
    if (this.id === null) return null;
    return { phase: this.phase, targetId: this.id, name: this.name, range: this.range, slotErr: this.slotErr, dv: this.dv, e: this.lastE, t: this.t };
  }

  find(id: number | null): SkyPlane | null {
    if (id === null) return null;
    const L = this.ms.traffic.planes;
    for (let i = 0; i < L.length; i++) if (L[i].id === id) return L[i];
    return null;
  }

  /**
   * Start (or retarget) on sky plane `id`. You must already be flying a jet (MissileSystem.shootDown swaps / spawns
   * one first). opts.phase 'close' = arriving behind it already (Become from the car); opts.slot = slot distance (m).
   */
  start(id: number, opts: { phase?: 'close'; slot?: number } = {}): string {
    const { ctx } = this;
    const P = ctx.planes;
    const p = this.target(id);
    if (!p) return 'error: that plane is gone';
    if (p.hit) return 'error: that plane is already going down';
    if (ctx.game.mode !== 'plane' || !P.active || P.crashed || !P.currentTracked?.body) return 'error: you need to be flying a jet';
    if (!isJet(P.currentType ?? null)) return 'error: SHOOT DOWN needs a fighter jet (viper, hammerhead or wraith)';
    if (this.id === id) return `already intercepting the ${this.name} (${this.phase})`;
    // one autopilot at a time: RAM and WATCH IT end
    this.ms.ram(null);
    this.ms.watchPlane(null);
    if (this.id !== null && this.id !== id) this.release(false);
    const retarget = this.id !== null;
    this.id = id;
    this.name = p.name.split(' · ')[0];
    this.slotOverride = opts.slot && Number.isFinite(opts.slot) ? clamp(opts.slot, 80, 1500) : null;
    this.enter(opts.phase ?? 'pursue');
    this.handT = 0;
    this.pilotT = 0;
    this.assistT = 0;
    this.breathDone = false;
    this.ms.traffic.pinned.add(id);
    this.designated = id;
    this.designatedT = 0;
    P.speedBrakeFor?.(0);
    const km = (P.state.position.distanceTo(p.pos) / 1000).toFixed(1);
    const text = `${retarget ? 'NEW TARGET' : 'INTERCEPT'} · ${this.name} · ${km} km`;
    ctx.events.emit('toast', { text: `🎯 ${text} — the autopilot flies you onto its tail (move the stick to take over)`, ms: 2600 });
    return `${text} — autopilot: conversion onto its tail, braking into the slot ${Math.round(this.slotOverride ?? CONFIG.missiles.intercept.slot)} m behind, then YOUR CONTROLS`;
  }

  /** End it. reason = toast ('' = none); silent = no toast at all. The target stays designated (L resumes). */
  stop(reason: string, silent = false): void {
    if (this.id === null) return;
    const id = this.id;
    this.release(true);
    if (reason && !silent) this.ctx.events.emit('toast', { text: `🎯 ${reason}`, ms: 2200 });
    this.designated = id;
    this.designatedT = 0;
    this.ctx.events.emit('shootdown.phase', { phase: 'off', targetId: id, name: this.name, reason: silent ? '' : reason });
  }

  private release(clearId: boolean): void {
    const { ctx } = this;
    const wasCine = this.phase === 'cine';
    if (this.id !== null) this.ms.traffic.pinned.delete(this.id);
    if (clearId) this.id = null;
    if (this.flapsSet) {
      (ctx.planes as { flapsOverride?: number | null }).flapsOverride = null;
      this.flapsSet = false;
    }
    if (this.breathT >= 0) {
      this.breathT = -1;
      ctx.game.holdTimeScale('shootdown.breath', null);
    }
    if (wasCine) this.releaseCamera();
    this.phase = 'pursue';
  }

  private enter(phase: InterceptPhase): void {
    const prev = this.phase;
    this.phase = phase;
    if (phase === 'slot' || (phase === 'close' && prev === 'slot')) {
      // the slot window opening / closing again: same clock (one CLOSE timeout)
    } else this.t = 0;
    if (phase === 'close' && prev !== 'slot') {
      this.vInt = 0;
      this.slotT = 0;
      this.gapT = 0;
    }
    if (phase === 'cine') {
      this.cineT = 0;
      this.camSet = false;
      this.ctx.game.slowMo(0.6, CONFIG.missiles.intercept.cineS);
      this.ctx.events.emit('vibrate', { pattern: [30, 40, 30] });
    }
    if (this.id !== null) this.ctx.events.emit('shootdown.phase', { phase, targetId: this.id, name: this.name, reason: '' });
  }

  // ─────────────────────────────── fixed step: the autopilot ───────────────────────────────
  /** PlaneSystem's autopilot hook (every fixed step while flying): fill `out`, true = it flies this step. */
  fly(dt: number, pos: { x: number; y: number; z: number }, vel: { x: number; y: number; z: number }, out: AutopilotCmd): boolean {
    if (this.id === null || !this.flying) return false;
    const { ctx } = this;
    const P = ctx.planes;
    const type = P.currentType ?? null;
    const p = this.target(this.id);
    if (!p) {
      this.stop('TARGET LOST');
      return false;
    }
    if (!type || p.hit) return false; // update() ends it (TARGET DOWN / the kill)
    const C = CONFIG.missiles.intercept;
    const cfg = planeCfg(type);
    const stall = cfg.stallKmh / 3.6;
    const top = cfg.topKmh / 3.6;
    const vFloor = 1.25 * stall;
    // the target, live (its body this step; LOCAL)
    const b = isExt(p) ? null : this.ms.traffic.body(p as SkyPlane);
    if (b) b.translation(_pT); // Rapier writes into the target (no allocation)
    else _pT.copy(p.pos);
    _vT.copy(p.vel);
    const sp = _vT.length();
    if (sp > 5) _fT.copy(_vT).divideScalar(sp);
    else _fT.set(Math.sin(p.yaw), 0, Math.cos(p.yaw));
    let fx = _fT.x, fz = _fT.z;
    const fh = len2(fx, fz);
    if (fh < 1e-3) {
      fx = Math.sin(p.yaw);
      fz = Math.cos(p.yaw);
    } else {
      fx /= fh;
      fz /= fh;
    }
    const rx = -fz, rz = fx; // the right of its flight line (horizontal)
    _me.set(pos.x, pos.y, pos.z);
    _vm.set(vel.x, vel.y, vel.z);
    const vM = _vm.length();
    this.slow = sp < vFloor;
    const S = this.slotOverride ?? (this.slow ? C.slowSlot : C.slot);
    this.S = S;
    slotPoint(_pT, _fT, S, C.slotUp, _ps);
    // the ground under it: too low = nothing to slot behind (RAM it instead); low = the slot stays 120 m up
    const before = this.phase !== 'cine' && this.phase !== 'yours';
    const aglT = _pT.y - this.surface(_pT.x, _pT.z);
    if (before && aglT < C.lowAgl) {
      this.stop('TOO LOW — RAM IT? (map: 💥 Ram it)');
      return false;
    }
    if (aglT < C.lowSlotAgl) _ps.y = Math.max(_ps.y, this.surface(_ps.x, _ps.z) + C.lowSlotY);
    _rel.subVectors(_me, _pT);
    const r = _rel.length();
    const e = _a.subVectors(_ps, _me).dot(_fT);
    const along = _rel.x * fx + _rel.z * fz; // − = behind it
    const inCone = r > 1 && -_rel.dot(_fT) / r > Math.cos(C.coneDeg * DEG);
    // how well my (horizontal) flight path follows its line: 1 = same way, −1 = head-on
    const aligned = (_vm.x * fx + _vm.z * fz) / Math.max(1, len2(_vm.x, _vm.z));
    this.range = r;
    this.lastE = e;
    this.dv = vM - sp;
    this.slotErr = _me.distanceTo(_ps);
    this.t += dt;
    this.clock += dt;
    const aDec = C.brakeA;
    let bank = 0, gamma = 0, v = sp, brake = 0;

    if (this.phase === 'pursue') {
      const behind = along <= -0.3 * r;
      const sgn = _rel.x * rx + _rel.z * rz >= 0 ? 1 : -1; // my side of its line
      if (behind) {
        // lead pursuit of the slot: where it will be when I get there
        const tgo = Math.min(8, r / Math.max(60, vM - sp + 60));
        _aim.copy(_ps).addScaledVector(_vT, tgo);
        v = r > C.farR ? top : sp + profileSpeed(e, aDec);
      } else if ((_vm.x * fx + _vm.z * fz) > 0.6 * vM && sp > vFloor + 20) {
        // ahead of it, flying its way: slow down beside its line and let it pass (no loop in front of its nose)
        const ax = along + 3000;
        _aim.set(_pT.x + fx * ax + rx * sgn * C.passSide, _ps.y, _pT.z + fz * ax + rz * sgn * C.passSide);
        v = vFloor;
      } else {
        // in front of it / abeam: the conversion — a wide arc to its six on my side, never through it. Aim where
        // that point will be when I get there (it comes at me at the target's speed): a straight line in its frame,
        // so a head-on start passes ≈ 1.2 km × D / (D + 1.75 km) to the side
        _aim.copy(_pT).addScaledVector(_fT, -(S + C.convBehind));
        _aim.x += rx * sgn * C.convSide;
        _aim.z += rz * sgn * C.convSide;
        _k.subVectors(_aim, _me);
        const dc = Math.max(1, _k.length());
        const closingC = ((_vm.x - _vT.x) * _k.x + (_vm.y - _vT.y) * _k.y + (_vm.z - _vT.z) * _k.z) / dc;
        _aim.addScaledVector(_vT, clamp(dc / Math.max(60, closingC), 0, 20));
        // too close to its nose and not out to the side yet: break out sideways first (never within ≈ 400 m)
        const yl = _rel.x * rx + _rel.z * rz;
        if (r < C.passR && Math.abs(yl) < C.passMin && along > 0) {
          _aim.set(_me.x + rx * sgn * 3000 + (_vm.x / Math.max(1, vM)) * 600, _me.y + 60, _me.z + rz * sgn * 3000 + (_vm.z / Math.max(1, vM)) * 600);
        }
        v = r > C.farR && along < 0 ? top : clamp(sp + C.convPlus, 1.4 * stall, C.convTopFrac * top);
      }
      bank = this.bankTo(_aim, C.kHdg, C.bankMax * DEG);
      gamma = clamp(Math.atan2(_aim.y - _me.y, Math.max(1, len2(_aim.x - _me.x, _aim.z - _me.z))), -0.45, 0.45);
      const dV = Math.max(0, vM - sp);
      const rClose = Math.max(C.closeR, (dV * dV) / (2 * aDec) + 1000);
      // into the braking run only once roughly on its heading (a conversion can end inside the cone, still turning)
      if (r <= rClose && inCone && (aligned > 0.5 || r < 1500)) this.enter('close');
      else if (this.t > C.pursueMax) this.timeout(r, inCone);
    } else {
      // CLOSE / SLOT / CINE / the slot assist: hold the slot line
      const yl = _rel.x * rx + _rel.z * rz; // + = I am right of its line
      const ydot = (_vm.x - _vT.x) * rx + (_vm.z - _vT.z) * rz;
      const aLat = 9.81 * Math.tan(C.closeBank * DEG);
      let ydd = -Math.sign(yl) * Math.min(Math.sqrt(aLat * Math.abs(yl)), C.kLat * Math.abs(yl), 0.5 * vM);
      // a target slower than you can fly: S-turns (±35°, 8 s) while too fast, to stay behind it
      if (this.slow && vM > sp + 15) this.weaveT += dt;
      else this.weaveT = Math.max(0, this.weaveT - dt);
      if (this.slow && this.weaveT > 4 && this.phase !== 'cine') {
        this.weaveClock += dt;
        ydd += vM * Math.sin(C.weaveDeg * DEG) * Math.sin((2 * Math.PI * this.weaveClock) / C.weaveS);
      }
      bank = clamp(Math.atan2(C.kVel * (ydd - ydot), 9.81), -C.closeBank * DEG, C.closeBank * DEG);
      // height: toward the carrot (2 s of flight ahead on the slot line)
      const L = clamp(2 * vM, 400, 1200);
      carrot(_ps, _fT, e, L, _k);
      // far off its heading (after a break-off, a wide conversion): turn onto the carrot first, the sideways law after
      if (aligned < 0.3 && this.phase !== 'cine') bank = this.bankTo(_k, C.kHdg, C.bankMax * DEG);
      gamma = clamp(Math.atan2(_k.y - _me.y, Math.max(50, len2(_k.x - _me.x, _k.z - _me.z))), -0.45, 0.45);
      // speed: the braking curve onto the slot (+ the sideways part), a lead on the speed error, a slow integral
      let vd = len2(sp + profileSpeed(e, aDec), ydd);
      if (e < -60) {
        vd = sp - 40; // overshot: drop back
        brake = 1;
      }
      vd = clamp(vd, vFloor, top);
      if (aligned < 0.3 && this.phase !== 'cine') vd = clamp(sp + C.convPlus, 1.4 * stall, C.convTopFrac * top); // turn tight first
      if (Math.abs(e) < 150 && Math.abs(vM - vd) < 25) this.vInt = clamp(this.vInt + (vd - vM) * dt * C.kInt, -25, 25);
      v = vd + C.kLead * (vd - vM) + this.vInt;
      if (e >= -60) brake = clamp((vM - vd - 15) / 40, 0, 1);
      // too close and closing: break off (up and away), then come back
      const closing = -((_vm.x - _vT.x) * _rel.x + (_vm.y - _vT.y) * _rel.y + (_vm.z - _vT.z) * _rel.z);
      if (r < C.breakR && closing > 0 && this.phase !== 'cine') {
        gamma = 0.25;
        bank = (yl >= 0 ? 1 : -1) * 30 * DEG;
        v = sp - 30;
        brake = 1;
        if (this.clock - this.breakToastT > 3) {
          this.breakToastT = this.clock;
          ctx.events.emit('toast', { text: '⚠ BREAK', ms: 900 });
        }
      }
      if (this.phase === 'close' || this.phase === 'slot') this.slotWindow(dt, r, along, vM, sp);
      if (this.phase === 'close' && e < -S) this.enter('pursue'); // flew past it: around again
      else if ((this.phase === 'close' || this.phase === 'slot') && this.t > C.closeMax) this.timeout(r, inCone);
      if (this.phase === 'yours') this.assistT -= dt;
    }

    if (this.id === null) return false; // a timeout / the slot window ended it this step
    // terrain ahead: climb first, steer later
    const lt = C.terrainS;
    const gx = _me.x + _vm.x * lt, gz = _me.z + _vm.z * lt;
    if (_me.y + _vm.y * lt - this.surface(gx, gz) < C.terrainClear || _me.y - this.surface(_me.x, _me.z) < C.terrainClear * 0.6) {
      gamma = Math.max(gamma, 0.4);
      bank = clamp(bank, -0.35, 0.35);
      if (this.clock - this.terrainToastT > 4) {
        this.terrainToastT = this.clock;
        ctx.events.emit('toast', { text: '⛰ TERRAIN — pulling up', ms: 1200 });
      }
    }
    out.bank = bank;
    out.gamma = gamma;
    out.speed = clamp(v, 0.8 * vFloor, top);
    out.brake = brake;
    return true;
  }

  /** Bank toward a point: heading error (heading convention: + = it is to the right) × k, ≤ max. */
  private bankTo(aim: THREE.Vector3, k: number, max: number): number {
    const brg = Math.atan2(aim.x - _me.x, -(aim.z - _me.z));
    const hdg = Math.atan2(_vm.x, -_vm.z);
    return clamp(k * wrap(brg - hdg), -max, max);
  }

  /** SLOT: inside the window (or a slow target's relaxed one) long enough → CINE. */
  private slotWindow(dt: number, r: number, along: number, vM: number, sp: number): void {
    const C = CONFIG.missiles.intercept;
    const ang = vM > 1 && sp > 1 ? _vm.angleTo(_vT) : Math.PI;
    const inside = this.slow
      ? r < C.slowWin && along < 0 && Math.abs(_me.y - _ps.y) < 80
      : this.slotErr < C.slotWin && Math.abs(vM - sp) < C.slotDv && ang < C.slotDeg * DEG;
    if (inside) {
      this.slotT += dt;
      this.gapT = 0;
      if (this.phase === 'close') this.enter('slot');
    } else if (this.slotT > 0) {
      this.gapT += dt;
      if (this.gapT > C.slotGap) {
        this.slotT = 0;
        this.gapT = 0;
        if (this.phase === 'slot') this.enter('close');
      }
    }
    if (this.slotT >= (this.slow ? C.slowHold : C.slotHold)) this.enter('cine');
  }

  /** Too long: close enough behind it → the CINE anyway, else give up. */
  private timeout(r: number, inCone: boolean): void {
    if (inCone && r < CONFIG.missiles.intercept.forceR) this.enter('cine');
    else this.stop("COULDN'T CATCH IT");
  }

  /** Ground or water surface height (LOCAL): exact near the camera, natural terrain / sea level far away (Z02). */
  private surface(x: number, z: number): number {
    return skySurface(this.ctx, x, z);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    const realDt = Math.min(0.1, Math.max(0, ctx.engine.realDt));
    if (this.breathT >= 0) {
      this.breathT -= realDt;
      if (this.breathT < 0) ctx.game.holdTimeScale('shootdown.breath', null);
    }
    if (this.id === null) {
      if (this.designated !== null) {
        this.designatedT += realDt;
        const p = this.target(this.designated);
        if (!p || p.hit || this.designatedT > 25) this.designated = null;
      }
      return;
    }
    const P = ctx.planes;
    // my plane broken / the game moved on: silently off
    if (ctx.game.state !== 'driving' || ctx.game.mode !== 'plane' || !P.active || P.crashed || !P.currentTracked?.body || ctx.replay.active || this.ms.controlling || ctx.walker.active || !this.engineOk()) {
      this.stop('', true);
      return;
    }
    const p = this.target(this.id);
    if (!p) {
      this.stop('TARGET LOST');
      return;
    }
    const C = CONFIG.missiles.intercept;
    if (p.hit) {
      if (this.phase === 'yours' && this.handT <= C.killWindow) this.kill(p);
      else if (this.phase === 'yours') this.stop('', true);
      else this.stop('TARGET DOWN');
      return;
    }
    if (this.phase !== 'yours' && this.phase !== 'cine' && !isExt(p) && this.ms.nukeInbound(p as SkyPlane)) {
      const id = p.id;
      this.stop('NUKE INBOUND — watching it from a safe distance');
      this.ms.watchPlane(id);
      return;
    }
    // flaps for a target slower than you can fly
    const wantFlaps = this.slow && this.flying && this.phase !== 'pursue';
    if (wantFlaps !== this.flapsSet) {
      (P as { flapsOverride?: number | null }).flapsOverride = wantFlaps ? 1 : null;
      this.flapsSet = wantFlaps;
    }
    if (this.phase === 'cine') {
      this.cineT += realDt;
      this.cineCam(p, realDt);
      if (this.cineT >= C.cineS) this.handover(p);
      return;
    }
    if (this.phase === 'yours') {
      this.handT += dt;
      if (this.assistT > 0) {
        const s = ctx.input.state;
        if (Number.isNaN(this.thrSet0) && ctx.input.enabled) this.thrSet0 = s.throttleSet;
        const thr = s.throttleAxis !== 0 || (!Number.isNaN(this.thrSet0) && s.throttleSet >= 0 && Math.abs(s.throttleSet - this.thrSet0) > 0.03);
        if ((P.pilotInput ?? 0) > C.assistOff || thr) this.assistT = 0;
      }
      this.breathCheck(p);
      if (this.handT > C.yoursS) this.stop('', true);
      return;
    }
    // before the handover: a firm stick takes the plane back (the target stays designated: L resumes)
    if ((P.pilotInput ?? 0) > C.pilotOff) {
      this.pilotT += realDt;
      if (this.pilotT > C.pilotOffS) this.stop('AUTOPILOT OFF · L / SHOOT DOWN resumes');
    } else this.pilotT = 0;
  }

  private engineOk(): boolean {
    const E = this.ctx.planes.state.engines;
    for (let i = 0; i < E.length; i++) if (E[i].status === 'ok') return true;
    return E.length === 0;
  }

  /** CINE: a slow over-the-shoulder shot past your canopy, the lens closing in on the target, then back out. */
  private cineCam(p: InterceptTarget, dt: number): void {
    const { ctx } = this;
    const vis = ctx.planes.visual;
    if (!vis) return;
    const C = CONFIG.missiles.intercept;
    const cam = ctx.engine.camera;
    const root = vis.root;
    _f.set(0, 0, 1).applyQuaternion(root.quaternion);
    if (!this.camSet) this.camDir.copy(_f);
    else this.camDir.lerp(_f, 1 - Math.exp(-dt / 0.35)).normalize();
    const fm = this.camDir;
    _side.set(-fm.z, 0, fm.x);
    if (_side.lengthSq() < 1e-4) _side.set(1, 0, 0);
    _side.normalize();
    const len = clamp(vis.dims.length, 8, 30);
    _eye.copy(root.position).addScaledVector(fm, -1.4 * len).addScaledVector(UP, 0.45 * len).addScaledVector(_side, 0.35 * len);
    const gy = this.surface(_eye.x, _eye.z) + 2;
    if (_eye.y < gy) _eye.y = gy;
    const look = this.lookOf(p);
    const d = Math.max(1, _eye.distanceTo(look));
    const fit = Math.max(C.cineMinFov, (2 * Math.atan((this.spanOf(p) * 2.2 * 0.5) / d)) / DEG);
    const zoomS = Math.max(0.5, C.cineS - 0.4);
    const T = this.cineT;
    const fov = T < zoomS ? 55 + (fit - 55) * smoothstep(0, 1, T / zoomS) : fit + (60 - fit) * smoothstep(0, 1, (T - zoomS) / 0.4);
    this.camSet = true;
    cam.position.copy(_eye);
    _m.lookAt(_eye, look, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    if (Math.abs(cam.fov - fov) > 1e-3) {
      cam.fov = fov;
      cam.updateProjectionMatrix();
    }
    cam.updateMatrixWorld();
  }

  private releaseCamera(): void {
    const { ctx } = this;
    const cam = ctx.engine.camera;
    cam.fov = 60;
    cam.updateProjectionMatrix();
    try {
      ctx.cameraRig.snap();
    } catch {
      /* camera not ready */
    }
  }

  /** HANDOVER: the stick is yours (a 2 s slot assist holds it steady), the target locked, the right gun up. */
  private handover(p: InterceptTarget): void {
    const { ctx } = this;
    const C = CONFIG.missiles.intercept;
    this.releaseCamera();
    this.enter('yours');
    this.handT = 0;
    this.assistT = C.assistS;
    this.breathDone = false;
    this.thrSet0 = NaN; // read on the first frame with input back on (the CINE had it off: it reads -1 there)
    const W = ctx.weapons;
    if (W) {
      try {
        // the cannon up close, the heat-seeker further out (select() resets locks: lock after it)
        const prefs = this.range < 600 ? ['cannon', 'minigun', 'mg'] : ['aam', 'homing'];
        const defs = W.defs ?? [];
        let done = false;
        for (const pre of prefs) {
          // P03: this jet's own cannon (the loadout) before any other def with the prefix
          const own = W.loadout?.slots.find((s) => s.def.id === pre || s.def.id.startsWith(pre));
          if (own && W.select(own.def.id)) {
            done = true;
            break;
          }
          for (const d of defs) {
            if (d.id !== pre && !d.id.startsWith(pre)) continue;
            if (W.select(d.id)) {
              done = true;
              break;
            }
          }
          if (done) break;
        }
        _targets.length = 0;
        W.targets(this.lookOf(p), Math.max(80, this.spanOf(p)), _targets);
        let t: WeaponTarget | null = null;
        const ext = isExt(p) ? p.lockKey : '';
        for (const x of _targets) if (ext ? x.key === ext : x.skyId === p.id) t = x;
        if (t) W.lockTarget(t);
        _targets.length = 0;
      } catch {
        /* weapons busy */
      }
    }
    ctx.events.emit('toast', { text: `🎯 YOUR CONTROLS · ${this.name} · ${Math.round(this.range)} m · LOCKED`, ms: 2400 });
    ctx.events.emit('vibrate', { pattern: [20, 30, 60] });
  }

  /** The "breath" beat: the first time the pipper settles on the target after the handover, 0.15 s at 10 % speed. */
  private breathCheck(p: InterceptTarget): void {
    if (this.breathDone || this.handT < 0.3 || this.handT > 8) return;
    const s = this.ctx.planes.state;
    const look = this.lookOf(p);
    const r = s.position.distanceTo(look);
    if (r < 1 || r > 1500) return;
    // where the cannon's rounds (≈ 1 km/s) meet it
    _a.subVectors(look, s.position).addScaledVector(p.vel, r / 1000).addScaledVector(s.velocity, -r / 1000).normalize();
    if (_a.dot(s.forward) < Math.cos(1.2 * DEG)) return;
    this.breathDone = true;
    this.breathT = 0.15;
    this.ctx.game.holdTimeScale('shootdown.breath', 0.1);
    this.thump();
    this.ctx.events.emit('shootdown.breath', { targetId: p.id });
    this.ctx.events.emit('vibrate', { pattern: [40, 120, 30] });
  }

  /** A heartbeat (lub-dub) on the game's AudioContext. TODO(F11): F11's heartbeat cue replaces it when it lands. */
  private thump(): void {
    const ac = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!ac || ac.state !== 'running') return;
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    if (lvl < 0.01) return;
    const t0 = ac.currentTime;
    const beat = (at: number, f0: number, g: number) => {
      const o = ac.createOscillator();
      const gn = ac.createGain();
      o.type = 'sine';
      o.frequency.setValueAtTime(f0, t0 + at);
      o.frequency.exponentialRampToValueAtTime(f0 * 0.55, t0 + at + 0.16);
      gn.gain.setValueAtTime(0.0001, t0 + at);
      gn.gain.exponentialRampToValueAtTime(Math.max(0.001, 0.95 * g * lvl), t0 + at + 0.012);
      gn.gain.exponentialRampToValueAtTime(0.0001, t0 + at + 0.24);
      o.connect(gn).connect(ac.destination);
      o.start(t0 + at);
      o.stop(t0 + at + 0.26);
    };
    beat(0, 64, 1);
    beat(0.2, 52, 0.7);
  }

  /** The target went down within the kill window: slow-mo, HIT PLANE CAM on offer (chip / C), the F12 hook. */
  private kill(p: InterceptTarget): void {
    const { ctx } = this;
    const since = this.handT;
    const name = this.name;
    const id = p.id;
    this.stop('', true);
    this.designated = null;
    ctx.game.slowMo(0.35, 1.6);
    ctx.events.emit('shootdown.kill', { targetId: id, name, sinceHandover: since });
    ctx.events.emit('toast', { text: `💥 SPLASH · ${name} down · C = HIT PLANE CAM`, ms: 3000 });
    ctx.events.emit('vibrate', { pattern: [80, 40, 160] });
  }

  dispose(): void {
    this.stop('', true);
  }
}
