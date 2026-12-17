import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { PlayerVehicle } from '../../vehicle/PlayerVehicle';
import { emitDustRing } from '../heavy/fxkit';
import { rumble } from '../heavy/sfx';
import { MOLE } from './config';
import { INVERT_Y, R_SHIELD } from './geo';
import { newSample, type MolePath } from './Path';
import type { Portal, Tunnel } from './Tunnel';

const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _t = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const S1 = newSample();
const S2 = newSample();

/**
 * T6-N08 Slice C · the tunnel ride: the player's car driven into a portal (within rideR m, heading into it, ≥ rideMin
 * m/s) is handed to a kinematic ride (PlayerVehicle.lockTo, the T6-N02 hook): it dips into the mouth, follows the bored
 * path on the walkway at its speed (never under 18 m/s), climbs out of the partner portal and is released with its
 * velocity. The camera rides behind it inside the tube. Portals pair up within one path generation (the line between
 * them must be underground).
 */
export class TunnelRide {
  active = false;
  private a: Portal | null = null;
  private b: Portal | null = null;
  private phase = 0;
  private t = 0;
  private dur = 1;
  private s = 0;
  private sEnd = 0;
  private dir = 1;
  private v = 18;
  private checkT = 0;
  private cool = 0;
  private readonly p0 = new THREE.Vector3();
  private readonly q0 = new THREE.Quaternion();
  private readonly p1 = new THREE.Vector3();
  private readonly q1 = new THREE.Quaternion();
  private readonly lock = { p: new THREE.Vector3(), q: new THREE.Quaternion(), v: new THREE.Vector3(), cycle: 0 };
  private readonly camPos = new THREE.Vector3();
  private readonly camLook = new THREE.Vector3();
  rides = 0;

  constructor(private ctx: GameContext) {}

  private pv(): PlayerVehicle | null {
    const v = this.ctx.vehicle as unknown as PlayerVehicle;
    return v && typeof v.lockTo === 'function' ? v : null;
  }

  originShift(dx: number, dz: number): void {
    for (const v of [this.p0, this.p1, this.camPos, this.camLook, this.lock.p]) {
      v.x -= dx;
      v.z -= dz;
    }
  }

  /** Look for a car heading into a portal (5 Hz). */
  check(dt: number, tunnel: Tunnel, path: MolePath, gen: number): void {
    const ctx = this.ctx;
    if (this.active) return;
    this.cool = Math.max(0, this.cool - dt);
    this.checkT -= dt;
    if (this.checkT > 0 || this.cool > 0) return;
    this.checkT = 0.2;
    if (ctx.game.state !== 'driving' || ctx.game.mode !== 'car' || !ctx.vehicle.active) return;
    const pv = this.pv();
    if (!pv || pv.lock) return;
    const st = ctx.vehicle.state;
    if (st.exploded) return;
    const o = ctx.origin.offset;
    const ax = st.position.x + o.x, az = st.position.z + o.z;
    const vel = st.velocity;
    const sp = Math.sqrt(vel.x * vel.x + vel.z * vel.z);
    if (sp < MOLE.rideMin) return;
    const cone = Math.cos(MOLE.rideCone * (Math.PI / 180));
    for (const p of tunnel.portals) {
      if (p.gen !== gen || !path.has(p.node)) continue;
      const dx = p.ax - ax, dz = p.az - az;
      // a shaft: drive over its mouth and drop in; a portal: drive into it
      const rr = p.kind === 'shaft' ? MOLE.radius : MOLE.rideR;
      if (dx * dx + dz * dz > rr * rr) continue;
      if (p.kind !== 'shaft') {
        const iy = p.kind === 'exit' ? p.yaw + Math.PI : p.yaw;
        const ix = Math.sin(iy), iz = Math.cos(iy);
        if ((vel.x * ix + vel.z * iz) / sp < cone) continue;
      }
      const partner = this.partner(p, tunnel, path, gen);
      if (!partner) continue;
      this.start(p, partner, path, Math.max(18, sp));
      return;
    }
  }

  private partner(p: Portal, tunnel: Tunnel, path: MolePath, gen: number): Portal | null {
    let best: Portal | null = null, bd = Infinity;
    for (const q of tunnel.portals) {
      if (q === p || q.gen !== gen || !path.has(q.node) || q.node === p.node) continue;
      // an entry pairs forward (an exit or a shaft), an exit backward (an entry or a shaft), a shaft either way
      if (p.kind === 'entry' && (q.kind === 'entry' || q.node < p.node)) continue;
      if (p.kind === 'exit' && (q.kind === 'exit' || q.node > p.node)) continue;
      const d = Math.abs(q.node - p.node);
      if (d >= bd) continue;
      // the line between them must be a tunnel (its middle underground)
      const k = Math.round((q.node + p.node) / 2) % path.cap;
      if (path.g[k] - path.y[k] < R_SHIELD) continue;
      bd = d;
      best = q;
    }
    return best;
  }

  private start(a: Portal, b: Portal, path: MolePath, v: number): void {
    const ctx = this.ctx;
    const pv = this.pv();
    if (!pv) return;
    this.active = true;
    this.a = a;
    this.b = b;
    this.v = v;
    this.dir = b.node > a.node ? 1 : -1;
    this.s = a.node * path.step;
    this.sEnd = b.node * path.step;
    // phase 0: from the car into the mouth (the path pose at the portal node)
    this.phase = 0;
    this.t = 0;
    const st = ctx.vehicle.state;
    this.p0.copy(st.position);
    this.q0.copy(st.quaternion);
    this.pose(path, this.s, this.p1, this.q1);
    this.dur = THREE.MathUtils.clamp(this.p0.distanceTo(this.p1) / v, 0.35, 2);
    this.lock.p.copy(this.p0);
    this.lock.q.copy(this.q0);
    this.lock.v.set(0, 0, 0);
    pv.lockTo(this.lock);
    this.camPos.copy(ctx.engine.camera.position);
    this.camLook.copy(st.position);
    rumble(ctx, st.position, 0.5);
    ctx.events.emit('toast', { text: '🕳️ Into the tunnel…', ms: 1200 });
    this.rides++;
  }

