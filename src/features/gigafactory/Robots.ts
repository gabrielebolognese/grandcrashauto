import * as THREE from 'three';
import type { DestructibleHandle } from '../damage/types';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle } from '../fleet/types';
import type { DefBatch } from '../fleet/render/FleetRenderer';
import type { PlayerVehicle } from '../../vehicle/PlayerVehicle';
import { fxKit } from '../meteors/util';
import { CELL, RAMP } from '../../fx/textures';
import { GIGA } from './config';
import { ARM } from './geo';
import { BOOTH_COLORS, type ArmSpot } from './layout';
import type { Plant } from './Plant';
import type { GigaSystem } from './GigaSystem';
import { servoSound, weldSound, clunkSound } from './sound';

type Mode = 'work' | 'reach' | 'hold' | 'weld' | 'windup' | 'spray' | 'cool' | 'dead';

/** What an arm holds: the player's car or a fleet car. */
interface Held {
  player: boolean;
  f: FleetVehicle | null;
  /** Hang offset below the tool tip (m), spin while swung. */
  drop: number;
  spin: number;
  q: THREE.Quaternion;
}

export interface Arm {
  spot: ArmSpot;
  /** Tool tip now / goal (site frame). */
  tx: number;
  ty: number;
  tz: number;
  gx: number;
  gy: number;
  gz: number;
  speed: number;
  mode: Mode;
  t: number;
  dur: number;
  cyc: number;
  held: Held | null;
  partner: Arm | null;
  dmg: DestructibleHandle | null;
  scanT: number;
  /** Sparks at the tool this frame (0..1). */
  weld: number;
  color: number;
}

