import * as THREE from 'three';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { MK, addendum, gearAngle, rootOf, tipRadius } from '../../terrain/gen/mechanisms';
import { CC } from './config';
import { MechSystem, type Rec } from './mechanisms';

/**
 * B20 · overclock: shoot the Mainspring (or `overclock`) and every mechanism within 5 km speeds up ×3 over 3 s
 * (extra time per meshing-chain root, so pairs keep meshing), glows red-hot and screams; 30 s later the cascade
 * failure races outward from the centre (5 s): 30 % of the gears shed 4–12 teeth (real D01 debris, ≤ 40 bodies, near
 * the camera only), pistons jam and burst in steam blasts, drawbridges slam down, one upright cogwheel jumps its axle
 * and rolls away across the plain for 60 s (scripted over the terrain, crushing along its path, then it wobbles and
 * falls flat); then everything that was overclocked SEIZES (frozen) until the world is restored.
 */

type State = 'idle' | 'ramp' | 'fail' | 'seized';

interface Failure {
  r: Rec;
  at: number;
  done: boolean;
}

interface Rolling {
  r: Rec;
  t: number;
  /** ABSOLUTE centre, travel direction (unit), spin angle, lean. */
  x: number;
  z: number;
  dx: number;
  dz: number;
  yaw: number;
  /** Travel sign along the wheel's plane (±1). */
  sg: number;
  spin: number;
  lean: number;
  y: number;
  hopY0: number;
  crushT: number;
  dustT: number;
  done: boolean;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _q3 = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);
const AZ = new THREE.Vector3(0, 0, 1);
const Q_TILT = new THREE.Quaternion().setFromAxisAngle(AZ, -Math.PI / 2);

export class Overclock {
  state: State = 'idle';
  t = 0;
  cx = 0;
  cz = 0;
  mul = 1;
  readonly keys = new Set<string>();
  readonly recs: Rec[] = [];
  private fails: Failure[] = [];
  roll: Rolling | null = null;
  teeth = 0;
  private sparkT = 0;
  readonly stats = { runs: 0, shed: 0, teeth: 0, bursts: 0, slams: 0, rolls: 0 };
  /** Show hooks (sound / camera), set by the system. */
  onFail: (() => void) | null = null;
  onBurst: ((at: THREE.Vector3) => void) | null = null;
  onShed: ((at: THREE.Vector3) => void) | null = null;
  onRoll: ((at: THREE.Vector3, first: boolean) => void) | null = null;

  constructor(
    private ctx: GameContext,
    private sys: MechSystem,
  ) {
    sys.mulOf = (key) => (this.keys.has(key) && (this.state === 'ramp' || this.state === 'fail') ? this.mul : 1);
  }

  get running(): boolean {
    return this.state === 'ramp' || this.state === 'fail';
  }

  /** Start at an ABSOLUTE point. Returns how many mechanisms speed up. */
  start(x: number, z: number): number {
    if (this.state === 'seized' || this.state === 'fail') this.restore();
    if (this.state === 'ramp') return this.recs.length;
    const S = this.sys;
    this.cx = x;
    this.cz = z;
    this.t = 0;
    this.mul = 1;
    this.keys.clear();
    this.recs.length = 0;
    this.fails.length = 0;
    this.teeth = 0;
    const R = CC.overclockRadius;
    for (const r of S.recs.values()) {
      if (r.ok !== 1 || r.m.kind === MK.road || r.m.kind === MK.clock) continue;
      if (len2(r.m.ax - x, r.m.az - z) > R) continue;
      this.recs.push(r);
      this.keys.add((r.m.master ? rootOf(r.m) : r.m).key);
    }
    this.state = 'ramp';
    this.stats.runs++;
    return this.recs.length;
  }

  /** Fixed step: the extra time of every overclocked root. */
  fixedUpdate(dt: number): void {
    if (!this.running) return;
    const extra = (this.mul - 1) * dt * Math.max(0, CC.gearSpeed);
    if (extra <= 0) return;
    const E = this.sys.extra;
    for (const k of this.keys) E.set(k, (E.get(k) ?? 0) + extra);
  }

