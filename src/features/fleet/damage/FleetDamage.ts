import * as THREE from 'three';
import { CONFIG } from '../../../config';
import type { GameContext } from '../../../game/contracts';
import type { DamageHit } from '../../damage/types';
import { FuelTrail } from '../../../vehicle/FuelTrail';
import { FLEET } from '../config';
import { PART } from '../types';
import { F_NOWHEELS, F_PART } from '../render/FleetRenderer';
import type { FleetVehicle } from '../FleetVehicle';

/**
 * V05 · Damage 2.0 for fleet vehicles (src/features/fleet/damage). Owner: T6.
 *  - Hinged panels: a door / hood / trunk whose part damage passes `partOpen` springs open and swings on its hinge as a
 *    show-only instance of the SAME batch (0 new draw calls) while the vehicle drives on: same pendulum as the player's
 *    Panels (felt field = gravity − the body's acceleration, wind, turbulence, slams), ≤ `hingeCars` vehicles, ≤
 *    `hingeSim` of them simulated (the rest hold their angle and follow). Past `partDetach` it flies off from its open
 *    pose (FleetParts).
 *  - Wheels: `wheelOff` dp on a wheel's corner from a hit faster than 18 m/s (or a close blast) throws it (loose wheel)
 *    and kills that raycast wheel: the corner drops onto the body.
 *  - Fuel: rear damage or a blast ruptures the tank: a FuelTrail chain while it drives (the flame catching it =
 *    explode); a tanker past 120 dp ruptures and burns, and its fire lights its own trail.
 * Positions: instance poses are written from the vehicle's LOCAL pose every frame; nothing world-space is cached
 * beyond a frame (floating-origin safe; FuelTrail shifts its own data).
 */

const HINGED: readonly number[] = [PART.hood, PART.trunk, PART.doorL, PART.doorR, PART.doorL2, PART.doorR2];
const DEG = Math.PI / 180;
const AX_Y = new THREE.Vector3(0, 1, 0);
const AX_X = new THREE.Vector3(1, 0, 0);

interface Hinge {
  part: number;
  kind: 0 | 1 | 2; // door · hood · trunk
  hinge: THREE.Vector3; // model space, unscaled
  axis: THREE.Vector3;
  sgn: number;
  c0: THREE.Vector3; // part centre − hinge (unscaled)
  angle: number;
  vel: number;
  slot: number;
}

interface VState {
  v: FleetVehicle;
  hinges: Hinge[];
  prevVel: THREE.Vector3;
  velInit: boolean;
  sim: boolean;
  leakT: number;
  chain: number;
  burnT: number;
}

const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Vector3();
const _p = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _col = new THREE.Color();
const _vel = new THREE.Vector3();
const _spin = new THREE.Vector3();
const _tank = new THREE.Vector3();

export interface FleetDamageHost {
  /** The rear half of a split vehicle: an instance showing `mask` parts (+ its wheels) on a heavy box body. */
  spawnHalf(v: FleetVehicle, mask: number, wheelHide: number, center: THREE.Vector3, half: THREE.Vector3, mass: number, vel: THREE.Vector3, spin: THREE.Vector3): boolean;
  /** Spawn a flying copy of `part` from the given pose (the panel's open pose). */
  spawnFlyer(v: FleetVehicle, part: number, p: THREE.Vector3, q: THREE.Quaternion, vel: THREE.Vector3, spin: THREE.Vector3): boolean;
  flyWheel(v: FleetVehicle, wheel: number, vel: THREE.Vector3, spin: THREE.Vector3): void;
  ignite(v: FleetVehicle): void;
  burning(v: FleetVehicle): boolean;
}

export class FleetDamage {
  private states = new Map<FleetVehicle, VState>();
  private simT = 0;

  constructor(private ctx: GameContext, private host: FleetDamageHost) {}

  get count(): number {
    return this.states.size;
  }

