import * as THREE from 'three';
import RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { len2 } from '../../npc/nogc';
import { HERO } from './config';
import { HIP } from './Controller';
import { kindOf } from './Targeting';
import type { HeroTargetKind } from './types';

const DEG = Math.PI / 180;
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _cp = { x: 0, y: 0, z: 0 };
const _bt = { x: 0, y: 0, z: 0 };
const _bw = { x: 0, y: 0, z: 0 };
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();

/** A melee target found near the hero. */
export interface MeleeHit {
  kind: HeroTargetKind;
  /** LOCAL contact / centre point. */
  readonly point: THREE.Vector3;
  distance: number;
  /** Collider handle (cars, buildings, props, planes), -1 for people. */
  col: number;
}

/** What the hero system lets Melee drive. */
export interface MeleeHost {
  readonly ctx: GameContext;
  readonly center: THREE.Vector3;
  readonly yaw: number;
  readonly pitch: number;
  strikeFx(kind: 'jab' | 'kick', at: THREE.Vector3, dir: THREE.Vector3, power: number, faceYaw: number): void;
  /** Fly to a point, then call back (lunge). */
  lungeTo(point: THREE.Vector3, then: () => void): void;
}

/**
 * H01 · basic melee (H03 deepens it into combos): FIRE with a target within 3.5 m and 70° = alternating jabs, every
 * third hit a kick. People fly as C03 ragdolls at 25 m/s, cars / trucks take mass × 22 m/s + a roll (traffic wakes up
 * first), buildings / props / planes / volcanoes take a D01 impact (radius 3) at the fist. No target in reach but one
 * within 45 m in front: Kestrel lunges to it first.
 */
export class Melee {
  private combo = 0;
  private lastT = -9;
  private ball: RAPIER_T.Ball | null = null;
  private carBest = -1;
  private carCol = -1;
  private readonly carC = new THREE.Vector3();
  private dirX = 0;
  private dirZ = 1;
  private cosMin = 0;
  private qc = new THREE.Vector3();
  readonly hit: MeleeHit = { kind: 'ground', point: new THREE.Vector3(), distance: 0, col: -1 };
  /** Counts (status). */
  punches = 0;
  private readonly carFn = (col: RAPIER_T.Collider): boolean => {
    const tag = this.ctx.physics.tagOf(col.handle);
    if (tag?.kind !== 'parkedCar') return true;
    const b = col.parent();
    const t = b ? b.translation(_bt) : col.translation(_bt);
    const dx = t.x - this.qc.x, dz = t.z - this.qc.z;
    const d = len2(dx, dz);
    if (this.cosMin > -1 && d > 0.5 && (dx * this.dirX + dz * this.dirZ) / d < this.cosMin) return true;
    if (this.carBest < 0 || d < this.carBest) {
      this.carBest = d;
      this.carCol = col.handle;
      this.carC.set(t.x, t.y, t.z);
    }
    return true;
  };
  private readonly rayGroups = groups(G.PLAYER, G.WORLD | G.PARKED | G.PLANE | G.PROP);

  constructor(private ctx: GameContext) {}

  /** The nearest car (collider tag parkedCar: parked, traffic, fleet) within r inside the cone; -1 = none. */
  nearestCar(center: THREE.Vector3, r: number, dirX: number, dirZ: number, cosMin: number, out: THREE.Vector3): number {
    const world = this.ctx.physics.world;
    if (!world) return -1;
    if (!this.ball) this.ball = new RAPIER.Ball(r);
    else this.ball.radius = r;
    this.carBest = -1;
    this.carCol = -1;
    this.qc.copy(center);
    this.dirX = dirX;
    this.dirZ = dirZ;
    this.cosMin = cosMin;
    _cp.x = center.x;
    _cp.y = center.y;
    _cp.z = center.z;
    try {
      world.intersectionsWithShape(_cp, _rot, this.ball, this.carFn, undefined, groups(G.ALL, G.PARKED));
    } catch {
      return -1;
    }
    if (this.carBest >= 0) out.copy(this.carC);
    return this.carBest;
  }

  get lastCarCollider(): number {
    return this.carCol;
  }

  /** Find a punchable target within r (m) inside the half-cone (deg) around the aim. */
  find(h: MeleeHost, r: number, halfDeg: number): MeleeHit | null {
    const ctx = this.ctx;
    const c = h.center;
    const fx = Math.sin(h.yaw), fz = Math.cos(h.yaw);
    const cosMin = Math.cos(halfDeg * DEG);
    const hit = this.hit;
    let best = Infinity;
    // people
    const dp = ctx.npcs.nearestPerson?.(c.x, c.y - HIP + 1, c.z, r, fx, fz, cosMin, _p) ?? -1;
    if (dp >= 0 && dp < best) {
      best = dp;
      hit.kind = 'npc';
      hit.point.set(_p.x, _p.y + 1.1, _p.z);
      hit.distance = dp;
      hit.col = -1;
    }
    // cars
    const dc = this.nearestCar(c, r + 2.2, fx, fz, cosMin, _d);
    if (dc >= 0 && dc - 1.8 < best) {
      best = Math.max(0, dc - 1.8);
      hit.kind = 'car';
      hit.point.copy(_d);
      hit.distance = best;
      hit.col = this.carCol;
    }
    if (best < Infinity) return hit;
    // anything solid along the aim (walls, props, planes, the ground below a dive)
    const world = ctx.physics.world;
    if (!world) return null;
    const cp = Math.cos(h.pitch);
    _ray.origin.x = c.x;
    _ray.origin.y = c.y + 0.35;
    _ray.origin.z = c.z;
    _ray.dir.x = fx * cp;
    _ray.dir.y = Math.sin(h.pitch);
    _ray.dir.z = fz * cp;
    try {
      const rh = world.castRay(_ray, r + 0.6, true, undefined, this.rayGroups);
      if (rh) {
        const t = rh.timeOfImpact;
        hit.kind = kindOf(ctx.physics.tagOf(rh.collider.handle)?.kind);
        hit.point.set(_ray.origin.x + _ray.dir.x * t, _ray.origin.y + _ray.dir.y * t, _ray.origin.z + _ray.dir.z * t);
        hit.distance = t;
        hit.col = rh.collider.handle;
        return hit;
      }
    } catch {
      /* world rebuilt */
    }
    return null;
  }

