import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { CharacterHandle } from '../characters/types';
import { len2 } from '../../core/math';
import { REACT } from './config';

const enum St {
  Wait, // inside the burning car (1–3 s)
  Dive, // out of the door
  Run, // 30–40 m away
  Turn, // turns round
  Film, // films it (C04 phoneFilm)
  Leave, // walks off
  Rag, // a C03 ragdoll (the car blew up next to them)
}

interface Driver {
  car: number;
  seed: number;
  st: St;
  t: number;
  h: CharacterHandle | null;
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** escape direction (unit) and distance left to run */
  ex: number;
  ez: number;
  /** run direction after the dive */
  rx: number;
  rz: number;
  run: number;
  /** the car (LOCAL), for the look back */
  cx: number;
  cz: number;
  ragId: number;
  wait: number;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();

/**
 * C08 · bail-outs: a traffic car catches fire (R04 'traffic.carFire') → 1–3 s later its door flies open (a panel debris
 * piece + smoke), the driver (a C01 pool character) dives out, runs 30–40 m, turns round and films it on their phone,
 * then walks off. A blast near them (the car cooking off) makes them a C03 ragdoll; they get up and carry on.
 * ≤ 6 bail-outs per 10 s within 200 m of the camera, ≤ 8 drivers alive (the oldest leave). LOCAL state, shifted.
 */
export class BailOut {
  readonly drivers: Driver[] = [];
  private recent: number[] = [];
  private clock = 0;
  bails = 0;

  constructor(private ctx: GameContext) {}

  /** A traffic car caught fire (LOCAL centre). */
  onFire(car: number, seed: number, pos: THREE.Vector3): void {
    const B = REACT.bail;
    const cam = this.ctx.engine.camera.position;
    if (len2(pos.x - cam.x, pos.z - cam.z) > B.camR) return;
    while (this.recent.length && this.clock - this.recent[0] > 10) this.recent.shift();
    if (this.recent.length >= B.maxPer10s) return;
    for (const d of this.drivers) if (d.car === car && d.seed === seed) return;
    if (!this.ctx.characters) return;
    this.recent.push(this.clock);
    while (this.drivers.length >= Math.max(1, B.maxDrivers)) this.remove(0);
    const wait = B.delayMin + Math.random() * Math.max(0, B.delayMax - B.delayMin);
    this.drivers.push({ car, seed, st: St.Wait, t: 0, h: null, x: pos.x, y: pos.y, z: pos.z, yaw: 0, ex: 1, ez: 0, rx: 1, rz: 0, run: 0, cx: pos.x, cz: pos.z, ragId: -1, wait });
  }

  update(dt: number): void {
    this.clock += dt;
    const D = this.drivers;
    for (let i = D.length - 1; i >= 0; i--) {
      if (!this.step(D[i], dt)) this.remove(i);
    }
  }

  /** false = done (remove). */
  private step(d: Driver, dt: number): boolean {
    d.t += dt;
    const h = d.h;
    switch (d.st) {
      case St.Wait: {
        const traffic = this.ctx.features.traffic;
        const yaw = traffic?.carPose?.(d.car, d.seed, _p) ?? NaN;
        if (!Number.isFinite(yaw)) return false; // blew up / towed with them inside: C03's blast took care of it
        d.cx = _p.x;
        d.cz = _p.z;
        if (d.t < d.wait) return true;
        return this.exit(d, yaw);
      }
      case St.Dive: {
        // out of the door: 2.4 m sideways over the clip's leap, then on the ground
        const k = Math.min(1, d.t / 0.75);
        const s = 2.4 * (k < 1 ? Math.sin((k * Math.PI) / 2) : 1);
        this.place(d, d.x + d.ex * s, d.z + d.ez * s, false);
        if (h?.clipDone || d.t > 1.1) {
          d.x += d.ex * 2.4;
          d.z += d.ez * 2.4;
          d.ex = d.rx;
          d.ez = d.rz;
          d.st = St.Run;
          d.t = 0;
          h?.play('run', 0.2);
        }
        return true;
      }
      case St.Run: {
        if (d.t < 0) {
          // getting up after a blast threw them
          this.place(d, d.x, d.z, true);
          return true;
        }
        if (h && h.clip !== 'run') h.play('run', 0.25);
        const sp = 5.6;
        const step = Math.min(d.run, sp * dt);
        d.run -= step;
        d.x += d.ex * step;
        d.z += d.ez * step;
        d.yaw = Math.atan2(d.ex, d.ez);
        this.place(d, d.x, d.z, true);
        if (d.run <= 0) {
          d.st = St.Turn;
          d.t = 0;
          h?.play('lookAround', 0.3);
        }
        return true;
      }
      case St.Turn: {
        const want = Math.atan2(d.cx - d.x, d.cz - d.z);
        let e = want - d.yaw;
        e = Math.atan2(Math.sin(e), Math.cos(e));
        d.yaw += e * Math.min(1, dt * 4);
        this.place(d, d.x, d.z, true);
        if (d.t > 0.8) {
          d.st = St.Film;
          d.t = 0;
          h?.play('phoneFilm', 0.35);
        }
        return true;
      }
      case St.Film:
        this.place(d, d.x, d.z, true);
        if (d.t > REACT.bail.filmS) {
          d.st = St.Leave;
          d.t = 0;
          d.yaw += Math.PI * (0.6 + Math.random() * 0.4);
          h?.play('walk', 0.4);
        }
        return true;
      case St.Leave:
        d.x += Math.sin(d.yaw) * 1.3 * dt;
        d.z += Math.cos(d.yaw) * 1.3 * dt;
        this.place(d, d.x, d.z, true);
        return d.t < 20;
      case St.Rag:
        return true;
    }
    return true;
  }