  update(dt: number): void {
    if (this.roll && !this.roll.done) this.stepRoll(this.roll, dt);
    if (this.state === 'idle') return;
    const S = this.sys;
    this.t += dt;
    const ramp = Math.max(0.1, CC.overclockRamp);
    if (this.state === 'ramp' || this.state === 'fail') {
      const k = Math.min(1, this.t / ramp);
      this.mul = 1 + (CC.overclockMul - 1) * k * k * (3 - 2 * k);
    }
    // heat: builds over the run, dulls once seized
    const heatTarget = this.state === 'seized' ? 0.25 : Math.min(1, this.t / CC.overclockTime) * 0.95;
    for (const r of this.recs) {
      if (this.state === 'seized' && Math.abs(heatTarget - r.heat) < 0.004 && r.sig !== -2) continue;
      r.heat += (heatTarget - r.heat) * Math.min(1, dt * (this.state === 'seized' ? 0.25 : 1.5));
      for (const p of r.parts) {
        if (!p.moving) continue;
        p.tint.w = r.heat;
        if (this.state === 'seized') p.tint.set(0.62, 0.58, 0.55, r.heat);
        S.setTint(p);
      }
    }
    // the clock towers' hands race while the machine runs hot
    if (this.state === 'ramp' || this.state === 'fail') S.handExtra += dt * (this.mul - 1) * 0.25;
    if (this.state === 'ramp') {
      this.sparks(dt);
      if (this.t >= CC.overclockTime) this.beginFail();
    } else if (this.state === 'fail') {
      this.sparks(dt);
      let left = 0;
      for (const f of this.fails) {
        if (f.done) continue;
        if (this.t >= f.at) {
          f.done = true;
          this.failOne(f.r);
        } else left++;
      }
      if (!left && this.t > CC.overclockTime + CC.cascade + 1) this.seize();
    }
  }

  /** Sparks where the hot gears turn near the camera (rate-limited). */
  private sparks(dt: number): void {
    this.sparkT -= dt;
    if (this.sparkT > 0) return;
    this.sparkT = 0.12;
    const fx = this.ctx.fx;
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    let n = 0;
    for (const r of this.recs) {
      if (n >= 3) break;
      const m = r.m;
      if (m.kind !== MK.turntable && m.kind !== MK.cogwheel) continue;
      if (r.d > 1600 || Math.random() > 0.35) continue;
      const a = Math.random() * Math.PI * 2;
      const tip = tipRadius(m);
      if (m.kind === MK.turntable) _v.set(m.ax - o.x + Math.cos(a) * tip, r.y + 0.5, m.az - o.z + Math.sin(a) * tip);
      else _v.set(m.ax - o.x + Math.sin(m.yaw) * tip * (Math.random() < 0.5 ? -1 : 1), r.y + 1, m.az - o.z + Math.cos(m.yaw) * tip * (Math.random() < 0.5 ? -1 : 1));
      if (_v.distanceTo(cam) > 1800) continue;
      _w.set(Math.random() - 0.5, 1, Math.random() - 0.5).normalize();
      fx.sparks(_v, _w, 1.2 + this.mul * 0.4);
      n++;
    }
  }

  private beginFail(): void {
    this.state = 'fail';
    const ord = this.recs.slice().sort((a, b) => len2(a.m.ax - this.cx, a.m.az - this.cz) - len2(b.m.ax - this.cx, b.m.az - this.cz));
    const R = CC.overclockRadius;
    for (const r of ord) {
      const d = len2(r.m.ax - this.cx, r.m.az - this.cz);
      this.fails.push({ r, at: this.t + (d / R) * CC.cascade + Math.random() * 0.6, done: false });
    }
    // the runaway wheel: the biggest upright cogwheel near the camera
    const cam = this.sys.focusAbs();
    let best: Rec | null = null;
    let bs = -Infinity;
    for (const r of ord) {
      if (r.m.kind !== MK.cogwheel || r.roll) continue;
      const d = len2(r.m.ax - cam.x, r.m.az - cam.z);
      if (d > 4500) continue;
      const s = r.m.r * 2 - d * 0.1;
      if (s > bs) {
        bs = s;
        best = r;
      }
    }
    if (best) {
      const f = this.fails.find((q) => q.r === best);
      if (f) f.at = Math.min(f.at, this.t + 1.2);
      best.runaway = true;
    }
    this.onFail?.();
    _v.set(this.cx - this.ctx.origin.offset.x, this.sys.focusAbs().y, this.cz - this.ctx.origin.offset.z);
    this.ctx.events.emit('clockwork.overclock', { phase: 'fail', position: _v.clone(), count: this.recs.length });
  }

