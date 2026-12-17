import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { Handoff } from '../../game/registry';
import { SR } from './config';
import { upFromRoll } from './Path';
import type { Road } from './Road';
import type { SkyRoads } from './SkyRoads';

/**
 * T2-N15 · Pave as you go. While the pave button is held a road unrolls from your vehicle:
 *  - car: a steerable HEAD runs `headLead` m ahead of you (W/S pitch it ±25°/s, A/D turn + bank it, it flattens within
 *    5 m of the ground so you can come back down); the deck appears right behind the head.
 *  - plane / hero / anything else: along your REAL path, `paveDrop` m under you, keeping your roll (the deck can be
 *    upside down: the grip makes it drivable); the deck appears `paveLag` m behind your tail.
 * Samples every `step` m, the tail segment is re-committed as it grows (colliders + mesh follow within a sample),
 * a translucent ghost ribbon shows the next 40 m. Release = the road ends with a kicker. State is ABSOLUTE.
 */

const _rv = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _rq = { x: 0, y: 0, z: 0, w: 1 } as RAPIER_T.Rotation;
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _t = new THREE.Vector3();
const _u = new THREE.Vector3();
const _b = new THREE.Vector3();
const _r = new THREE.Vector3();
const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: false };
const GHOST_N = 12;

export class Paver {
  road: Road | null = null;
  mode: 'car' | 'path' = 'car';
  /** Head (car) / last pose (path), ABSOLUTE. */
  private hx = 0;
  private hy = 0;
  private hz = 0;
  private yaw = 0;
  private pitch = 0;
  private roll = 0;
  private lastRoll = 0;
  private travel = 0;
  private lx = 0;
  private ly = 0;
  private lz = 0;
  private ghost: THREE.Mesh | null = null;
  /** Samples not on the road yet (x, y, z, roll): the path-mode lag. */
  private readonly buf: number[] = [];
  private since = 0;
  private ghostPos: Float32Array | null = null;

  constructor(private readonly sys: SkyRoads) {}

  get active(): boolean {
    return !!this.road;
  }

  /** Start paving from the current controllable. Report text. */
  start(): string {
    const sys = this.sys;
    const ctx = sys.ctx;
    if (this.road) return 'already paving';
    if (ctx.game.state !== 'driving') return 'error: pave works in the game';
    const o = ctx.origin.offset;
    const mode = ctx.game.mode;
    if (mode === 'car' && ctx.vehicle.chassis) {
      this.mode = 'car';
      const st = ctx.vehicle.state;
      this.yaw = Math.atan2(st.forward.x, st.forward.z);
      this.pitch = 0;
      this.roll = 0;
      const x = st.position.x + Math.sin(this.yaw) * SR.headLead, z = st.position.z + Math.cos(this.yaw) * SR.headLead;
      let g = st.position.y - 0.6;
      try {
        const gh = ctx.world.groundHeightAt(x, z);
        if (Number.isFinite(gh) && Math.abs(gh - g) < 6) g = gh;
      } catch {
        /* keep */
      }
      this.hx = x + o.x;
      this.hy = g + 0.06;
      this.hz = z + o.z;
    } else {
      this.mode = 'path';
      if (!this.pose(_v, _u)) return 'error: nothing to pave from';
      this.hx = _v.x;
      this.hy = _v.y;
      this.hz = _v.z;
      this.lastRoll = 0;
    }
    const road = sys.createRoad({ ctrl: [this.hx, this.hy, this.hz], rolls: [this.mode === 'car' ? 0 : NaN], raw: true, elements: [], ending: 'none' }, 'paved', true);
    if (typeof road === 'string') return road;
    this.road = road;
    road.paving = true;
    this.buf.length = 0;
    this.since = 0;
    this.travel = 0;
    this.lx = this.hx;
    this.ly = this.hy;
    this.lz = this.hz;
    this.showGhost(true);
    return this.mode === 'car' ? '🛣 paving: W/S pitch the road up / down, A/D turn it, let go to end it in a kicker' : '🛣 paving your flight path: let go to end it in a kicker';
  }

  /** Stop: the end becomes a kicker. */
  stop(ending: 'kicker' | 'none' = 'kicker'): string {
    const road = this.road;
    if (!road) return 'not paving';
    this.road = null;
    road.paving = false;
    this.showGhost(false);
    // the lagging samples join the road (it ends where you let go)
    for (let i = 0; i + 3 < this.buf.length; i += 4) {
      road.spec.ctrl.push(this.buf[i], this.buf[i + 1], this.buf[i + 2]);
      road.spec.rolls!.push(this.buf[i + 3]);
    }
    this.buf.length = 0;
    const n = road.spec.ctrl.length / 3;
    if (n < 6) {
      this.sys.remove(road.id);
      return 'too short: no road';
    }
    road.spec.ending = ending;
    this.sys.refreshTail(road, Math.ceil((SR.kickerLen / SR.step + 2) / SR.segSamples) + 1);
    return `🛣 road #${road.id}: ${Math.round(road.path.len)} m paved`;
  }

