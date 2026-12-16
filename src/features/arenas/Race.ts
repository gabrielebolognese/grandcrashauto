import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { FleetBatch, FleetVehicleHandle } from '../fleet/types';
import { LIGHT } from '../fleet/types';
import { ARENAS } from './config';
import type { TrackPath } from './gen';
import type { ArenaFrame } from './Grandstands';

/**
 * S06 · The race: N cars (fleet sports / super / hyper / coupe defs, liveries, race numbers) lapping the circuit on the
 * racing line at 150–220 km/h. Kinematic: each car is (s along the path, lateral offset, speed) driven by the track's
 * speed profile × its pace, slipstream, simple overtakes (pull out when the lane beside is free, else hold back),
 * brake lights in the braking zones, headlights at night. A car about to touch you (or a wreck, or caught by a blast)
 * becomes a real fleet vehicle with its speed (V01: dents, parts, glass, fire): the pack piles into it. Wrecks are
 * cleared and the field refilled from the pit exit once you are away (or on `arenas reset`).
 * Rendering: the fleet's instanced batches (one draw per def, shared with every other fleet vehicle).
 */

const DEFS = ['super', 'sports', 'hyper', 'coupe2'];
const LIVERY = ['#ff5a4e', '#2bb6c8', '#ffd84a', '#9a7be8', '#3fcf9a', '#ff9a5c', '#f4f2ee', '#2f3e66', '#e84a8a', '#1d1f24', '#7fd0ff', '#c8ff5a'];

interface Car {
  i: number;
  def: string;
  color: THREE.Color;
  hex: string;
  batch: FleetBatch | null;
  slot: number;
  s: number;
  v: number;
  lat: number;
  latT: number;
  pace: number;
  laps: number;
  state: 'race' | 'wreck';
  h: FleetVehicleHandle | null;
  brake: boolean;
  lights: number;
  /** Local pose this frame (for obstacles / sound). */
  x: number;
  y: number;
  z: number;
  yaw: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const UP = new THREE.Vector3(0, 1, 0);

export class Race {
  readonly cars: Car[] = [];
  private wrecks: Car[] = [];
  private wreckT = 0;
  private obsT = 0;
  /** Wreck positions projected on the path: s, lat (refreshed 4×/s). */
  private obsS: number[] = [];
  private obsL: number[] = [];
  leaderLap = 1;
  piled = 0;
  private disposed = false;

  constructor(private a: ArenaFrame, private P: TrackPath, n: number, seed: number) {
    const fleet = a.host.ctx.fleet;
    let h = (seed | 0) ^ 0x2f6b3a;
    const rnd = () => {
      h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
      h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
      h ^= h >>> 15;
      return (h >>> 0) / 4294967296;
    };
    const avail = fleet ? DEFS.filter((d) => !!fleet.def(d)) : [];
    for (let i = 0; i < n; i++) {
      const def = avail.length ? avail[i % avail.length] : '';
      const hex = LIVERY[(i + (seed % LIVERY.length)) % LIVERY.length];
      const car: Car = {
        i, def, color: new THREE.Color(hex), hex, batch: null, slot: -1,
        s: 0, v: 0, lat: 0, latT: 0, pace: 0.925 + 0.075 * rnd(), laps: 1, state: 'race', h: null, brake: false, lights: 0,
        x: 0, y: 0, z: 0, yaw: 0,
      };
      // mid-race: a bunched field spread over the lap behind the leader
      car.s = this.wrap(P.sStart - i * (P.length / n) * 0.42 - rnd() * 20);
      car.v = this.profile(car.s) * car.pace;
      this.cars.push(car);
      this.attach(car);
    }
  }

  private wrap(s: number): number {
    const L = this.P.length;
    return ((s % L) + L) % L;
  }

  /** Speed profile (m/s) at arc length s (top = the band's top speed). */
  private profile(s: number): number {
    const P = this.P;
    const k = Math.floor(s / P.ds) % P.n;
    return P.v[k];
  }

  private attach(car: Car): void {
    const fleet = this.a.host.ctx.fleet;
    if (!fleet || !car.def || car.slot >= 0) return;
    try {
      car.batch = fleet.batch(car.def);
      this.pose(car);
      car.slot = car.batch.add(_m, car.color, 1000 + car.i * 17);
    } catch {
      car.batch = null;
      car.slot = -1;
    }
  }

  private detach(car: Car): void {
    if (car.batch && car.slot >= 0) {
      try {
        car.batch.remove(car.slot);
      } catch {
        /* fleet gone */
      }
    }
    car.slot = -1;
  }