  private failOne(r: Rec): void {
    const m = r.m;
    const o = this.ctx.origin.offset;
    const near = r.d < 2200;
    switch (m.kind) {
      case MK.turntable:
      case MK.cogwheel: {
        if (r.runaway) {
          this.startRoll(r);
          break;
        }
        if (Math.random() < CC.shedShare) this.shed(r, near);
        break;
      }
      case MK.piston: {
        r.jam = true;
        this.stats.bursts++;
        _v.set(m.ax - o.x, r.y + 4, m.az - o.z);
        if (near) {
          this.ctx.fx.blast?.({ position: _v.clone(), tier: 'small', radius: 15, fireball: 4, source: 'clockwork.piston', chunks: false, fires: false });
          this.ctx.fx.steam?.(_v, 26);
          this.onBurst?.(_v);
        } else this.ctx.fx.steam?.(_v, 18);
        break;
      }
      case MK.drawbridge: {
        r.jam = true;
        this.stats.slams++;
        if (near) {
          for (const s of [-1, 1]) {
            _v.set(m.ax - o.x + Math.sin(m.yaw) * m.r * s * 0.2, r.y + 1, m.az - o.z + Math.cos(m.yaw) * m.r * s * 0.2);
            this.ctx.fx.dust(_v, 2.5, 0x8a8070);
            this.ctx.damage?.apply({ position: _v.clone(), radius: 14, impulse: 2e5, kind: 'impact', source: 'clockwork.drawbridge' });
          }
          this.onBurst?.(_v);
        }
        break;
      }
      case MK.orrery:
      case MK.mainspring:
      case MK.pendulum:
        break;
    }
  }

  /** A gear sheds teeth (overclock cascade or a weapon): `cap` = teeth bodies allowed for this one. */
  shed(r: Rec, near: boolean, cap = CC.teethCap - this.teeth): void {
    const m = r.m;
    r.broken = true;
    this.stats.shed++;
    for (const p of r.parts) {
      if (!p.moving) continue;
      if (p.geo.startsWith('tt') && !p.geo.startsWith('ttx')) this.sys.swapGeo(p, `ttx${m.vi}`);
      else if (p.geo.startsWith('cog') && !p.geo.startsWith('cogx')) this.sys.swapGeo(p, `cogx${m.vi}`);
    }
    const dmg = this.ctx.damage;
    if (!near || !dmg) return;
    const n = Math.min(4 + Math.floor(Math.random() * 9), cap);
    if (n <= 0) return;
    const o = this.ctx.origin.offset;
    const tip = tipRadius(m);
    const add = addendum(m.vi);
    const t = this.sys.timeOf(m);
    const th = gearAngle(m, t);
    const rim = Math.abs(m.speed) * m.r * this.mul * 2.2 + 12;
    for (let k = 0; k < n; k++) {
      const a = th + Math.random() * Math.PI * 2;
      // world position of the tooth + its tangential velocity
      let px: number;
      let py: number;
      let pz: number;
      let tx: number;
      let ty: number;
      let tz: number;
      if (m.kind === MK.turntable) {
        px = m.ax - o.x + Math.cos(a) * tip;
        pz = m.az - o.z - Math.sin(a) * tip;
        py = r.y + 2;
        tx = -Math.sin(a) * Math.sign(m.speed || 1);
        tz = -Math.cos(a) * Math.sign(m.speed || 1);
        ty = 0.6;
      } else {
        // upright: teeth above the ground leave from the upper half
        const b = Math.random() * Math.PI;
        const fx = Math.sin(m.yaw);
        const fz = Math.cos(m.yaw);
        px = m.ax - o.x + fx * Math.cos(b) * tip;
        pz = m.az - o.z + fz * Math.cos(b) * tip;
        py = r.y + Math.sin(b) * tip;
        const sg = Math.sign(m.speed || 1);
        tx = -fx * Math.sin(b) * sg;
        tz = -fz * Math.sin(b) * sg;
        ty = Math.cos(b) * sg;
      }
      _v.set(px, py, pz);
      _w.set(tx * rim + (Math.random() - 0.5) * 8, ty * rim + 10 + Math.random() * 14, tz * rim + (Math.random() - 0.5) * 8);
      const hr = m.r * add * 1.1;
      const hw = ((Math.PI * m.r) / m.vi) * 0.36;
      const ht = m.kind === MK.turntable ? 2 : Math.min(m.h / 2, 12);
      dmg.debris.spawn({
        position: _v.clone(),
        half: new THREE.Vector3(Math.max(0.6, hw), Math.max(0.6, ht), Math.max(0.6, hr)),
        shape: 'wedge',
        look: 'metal',
        color: Math.random() < 0.5 ? 0xc8a04a : 0xe8c86a,
        velocity: _w.clone(),
        angular: new THREE.Vector3((Math.random() - 0.5) * 6, (Math.random() - 0.5) * 6, (Math.random() - 0.5) * 6),
        hot: 0.7,
        collide: 'full',
        settle: 'rubble',
        life: 40,
      });
      this.teeth++;
      this.stats.teeth++;
    }
    _v.set(m.ax - o.x, r.y + 3, m.az - o.z);
    this.ctx.fx.sparks(_v, UP, 3);
    this.onShed?.(_v);
  }