  /** Per frame (game dt). */
  update(dt: number): void {
    const road = this.road;
    if (!road) return;
    const ctx = this.sys.ctx;
    if (ctx.game.state !== 'driving') return;
    if (this.mode === 'car') {
      if (ctx.game.mode !== 'car' || !ctx.vehicle.chassis) {
        this.stop();
        return;
      }
      const st = ctx.vehicle.state;
      const inp = ctx.input.state as unknown as { steer?: number; throttle?: number; brake?: number };
      const steer = inp.steer ?? 0;
      const pin = (inp.throttle ?? 0) - (inp.brake ?? 0);
      const deg = Math.PI / 180;
      this.yaw -= steer * SR.headYawRate * deg * dt;
      this.pitch = Math.max(-SR.headMaxPitch * deg, Math.min(SR.headMaxPitch * deg, this.pitch + pin * SR.headPitchRate * deg * dt));
      this.roll += (steer * SR.bankMaxDeg * deg - this.roll) * Math.min(1, 2.5 * dt);
      const o = ctx.origin.offset;
      // keep the head ~headLead ahead of the car
      const dx = this.hx - (st.position.x + o.x), dz = this.hz - (st.position.z + o.z), dy = this.hy - st.position.y;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const v = Math.max(0, Math.max(0, st.speed) + (SR.headLead - d) * 1.2);
      const step = v * dt;
      const cp = Math.cos(this.pitch);
      const nx = this.hx + Math.sin(this.yaw) * cp * step;
      let ny = this.hy + Math.sin(this.pitch) * step;
      const nz = this.hz + Math.cos(this.yaw) * cp * step;
      // near the ground: flatten, never under it
      let g = -Infinity;
      try {
        g = ctx.world.groundHeightAt(nx - o.x, nz - o.z);
      } catch {
        /* none */
      }
      if (Number.isFinite(g)) {
        if (ny - g < 5 && this.pitch < 0) this.pitch += (0 - this.pitch) * Math.min(1, 4 * dt);
        if (ny < g + 0.06) ny = g + 0.06;
      }
      this.travel += Math.sqrt((nx - this.hx) ** 2 + (ny - this.hy) ** 2 + (nz - this.hz) ** 2);
      this.hx = nx;
      this.hy = ny;
      this.hz = nz;
      if (this.travel >= SR.step) {
        this.travel = 0;
        this.add(this.hx, this.hy, this.hz, this.roll);
      }
    } else {
      if (!this.pose(_v, _u)) {
        this.stop();
        return;
      }
      const d = Math.sqrt((_v.x - this.lx) ** 2 + (_v.y - this.ly) ** 2 + (_v.z - this.lz) ** 2);
      if (d > 400) {
        // a teleport: end here
        this.stop();
        return;
      }
      if (d >= SR.step) {
        // roll of the vehicle's up about the travel tangent (unwrapped)
        _t.set(_v.x - this.lx, _v.y - this.ly, _v.z - this.lz).normalize();
        upFromRoll(_t.x, _t.y, _t.z, 0, null, _b);
        _r.crossVectors(_t, _b);
        let roll = Math.atan2(_u.dot(_r), _u.dot(_b));
        while (roll - this.lastRoll > Math.PI) roll -= Math.PI * 2;
        while (roll - this.lastRoll < -Math.PI) roll += Math.PI * 2;
        this.lastRoll = roll;
        this.add(_v.x, _v.y, _v.z, roll);
        this.hx = _v.x;
        this.hy = _v.y;
        this.hz = _v.z;
      }
    }
    this.updateGhost();
  }

  private add(x: number, y: number, z: number, roll: number): void {
    const road = this.road;
    if (!road) return;
    const buf = this.buf;
    buf.push(x, y, z, roll);
    this.lx = x;
    this.ly = y;
    this.lz = z;
    // the deck trails the head (car: right behind it; path: paveLag m behind your tail)
    const lag = this.mode === 'car' ? 0 : Math.ceil(SR.paveLag / SR.step);
    let moved = 0;
    while (buf.length / 4 > lag) {
      road.spec.ctrl.push(buf[0], buf[1], buf[2]);
      road.spec.rolls!.push(buf[3]);
      buf.splice(0, 4);
      moved++;
    }
    this.since += moved;
    if (this.since >= (this.mode === 'car' ? 3 : SR.segSamples)) {
      this.since = 0;
      this.sys.growPaved(road);
      if (road.path.len >= this.sys.maxLen() - SR.step * 4) this.sys.toast(this.sys.pave(false));
    }
  }

  /** ABSOLUTE deck point under the current controllable + its up (path mode). */
  private pose(out: THREE.Vector3, up: THREE.Vector3): boolean {
    const ctx = this.sys.ctx;
    const o = ctx.origin.offset;
    let body: RAPIER_T.RigidBody | null = null;
    if (ctx.game.mode === 'plane') body = ctx.planes.currentTracked?.body ?? null;
    else if (ctx.game.mode === 'car') body = ctx.vehicle.chassis ?? null;
    if (body && body.isValid()) {
      const t = body.translation(_rv);
      const r = body.rotation(_rq);
      _q.set(r.x, r.y, r.z, r.w);
      up.set(0, 1, 0).applyQuaternion(_q);
      out.set(t.x + o.x - up.x * SR.paveDrop, t.y - up.y * SR.paveDrop, t.z + o.z - up.z * SR.paveDrop);
      return true;
    }
    try {
      const h = ctx.control.active.handoff(_h);
      up.set(0, 1, 0);
      out.set(h.position.x + o.x, h.position.y - SR.paveDrop, h.position.z + o.z);
      return Number.isFinite(out.x);
    } catch {
      return false;
    }
  }

