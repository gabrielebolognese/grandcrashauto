import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { steer } from '../../missiles/guidance';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { REACT } from './config';

interface Jet {
  id: number;
  t: number;
  hold: number;
  heading: number;
  gamma: number;
  bank: number;
  speed: number;
  dir: THREE.Vector3;
  aim: THREE.Vector3 | null;
  aimName: string;
  done: boolean;
  ctrl: (p: SkyPlane, b: RAPIER_T.RigidBody, dt: number) => void;
}

const ZERO = { x: 0, y: 0, z: 0 };
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _prev = new THREE.Vector3();
const _bt = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const GUIDE = { terminal: 90, turnRate: 0.3, closeTurn: 1.4, closeRange: 1800, lead: 0, minSpeed: 60 };

/**
 * C08 · pilotless jets (P04 `skyTraffic.control`): after an ejection the empty jet holds its course 10–20 s (wings
 * level, sinking a little), then noses over into the nearest building, tower or crowd within 3 km (H05-style
 * guidance: the missiles' `steer`, a turn-rate limit that tightens close in) and ends in a total breakup there.
 * Near you the real colliders and the breakup make the crash; far away the controller ends it at the aim point /
 * the ground. Controlled planes skip AirTraffic's own steering; `markHit` (any hit) clears the controller.
 */
export class Pilotless {
  readonly jets: Jet[] = [];
  made = 0;
  crashed = 0;

  constructor(private ctx: GameContext) {}

  /** Fly sky plane `id` with nobody at the controls. */
  take(id: number): boolean {
    const sky = this.ctx.skyTraffic;
    const p = sky?.byId(id);
    if (!sky || !p || p.gone || p.hit) return false;
    const old = this.jets.findIndex((j) => j.id === id);
    if (old >= 0) this.jets.splice(old, 1);
    const E = REACT.eject;
    const v = p.vel;
    const sp = Math.max(80, v.length() || p.speed);
    const j: Jet = {
      id, t: 0, hold: E.pilotlessMin + Math.random() * Math.max(0, E.pilotlessMax - E.pilotlessMin),
      heading: Math.atan2(v.x, v.z), gamma: Math.asin(THREE.MathUtils.clamp(v.y / sp, -1, 1)), bank: 0, speed: sp,
      dir: new THREE.Vector3().copy(v).normalize(), aim: null, aimName: '', done: false, ctrl: () => {},
    };
    if (j.dir.lengthSq() < 0.5) j.dir.set(Math.sin(p.yaw), 0, Math.cos(p.yaw));
    j.ctrl = (pl, b, dt) => this.fly(j, pl, b, dt);
    if (!sky.control(id, j.ctrl)) return false;
    this.jets.push(j);
    this.made++;
    return true;
  }

  update(): void {
    const sky = this.ctx.skyTraffic;
    for (let i = this.jets.length - 1; i >= 0; i--) {
      const j = this.jets[i];
      const p = sky?.byId(j.id) ?? null;
      if (!p || p.gone || p.hit || j.done || p.ctrl !== j.ctrl) this.jets.splice(i, 1);
    }
  }

  private fly(j: Jet, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    j.t += dt;
    const t = b.translation(_bt);
    _p.set(t.x, t.y, t.z);
    const gy = this.groundY(t.x, t.z);
    if (t.y < gy + 2) {
      this.crash(j, p);
      return;
    }
    if (j.t < j.hold) {
      // nobody at the stick: wings level, the nose sags slowly
      j.gamma += (-0.05 - j.gamma) * Math.min(1, dt * 0.3);
      j.bank += (Math.sin(j.t * 0.7) * 0.08 - j.bank) * Math.min(1, dt);
      j.heading += j.bank * 0.05 * dt;
      const cg = Math.cos(j.gamma);
      j.dir.set(Math.sin(j.heading) * cg, Math.sin(j.gamma), Math.cos(j.heading) * cg);
    } else {
      if (!j.aim) this.pickTarget(j, _p);
      const aim = j.aim!;
      const dist = _p.distanceTo(aim);
      if (dist < 14) {
        this.crash(j, p);
        return;
      }
      _prev.copy(j.dir);
      steer(j.dir, _p, j.speed, aim, null, dist, dt, GUIDE);
      // diving: it speeds up; the bank follows the turn
      j.speed = Math.min(340, j.speed + Math.max(0, -j.dir.y) * 9.81 * dt);
      const turn = (_prev.x * j.dir.z - _prev.z * j.dir.x) / Math.max(1e-4, dt);
      j.bank += (THREE.MathUtils.clamp(-turn * 1.2, -1.3, 1.3) - j.bank) * Math.min(1, dt * 2);
      j.heading = Math.atan2(j.dir.x, j.dir.z);
      j.gamma = Math.asin(THREE.MathUtils.clamp(j.dir.y, -1, 1));
    }
    _lv.x = j.dir.x * j.speed;
    _lv.y = j.dir.y * j.speed;
    _lv.z = j.dir.z * j.speed;
    _e.set(-j.gamma, j.heading, -j.bank);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    b.setAngvel(ZERO, true);
    b.setLinvel(_lv, true);
    p.vel.set(_lv.x, _lv.y, _lv.z);
    p.yaw = j.heading;
    p.speed = j.speed;
    p.bank = -j.bank;
    p.alt = t.y;
  }