  /** After a D01 hit on `v` (lp = model space, unscaled): spring panels, wheels, leaks, the split. */
  onHit(v: FleetVehicle, hit: DamageHit, lp: THREE.Vector3, part: number): void {
    if (!v.alive || v.dead) return;
    const D = CONFIG.vehicle.damage2;
    const k = Math.max(0.15, (v.def.hp * Math.pow(v.scale, 1.5)) / D.hp);
    const kind = hit.input.kind;
    const amount = hit.amount;
    // one monstrous hit (a 180 km/h T-bone, a rocket point blank) tears a car in two
    if ((kind === 'impact' || kind === 'explosion' || kind === 'crush' || kind === 'beam') && amount >= FLEET.splitDp * Math.max(0.5, (v.def.hp * Math.pow(v.scale, 1.5)) / 120)) {
      if (this.split(v, hit.dir)) return;
    }
    // a hinged part past partOpen springs open (partDetach still throws it, through FleetSystem.flyPart)
    if (part >= 0 && HINGED.includes(part) && v.partDmg[part] >= FLEET.partOpen && v.partDmg[part] < FLEET.partDetach && !(v.hideMask & (1 << part))) {
      this.spring(v, part, Math.min(2.5, 0.6 + amount / 40));
    }
    // wheels: a hard hit on a corner
    const speed = kind === 'impact' ? (hit.input.velocity ? hit.input.velocity.length() : 0) : kind === 'explosion' ? hit.input.impulse * hit.falloff * 1.5 : 0;
    const wi = this.cornerWheel(v, lp);
    if (wi >= 0 && kind !== 'bullet') {
      v.wheelDp[wi] += amount;
      if (v.wheelDp[wi] >= D.wheelOff * k && speed >= D.wheelOffSpeed) v.dropWheel(wi);
    }
    // fuel: rear half damage or a blast ruptures the tank
    if (lp.z < 0) v.rearDp += amount;
    const tanker = v.def.id === 'tanker';
    if (tanker ? v.dp >= FLEET.tankerRupture : v.rearDp >= Math.max(FLEET.leakMin, D.leakDp * k) || (kind === 'explosion' && amount >= D.leakBlast)) this.leak(v, tanker);
  }

