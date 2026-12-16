import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { CharacterHandle } from '../characters/types';
import { CanopyKit } from './Canopy';
import { SKY } from './config';
import { bodyMatrix, canopyPose } from './pose';
import { len2 } from '../../core/math';

const enum St {
  Join, // flying in from behind the exit into the ring
  Ring, // holding hands around the player
  Track, // broke off: tracking away
  Canopy, // under canopy
  Landed,
}

interface Mate {
  h: CharacterHandle;
  st: St;
  t: number;
  /** Ring slot angle offset, exit offset (relative to the player's hip point). */
  slot: number;
  start: THREE.Vector3;
  off: THREE.Vector3;
  /** Own state after the break (LOCAL). */
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  heading: number;
  turn: number;
  canopy: number;
  color: number;
  deployIn: number;
  deployT: number;
}

const COLORS = [0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x9ee0c8, 0xffb38a, 0x8fd0ec, 0xff7a6b, 0xf3a6c8];
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _c = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _q2 = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);

/**
 * C07 surprising touch · the formation jump: up to 8 passengers (C01 characters, cabin looks) follow you out of an
 * airliner / jumbo door, fly into a ring around you holding hands, and break off at 900 m (or when you open the
 * wingsuit / the chute): they track away, then their canopies bloom one after another in different colours, they
 * land, cheer and wave. Bodies are the C01 pool (≤ 4 draw calls shared with every character), canopies are slots of
 * the shared CanopyKit. LOCAL positions, shifted on originShift.
 */
export class Formation {
  private mates: Mate[] = [];
  private spin = 0;

  constructor(private ctx: GameContext, private kit: CanopyKit) {}

  get count(): number {
    return this.mates.length;
  }

  /** In the ring right now (not broken off). */
  get ringed(): number {
    let n = 0;
    for (const m of this.mates) if (m.st === St.Join || m.st === St.Ring) n++;
    return n;
  }

  /** n companions jump with you; `back` = the direction they come from (the plane's track, horizontal unit). */
  start(n: number, backX: number, backZ: number): number {
    const chars = this.ctx.characters;
    if (!chars || n <= 0) return 0;
    this.clear();
    const N = Math.min(SKY.formation.max, n);
    for (let i = 0; i < N; i++) {
      let h: CharacterHandle;
      try {
        h = chars.create({ look: 'passenger', seed: 7001 + i * 37 + Math.floor(Math.random() * 1000), clip: 'flail', shadow: true, rubberneck: false });
      } catch {
        break;
      }
      const lag = 2 + i * 1.6;
      this.mates.push({
        h,
        st: St.Join,
        t: -i * 0.35,
        slot: (i / N) * Math.PI * 2,
        start: new THREE.Vector3(backX * lag + (Math.random() - 0.5) * 3, 1 + i * 0.6, backZ * lag + (Math.random() - 0.5) * 3),
        off: new THREE.Vector3(),
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        heading: 0,
        turn: Math.random() < 0.5 ? -0.18 : 0.18,
        canopy: -1,
        color: COLORS[i % COLORS.length],
        deployIn: 0,
        deployT: 0,
      });
    }
    this.spin = 0;
    return this.mates.length;
  }

  /** Everyone still in the ring breaks off now (radially away from the player at `vel`). */
  breakOff(center: THREE.Vector3, vel: THREE.Vector3): void {
    let k = 0;
    for (const m of this.mates) {
      if (m.st !== St.Join && m.st !== St.Ring) continue;
      m.pos.copy(center).add(m.off);
      const rx = m.off.x, rz = m.off.z;
      const rl = len2(rx, rz) || 1;
      m.heading = Math.atan2(rx / rl, rz / rl);
      m.vel.set(vel.x + (rx / rl) * 8, Math.min(vel.y, -20), vel.z + (rz / rl) * 8);
      m.st = St.Track;
      m.t = 0;
      m.deployIn = 2.4 + k * 0.45 + Math.random() * 0.3;
      m.h.play('skydive', 0.3);
      k++;
    }
  }