  // ─────────────────────────────── the runaway wheel ───────────────────────────────

  private startRoll(r: Rec): void {
    const m = r.m;
    const dir = Math.sign(m.speed || 1);
    const fx = Math.sin(m.yaw) * dir;
    const fz = Math.cos(m.yaw) * dir;
    this.roll = { r, t: 0, x: m.ax, z: m.az, dx: fx, dz: fz, yaw: m.yaw, sg: dir, spin: gearAngle(m, this.sys.timeOf(m)), lean: 0, y: r.y, hopY0: r.y, crushT: 0, dustT: 0, done: false };
    r.roll = { x: m.ax, y: r.y, z: m.az, q: new THREE.Quaternion(), speed: 0 };
    this.stats.rolls++;
    const o = this.ctx.origin.offset;
    _v.set(m.ax - o.x, r.y, m.az - o.z);
    this.onRoll?.(_v, true);
  }

  private ground(ax: number, az: number): number {
    const o = this.ctx.origin.offset;
    try {
      return this.ctx.terrain?.heightAt(ax - o.x, az - o.z) ?? this.roll!.r.y;
    } catch {
      return this.roll!.r.y;
    }
  }

  private stepRoll(R0: Rolling, dt: number): void {
    const r = R0.r;
    const m = r.m;
    const ro = r.roll;
    if (!ro) {
      R0.done = true;
      return;
    }
    R0.t += dt;
    const tip = tipRadius(m);
    const T = CC.rollTime;
    const hop = 1.4;
    let speed = 0;
    if (R0.t < hop) {
      // jumps its axle: up out of the slot, onto the plain ahead
      const k = R0.t / hop;
      speed = CC.rollSpeed * 0.5 * k;
      const g = this.ground(R0.x, R0.z);
      R0.y = R0.hopY0 + (g + tip - R0.hopY0) * Math.min(1, k * 1.3) + Math.sin(k * Math.PI) * tip * 0.25;
    } else if (R0.t < T - 5) {
      speed = CC.rollSpeed;
      // drift: a slow wander of the heading
      R0.yaw += Math.sin(R0.t * 0.23 + (m.id % 97)) * 0.04 * dt;
      R0.dx = Math.sin(R0.yaw) * R0.sg;
      R0.dz = Math.cos(R0.yaw) * R0.sg;
      R0.y = this.ground(R0.x, R0.z) + tip;
      R0.lean = Math.sin(R0.t * 1.7) * 0.04;
    } else if (R0.t < T) {
      // slows, wobbles, falls flat
      const k = (R0.t - (T - 5)) / 5;
      speed = CC.rollSpeed * (1 - k) * (1 - k);
      R0.lean = Math.sin(R0.t * (3 + k * 6)) * 0.08 * (1 - k) + (Math.PI / 2) * k * k;
      const g = this.ground(R0.x, R0.z);
      R0.y = g + tip * Math.cos(R0.lean) + (m.h / 2) * Math.sin(R0.lean);
    } else {
      R0.done = true;
      R0.lean = Math.PI / 2;
      R0.y = this.ground(R0.x, R0.z) + m.h / 2;
      _v.set(R0.x - this.ctx.origin.offset.x, R0.y, R0.z - this.ctx.origin.offset.z);
      this.ctx.damage?.apply({ position: _v.clone(), radius: tip, impulse: 1.5e6, kind: 'crush', source: 'clockwork.wheel' });
      this.ctx.fx.dust(_v, 6, 0x9a8c70);
      this.onRoll?.(_v, false);
    }
    R0.x += R0.dx * speed * dt;
    R0.z += R0.dz * speed * dt;
    R0.spin -= (speed / tip) * dt;
    // pose: heading (wheel plane along the travel) · lean about the travel axis · tilt (axle across) · spin
    _q.setFromAxisAngle(UP, Math.atan2(R0.dx, R0.dz));
    _q2.setFromAxisAngle(AZ, R0.lean);
    _q3.setFromAxisAngle(UP, R0.spin);
    ro.q.copy(_q).multiply(_q2).multiply(Q_TILT).multiply(_q3);
    ro.x = R0.x;
    ro.y = R0.y;
    ro.z = R0.z;
    ro.speed = speed;
    // crush along the path + a dust trail
    const o = this.ctx.origin.offset;
    if (speed > 2) {
      R0.crushT -= dt;
      if (R0.crushT <= 0) {
        R0.crushT = 0.15;
        _v.set(R0.x - o.x, R0.y - tip + 2, R0.z - o.z);
        _w.set(R0.dx, 0.2, R0.dz);
        this.ctx.damage?.apply({ position: _v.clone(), radius: Math.max(8, tip * 0.3), impulse: 1.2e6, kind: 'crush', source: 'clockwork.wheel', dir: _w.clone(), velocity: _w.clone().multiplyScalar(speed) });
        this.ctx.events.emit('clockwork.crush', { kind: 'wheel', position: _v.clone(), key: m.key });
      }
      R0.dustT -= dt;
      if (R0.dustT <= 0) {
        R0.dustT = 0.1;
        _v.set(R0.x - o.x, R0.y - tip + 1, R0.z - o.z);
        this.ctx.fx.dust(_v, 1.6, 0xb8a88a);
      }
    }
  }

