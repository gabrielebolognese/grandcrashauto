import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { ShipHold } from '../ships/types';
import { FREEZE_TOP } from './hooks';
import type { SeaIce } from './SeaIce';
import type { Chunks } from './Shatter';
import { boomSound, crack } from './sound';

/**
 * T4-N09 · ships locked in the ice: every real ship (SH01) inside the front within 2.5 km of you is taken off its rail
 * with `ships.grab` (kinematic, held exactly where the ice caught it, heeled by its current roll) and a crust of ice
 * blocks heaps up round its waterline (static instances in the ridge pool). Thaw = `release` (it floats on, or sails
 * off once upright) and the heap tumbles; flash thaw = the crust bursts and the hull gets a little shove.
 */

interface Lock {
  id: string;
  hold: ShipHold;
  slots: number[];
  /** LOCAL centre (heap clear) */
  x: number;
  z: number;
  r: number;
  releaseAt: number;
}

const _t = { x: 0, y: 0, z: 0 };
const _q = { x: 0, y: 0, z: 0, w: 1 };
const _p = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _qq = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const MAX = 8;

export class ShipLock {
  private locks: Lock[] = [];
  private clock = 0;
  private skip = new Set<string>();

  constructor(private ctx: GameContext, private sea: SeaIce, private chunks: Chunks) {}

  get count(): number {
    return this.locks.length;
  }

  /** ~1 Hz while freezing: lock the ships the ice holds. `inside(ax, az)` = ABSOLUTE point inside the front. */
  scan(px: number, pz: number, inside: (ax: number, az: number) => boolean): void {
    const S = this.ctx.ships;
    if (!S?.grab || this.locks.length >= MAX) return;
    const o = this.ctx.origin.offset;
    const pax = px + o.x, paz = pz + o.z;
    let list;
    try {
      list = S.list();
    } catch {
      return;
    }
    for (const sh of list) {
      if (this.locks.length >= MAX) break;
      if (!sh.body || sh.state === 'far' || sh.state === 'held' || sh.state === 'driven' || sh.state === 'sinking' || this.skip.has(sh.id)) continue;
      if ((sh.ax - pax) ** 2 + (sh.az - paz) ** 2 > 2500 * 2500 || !inside(sh.ax, sh.az)) continue;
      if (S.driving && S.driving.id === sh.id) continue;
      let hold: ShipHold | null = null;
      try {
        hold = S.grab(sh.id);
      } catch (err) {
        reportError('[deepfreeze] ship grab', err);
      }
      if (!hold) {
        this.skip.add(sh.id);
        continue;
      }
      try {
        hold.body.setLinvel({ x: 0, y: 0, z: 0 }, false);
        hold.body.setAngvel({ x: 0, y: 0, z: 0 }, false);
      } catch {
        /* kinematic */
      }
      const spec = S.specs[sh.type];
      const lock: Lock = { id: sh.id, hold, slots: [], x: 0, z: 0, r: 0, releaseAt: -1 };
      this.heap(lock, spec?.L ?? 60, spec?.B ?? 14);
      this.locks.push(lock);
      _p.set(lock.x, 0, lock.z);
      crack(this.ctx, _p, 1.3);
      boomSound(this.ctx, _p, 0.8);
    }
  }

  /** Ice blocks round the waterline ellipse of the hull (LOCAL, body frame yaw). */
  private heap(lock: Lock, L: number, B: number): void {
    const b = lock.hold.body;
    const t = b.translation(_t);
    const r = b.rotation(_q);
    _qq.set(r.x, r.y, r.z, r.w);
    _e.setFromQuaternion(_qq, 'YXZ');
    const yaw = _e.y;
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    lock.x = t.x;
    lock.z = t.z;
    lock.r = L * 0.6 + 10;
    let level = 0;
    try {
      const top = this.sea.topAt(t.x, t.z);
      level = top === top ? top : FREEZE_TOP;
    } catch {
      level = FREEZE_TOP;
    }
    const a = L * 0.5 + 2.5, c = B * 0.5 + 2.5;
    const per = Math.PI * (3 * (a + c) - Math.sqrt((3 * a + c) * (a + 3 * c)));
    const n = Math.min(90, Math.max(16, Math.round(per / 3)));
    for (let k = 0; k < n; k++) {
      const th = (k / n) * Math.PI * 2;
      const j = 1 + 0.15 * Math.sin(k * 7.13);
      const lx = Math.sin(th) * c * j, lz = Math.cos(th) * a * j;
      // body frame (bow +Z) → world (yaw about +Y)
      const wx = t.x + lx * cy + lz * sy, wz = t.z - lx * sy + lz * cy;
      const sz = 1.4 + 1.6 * Math.abs(Math.sin(k * 3.7));
      _p.set(wx, level + sz * 0.2, wz);
      _e.set(Math.sin(k) * 0.6, k * 1.3, Math.cos(k * 1.7) * 0.6);
      _qq.setFromEuler(_e);
      _s.set(sz, sz * 0.7, sz);
      _m.compose(_p, _qq, _s);
      const v = 0.86 + 0.12 * Math.abs(Math.sin(k * 5.1));
      _c.setRGB(v * 0.93, v * 0.97, 1);
      const s = this.sea.ridgePool.add(_m, _c);
      if (s < 0) break;
      lock.slots.push(s);
    }
  }

  /** Thaw: each ship lets go when `when(x, z)` (s from now) comes. Flash: all now with a shove + bursting crusts. */
  thaw(when: ((x: number, z: number) => number) | null): void {
    for (const l of this.locks) {
      if (!when) this.free(l, true);
      else if (l.releaseAt < 0) l.releaseAt = this.clock + Math.max(0, when(l.x, l.z));
    }
    if (!when) this.locks.length = 0;
  }

  update(dt: number): void {
    this.clock += dt;
    for (let i = this.locks.length - 1; i >= 0; i--) {
      const l = this.locks[i];
      if (!l.hold.active) {
        this.dropHeap(l, false);
        this.locks.splice(i, 1);
        continue;
      }
      if (l.releaseAt >= 0 && this.clock >= l.releaseAt) {
        this.free(l, false);
        this.locks.splice(i, 1);
      }
    }
  }

  private free(l: Lock, flash: boolean): void {
    try {
      if (l.hold.active) l.hold.release({ x: flash ? (Math.random() - 0.5) * 3 : 0, y: 0, z: flash ? (Math.random() - 0.5) * 3 : 0 }, { x: 0, y: 0, z: 0 });
    } catch (err) {
      reportError('[deepfreeze] ship release', err);
    }
    this.dropHeap(l, flash);
  }

  private dropHeap(l: Lock, burst: boolean): void {
    for (const s of l.slots) {
      if (burst && Math.random() < 0.35) {
        this.sea.ridgePool.getPosition(s, _p);
        this.chunks.burst(_p.x, _p.y + 0.5, _p.z, 1, 3, 0, 4, 0, _p.y - 0.5, 1.2);
      }
      this.sea.ridgePool.remove(s);
    }
    l.slots.length = 0;
  }

  /** Release every ship now (cleanup / a new freeze). */
  releaseAll(): void {
    for (const l of this.locks) this.free(l, false);
    this.locks.length = 0;
    this.skip.clear();
  }

  onOriginShift(dx: number, dz: number): void {
    for (const l of this.locks) {
      l.x -= dx;
      l.z -= dz;
    }
  }
}