  private cornerWheel(v: FleetVehicle, lp: THREE.Vector3): number {
    const R = CONFIG.vehicle.damage2.cornerR / Math.max(0.3, v.scale);
    const ws = v.info.wheels;
    let best = -1;
    let bd = R * R;
    for (let i = 0; i < ws.length && i < v.wheelDp.length; i++) {
      const w = ws[i];
      if (lp.y > w.r * 2 + 0.35) continue;
      const dx = lp.x - w.x, dz = lp.z - w.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bd) (bd = d2), (best = i);
    }
    return best;
  }

  private state(v: FleetVehicle): VState | null {
    let st = this.states.get(v);
    if (st) return st;
    if (this.states.size >= FLEET.hingeCars) return null;
    st = { v, hinges: [], prevVel: new THREE.Vector3(), velInit: false, sim: false, leakT: 0, chain: 0, burnT: 0 };
    this.states.set(v, st);
    return st;
  }

  /** Spring a hinged part open: a show-only instance swinging on its hinge; the part hides on the body. */
  spring(v: FleetVehicle, part: number, kick: number): boolean {
    const pb = v.info.partBox;
    const o = part * 6;
    if (Number.isNaN(pb[o]) || v.hideMask & (1 << part)) return false;
    const st = this.state(v);
    if (!st || st.hinges.some((h) => h.part === part)) return false;
    const cx = pb[o], cy = pb[o + 1], cz = pb[o + 2], hx = pb[o + 3], hy = pb[o + 4], hz = pb[o + 5];
    const kind: Hinge['kind'] = part === PART.hood ? 1 : part === PART.trunk ? 2 : 0;
    const side = cx >= 0 ? 1 : -1;
    const hinge = new THREE.Vector3();
    let sgn = 1;
    if (kind === 0) {
      hinge.set(side > 0 ? cx + hx : cx - hx, cy, cz + hz);
      sgn = -side;
    } else if (kind === 1) {
      hinge.set(cx, cy + hy, cz - hz);
      sgn = -1;
    } else hinge.set(cx, cy + hy, cz + hz);
    const c0 = new THREE.Vector3(cx, cy, cz).sub(hinge);
    if (c0.lengthSq() < 0.01) c0.set(0, 0, kind === 1 ? 0.4 : -0.4);
    const b = v.batch;
    _col.setRGB(b.col[v.slot * 3], b.col[v.slot * 3 + 1], b.col[v.slot * 3 + 2]);
    const slot = b.add(_m.identity(), _col, 0);
    b.flags[slot] |= F_PART | F_NOWHEELS;
    b.owner[slot] = v;
    b.setHide(slot, -(1 << part));
    const h: Hinge = { part, kind, hinge, axis: kind === 0 ? AX_Y : AX_X, sgn, c0, angle: this.ajar(kind) * 1.5, vel: (2.5 + Math.random() * 2.5) * kick, slot };
    st.hinges.push(h);
    v.sprungMask |= 1 << part;
    v.hidePart(part);
    this.write(st, h);
    return true;
  }

  /**
   * Tear a car in two behind its cabin (V01 part masks: the rear slice, trunk and rear bumper + the wheels behind the
   * cut become one heavy tumbling instance; the body keeps the front and middle, a shorter box, the rear raycast wheels
   * dead so the torn end drags). `away` = the hit direction (the half is thrown along it). false = not a car / done.
   */
  split(v: FleetVehicle, away: THREE.Vector3 | null): boolean {
    const cls = v.def.cls;
    if (v.shrunk || !v.alive || !v.body || v.extraColliders.length || v.def.colliders?.length || cls === 'bus' || cls === 'truck' || cls === 'trailer' || cls === 'machine') return false;
    const pb = v.info.partBox;
    const o = PART.rear * 6;
    if (Number.isNaN(pb[o])) return false;
    const zCut = pb[o + 2] + pb[o + 5];
    const ws = v.info.wheels;
    let rearW = 0;
    for (let i = 0; i < ws.length && i < 16; i++) if (ws[i].z < zCut) rearW |= 1 << i;
    const allW = (1 << Math.min(16, ws.length)) - 1;
    // a swinging trunk goes with the half
    const st = this.states.get(v);
    if (st) {
      const i = st.hinges.findIndex((h) => h.part === PART.trunk);
      if (i >= 0) {
        v.batch.remove(st.hinges[i].slot);
        st.hinges.splice(i, 1);
        v.sprungMask &= ~(1 << PART.trunk);
      }
    }
    let mask = 1 << PART.rear;
    for (const p of [PART.trunk, PART.bumperR]) if (!Number.isNaN(pb[p * 6]) && !(v.hideMask & ~v.sprungMask & (1 << p))) mask |= 1 << p;
    const center = _c.set(0, pb[o + 1], pb[o + 2]);
    const half = _d.set(Math.max(0.3, pb[o + 3]), Math.max(0.3, pb[o + 4]), Math.max(0.3, pb[o + 5]));
    const spin = _spin.set(0, 0, 1).applyQuaternion(v.quaternion).multiplyScalar((Math.random() < 0.5 ? -1 : 1) * (2 + Math.random() * 2));
    spin.y += (Math.random() - 0.5) * 3;
    const vel = _vel.copy(v.preVel);
    if (away) vel.addScaledVector(away, 4);
    vel.y += 2;
    if (!this.host.spawnHalf(v, mask, allW & ~rearW, center, half, v.mass * 0.45, vel, spin)) return false;
    for (const p of [PART.rear, PART.trunk, PART.bumperR]) if (mask & (1 << p)) v.hidePart(p);
    v.batch.whHide[v.slot] |= rearW;
    for (let i = 0; i < ws.length && i < 16; i++) if (rearW & (1 << i)) v.killWheel(i);
    v.shrinkTo(zCut);
    _p.set(0, pb[o + 1], zCut).multiplyScalar(v.scale).applyQuaternion(v.quaternion).add(v.position);
    try {
      const fx = this.ctx.fx;
      fx.sparks(_p, _e.set(0, 1, 0), 1);
      fx.debrisBurst?.({ position: _p, velocity: vel, count: 12, size: 0.15, kind: 'metal' });
      fx.glassShards(_p, 12);
    } catch {
      /* fx not ready */
    }
    this.ctx.events.emit('partDetached', { part: 'fleet:rearHalf', position: _p });
    this.ctx.events.emit('bigMoment', { position: _p, score: 0.6, kind: 'split', radius: 8 });
    this.leak(v);
    return true;
  }

  /** FleetSystem.flyPart asks first: a sprung part flies from its open pose (true = handled). */
  tear(v: FleetVehicle, part: number, vel: THREE.Vector3, spin: THREE.Vector3): boolean {
    const st = this.states.get(v);
    if (!st) return false;
    const i = st.hinges.findIndex((h) => h.part === part);
    if (i < 0) return false;
    const h = st.hinges[i];
    this.instPose(v, h, _p, _q);
    v.batch.remove(h.slot);
    st.hinges.splice(i, 1);
    // its swing adds to the throw
    _spin.copy(h.axis).multiplyScalar(h.sgn * h.vel).applyQuaternion(v.quaternion).add(spin);
    v.sprungMask &= ~(1 << part);
    v.showPart(part); // spawnFlyer hides it again with the flyer up
    if (!this.host.spawnFlyer(v, part, _p, _q, vel, _spin)) v.hidePart(part);
    this.drop(st);
    return true;
  }

  private ajar(kind: number): number {
    const D = CONFIG.vehicle.damage2;
    return (kind === 0 ? D.doorAjar : kind === 1 ? D.hoodAjar : D.trunkAjar) * DEG;
  }

  private max(kind: number): number {
    const D = CONFIG.vehicle.damage2;
    return (kind === 0 ? D.doorMax : kind === 1 ? D.hoodMax : D.trunkMax) * DEG;
  }

  /** Rupture the tank (a tanker also burns). */
  leak(v: FleetVehicle, tanker = false): void {
    if (!v.alive || v.dead) return;
    const st = this.state(v);
    if (!st) return;
    const fresh = st.leakT <= 0;
    st.leakT = CONFIG.vehicle.damage2.leakTime * (tanker ? 1 : 0.5);
    if (!fresh && st.chain) return;
    const fuel = FuelTrail.of(this.ctx);
    st.chain = fuel.begin(
      () => {
        if (v.alive && !v.dead) v.explode();
      },
      () => (v.alive ? this.tankPoint(v, _tank) : null),
      tanker ? 2.2 : 1,
    );
    this.ctx.events.emit('vehicle.leak', { position: v.position });
    if (tanker) this.host.ignite(v);
  }

  private tankPoint(v: FleetVehicle, out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, 0.35 * v.scale, -v.def.body.length * 0.3 * v.scale).applyQuaternion(v.quaternion).add(v.position);
  }

  /** Fixed step: the felt field of the simulated vehicles → hinge pendulums (nearest `hingeSim` simulate). */
  fixedUpdate(dt: number): void {
    if (!this.states.size) return;
    const D = CONFIG.vehicle.damage2;
    const g = Math.abs(CONFIG.physics.gravity);
    for (const st of this.states.values()) {
      if (!st.sim || !st.hinges.length) continue;
      const v = st.v;
      _qi.copy(v.quaternion).invert();
      _e.set(0, -g, 0);
      if (st.velInit) _e.addScaledVector(_d.copy(v.preVel).sub(st.prevVel), -1 / Math.max(1e-3, dt));
      st.prevVel.copy(v.preVel);
      st.velInit = true;
      _e.applyQuaternion(_qi);
      const vF = _d.copy(v.preVel).applyQuaternion(_qi).z;
      const v2 = vF * Math.abs(vF);
      for (const h of st.hinges) {
        _q.setFromAxisAngle(h.axis, h.sgn * h.angle);
        _c.copy(h.c0).applyQuaternion(_q);
        _d.crossVectors(h.axis, _c).multiplyScalar(h.sgn);
        let acc = _e.dot(_d) / ((4 / 3) * Math.max(0.02, h.c0.lengthSq()) * v.scale);
        if (h.kind === 0) acc -= D.windDoor * v2 * Math.sin(h.angle);
        else if (h.kind === 1) acc += D.windHood * v2 * Math.sin(h.angle + 0.25);
        acc += D.turbulence * Math.abs(vF) * (Math.random() * 2 - 1) - D.hingeDamp * h.vel;
        h.vel = Math.max(-30, Math.min(30, h.vel + acc * dt));
        h.angle += h.vel * dt;
        const lo = this.ajar(h.kind), hi = this.max(h.kind);
        if (h.angle < lo) {
          h.angle = lo;
          if (h.vel < 0) h.vel = -h.vel * D.slamBounce;
        } else if (h.angle > hi) {
          h.angle = hi;
          if (h.vel > 0) h.vel = -h.vel * D.slamBounce;
        }
      }
    }
  }

  /** Per frame: instance poses follow their vehicles, leaks drop trail, the nearest get simulated, cleanup. */
  update(dt: number): void {
    if (!this.states.size) return;
    const fuel = FuelTrail.of(this.ctx);
    this.simT -= dt;
    if (this.simT <= 0) {
      this.simT = 0.5;
      this.pickSim();
    }
    for (const st of this.states.values()) {
      const v = st.v;
      if (!v.alive || v.dead || !v.body) {
        this.release(st);
        continue;
      }
      for (const h of st.hinges) this.write(st, h);
      if (st.leakT > 0) {
        st.leakT -= dt;
        if (st.leakT <= 0) {
          fuel.end(st.chain);
          st.chain = 0;
          this.drop(st);
          continue;
        }
        // drop under the tank while upright on the ground
        const upY = 1 - 2 * (v.quaternion.x * v.quaternion.x + v.quaternion.z * v.quaternion.z);
        if (upY > 0.7 && !v.frozen) {
          this.tankPoint(v, _tank);
          fuel.drop(st.chain, _tank.x, v.position.y, _tank.z);
        }
        // a burning leaker lights its own trail a moment later
        if (this.host.burning(v)) {
          st.burnT += dt;
          if (st.burnT > 1.5 && st.burnT - dt <= 1.5) fuel.igniteNear(this.tankPoint(v, _tank), 4);
        }
      }
    }
  }

  /** The nearest vehicles with swinging panels simulate (budget); the rest hold their angle. */
  private pickSim(): void {
    const cam = this.ctx.engine.camera.position;
    const list: VState[] = [];
    for (const st of this.states.values()) if (st.hinges.length) list.push(st), (st.sim = false);
    list.sort((a, b) => a.v.position.distanceToSquared(cam) - b.v.position.distanceToSquared(cam));
    for (let i = 0; i < list.length && i < FLEET.hingeSim; i++) list[i].sim = true;
  }

  private instPose(v: FleetVehicle, h: Hinge, p: THREE.Vector3, q: THREE.Quaternion): void {
    const s = v.scale;
    _q.setFromAxisAngle(h.axis, h.sgn * h.angle);
    // world = P + Q·s·(R(x − h) + h) → q = Q·R, p = P + Q·(s·(h − R·h))
    _c.copy(h.hinge).applyQuaternion(_q);
    p.copy(h.hinge).sub(_c).multiplyScalar(s).applyQuaternion(v.quaternion).add(v.position);
    q.copy(v.quaternion).multiply(_q);
  }

  private write(st: VState, h: Hinge): void {
    const v = st.v;
    const b = v.batch;
    this.instPose(v, h, _p, _q);
    b.setPose(h.slot, _p.x, _p.y, _p.z, _q.x, _q.y, _q.z, _q.w, v.scale);
    // dents, char and glass follow the body
    const e = h.slot, s0 = v.slot;
    b.st[e * 4] = b.st[s0 * 4];
    b.st[e * 4 + 1] = b.st[s0 * 4 + 1];
    for (let i = 0; i < 4; i++) {
      b.dp[e * 4 + i] = b.dp[s0 * 4 + i];
      b.ds[e * 4 + i] = b.ds[s0 * 4 + i];
    }
  }

  /** Forget a vehicle that has nothing left to simulate. */
  private drop(st: VState): void {
    if (!st.hinges.length && st.leakT <= 0) this.states.delete(st.v);
  }

  private release(st: VState): void {
    for (const h of st.hinges) {
      st.v.batch.remove(h.slot);
      st.v.sprungMask &= ~(1 << h.part);
    }
    st.hinges.length = 0;
    if (st.chain) FuelTrail.of(this.ctx).end(st.chain);
    st.chain = 0;
    st.leakT = 0;
    this.states.delete(st.v);
  }

  /** The vehicle was repaired / despawned: instances gone (the body shows its parts again on repair). */
  forget(v: FleetVehicle): void {
    const st = this.states.get(v);
    if (st) this.release(st);
  }

  clear(): void {
    for (const st of [...this.states.values()]) this.release(st);
  }
}