  /**
   * FIRE: strike something within reach (true), or lunge to something within lungeReach in front (true), else false
   * (the caller fires a ki shot instead). `lunge` false = only what is in reach.
   */
  fire(h: MeleeHost, lunge: boolean): boolean {
    const t = this.find(h, HERO.punchReach, HERO.punchConeDeg / 2);
    if (t) {
      this.strike(h, t);
      return true;
    }
    if (!lunge) return false;
    const far = this.find(h, HERO.lungeReach, 14);
    if (!far || (far.kind !== 'npc' && far.kind !== 'car')) return false;
    const goal = far.point;
    _d.subVectors(goal, h.center);
    const l = _d.length();
    if (l < 1) return false;
    // stop just short of it, then punch whatever is there
    const stop = far.kind === 'car' ? 2.6 : 1.2;
    _p.copy(goal).addScaledVector(_d, -stop / l);
    _p.y = Math.max(_p.y, goal.y);
    h.lungeTo(_p, () => {
      const again = this.find(h, HERO.punchReach + 1, 80);
      if (again) this.strike(h, again);
    });
    return true;
  }

  /** Strike a found target now (combo: jab L, jab R, kick). */
  strike(h: MeleeHost, t: MeleeHit): void {
    const ctx = this.ctx;
    const now = ctx.engine.time;
    if (now - this.lastT > 0.9) this.combo = 0;
    this.lastT = now;
    const n = this.combo++ % 3;
    const kick = n === 2;
    const power = kick ? 1 : 0.6;
    _d.subVectors(t.point, h.center);
    _d.y = 0;
    let l = _d.length();
    if (l < 1e-3) {
      _d.set(Math.sin(h.yaw), 0, Math.cos(h.yaw));
      l = 1;
    } else _d.multiplyScalar(1 / l);
    const faceYaw = Math.atan2(_d.x, _d.z);
    // contact point: the fist reaches toward the target from the chest
    _p.copy(h.center).addScaledVector(_d, Math.min(t.distance + 0.4, 1.1));
    _p.y = Math.min(Math.max(t.point.y, h.center.y - 0.6), h.center.y + 0.6);
    try {
      switch (t.kind) {
        case 'npc': {
          const sp = HERO.personLaunch * (kick ? 1.3 : 1);
          ctx.npcs.ragdollHit?.(t.point.x, t.point.y, t.point.z, 1.3, _d.x * sp, kick ? 13 : 6, _d.z * sp);
          break;
        }
        case 'car':
          this.hitCar(t.col, t.point, _d, kick);
          break;
        default:
          ctx.damage?.apply({ position: _p, radius: 3, impulse: kick ? 16 : 10, kind: 'impact', source: 'hero.punch', dir: _d, collider: t.col >= 0 ? t.col : undefined });
      }
      // bodies already lying / flying there get juggled
      ctx.ragdolls?.impulseAt(_p, 1.8, kick ? 18 : 12, 0.6);
    } catch (err) {
      reportError('[hero] punch failed', err);
    }
    this.punches++;
    h.strikeFx(kick ? 'kick' : 'jab', _p, _d, power, faceYaw);
  }

  /** A car / truck: wake traffic, then mass × 22 m/s along the punch (a bit up) + a roll; D01 dents it. */
  hitCar(col: number, at: THREE.Vector3, dir: THREE.Vector3, kick: boolean): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world || col < 0) return;
    const c = world.getCollider(col);
    if (!c) return;
    let body = c.parent();
    if (body && !body.isDynamic()) {
      ctx.features.traffic?.wake(col);
      body = c.parent();
    }
    try {
      ctx.damage?.apply({ position: at, radius: 2.5, impulse: kick ? 14 : 9, kind: 'impact', source: 'hero.punch', dir, collider: col, push: false });
    } catch (err) {
      reportError('[hero] car dent failed', err);
    }
    if (!body || !body.isDynamic()) return;
    const m = body.mass();
    const dv = HERO.carDv * (kick ? 1.35 : 1);
    body.wakeUp();
    body.applyImpulse({ x: dir.x * dv * m, y: (kick ? 0.55 : 0.32) * dv * m, z: dir.z * dv * m }, true);
    const w = body.angvel(_bw);
    const spin = kick ? 5.5 : 3.2;
    // roll about the horizontal axis across the punch (end over end for a kick)
    body.setAngvel({ x: w.x + dir.z * spin, y: w.y + (Math.random() - 0.5) * 2, z: w.z - dir.x * spin }, true);
  }
}