  /** Car pose → its LOCAL matrix in _m (+ x/y/z/yaw fields). */
  private pose(car: Car): void {
    const P = this.P;
    const f = car.s / P.ds;
    const k = Math.floor(f) % P.n, j = (k + 1) % P.n;
    const t = f - Math.floor(f);
    const x = P.x[k] + (P.x[j] - P.x[k]) * t, z = P.z[k] + (P.z[j] - P.z[k]) * t;
    let dy = P.yaw[j] - P.yaw[k];
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    const yaw = P.yaw[k] + dy * t;
    // lateral (+ = left of travel) and a touch of steer into a lane change
    const lx = Math.cos(yaw), lz = -Math.sin(yaw);
    const ax = x + lx * car.lat, az = z + lz * car.lat;
    const steer = THREE.MathUtils.clamp((car.latT - car.lat) * 0.05, -0.12, 0.12);
    this.a.toLocal(ax, 0, az, _v);
    car.x = _v.x;
    car.y = _v.y;
    car.z = _v.z;
    car.yaw = yaw + steer + this.a.yaw;
    _q.setFromAxisAngle(UP, car.yaw);
    _m.compose(_v, _q, _s);
  }

  /** Turn a racer into a real vehicle with its velocity (+ an extra kick, LOCAL m/s). */
  convert(car: Car, kx = 0, ky = 0, kz = 0): void {
    if (car.state !== 'race') return;
    const fleet = this.a.host.ctx.fleet;
    car.state = 'wreck';
    this.wrecks.push(car);
    this.wreckT = 0;
    this.piled++;
    this.pose(car);
    this.detach(car);
    if (!fleet || !car.def) return;
    const vx = Math.sin(car.yaw) * car.v + kx, vz = Math.cos(car.yaw) * car.v + kz;
    try {
      car.h = fleet.spawn(car.def, { position: { x: car.x, y: car.y + 0.05, z: car.z }, yaw: car.yaw }, { color: car.hex, ai: 'none', velocity: new THREE.Vector3(vx, ky, vz), seed: 1000 + car.i * 17 });
    } catch {
      car.h = null;
    }
  }

  /** A D01 blast (LOCAL): racers within reach become wrecks, thrown away from it. */
  blast(p: THREE.Vector3, radius: number, impulse: number): number {
    let n = 0;
    for (const car of this.cars) {
      if (car.state !== 'race') continue;
      const dx = car.x - p.x, dz = car.z - p.z, dy = car.y - p.y;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const r = radius + 3;
      if (d > r) continue;
      const k = Math.max(0.2, 1 - d / r) * Math.min(40, impulse);
      const L = Math.sqrt(dx * dx + dz * dz) || 1;
      this.convert(car, (dx / L) * k, k * 0.5, (dz / L) * k);
      n++;
    }
    return n;
  }

  update(dt: number, focus: THREE.Vector3, focusVel: THREE.Vector3, floorY: number): void {
    if (this.disposed || dt <= 0) return;
    const P = this.P;
    const L = P.length;
    const A = ARENAS;
    const scale = A.raceKmh[1] / 222;
    // wreck projections (4 Hz)
    this.obsT -= dt;
    if (this.obsT <= 0) {
      this.obsT = 0.25;
      this.project();
    }
    const night = GLOBAL_UNIFORMS.uNight.value > 0.45;
    const fy = focus.y - floorY;
    const onGround = fy < 6;
    const fv = Math.sqrt(focusVel.x * focusVel.x + focusVel.z * focusVel.z);
    let lead = 0;
    for (const car of this.cars) {
      if (car.state !== 'race') continue;
      // ── the car ahead in my lane, the one beside me ──
      let ahead: Car | null = null, aheadD = Infinity;
      let leftBusy = false, rightBusy = false;
      for (const o of this.cars) {
        if (o === car || o.state !== 'race') continue;
        let ds = o.s - car.s;
        if (ds < -L / 2) ds += L;
        else if (ds > L / 2) ds -= L;
        if (Math.abs(ds) < 12) {
          if (o.lat > car.lat + 1) leftBusy = true;
          else if (o.lat < car.lat - 1) rightBusy = true;
        }
        if (ds > 0 && ds < 60 && Math.abs(o.lat - car.lat) < 2.4 && ds < aheadD) {
          aheadD = ds;
          ahead = o;
        }
      }
      let want = this.profile(this.wrap(car.s + car.v * 0.4)) * car.pace * scale;
      if (ahead) {
        if (aheadD < 28) want *= 1.025; // slipstream
        if (car.v > ahead.v - 0.3 && aheadD < 38) {
          const side = ahead.lat > 0.5 ? -1 : ahead.lat < -0.5 ? 1 : car.i % 2 ? 1 : -1;
          const free = side > 0 ? !leftBusy : !rightBusy;
          if (free) car.latT = side * 3.3;
          else want = Math.min(want, ahead.v - (aheadD < 10 ? 2 : 0.2));
        }
      } else if (!leftBusy && !rightBusy && Math.abs(car.latT) > 0.1) car.latT *= 0.995;
      // a wreck on the line ahead: yellow flag (slow down, steer around it)
      for (let w = 0; w < this.obsS.length; w++) {
        let ds = this.obsS[w] - car.s;
        if (ds < 0) ds += L;
        const ol = this.obsL[w];
        if (ds < 140 && Math.abs(ol) < 9) {
          want = Math.min(want, 24 + ds * 0.25);
          if (ds < 90) car.latT = ol > 0 ? Math.max(-4.4, ol - 5.5) : Math.min(4.4, ol + 5.5);
        }
      }
      const acc = want > car.v ? A.accel : -A.brake;
      const dv = THREE.MathUtils.clamp(want - car.v, -A.brake * dt, A.accel * dt);
      car.v = Math.max(0, car.v + dv);
      car.brake = acc < 0 && dv < -A.brake * dt * 0.35;
      car.lat += THREE.MathUtils.clamp(car.latT - car.lat, -2.6 * dt, 2.6 * dt);
      const before = car.s;
      car.s = this.wrap(car.s + car.v * dt);
      // lap at the start line
      const s0 = P.sStart;
      if ((before < s0 && car.s >= s0) || (before > car.s && (before < s0 || car.s >= s0))) car.laps++;
      if (car.laps > lead) lead = car.laps;
      this.pose(car);
      if (car.batch && car.slot >= 0) {
        car.batch.set(car.slot, _m);
        const lights = (car.brake ? LIGHT.brake : 0) | (night ? LIGHT.head : 0);
        if (lights !== car.lights) {
          car.lights = lights;
          car.batch.setState(car.slot, { lights });
        }
      }
      // ── contact: the player's controllable on the track, a wreck in the way ──
      if (onGround) {
        const dx = car.x - focus.x, dz = car.z - focus.z;
        const d2 = dx * dx + dz * dz;
        const closing = car.v + fv;
        const pad = Math.max(A.contactPad, closing * dt * 1.6);
        const r = 4.6 + pad;
        if (d2 < r * r) {
          this.convert(car);
          continue;
        }
      }
      for (const w of this.wrecks) {
        const h = w.h;
        if (!h || !h.alive) continue;
        const p = h.position;
        const dx = car.x - p.x, dz = car.z - p.z;
        const r = 4.4 + car.v * dt * 1.6;
        if (dx * dx + dz * dz < r * r && Math.abs(car.y - p.y) < 4) {
          this.convert(car);
          break;
        }
      }
    }
    this.leaderLap = Math.max(this.leaderLap, lead);
    // refill once the wrecks have been admired
    if (this.wrecks.length) {
      this.wreckT += dt;
      const dx = focus.x - this.a.root.position.x, dz = focus.z - this.a.root.position.z;
      const far = dx * dx + dz * dz > (A.refillDist + 450) * (A.refillDist + 450);
      if (this.wreckT > A.refillS && far) this.refill();
    }
  }

