import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle } from '../fleet/types';
import { CLING } from './config';
import { Clinger, type ClingHost } from './Grip';

/**
 * T6-N11 · "Follow me": the player's breadcrumb trail (LOCAL positions + normals every 2 m, ring of 600, shifted on
 * originShift) and up to 12 followers: real V01 fleet cars (nearby fleet cars, R04 traffic cars swapped for fleet cars
 * in place, topped up with cars dropped on the trail behind you) with their own Clinger, driven by a
 * FleetVehicle.driveHook along the trail (steer to the crumb 12 m ahead, the leader's speed ±10 %, gap ≥ 9 m).
 * Let go = every follower loses grip at once; the ones that fall far crash through D01.
 */

const RING = 600;
const _v = new THREE.Vector3();
const _l = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _near: FleetVehicleHandle[] = [];
const _ids: number[] = [];
const _rv = { x: 0, y: 0, z: 0 };

interface Follower {
  fv: FleetVehicle;
  cl: Clinger;
  host: ClingHost;
  /** Crumb counter (monotonic) it steers to. */
  ci: number;
  seed: number;
  front: Uint8Array;
  /** Falling after a let go: start height, peak fall speed (m/s). */
  falling: boolean;
  y0: number;
  vMin: number;
  airT: number;
}

/** Traffic kind → fleet def (heavy rigs are skipped: they don't climb gracefully). */
const KIND_DEF: Record<string, string> = {
  hatch: 'hatch', coupe: 'sports', muscle: 'sports', suv: 'wagon', taxi: 'taxi', van: 'van', bus: 'bus', limo: 'limo',
  partybus: 'bus', box: 'van',
};
const FILL_DEFS = ['sedan', 'hatch', 'taxi', 'sports', 'wagon', 'van', 'pickup', 'minivan', 'police', 'cabrio'];

interface TrafficSimLike {
  queryNear(ax: number, az: number, r: number, out: number[]): number;
  kindId(i: number): string;
  remove(i: number): void;
  x: Float64Array;
  z: Float64Array;
  y: Float32Array;
  yaw: Float32Array;
  v?: Float32Array;
}

export class Convoy {
  private readonly crumbs = new Float32Array(RING * 6);
  /** Crumbs recorded (monotonic): the newest is head − 1. */
  head = 0;
  private lx = NaN;
  private ly = 0;
  private lz = 0;
  readonly followers: Follower[] = [];
  private life = 0;
  /** Leader speed (m/s, |forward|) and position, set each step by the system. */
  leadSpeed = 0;
  readonly leadPos = new THREE.Vector3();
  /** Followers that fell and crashed this session. */
  crashed = 0;

  constructor(private ctx: GameContext) {}

  get count(): number {
    return this.followers.length;
  }