  // ───────────────────────────── ghost preview ─────────────────────────────
  private showGhost(on: boolean): void {
    const ctx = this.sys.ctx;
    if (on && !this.ghost) {
      const g = new THREE.BufferGeometry();
      this.ghostPos = new Float32Array(GHOST_N * 2 * 3);
      g.setAttribute('position', new THREE.BufferAttribute(this.ghostPos, 3).setUsage(THREE.DynamicDrawUsage));
      const idx: number[] = [];
      for (let i = 0; i < GHOST_N - 1; i++) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
      g.setIndex(idx);
      g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 200);
      const m = new THREE.Mesh(g, this.sys.ghostMaterial());
      m.name = 'skyroads.ghost';
      m.userData.owner = 'skyroads';
      m.userData.noOriginShift = true; // re-posed from ABSOLUTE data every frame
      m.frustumCulled = false;
      m.renderOrder = 5;
      this.ghost = m;
    }
    if (!this.ghost) return;
    if (on) ctx.engine.scene.add(this.ghost);
    else this.ghost.removeFromParent();
  }

  private updateGhost(): void {
    const m = this.ghost;
    const pos = this.ghostPos;
    if (!m || !pos) return;
    const o = this.sys.ctx.origin.offset;
    m.position.set(this.hx - o.x, this.hy, this.hz - o.z);
    const hw = SR.width / 2;
    if (this.mode === 'car') {
      // forward from the head along its heading, curving with the current yaw rate
      let yaw = this.yaw;
      const inp = this.sys.ctx.input.state as unknown as { steer?: number };
      const yr = -(inp.steer ?? 0) * SR.headYawRate * (Math.PI / 180);
      let x = 0, y = 0, z = 0;
      for (let i = 0; i < GHOST_N; i++) {
        const fx = Math.sin(yaw), fz = Math.cos(yaw);
        const rx = -Math.cos(yaw), rz = Math.sin(yaw);
        const k = i * 6;
        pos[k] = x - rx * hw;
        pos[k + 1] = y + 0.05;
        pos[k + 2] = z - rz * hw;
        pos[k + 3] = x + rx * hw;
        pos[k + 4] = y + 0.05;
        pos[k + 5] = z + rz * hw;
        const s = 40 / (GHOST_N - 1);
        x += fx * Math.cos(this.pitch) * s;
        y += Math.sin(this.pitch) * s;
        z += fz * Math.cos(this.pitch) * s;
        yaw += yr * (s / Math.max(8, this.sys.ctx.vehicle.state.speed || 8));
      }
    } else {
      // the stretch not built yet: from the last road sample through the lagging samples to you
      const road = this.road;
      if (!road) return;
      const c = road.spec.ctrl;
      const nc = c.length / 3;
      const buf = this.buf;
      const nb = buf.length / 4;
      const total = nc + nb;
      const from = Math.max(0, nc - 1);
      const P = (j: number, out: THREE.Vector3) => (j < nc ? out.set(c[j * 3], c[j * 3 + 1], c[j * 3 + 2]) : out.set(buf[(j - nc) * 4], buf[(j - nc) * 4 + 1], buf[(j - nc) * 4 + 2]));
      const Rl = (j: number) => (j < nc ? (road.spec.rolls?.[j] ?? 0) : buf[(j - nc) * 4 + 3]);
      for (let i = 0; i < GHOST_N; i++) {
        const j = Math.min(total - 1, from + Math.round(((total - 1 - from) * i) / (GHOST_N - 1)));
        P(j, _v);
        const x = _v.x - this.hx, y = _v.y - this.hy, z = _v.z - this.hz;
        const j2 = Math.min(total - 1, j + 1), j1 = Math.max(0, j2 - 1);
        P(j2, _t);
        P(j1, _b);
        _t.sub(_b);
        if (_t.lengthSq() < 1e-6) _t.set(0, 0, 1);
        _t.normalize();
        const rl = Rl(j);
        upFromRoll(_t.x, _t.y, _t.z, Number.isFinite(rl) ? rl : 0, null, _b);
        _r.crossVectors(_t, _b);
        const k = i * 6;
        pos[k] = x - _r.x * hw;
        pos[k + 1] = y - _r.y * hw;
        pos[k + 2] = z - _r.z * hw;
        pos[k + 3] = x + _r.x * hw;
        pos[k + 4] = y + _r.y * hw;
        pos[k + 5] = z + _r.z * hw;
      }
    }
    (m.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  }

  dispose(): void {
    this.showGhost(false);
    this.ghost?.geometry.dispose();
    this.ghost = null;
    this.road = null;
  }
}