  /** The proxy target for the director: the rolling wheel (LOCAL) or null. */
  rollingAt(out: THREE.Vector3): boolean {
    const R0 = this.roll;
    if (!R0 || R0.done) return false;
    const o = this.ctx.origin.offset;
    out.set(R0.x - o.x, R0.y, R0.z - o.z);
    return true;
  }

  private seize(): void {
    this.state = 'seized';
    const S = this.sys;
    S.handFrozen = ((this.ctx.env.clockHours ?? 12) + S.handExtra) % 24;
    for (const k of this.keys) {
      S.frozen.set(k, S.T + (S.extra.get(k) ?? 0));
    }
    _v.set(this.cx - this.ctx.origin.offset.x, 0, this.cz - this.ctx.origin.offset.z);
    this.ctx.events.emit('clockwork.overclock', { phase: 'seized', position: _v.clone(), count: this.keys.size });
  }

  /** Everything back: teeth, jams, the wheel in its slot, clocks running. */
  restore(): void {
    const S = this.sys;
    for (const k of this.keys) {
      S.frozen.delete(k);
      S.extra.delete(k);
    }
    for (const r of this.recs) this.restoreRec(r);
    // also any rec touched outside the list (a rolled wheel scanned out)
    for (const r of S.recs.values()) if (r.broken || r.jam || r.roll || r.heat > 0 || r.snapped) this.restoreRec(r);
    this.keys.clear();
    this.recs.length = 0;
    this.fails.length = 0;
    this.roll = null;
    this.mul = 1;
    this.t = 0;
    S.handExtra = 0;
    S.handFrozen = null;
    if (this.state !== 'idle') {
      this.state = 'idle';
      _v.set(0, 0, 0);
      this.ctx.events.emit('clockwork.overclock', { phase: 'restored', position: _v.clone(), count: 0 });
    }
  }

  private restoreRec(r: Rec): void {
    const S = this.sys;
    r.broken = false;
    r.jam = false;
    r.heat = 0;
    r.roll = null;
    r.runaway = false;
    if (r.snapped) {
      r.snapped = false;
      S.dropPhys(r);
    }
    for (const p of r.parts) {
      if (p.geo.startsWith('pendr')) S.swapGeo(p, `penda${p.geo.slice(5)}`);
      if (p.geo.startsWith('ttx')) S.swapGeo(p, `tt${p.geo.slice(3)}`);
      else if (p.geo.startsWith('cogx')) S.swapGeo(p, `cog${p.geo.slice(4)}`);
      p.tint.set(1, 1, 1, 0);
      S.setTint(p);
    }
  }

  status(): Record<string, unknown> {
    return {
      state: this.state,
      t: Math.round(this.t * 10) / 10,
      mul: Math.round(this.mul * 100) / 100,
      mechanisms: this.recs.length,
      rolling: !!(this.roll && !this.roll.done),
      teethNow: this.teeth,
      ...this.stats,
    };
  }
}