  /** The nearest building (taller = nearer), tower or crowd within targetR; else the ground 1.5 km ahead. */
  private pickTarget(j: Jet, pos: THREE.Vector3): void {
    const { ctx } = this;
    const R = REACT.eject.targetR;
    let best = Infinity;
    const aim = (j.aim = new THREE.Vector3());
    const bl = ctx.world.data?.buildings;
    if (bl) {
      for (let i = 0; i < bl.length; i++) {
        const b = bl[i];
        const d = len2(b.x - pos.x, b.z - pos.z);
        if (d > R) continue;
        const s = d - b.h * 4;
        if (s < best) {
          best = s;
          aim.set(b.x, b.y + b.h * 0.7, b.z);
          j.aimName = 'a building';
        }
      }
    }
    const o = ctx.origin.offset;
    const towers = ctx.towers?.pois;
    if (towers) {
      for (const t of towers) {
        const tp = t.pose.position;
        const d = len2(tp.x - pos.x, tp.z - pos.z);
        if (d > R) continue;
        const s = d - 600;
        if (s < best) {
          best = s;
          const h = ctx.towers?.aimAt(tp.x + o.x, tp.z + o.z);
          aim.set(tp.x, Number.isFinite(h) && h !== null ? h! : this.groundY(tp.x, tp.z) + 60, tp.z);
          j.aimName = t.name;
        }
      }
    }
    const spots = ctx.npcs.crowdSpots?.();
    if (spots) {
      for (const c of spots) {
        const d = len2(c.x - pos.x, c.z - pos.z);
        if (d > R) continue;
        const s = d - 150 - c.count;
        if (s < best) {
          best = s;
          aim.set(c.x, this.groundY(c.x, c.z) + 1, c.z);
          j.aimName = c.concert ? 'the concert' : 'a crowd';
        }
      }
    }
    if (best === Infinity) {
      const x = pos.x + Math.sin(j.heading) * 1500, z = pos.z + Math.cos(j.heading) * 1500;
      aim.set(x, this.groundY(x, z), z);
      j.aimName = 'the ground';
    }
  }

  private crash(j: Jet, p: SkyPlane): void {
    if (j.done) return;
    j.done = true;
    p.down = true;
    this.crashed++;
    try {
      this.ctx.skyTraffic?.markHit(p);
      this.ctx.breakup.explodeTotal(p.tracked);
    } catch {
      /* already in pieces */
    }
  }

  shift(delta: THREE.Vector3): void {
    for (const j of this.jets) j.aim?.sub(delta);
  }

  /** Give every jet back to the sky (dispose). */
  release(): void {
    const sky = this.ctx.skyTraffic;
    for (const j of this.jets) {
      try {
        if (sky?.byId(j.id)?.ctrl === j.ctrl) sky.control(j.id, null);
      } catch {
        /* gone */
      }
    }
    this.jets.length = 0;
  }

  private groundY(x: number, z: number): number {
    let g = 0;
    try {
      const v = this.ctx.world.groundHeightAt(x, z);
      g = Number.isFinite(v) ? v : 0;
    } catch {
      g = 0;
    }
    return Math.max(g, CONFIG.world.waterLevel ?? 0);
  }
}