const _p = new THREE.Vector3();
const _w = new THREE.Vector3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _e = new THREE.Euler();
const _s = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const _uv = { x: 0, y: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const ZERO = { x: 0, y: 0, z: 0 };
const NEAR: FleetVehicleHandle[] = [];
const BETA = 0.95; // tool pitch below horizontal (rad)

/**
 * T6-N09 · The robot arms of every built plant: 6-joint arms (pedestal, turret yaw, shoulder, elbow, wrist, tool) drawn
 * as ONE InstancedMesh per link kind; analytic 2-link IK + a fixed-pitch wrist toward a tool-tip goal. Normal days:
 * weld cycles on the passing line-A bodies (sparks), line-B arms work on the ride's car. HAYWIRE: grab anything within
 * reach (the player's car, fleet cars, bodies torn off their hooks), then weld it to what a neighbour holds (a
 * Frankencar), throw it (biased at you), spray it or drop it.
 */
export class Robots {
  private readonly st = new Map<Plant, Arm[]>();
  private sparkBudget = 0;
  private servoT = 0;

  constructor(private sys: GigaSystem) {}

  arms(p: Plant): Arm[] | undefined {
    return this.st.get(p);
  }

  siteBuilt(p: Plant): void {
    const L = p.layout;
    const arms: Arm[] = L.arms.map((spot, i) => {
      const r = this.rest(spot, _p);
      return {
        spot, tx: r.x, ty: r.y, tz: r.z, gx: r.x, gy: r.y, gz: r.z, speed: 4, mode: 'work' as Mode, t: 0, dur: 0,
        cyc: ((i * 0.618) % 1) * 3.2, held: null, partner: null, dmg: null, scanT: (i % 8) * 0.03, weld: 0, color: 0xffffff,
      };
    });
    this.st.set(p, arms);
    this.register(p, arms);
    this.drawAll(p, arms);
  }

  siteGone(p: Plant): void {
    const arms = this.st.get(p);
    if (!arms) return;
    for (const a of arms) {
      this.release(p, a, null);
      a.dmg?.unregister();
      a.dmg = null;
    }
    this.st.delete(p);
  }

  /** D01: every arm a 300 hp destructible (a destroyed arm sparks, sags and drops its links as debris). */
  private register(p: Plant, arms: Arm[]): void {
    const dmg = this.sys.ctx.damage;
    if (!dmg) return;
    for (const a of arms) {
      p.toWorld(a.spot.u, 3.2, a.spot.v, _p);
      a.dmg = dmg.register({
        kind: 'structure', material: 'metal', center: _p.clone(), radius: 2.6, hp: GIGA.armHp, owner: this,
        resist: { fire: 0.2, bullet: 0.5 },
        onHit: (_h, hit) => this.sys.hallHit(p, hit.amount),
        onDestroyed: () => this.kill(p, a),
        onRestore: () => this.revive(p, a),
      });
    }
  }

  private kill(p: Plant, a: Arm): void {
    if (a.mode === 'dead') return;
    this.release(p, a, null);
    a.mode = 'dead';
    a.color = 0x3a3634;
    const ctx = this.sys.ctx;
    p.toWorld(a.tx, a.ty, a.tz, _p);
    try {
      ctx.fx.sparks(_p, _n, 1);
      ctx.fx.smoke(_p, 0.6);
      // the tool and wrist come off as debris
      ctx.damage?.debris.burst(_p, { count: 4, size: 0.5, look: 'paint', color: 0xff8a2a, speed: 6, hot: 0.6 });
    } catch {
      /* fx */
    }
    clunkSound(ctx, _p, 1);
    this.sys.armBroken(p);
  }

  private revive(p: Plant, a: Arm): void {
    if (a.mode !== 'dead') return;
    a.mode = 'work';
    a.color = 0xffffff;
    void p;
  }

  /** Rest pose of an arm's tool tip (folded over its pedestal, toward its line). */
  private rest(spot: ArmSpot, out: THREE.Vector3): THREE.Vector3 {
    return out.set(spot.u, 4.3, spot.v + spot.side * 2.4);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(p: Plant, dt: number, animate: boolean, time: number): void {
    const arms = this.st.get(p);
    if (!arms) return;
    const hay = this.sys.isHaywire(p);
    this.sparkBudget = Math.min(30, this.sparkBudget + dt * 16 * (this.sys.ctx.quality.level === 'low' ? 0.4 : 1));
    const ride = this.sys.ride.carSite(p);
    for (const a of arms) {
      if (a.mode === 'dead') {
        // sag: the tool droops to the floor beside the pedestal
        a.gx = a.spot.u + 0.4;
        a.gy = 1.2;
        a.gz = a.spot.v + a.spot.side * 3.4;
        a.speed = 1.2;
      } else if (hay) this.haywire(p, a, arms, dt);
      else this.work(p, a, dt, time, ride);
      // move the tool toward its goal
      const k = 1 - Math.exp(-dt * a.speed);
      a.tx += (a.gx - a.tx) * k;
      a.ty += (a.gy - a.ty) * k;
      a.tz += (a.gz - a.tz) * k;
      // reach limit (the IK clamps, the tool follows what the arm can reach)
      if (a.held) this.carry(p, a, dt);
      if (a.weld > 0 && animate) this.sparks(p, a);
    }
    if (animate) this.drawAll(p, arms);
    this.servoT -= dt;
    if (this.servoT <= 0 && animate && p.dist < 160) {
      this.servoT = hay ? 0.7 : 2.4;
      p.toWorld(p.layout.lineU0 + p.layout.N * p.layout.S * 0.4, 4, 0, _p);
      servoSound(this.sys.ctx, _p, hay ? 1 : 0.4);
    }
  }

  /** Production: weld cycles on the passing body (line A), the ride's car (line B), else a slow idle sweep. */
  private work(p: Plant, a: Arm, dt: number, time: number, ride: { u: number; v: number; y: number; kind: string } | null): void {
    const L = p.layout;
    a.weld = 0;
    a.speed = 5;
    if (a.mode !== 'work') {
      // haywire ended mid-action: let go and go home
      this.release(p, a, null);
      a.mode = 'work';
    }
    const lv = L.lineV[a.spot.line];
    if (a.spot.line === 1) {
      if (ride && Math.abs(ride.u - a.spot.u) < 11) {
        // the ride's car: all hands on it (fast, sparks on weld / wheels / swap stations)
        const ph = time * 7 + a.cyc * 3;
        a.gx = ride.u + Math.sin(ph) * 1.4;
        a.gy = ride.y + 1.0 + Math.sin(ph * 1.3) * 0.25;
        a.gz = lv - a.spot.side * 1.0;
        a.speed = 10;
        a.weld = ride.kind === 'weld' || ride.kind === 'wheels' || ride.kind === 'swap' ? 1 : ride.kind === 'strip' ? 0.4 : 0;
        return;
      }
      const r = this.rest(a.spot, _p);
      a.gx = r.x + Math.sin(time * 0.4 + a.cyc) * 0.6;
      a.gy = r.y + Math.sin(time * 0.3 + a.cyc) * 0.2;
      a.gz = r.z;
      a.speed = 2;
      return;
    }
    const bu = this.sys.line.bodyNear(p, a.spot.u);
    if (!(Math.abs(bu - a.spot.u) < 7)) {
      const r = this.rest(a.spot, _p);
      a.gx = r.x;
      a.gy = r.y;
      a.gz = r.z;
      return;
    }
    const ph = (time + a.cyc) % 3.2;
    if (ph < 0.7 || ph > 2.4) {
      const r = this.rest(a.spot, _p);
      a.gx = ph < 0.7 ? bu + (a.cyc - 1.6) * 0.8 : r.x;
      a.gy = ph < 0.7 ? L.hangY + 1.6 : r.y;
      a.gz = ph < 0.7 ? lv - a.spot.side * 1.6 : r.z;
      a.speed = 6;
    } else {
      a.gx = bu + (a.cyc - 1.6) * 0.8 + Math.sin(ph * 9) * 0.06;
      a.gy = L.hangY + 0.8 + Math.sin(ph * 2.1 + a.cyc) * 0.3;
      a.gz = lv - a.spot.side * 0.95;
      a.speed = 9;
      a.weld = 0.7;
    }
    void dt;
  }

  // ─────────────────────────────── HAYWIRE ───────────────────────────────
  private haywire(p: Plant, a: Arm, arms: Arm[], dt: number): void {
    const ctx = this.sys.ctx;
    a.t += dt;
    a.weld = 0;
    switch (a.mode) {
      case 'work':
      case 'cool': {
        if (a.mode === 'cool' && a.t < a.dur) {
          this.flail(a, a.t);
          return;
        }
        a.mode = 'work';
        this.flail(a, a.t);
        a.scanT -= dt;
        if (a.scanT > 0) return;
        a.scanT = 0.25 + Math.random() * 0.2;
        this.scan(p, a);
        return;
      }
      case 'reach': {
        const h = a.held;
        if (!h || !this.heldPos(h, _p)) { // T0 hook (Z13): held can be cleared while reaching (page error under film --strict)
          this.release(p, a, null);
          return;
        }
        p.toSite(_p.x, _p.z, _uv);
        a.gx = _uv.x;
        a.gy = _p.y - p.y + 1.3;
        a.gz = _uv.y;
        a.speed = 7;
        if (a.t > a.dur) this.grab(p, a);
        return;
      }
      case 'hold': {
        // swing it up and around
        const ph = a.t * 2.2 + a.cyc;
        a.gx = a.spot.u + Math.sin(ph) * 3.5;
        a.gy = 5.6 + Math.sin(ph * 1.7) * 0.8;
        a.gz = a.spot.v + a.spot.side * (3.5 + Math.cos(ph) * 1.5);
        a.speed = 3.5;
        // a neighbour holding something within weld reach → weld the two
        if (a.t > 0.6 && !a.partner) {
          for (const b of arms) {
            if (b === a || b.mode !== 'hold' || !b.held || b.partner) continue;
            const dx = b.tx - a.tx, dz = b.tz - a.tz;
            if (dx * dx + dz * dz > GIGA.weldReach * GIGA.weldReach * 2.2) continue;
            a.partner = b;
            b.partner = a;
            a.mode = b.mode = 'weld';
            a.t = b.t = 0;
            a.dur = b.dur = 1.6;
            p.toWorld((a.tx + b.tx) / 2, 5, (a.tz + b.tz) / 2, _p);
            ctx.events.emit('toast', { text: '⚡ The robots are WELDING cars together' });
            return;
          }
        }
        if (a.t > a.dur) {
          const r = Math.random();
          a.t = 0;
          if (r < 0.6) {
            a.mode = 'windup';
            a.dur = 0.55;
          } else if (r < 0.85) {
            a.mode = 'spray';
            a.dur = 1.6;
          } else {
            this.release(p, a, null);
            this.cool(a);
          }
        }
        return;
      }
      case 'weld': {
        const b = a.partner;
        if (!b || b.mode !== 'weld' || !a.held || !b.held) {
          a.partner = null;
          a.mode = a.held ? 'hold' : 'work';
          a.t = 0;
          return;
        }
        const mx = (a.tx + b.tx) / 2, mz = (a.tz + b.tz) / 2;
        const k = Math.min(1, a.t / 0.9);
        const side = a.spot.i < b.spot.i ? -1 : 1;
        a.gx = mx + side * (1.8 - k * 0.9);
        a.gy = 4.8;
        a.gz = mz;
        a.speed = 4;
        a.weld = 1;
        if (a.t > a.dur && a.spot.i < b.spot.i) this.sys.fuse(p, a, b, arms);
        return;
      }
      case 'windup': {
        // pull back, then fling
        a.gx = a.spot.u - Math.sign(a.tx - a.spot.u || 1) * 2;
        a.gy = 6.5;
        a.gz = a.spot.v - a.spot.side * 1.5;
        a.speed = 5;
        if (a.t > a.dur) this.fling(p, a);
        return;
      }
      case 'spray': {
        a.weld = 0;
        const ph = a.t * 3 + a.cyc;
        a.gx = a.spot.u + Math.sin(ph) * 2.5;
        a.gy = 4.5;
        a.gz = a.spot.v + a.spot.side * 3;
        if (Math.random() < dt * 12) this.paintMist(p, a);
        if (a.t > a.dur) {
          this.recolor(a);
          this.release(p, a, null);
          this.cool(a);
        }
        return;
      }
      default:
        return;
    }
  }

  private flail(a: Arm, t: number): void {
    const ph = t * 4.3 + a.cyc * 2;
    a.gx = a.spot.u + Math.sin(ph) * 3;
    a.gy = 3.2 + Math.sin(ph * 1.9) * 2.2;
    a.gz = a.spot.v + a.spot.side * (2.6 + Math.cos(ph * 0.7) * 2.4);
    a.speed = 6;
  }

  private cool(a: Arm): void {
    a.mode = 'cool';
    a.t = 0;
    a.dur = 1.2 + Math.random() * 1.2;
    a.partner = null;
  }

  /** Nearest graspable thing within reach: the player's car, a fleet car, or the body on this arm's hook (torn off). */
  private scan(p: Plant, a: Arm): void {
    const sys = this.sys;
    const ctx = sys.ctx;
    const reach = GIGA.armReach;
    p.toWorld(a.spot.u, 0, a.spot.v, _w);
    let best: Held | null = null;
    let bd = reach * reach;
    // the player's car
    const pv = ctx.vehicle;
    if (ctx.game.mode === 'car' && pv.active && !pv.state.exploded && !sys.heldPlayer() && !sys.ride.active) {
      const sp = pv.state.position;
      const dx = sp.x - _w.x, dz = sp.z - _w.z;
      const d = dx * dx + dz * dz;
      if (d < bd && sp.y - p.y < 6) {
        bd = d;
        best = { player: true, f: null, drop: 1.25, spin: 0, q: new THREE.Quaternion() };
      }
    }
    // fleet cars (not already held / pinned)
    if (ctx.fleet) {
      ctx.fleet.near(_w, reach, NEAR);
      for (const h of NEAR) {
        const f = h as FleetVehicle;
        if (!h.alive || f.held || f.pinned || f.dead || !h.body) continue;
        if (f.def.mass > 30000) continue;
        if (sys.isHeld(f)) continue;
        const dx = h.position.x - _w.x, dz = h.position.z - _w.z;
        const d = dx * dx + dz * dz;
        if (d < bd && h.position.y - p.y < 6) {
          bd = d;
          best = { player: false, f, drop: 1.4, spin: 0, q: new THREE.Quaternion() };
        }
      }
      NEAR.length = 0;
    }
    // nothing near: rip the body off the hook in front of it (line A arms), if the live budget allows
    if (!best && a.spot.line === 0 && sys.liveRoom() > 0 && Math.random() < 0.5) {
      const b = sys.line.unhook(p, a.spot.u);
      if (b) {
        const f = sys.spawnLive(b.def, b.x, b.y + 0.05, b.z, b.yaw, b.color);
        if (f) best = { player: false, f, drop: 1.4, spin: 0, q: new THREE.Quaternion() };
      }
    }
    if (!best) {
      // a worker in reach: snatched and flung across the hall
      if (Math.random() < 0.35) {
        const ang = Math.random() * Math.PI * 2;
        const sp = 9 + Math.random() * 10;
        if (sys.workers.snatch(p, _w.x, _w.z, reach, Math.cos(ang) * sp, 7 + Math.random() * 5, Math.sin(ang) * sp)) {
          p.toWorld(a.spot.u, 3, a.spot.v, _p);
          clunkSound(ctx, _p, 0.7);
          sys.stats.thrown++;
          this.cool(a);
        }
      }
      return;
    }
    a.held = best;
    a.mode = 'reach';
    a.t = 0;
    a.dur = 0.55;
  }

  /** World position of what is held (the car's centre) into out; false when it is gone. */
  private heldPos(h: Held, out: THREE.Vector3): boolean {
    const ctx = this.sys.ctx;
    if (h.player) {
      if (ctx.game.mode !== 'car' || !ctx.vehicle.active || ctx.vehicle.state.exploded) return false;
      out.copy(ctx.vehicle.state.position);
      return true;
    }
    const f = h.f;
    if (!f || !f.alive || f.dead) return false;
    out.copy(f.position);
    return true;
  }

  /** Close the jaws: pin it to the tool. */
  private grab(p: Plant, a: Arm): void {
    const h = a.held!;
    const ctx = this.sys.ctx;
    if (h.player) {
      const pv = ctx.vehicle as unknown as PlayerVehicle;
      const b = pv.chassis;
      if (!b) {
        a.held = null;
        this.cool(a);
        return;
      }
      const r = b.rotation();
      h.q.set(r.x, r.y, r.z, r.w);
      const t = b.translation();
      pv.lockTo({ p: new THREE.Vector3(t.x, t.y, t.z), q: h.q.clone(), v: new THREE.Vector3(), cycle: 0 });
      ctx.events.emit('toast', { text: '🦾 A robot arm GRABBED your car' });
      ctx.cameraRig.shake(0.35, 0.35);
      ctx.events.emit('vibrate', { pattern: [40, 30, 80] });
    } else if (h.f) {
      h.f.setAi('parked');
      h.f.editorHold(true);
      h.q.copy(h.f.quaternion);
    }
    p.toWorld(a.tx, a.ty, a.tz, _p);
    clunkSound(ctx, _p, 0.8);
    a.mode = 'hold';
    a.t = 0;
    a.dur = 1.2 + Math.random() * 1.4;
    h.spin = (Math.random() - 0.5) * 2;
  }

  /** Every frame while held: the car hangs under the tool (spinning a little). */
  private carry(p: Plant, a: Arm, dt: number): void {
    const h = a.held;
    if (!h || a.mode === 'reach') return; // T0 hook (Z13): nothing held any more
    p.toWorld(a.tx, a.ty - h.drop, a.tz, _p);
    _q.setFromAxisAngle(_n, h.spin * dt);
    h.q.premultiply(_q);
    if (h.player) {
      const pv = this.sys.ctx.vehicle as unknown as PlayerVehicle;
      const l = pv.lock;
      if (!l || this.sys.ctx.game.mode !== 'car' || pv.state.exploded) {
        a.held = null;
        this.cool(a);
        return;
      }
      _v.copy(_p).sub(l.p).multiplyScalar(dt > 0 ? 1 / dt : 0);
      if (_v.lengthSq() > 900) _v.setLength(30);
      l.v.copy(_v);
      l.p.copy(_p);
      l.q.copy(h.q);
    } else if (h.f) {
      if (!h.f.alive || h.f.dead) {
        a.held = null;
        this.cool(a);
        return;
      }
      _p.y -= 0.5;
      h.f.editorPose(_p, h.q);
    }
  }

  /** Let go (with a velocity, or null = drop). */
  release(p: Plant, a: Arm, vel: THREE.Vector3 | null): void {
    const h = a.held;
    a.held = null;
    if (a.partner && a.partner.partner === a) a.partner.partner = null;
    a.partner = null;
    if (!h) return;
    const ctx = this.sys.ctx;
    if (h.player) {
      const pv = ctx.vehicle as unknown as PlayerVehicle;
      if (pv.lock) pv.lockTo(null);
      const b = pv.chassis;
      if (b && vel) {
        b.setLinvel(vel, true);
        b.setAngvel({ x: (Math.random() - 0.5) * 3, y: (Math.random() - 0.5) * 2, z: (Math.random() - 0.5) * 3 }, true);
      }
    } else if (h.f && h.f.alive) {
      h.f.editorHold(false);
      const b = h.f.body;
      if (b && vel) {
        b.setLinvel(vel, true);
        b.setAngvel({ x: (Math.random() - 0.5) * 4, y: (Math.random() - 0.5) * 3, z: (Math.random() - 0.5) * 4 }, true);
      }
    }
    void p;
  }

  /** Throw: 18–35 m/s, biased toward the player. */
  private fling(p: Plant, a: Arm): void {
    const ctx = this.sys.ctx;
    const h = a.held;
    p.toWorld(a.tx, a.ty, a.tz, _p);
    const f = this.sys.focus;
    let dx = Math.random() - 0.5, dz = Math.random() - 0.5;
    if (f && !h?.player) {
      const tx = f.x - _p.x, tz = f.z - _p.z;
      const l = Math.sqrt(tx * tx + tz * tz) || 1;
      dx = dx * 0.8 + (tx / l) * 0.9;
      dz = dz * 0.8 + (tz / l) * 0.9;
    }
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    const sp = GIGA.throwMin + Math.random() * (GIGA.throwMax - GIGA.throwMin);
    _v.set((dx / l) * sp, 5 + Math.random() * 6, (dz / l) * sp);
    if (h?.player) {
      ctx.game.slowMo(0.45, 1.1);
      ctx.events.emit('toast', { text: '🦾 THROWN' });
    }
    this.release(p, a, _v);
    this.sys.stats.thrown++;
    clunkSound(ctx, _p, 1);
    try {
      ctx.fx.sparks(_p, _n, 0.6);
    } catch {
      /* fx */
    }
    this.cool(a);
  }

  /** Spray-paint mist from the tool (fx particles, a booth colour). */
  private paintMist(p: Plant, a: Arm): void {
    const K = fxKit(this.sys.ctx);
    if (!K) return;
    const col = BOOTH_COLORS[(a.spot.i + Math.floor(a.cyc * 3)) % 3][0];
    _c.setHex(col);
    p.toWorld(a.tx, a.ty, a.tz, _p);
    for (let i = 0; i < 3; i++) {
      const sp = K.s.reset();
      sp.x = _p.x;
      sp.y = _p.y - 0.3;
      sp.z = _p.z;
      sp.vx = (Math.random() - 0.5) * 4;
      sp.vy = -2 - Math.random() * 3;
      sp.vz = (Math.random() - 0.5) * 4;
      sp.air(1.2, K.wind, 0.2);
      sp.life = 1.2 + Math.random();
      sp.size0 = 0.6;
      sp.size1 = 3 + Math.random() * 2;
      sp.cell = CELL.SMOKE_A;
      sp.ramp = RAMP.SMOKE_LIGHT;
      sp.heat = 0.2;
      sp.tint(_c.r * 1.4, _c.g * 1.4, _c.b * 1.4, 0.75);
      K.main.emit(sp, K.time);
    }
  }

  /** The held car takes the spray colour. */
  private recolor(a: Arm): void {
    const h = a.held;
    if (!h) return;
    const col = BOOTH_COLORS[(a.spot.i + Math.floor(a.cyc * 3)) % 3][0];
    if (h.f && h.f.alive) {
      (h.f.batch as unknown as DefBatch).setColor(h.f.slot, _c.setHex(col));
    } else if (h.player) this.sys.paintPlayer(col);
  }

  private sparks(p: Plant, a: Arm): void {
    if (this.sparkBudget < 1 || p.dist > 220 || Math.random() > a.weld * 0.5) return;
    this.sparkBudget -= 1;
    p.toWorld(a.tx, a.ty, a.tz, _p);
    _v.set(Math.random() - 0.5, 0.6, Math.random() - 0.5).normalize();
    try {
      this.sys.ctx.fx.sparks(_p, _v, 0.35 + a.weld * 0.4);
    } catch {
      /* fx */
    }
    if (Math.random() < 0.15) weldSound(this.sys.ctx, _p);
  }

  // ─────────────────────────────── drawing (IK) ───────────────────────────────
  private drawAll(p: Plant, arms: Arm[]): void {
    const meshes = p.arms;
    if (meshes.length < 6) return;
    for (let i = 0; i < arms.length; i++) this.pose(meshes, i, arms[i]);
    for (const m of meshes) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
  }

  private pose(meshes: THREE.InstancedMesh[], i: number, a: Arm): void {
    const A = ARM;
    const bu = a.spot.u, bv = a.spot.v;
    let dx = a.tx - bu, dz = a.tz - bv;
    const hd = Math.sqrt(dx * dx + dz * dz);
    if (hd < 0.3) {
      dx = 0;
      dz = a.spot.side * 0.3;
    }
    const yaw = Math.atan2(dx, dz);
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    // wrist = tool tip − approach × (wrist + tool); approach = forward, pitched BETA down
    const cb = Math.cos(BETA), sb = Math.sin(BETA);
    const lw = A.wrist + A.tool;
    const wx = a.tx - fx * cb * lw, wy = a.ty + sb * lw, wz = a.tz - fz * cb * lw;
    const sy = A.shoulderY;
    let d = (wx - bu) * fx + (wz - bv) * fz; // horizontal reach along the yaw
    let h = wy - sy;
    let D = Math.sqrt(d * d + h * h);
    const maxD = A.L1 + A.L2 - 0.02, minD = Math.abs(A.L1 - A.L2) + 0.1;
    if (D > maxD) {
      d *= maxD / D;
      h *= maxD / D;
      D = maxD;
    } else if (D < minD) {
      const k = minD / Math.max(1e-3, D);
      d *= k;
      h *= k;
      D = minD;
    }
    const a1 = Math.atan2(h, d) + Math.acos(Math.min(1, Math.max(-1, (A.L1 * A.L1 + D * D - A.L2 * A.L2) / (2 * A.L1 * D))));
    const ex = Math.cos(a1) * A.L1, ey = Math.sin(a1) * A.L1;
    const a2 = Math.atan2(h - ey, d - ex);
    // joints in the site frame
    const Ex = bu + fx * ex, Ey = sy + ey, Ez = bv + fz * ex;
    const Wx = bu + fx * d, Wy = sy + h, Wz = bv + fz * d;
    const col = _c.setHex(a.color);
    this.link(meshes[0], i, bu, 0, bv, yaw, 0, col);
    this.link(meshes[1], i, bu, A.pedestalH, bv, yaw, 0, col);
    this.link(meshes[2], i, bu, sy, bv, yaw, a1, col);
    this.link(meshes[3], i, Ex, Ey, Ez, yaw, a2, col);
    this.link(meshes[4], i, Wx, Wy, Wz, yaw, -BETA, col);
    this.link(meshes[5], i, Wx + fx * cb * A.wrist, Wy - sb * A.wrist, Wz + fz * cb * A.wrist, yaw, -BETA, col);
  }

  private link(m: THREE.InstancedMesh, i: number, x: number, y: number, z: number, yaw: number, pitch: number, col: THREE.Color): void {
    _e.set(-pitch, yaw, 0, 'YXZ');
    _q.setFromEuler(_e);
    m.setMatrixAt(i, _m.compose(_p.set(x, y, z), _q, _s));
    m.setColorAt(i, col);
  }

  /** Haywire off / restore: let go of everything, arms home. */
  calm(p: Plant): void {
    const arms = this.st.get(p);
    if (!arms) return;
    for (const a of arms) {
      this.release(p, a, null);
      if (a.mode !== 'dead') a.mode = 'work';
      a.t = 0;
    }
  }

  /** The arm holding the player (if any). */
  holdingPlayer(): boolean {
    for (const arms of this.st.values()) for (const a of arms) if (a.held?.player) return true;
    return false;
  }

  holding(f: FleetVehicle): boolean {
    for (const arms of this.st.values()) for (const a of arms) if (a.held?.f === f) return true;
    return false;
  }

  /** Take the held things off two welding arms (the system fuses them). */
  takeHeld(a: Arm): Held | null {
    const h = a.held;
    a.held = null;
    a.partner = null;
    return h;
  }

  dispose(): void {
    for (const p of [...this.st.keys()]) this.siteGone(p);
  }
}

export type { Held };
void ZERO;
void _rv;