  /**
   * Per frame. center = the player's feet (LOCAL), vel = the player's velocity, agl = the player's height above the
   * ground, freefall = the player is in the box position (the ring holds only then).
   */
  update(dt: number, center: THREE.Vector3, vel: THREE.Vector3, agl: number, freefall: boolean): void {
    if (!this.mates.length) return;
    const F = SKY.formation;
    if (!freefall || agl < F.breakAgl) this.breakOff(center, vel);
    this.spin += dt * F.spin;
    const cam = this.ctx.engine.camera.position;
    const C = SKY.canopy;
    const g = 9.81;
    for (let i = this.mates.length - 1; i >= 0; i--) {
      const m = this.mates[i];
      m.t += dt;
      if (m.st === St.Join || m.st === St.Ring) {
        const a = m.slot + this.spin;
        const R = F.ringR;
        const ringX = Math.sin(a) * R, ringZ = Math.cos(a) * R;
        if (m.st === St.Join) {
          const k = THREE.MathUtils.smoothstep(m.t, 0, 5.5);
          m.off.set(m.start.x + (ringX - m.start.x) * k, m.start.y * (1 - k) + Math.sin(m.t * 1.3 + i) * 0.15, m.start.z + (ringZ - m.start.z) * k);
          if (m.t > 1.8) m.h.play('skydive', 0.4);
          if (k >= 1) m.st = St.Ring;
        } else m.off.set(ringX, Math.sin(m.t * 0.9 + i) * 0.12, ringZ);
        // facing the centre, belly down, holding hands (arms out of the box position)
        const yaw = Math.atan2(-m.off.x, -m.off.z);
        _v.copy(center).add(m.off);
        bodyMatrix(_v, yaw, m.st === St.Join ? 0.2 * Math.sin(m.t * 3 + i) : 0.05, 0, _m);
        m.h.setMatrix(_m);
        continue;
      }
      // own flight after the break
      const gy = this.ground(m.pos.x, m.pos.z);
      if (m.st === St.Track) {
        m.vel.y -= g * dt;
        const sp = m.vel.length();
        m.vel.multiplyScalar(1 / (1 + SKY.freefall.drag * sp * dt));
        const tx = Math.sin(m.heading) * 15, tz = Math.cos(m.heading) * 15;
        m.vel.x += (tx - m.vel.x) * Math.min(1, dt * 0.8);
        m.vel.z += (tz - m.vel.z) * Math.min(1, dt * 0.8);
        if (m.t > m.deployIn || m.pos.y - gy < 250) {
          m.st = St.Canopy;
          m.t = 0;
          m.deployT = 0;
          m.canopy = this.kit.alloc(m.color);
          m.h.play('hover', 0.5);
          this.ctx.events.emit('skydive.phase', { phase: 'chute', position: m.pos, speed: sp, who: 'formation' });
        }
        m.pos.addScaledVector(m.vel, dt);
        bodyMatrix(m.pos, m.heading, 0.25, 0, _m);
        m.h.setMatrix(_m);
      } else if (m.st === St.Canopy) {
        m.deployT += dt;
        const d = Math.min(1, m.deployT / C.deployS);
        m.heading += m.turn * dt;
        const tx = Math.sin(m.heading) * C.fwd, tz = Math.cos(m.heading) * C.fwd;
        const rate = d < 1 ? 0.6 + 3.5 * d : 2.5;
        m.vel.x += (tx - m.vel.x) * Math.min(1, dt * rate);
        m.vel.z += (tz - m.vel.z) * Math.min(1, dt * rate);
        m.vel.y += (-C.sink - m.vel.y) * Math.min(1, dt * rate);
        m.pos.addScaledVector(m.vel, dt);
        canopyPose(m.pos, m.heading, m.turn * 1.6, d, m.deployT, this.kit.lineLen, _c, _q, _s, _m);
        this.kit.set(m.canopy, _c, _q, _s, d < 0.2 ? Math.max(0.1, d / 0.2) : 1);
        m.h.setMatrix(_m);
        if (m.pos.y <= gy) {
          m.pos.y = gy;
          m.st = St.Landed;
          m.t = 0;
          m.h.play('cheer', 0.3);
        }
      } else {
        // landed: the canopy settles behind them, they cheer, wave, then go
        if (m.canopy >= 0) {
          const k = Math.min(1, m.t / 2.2);
          _c.set(m.pos.x - Math.sin(m.heading) * (2 + 3 * k), gy + (this.kit.lineLen + 1.4) * (1 - k) + 0.4 * k, m.pos.z - Math.cos(m.heading) * (2 + 3 * k));
          _q.setFromAxisAngle(_v.set(Math.cos(m.heading), 0, -Math.sin(m.heading)), -1.2 * k);
          _q.premultiply(_q2.setFromAxisAngle(UP, m.heading));
          this.kit.set(m.canopy, _c, _q, _s.set(1 - 0.3 * k, 1 - 0.75 * k, 1), 1 - 0.8 * k);
        }
        if (m.t > 3 && m.h.clip === 'cheer') m.h.play('wave', 0.4);
        bodyMatrix(m.pos, m.heading, 0, 0, _m, true);
        m.h.setMatrix(_m);
        if (m.t > 25) {
          this.remove(i);
          continue;
        }
      }
      if (m.pos.distanceToSquared(cam) > 3000 * 3000) this.remove(i);
    }
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private remove(i: number): void {
    const m = this.mates[i];
    this.kit.free(m.canopy);
    m.h.dispose();
    this.mates.splice(i, 1);
  }

  shift(delta: THREE.Vector3): void {
    for (const m of this.mates) m.pos.sub(delta);
  }

  clear(): void {
    for (let i = this.mates.length - 1; i >= 0; i--) this.remove(i);
  }
}