  /** Car pose on the walkway at arc length s, facing the ride direction (LOCAL). */
  private pose(path: MolePath, s: number, outP: THREE.Vector3, outQ: THREE.Quaternion): void {
    const o = this.ctx.origin.offset;
    path.sample(s, S1);
    const lift = this.pv()?.lockLift ?? 0.5;
    outP.set(S1.x - o.x, S1.y + INVERT_Y + 0.1 + lift, S1.z - o.z);
    const yaw = this.dir > 0 ? S1.yaw : S1.yaw + Math.PI;
    const pitch = this.dir > 0 ? S1.pitch : -S1.pitch;
    _e.set(-pitch, yaw, 0);
    outQ.setFromEuler(_e);
  }

  /** Per frame (game dt): move the lock, write the camera. Returns true while it drives the camera. */
  update(dt: number, realDt: number, path: MolePath): boolean {
    if (!this.active) return false;
    const ctx = this.ctx;
    const pv = this.pv();
    const b = this.b;
    if (!pv || !b || ctx.game.mode !== 'car' || ctx.vehicle.state.exploded || pv.lock !== this.lock) {
      this.stop(false);
      return false;
    }
    const L = this.lock;
    const o = ctx.origin.offset;
    if (this.phase === 0) {
      this.t += dt;
      const k = Math.min(1, this.t / this.dur);
      L.p.lerpVectors(this.p0, this.p1, k);
      L.q.slerpQuaternions(this.q0, this.q1, k);
      _t.subVectors(this.p1, this.p0).multiplyScalar(1 / this.dur);
      L.v.copy(_t);
      if (k >= 1) this.phase = 1;
    } else if (this.phase === 1) {
      const ds = this.v * dt * this.dir;
      this.s += ds;
      const done = this.dir > 0 ? this.s >= this.sEnd : this.s <= this.sEnd;
      if (done) this.s = this.sEnd;
      this.pose(path, this.s, L.p, L.q);
      _t.set(0, 0, this.v).applyQuaternion(L.q);
      L.v.copy(_t);
      if (done) {
        // phase 2: up the ramp and out of the partner's mouth
        this.phase = 2;
        this.t = 0;
        this.p0.copy(L.p);
        this.q0.copy(L.q);
        const outYaw = b.kind === 'exit' ? b.yaw : b.kind === 'shaft' ? (this.dir > 0 ? b.yaw : b.yaw + Math.PI) : b.yaw + Math.PI;
        const lift = pv.lockLift;
        if (b.kind === 'shaft') {
          // straight up the shaft: fired out of the ground nose-first
          this.p1.set(b.ax - o.x, this.ground(b.ax - o.x, b.az - o.z) + lift + 3, b.az - o.z);
          _e.set(-1.25, outYaw, 0);
        } else {
          this.p1.set(b.ax - o.x + Math.sin(outYaw) * 10, 0, b.az - o.z + Math.cos(outYaw) * 10);
          this.p1.y = this.ground(this.p1.x, this.p1.z) + lift + 0.6;
          _e.set(-0.18, outYaw, 0);
        }
        this.q1.setFromEuler(_e);
        this.dur = THREE.MathUtils.clamp(this.p0.distanceTo(this.p1) / this.v, 0.3, 2.5);
      }
    } else {
      this.t += dt;
      const k = Math.min(1, this.t / this.dur);
      L.p.lerpVectors(this.p0, this.p1, k);
      L.q.slerpQuaternions(this.q0, this.q1, k);
      _t.subVectors(this.p1, this.p0).multiplyScalar(1 / this.dur);
      L.v.copy(_t);
      if (k >= 1) {
        // out: keep the speed, a little air
        _t.set(0, 0, this.v).applyQuaternion(this.q1);
        _t.y = Math.max(_t.y, b.kind === 'shaft' ? this.v * 0.9 : 3);
        L.v.copy(_t);
        emitDustRing(ctx, _p.set(b.ax - o.x, b.ay, b.az - o.z), 8, 14, 7, 0.72, 2.6);
        rumble(ctx, _p, 0.6);
        this.stop(true);
        return false;
      }
    }
    this.camera(realDt, path);
    return true;
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Behind the car inside the tube (after the rig: lateUpdate composes over it). */
  private camera(realDt: number, path: MolePath): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const o = ctx.origin.offset;
    const L = this.lock;
    if (this.phase === 1) {
      path.sample(this.s - this.dir * 11, S2);
      _p.set(S2.x - o.x, S2.y + 0.6, S2.z - o.z);
    } else {
      _p.set(0, 1.8, -9).applyQuaternion(L.q).add(L.p);
    }
    const a = 1 - Math.exp(-Math.min(0.1, realDt) * 10);
    this.camPos.lerp(_p, a);
    this.camLook.lerp(L.p, Math.min(1, a * 1.6));
    cam.position.copy(this.camPos);
    _m.lookAt(cam.position, this.camLook, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    if (cam.far < CONFIG.camera.far) {
      cam.far = CONFIG.camera.far;
      cam.updateProjectionMatrix();
    }
    ctx.cameraRig.lateUpdate?.();
  }

  stop(released: boolean): void {
    const pv = this.pv();
    if (pv && pv.lock === this.lock) pv.lockTo(null);
    this.active = false;
    this.a = this.b = null;
    this.cool = 2;
    if (released) this.ctx.cameraRig.snap();
  }
}