  /** The door opens, the driver dives out (driver side = the car's left, +X local). */
  private exit(d: Driver, yaw: number): boolean {
    const chars = this.ctx.characters;
    if (!chars) return false;
    // the car's left: (cos yaw, 0, −sin yaw); forward (sin yaw, cos yaw)
    const lx = Math.cos(yaw), lz = -Math.sin(yaw);
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    const halfW = 0.95;
    d.x = d.cx + lx * (halfW + 0.15) + fx * 0.35;
    d.z = d.cz + lz * (halfW + 0.15) + fz * 0.35;
    d.ex = lx;
    d.ez = lz;
    d.yaw = Math.atan2(lx, lz);
    let h: CharacterHandle;
    try {
      h = chars.create({ look: 'random', seed: (d.seed * 7919 + d.car) | 0, clip: 'dive', shadow: true, rubberneck: false });
    } catch {
      return false;
    }
    d.h = h;
    h.play('dive', 0, 1, true);
    d.st = St.Dive;
    d.t = 0;
    // run away from the car (out of the door, then bending back the way it came) 30–40 m
    const B = REACT.bail;
    const bx = lx * 0.75 - fx * 0.66, bz = lz * 0.75 - fz * 0.66;
    const bl = len2(bx, bz) || 1;
    d.run = B.fleeMin + Math.random() * Math.max(0, B.fleeMax - B.fleeMin);
    const gy = this.ground(d.x, d.z);
    d.y = gy;
    this.place(d, d.x, d.z, false);
    // the door flies open: a panel and a puff of smoke
    const fxs = this.ctx.fx;
    _p.set(d.x, gy + 0.9, d.z);
    try {
      fxs.debrisBurst?.({ position: _p, velocity: _v.set(lx * 6, 2.5, lz * 6), count: 1, size: 1.1, kind: 'panel' });
      fxs.smoke(_p, 0.6);
    } catch {
      /* fx not ready */
    }
    this.ctx.events.emit('reactions.bail', { position: _p });
    this.ctx.events.emit('npcStartled', { position: _p, count: 1, scream: Math.random() < 0.5 });
    this.bails++;
    // the dive goes straight out of the door; the run after it bends away from the car
    d.rx = bx / bl;
    d.rz = bz / bl;
    return true;
  }

  private place(d: Driver, x: number, z: number, ground: boolean): void {
    const h = d.h;
    if (!h) return;
    if (ground) d.y += (this.ground(x, z) - d.y) * 0.5;
    h.setPose(x, d.y, z, d.yaw);
  }

  /** A blast near a driver who is out: a C03 ragdoll (back on their feet afterwards, still running). */
  onBlast(pos: THREE.Vector3, radius: number): void {
    const rd = this.ctx.ragdolls;
    if (!rd) return;
    const R = Math.max(6, radius * 2);
    for (const d of this.drivers) {
      const h = d.h;
      if (!h || d.st === St.Rag || d.st === St.Wait) continue;
      const dx = d.x - pos.x, dz = d.z - pos.z;
      const dist = len2(dx, dz);
      if (dist > R) continue;
      const k = 1 - dist / R;
      const sp = 6 + 16 * k;
      const ux = dx / (dist || 1), uz = dz / (dist || 1);
      const prev = d.st;
      const ref = { id: -1 };
      const id = rd.launch({
        look: h.appearance,
        scale: h.appearance.scale,
        from: { matrix: h.matrix, clip: h.clip, t: 0 },
        velocity: { x: ux * sp, y: 3 + 6 * k, z: uz * sp },
        spin: { x: -uz * 6, y: (Math.random() - 0.5) * 3, z: ux * 6 },
        source: 'blast',
        soot: Math.max(h.soot, 0.6 * k),
        owner: {
          kind: 'char',
          id: h.id,
          onReturn: (r) => {
            if (d.ragId !== ref.id || !h.alive) return;
            d.ragId = -1;
            h.visible = true;
            d.x = r.x;
            d.y = r.y;
            d.z = r.z;
            d.yaw = r.yaw;
            h.setSoot(Math.max(h.soot, r.soot));
            h.setPose(d.x, d.y, d.z, d.yaw);
            h.play(r.front ? 'getUpFront' : 'getUpBack', 0, 1, true);
            // back up: keep running (or film from where they landed)
            d.st = prev === St.Film || prev === St.Leave ? St.Turn : St.Run;
            d.t = -1.6;
            d.ex = ux;
            d.ez = uz;
            d.run = Math.max(d.run, 12);
          },
          onLost: () => {
            if (d.ragId !== ref.id) return;
            d.ragId = -1;
            d.st = St.Leave;
            d.t = 1e3; // gone
          },
        },
      });
      if (id < 0) continue;
      ref.id = id;
      d.ragId = id;
      d.st = St.Rag;
      h.visible = false;
    }
  }

  shift(delta: THREE.Vector3): void {
    for (const d of this.drivers) {
      d.x -= delta.x;
      d.z -= delta.z;
      d.cx -= delta.x;
      d.cz -= delta.z;
    }
  }

  private remove(i: number): void {
    const d = this.drivers[i];
    if (d.ragId >= 0) this.ctx.ragdolls?.disown?.(d.ragId);
    d.h?.dispose();
    this.drivers.splice(i, 1);
  }

  clear(): void {
    for (let i = this.drivers.length - 1; i >= 0; i--) this.remove(i);
    this.recent.length = 0;
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }
}