  /** Record the player's trail (LOCAL). */
  record(p: THREE.Vector3, n: THREE.Vector3): void {
    if (this.lx === this.lx) {
      const dx = p.x - this.lx, dy = p.y - this.ly, dz = p.z - this.lz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < CLING.crumbEvery * CLING.crumbEvery) return;
      if (d2 > 60 * 60) this.head += 2; // a teleport: break the trail (followers skip the gap)
    }
    const o = (this.head % RING) * 6;
    const c = this.crumbs;
    c[o] = p.x;
    c[o + 1] = p.y;
    c[o + 2] = p.z;
    c[o + 3] = n.x;
    c[o + 4] = n.y;
    c[o + 5] = n.z;
    this.head++;
    this.lx = p.x;
    this.ly = p.y;
    this.lz = p.z;
  }

  private crumb(i: number, out: THREE.Vector3): THREE.Vector3 {
    const o = (((i % RING) + RING) % RING) * 6;
    return out.set(this.crumbs[o], this.crumbs[o + 1], this.crumbs[o + 2]);
  }

  /** Nearest crumb (counter) to p among the recorded ones. */
  private nearestCrumb(p: THREE.Vector3): number {
    let best = -1, bd = Infinity;
    const lo = Math.max(0, this.head - RING);
    for (let i = lo; i < this.head; i++) {
      const d = this.crumb(i, _v).distanceToSquared(p);
      if (d < bd) (bd = d), (best = i);
    }
    return best;
  }

  /** Start / grow the convoy to `n` followers. Returns how many follow now. */
  start(n: number, playerBody: unknown): number {
    const ctx = this.ctx;
    const fleet = ctx.fleet;
    if (!fleet || this.head < 2) return this.count;
    this.life = 0;
    const want = Math.max(0, Math.min(n, 16));
    const p = this.leadPos;
    // 1 · fleet cars near you (not driven by anyone, not yours)
    fleet.near(p, CLING.convoyRange, _near);
    _near.sort((a, b) => a.position.distanceToSquared(p) - b.position.distanceToSquared(p));
    for (const h of _near) {
      if (this.count >= want) break;
      const fv = h as FleetVehicle;
      if (!fv.alive || fv.dead || fv.pinned || fv.editor || !fv.body || !fv.controller || fv.body === playerBody || fv.driveHook) continue;
      if (fv.def.cls === 'bike' || this.followers.some((f) => f.fv === fv)) continue;
      this.adopt(fv);
    }
    // 2 · R04 traffic cars: swapped for real fleet cars in place, same speed
    const sim = (ctx.features as { traffic?: { sim?: TrafficSimLike } }).traffic?.sim;
    if (sim && this.count < want) {
      const off = ctx.origin.offset;
      sim.queryNear(p.x + off.x, p.z + off.z, CLING.convoyRange, _ids);
      _ids.sort((a, b) => sq(sim.x[a] - off.x - p.x, sim.z[a] - off.z - p.z) - sq(sim.x[b] - off.x - p.x, sim.z[b] - off.z - p.z));
      for (const i of _ids) {
        if (this.count >= want) break;
        const def = KIND_DEF[sim.kindId(i)];
        if (!def || !fleet.def(def)) continue;
        const yaw = sim.yaw[i];
        const sp = sim.v?.[i] ?? 10;
        const pos = new THREE.Vector3(sim.x[i] - off.x, sim.y[i], sim.z[i] - off.z);
        sim.remove(i);
        const fv = fleet.spawn(def, { position: pos, yaw }, { ai: 'none', physics: true, velocity: new THREE.Vector3(Math.sin(yaw) * sp, 0, Math.cos(yaw) * sp) }) as FleetVehicle | null;
        if (fv) this.adopt(fv);
      }
    }
    // 3 · top up: cars dropped on your trail behind the first steep crumb (they come up the road after you)
    let k = 0;
    let at = this.footCrumb() - 6;
    const lo = Math.max(0, this.head - RING);
    while (this.count < want && at > lo + 1 && k < 16) {
      const pos = this.crumb(at, new THREE.Vector3());
      const ahead = this.crumb(at + 1, _l);
      const yaw = Math.atan2(ahead.x - pos.x, ahead.z - pos.z);
      try {
        const g = ctx.world.groundHeightAt(pos.x, pos.z);
        if (Number.isFinite(g) && Math.abs(g - pos.y) < 3) pos.y = g;
      } catch {
        /* keep the crumb height */
      }
      const fv = fleet.spawn(FILL_DEFS[(k + this.head) % FILL_DEFS.length], { position: pos, yaw }, { ai: 'none', physics: true, velocity: new THREE.Vector3(Math.sin(yaw) * 14, 0, Math.cos(yaw) * 14) }) as FleetVehicle | null;
      if (fv) this.adopt(fv, at);
      at -= Math.ceil((CLING.convoyGap + 3) / CLING.crumbEvery);
      k++;
    }
    return this.count;
  }

  /** The newest crumb on level ground before the climb (the foot of the wall), else the oldest. */
  private footCrumb(): number {
    const lo = Math.max(0, this.head - RING);
    let last = this.head - 1;
    for (let i = this.head - 1; i >= lo; i--) {
      const o = (i % RING) * 6;
      if (this.crumbs[o + 4] > 0.9) return i;
      last = i;
    }
    return last;
  }

  private adopt(fv: FleetVehicle, ci = -1): void {
    const cl = new Clinger(this.ctx);
    cl.on = true;
    const host: ClingHost = { body: fv.body!, controller: fv.controller };
    const c = fv.controller!;
    const front = new Uint8Array(c.numWheels());
    for (let i = 0; i < front.length; i++) front[i] = (c.wheelChassisConnectionPointCs(i, _rv)?.z ?? 0) > 0 ? 1 : 0;
    const f: Follower = { fv, cl, host, ci: ci >= 0 ? ci : this.nearestCrumb(fv.position), seed: Math.random() * 6.28, front, falling: false, y0: 0, vMin: 0, airT: 0 };
    fv.setAi('none');
    fv.driveHook = (dt) => this.drive(f, dt);
    this.followers.push(f);
  }

  /** FleetVehicle.driveHook: grip + follow the trail. */
  private drive(f: Follower, dt: number): void {
    const fv = f.fv, b = fv.body, c = fv.controller;
    if (!b || !c) return;
    f.host.body = b;
    f.host.controller = c;
    const top = (CLING.wallTopKmh / 3.6) * 0.95;
    f.cl.step(dt, f.host, top);
    if (f.cl.arcLeft > 0) return;
    const pos = f.cl.pos;
    // the crumb ~look m ahead
    const lo = Math.max(0, this.head - RING + 1);
    if (f.ci < lo) f.ci = lo;
    while (f.ci < this.head - 1 && this.crumb(f.ci, _v).distanceToSquared(pos) < CLING.convoyLook * CLING.convoyLook) f.ci++;
    this.crumb(f.ci, _v);
    _q.copy(f.cl.quat).invert();
    _l.subVectors(_v, pos).applyQuaternion(_q);
    const steer = THREE.MathUtils.clamp(Math.atan2(_l.x, Math.max(0.5, _l.z)) * 1.3, -0.6, 0.6);
    // speed: the leader's ±10 %, a gap of ≥ 9 m to the car ahead
    const i = this.followers.indexOf(f);
    const ahead = i > 0 ? this.followers[i - 1].cl.pos : this.leadPos;
    const gap = ahead.distanceTo(pos);
    let want = Math.max(9, this.leadSpeed) * (1 + 0.1 * Math.sin(f.seed + this.life * 0.7));
    if (gap < CLING.convoyGap) want *= Math.max(0, (gap - 4) / Math.max(1, CLING.convoyGap - 4));
    else if (gap > 30) want = want * 1.25 + 3;
    want = Math.min(want, top);
    const m = b.mass();
    const vF = f.cl.vF;
    let F = THREE.MathUtils.clamp((want - vF) * m * 1.5, -m * 6, m * 6);
    const nW = c.numWheels();
    let brake = 0;
    if (F < 0 && vF > 1) {
      brake = (-F * dt) / Math.max(1, nW);
      F = 0;
    }
    for (let w = 0; w < nW; w++) {
      c.setWheelSteering(w, f.front[w] ? steer : 0);
      c.setWheelEngineForce(w, F / Math.max(1, nW));
      c.setWheelBrake(w, brake);
    }
  }

  /** Every follower lets go at once. */
  letGoAll(): number {
    let n = 0;
    for (const f of this.followers) {
      f.cl.release(1e9);
      f.cl.on = false;
      f.fv.driveHook = null;
      f.fv.setAi('none');
      f.falling = true;
      f.y0 = f.fv.position.y;
      f.vMin = 0;
      f.airT = 0;
      n++;
    }
    return n;
  }

  /** Per fixed step: life, distance, falls. */
  step(dt: number): void {
    if (!this.followers.length) return;
    this.life += dt;
    const far2 = CLING.convoyMaxDist * CLING.convoyMaxDist;
    let anyGrip = false;
    for (let i = this.followers.length - 1; i >= 0; i--) {
      const f = this.followers[i];
      const fv = f.fv;
      const b = fv.body;
      if (!fv.alive || fv.dead || !b || fv.position.distanceToSquared(this.leadPos) > far2) {
        this.drop(i);
        continue;
      }
      if (!f.falling) {
        anyGrip = true;
        continue;
      }
      // falling: land = the fall speed collapses
      const lv = b.linvel(_rv);
      f.airT += dt;
      if (lv.y < f.vMin) f.vMin = lv.y;
      if (f.airT > 0.3 && f.vMin < -12 && lv.y > f.vMin * 0.35) {
        this.landed(f, -f.vMin);
        this.drop(i, true);
      } else if (f.airT > 25) this.drop(i, true);
    }
    if (anyGrip && this.life > CLING.convoyLife) this.letGoAll();
  }

  private landed(f: Follower, speed: number): void {
    const h = f.y0 - f.fv.position.y;
    if (h < CLING.fallImpact) return;
    const ctx = this.ctx;
    const p = f.fv.position.clone();
    this.crashed++;
    const target = f.fv.destructible as Parameters<NonNullable<GameContext['damage']>['apply']>[0]['target'] | null;
    try {
      if (target) ctx.damage?.apply({ position: p, radius: 3, impulse: speed * 0.5, kind: 'impact', source: 'clingtread.convoy', target, damage: (h - CLING.fallImpact) * 4 + speed * 2, push: false });
      ctx.damage?.apply({ position: p, radius: 4 + h * 0.03, impulse: Math.min(30, speed * 0.4), kind: 'impact', source: 'clingtread.convoy', sourceRef: f.fv });
      ctx.fx.dust(p, Math.min(3, 0.8 + h / 60), 0xcbb89a);
    } catch {
      /* damage feature off */
    }
  }

  private drop(i: number, keepCar = false): void {
    const f = this.followers[i];
    this.followers.splice(i, 1);
    f.cl.release();
    f.cl.attach(null);
    if (f.fv.driveHook) f.fv.driveHook = null;
    if (!keepCar && f.fv.alive && !f.fv.dead) f.fv.setAi('parked');
  }

  /** End the convoy (reset / clear): followers stop where they are. */
  clear(): void {
    for (let i = this.followers.length - 1; i >= 0; i--) {
      const f = this.followers[i];
      if (f.cl.gripping && f.cl.steepDeg > 30) {
        // on a wall: it falls
        f.cl.release(1e9);
        f.fv.driveHook = null;
      }
      this.drop(i, true);
    }
  }

  onOriginShift(dx: number, dz: number): void {
    const c = this.crumbs;
    for (let i = 0; i < RING; i++) {
      c[i * 6] -= dx;
      c[i * 6 + 2] -= dz;
    }
    if (this.lx === this.lx) {
      this.lx -= dx;
      this.lz -= dz;
    }
  }

  resetTrail(): void {
    this.lx = NaN;
    this.head += 2;
  }
}

const sq = (x: number, z: number) => x * x + z * z;