  /** Every wreck's position projected on the path (s, lat), for the yellow flags. */
  private project(): void {
    this.obsS.length = 0;
    this.obsL.length = 0;
    const P = this.P;
    for (const w of this.wrecks) {
      const h = w.h;
      if (!h || !h.alive) continue;
      this.a.toArena(h.position.x, h.position.y, h.position.z, _v);
      let best = -1, bd = Infinity;
      for (let k = 0; k < P.n; k += 3) {
        const dx = P.x[k] - _v.x, dz = P.z[k] - _v.z;
        const d = dx * dx + dz * dz;
        if (d < bd) {
          bd = d;
          best = k;
        }
      }
      if (best < 0 || bd > 30 * 30) continue;
      const lx = Math.cos(P.yaw[best]), lz = -Math.sin(P.yaw[best]);
      this.obsS.push(best * P.ds);
      this.obsL.push((_v.x - P.x[best]) * lx + (_v.z - P.z[best]) * lz);
    }
  }

  /** Clear the wrecks; their cars rejoin from the pit exit. */
  refill(): void {
    const P = this.P;
    let k = 0;
    for (const car of this.wrecks) {
      try {
        car.h?.despawn();
      } catch {
        /* gone */
      }
      car.h = null;
      car.state = 'race';
      car.s = this.wrap(P.sStart + 240 - k * 26);
      car.v = 30;
      car.lat = car.latT = k % 2 ? 2.5 : -2.5;
      car.lights = -1;
      this.attach(car);
      k++;
    }
    this.wrecks.length = 0;
    this.obsS.length = 0;
    this.obsL.length = 0;
    this.wreckT = 0;
  }

  /** The nearest racing car to a LOCAL point: distance, speed and closing speed (for the engine voice). */
  nearest(p: THREE.Vector3, out: { d: number; v: number; closing: number }): void {
    out.d = Infinity;
    for (const car of this.cars) {
      if (car.state !== 'race') continue;
      const dx = car.x - p.x, dy = car.y - p.y, dz = car.z - p.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d < out.d) {
        out.d = d;
        out.v = car.v;
        // closing speed: the car's velocity toward the point
        out.closing = d > 0.1 ? -(Math.sin(car.yaw) * dx + Math.cos(car.yaw) * dz) * (car.v / d) : 0;
      }
    }
  }

  get racing(): number {
    let n = 0;
    for (const c of this.cars) if (c.state === 'race') n++;
    return n;
  }

  setVisible(on: boolean): void {
    for (const c of this.cars) {
      if (c.state !== 'race') continue;
      if (on) this.attach(c);
      else this.detach(c);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const c of this.cars) {
      this.detach(c);
      try {
        c.h?.despawn();
      } catch {
        /* gone */
      }
      c.h = null;
    }
    this.wrecks.length = 0;
  }
}
