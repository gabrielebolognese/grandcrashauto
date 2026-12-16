import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { GAS } from './config';
import type { InstancedPool } from '../../core/InstancedPool';

/**
 * D08 flying manhole covers: ≤ 24 physical Rapier discs (quality cap, pooled, G.DEBRIS, tagged debris / metal), the
 * rest fly visual-only (ballistic + spin). All are drawn by ONE instanced pool (the cover geometry). Landed covers lie
 * where they fell for `coverRestS`, then go; restore() clears them. LOCAL positions (shifted on originShift).
 */

interface Flyer {
  live: boolean;
  slot: number;
  body: number; // index into the body pool, -1 = ballistic
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  q: THREE.Quaternion;
  wx: number; wy: number; wz: number;
  t: number;
  rest: boolean;
  floor: number;
}

interface PooledBody {
  body: RAPIER.RigidBody;
  busy: boolean;
}

const MAX = 96;
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _dq = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _bt = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _br = { x: 0, y: 0, z: 0, w: 1 } as RAPIER.Rotation;

export class Covers {
  private fl: Flyer[] = [];
  private bodies: PooledBody[] = [];
  private cursor = 0;
  airborne = 0;

  constructor(private ctx: GameContext, private pool: InstancedPool) {
    for (let i = 0; i < MAX; i++) {
      this.fl.push({ live: false, slot: -1, body: -1, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, q: new THREE.Quaternion(), wx: 0, wy: 0, wz: 0, t: 0, rest: false, floor: 0 });
    }
  }

  private cap(): number {
    const c = GAS.coversPhysical;
    const l = this.ctx.quality.level;
    return l === 'low' ? c.low : l === 'medium' ? c.medium : c.high;
  }

  private freeBody(): number {
    for (let i = 0; i < this.bodies.length; i++) if (!this.bodies[i].busy) return i;
    if (this.bodies.length >= this.cap()) return -1;
    const world = this.ctx.physics.world;
    if (!world) return -1;
    try {
      const body = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setEnabled(false).setTranslation(0, -900 - this.bodies.length * 3, 0)
          .setLinearDamping(0.05).setAngularDamping(0.25).setCcdEnabled(true).setCanSleep(true),
      );
      const col = world.createCollider(
        RAPIER.ColliderDesc.cylinder(0.035, 0.42).setMass(70).setFriction(0.7).setRestitution(0.28)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.DEBRIS | G.PLAYER)),
        body,
      );
      this.ctx.physics.tag(col, { kind: 'debris', material: 'metal' });
      this.bodies.push({ body, busy: false });
      return this.bodies.length - 1;
    } catch {
      return -1;
    }
  }

  /** A cover blasted out of a manhole at LOCAL p. `physical` = may take a body (the nearest ones). */
  launch(p: THREE.Vector3, physical: boolean): void {
    const [u0, u1] = GAS.coverUp;
    let f: Flyer | null = null;
    for (let k = 0; k < MAX; k++) {
      const c = this.fl[(this.cursor + k) % MAX];
      if (!c.live) {
        f = c;
        break;
      }
    }
    if (!f) {
      // all busy: recycle the oldest resting one
      let best: Flyer | null = null;
      for (const c of this.fl) if (c.rest && (!best || c.t > best.t)) best = c;
      if (!best) return;
      this.kill(best);
      f = best;
    }
    this.cursor = (this.fl.indexOf(f) + 1) % MAX;
    const a = Math.random() * Math.PI * 2;
    const side = 1.5 + Math.random() * 3.5;
    f.live = true;
    f.rest = false;
    f.t = 0;
    f.x = p.x;
    f.y = p.y + 0.1;
    f.z = p.z;
    f.floor = p.y;
    f.vx = Math.cos(a) * side;
    f.vz = Math.sin(a) * side;
    f.vy = u0 + Math.random() * (u1 - u0);
    f.wx = (Math.random() * 2 - 1) * 14;
    f.wy = (Math.random() * 2 - 1) * 4;
    f.wz = (Math.random() * 2 - 1) * 14;
    f.q.identity();
    f.body = -1;
    if (physical) {
      const bi = this.freeBody();
      if (bi >= 0) {
        const pb = this.bodies[bi];
        pb.busy = true;
        f.body = bi;
        const b = pb.body;
        b.setEnabled(true);
        b.setTranslation({ x: f.x, y: f.y, z: f.z }, true);
        b.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
        b.setLinvel({ x: f.vx, y: f.vy, z: f.vz }, true);
        b.setAngvel({ x: f.wx, y: f.wy, z: f.wz }, true);
        b.wakeUp();
      }
    }
    f.slot = this.pool.add(this.matrix(f));
  }

  private matrix(f: Flyer): THREE.Matrix4 {
    _p.set(f.x, f.y - 0.03, f.z);
    return _m.compose(_p, f.q, _s);
  }

  private kill(f: Flyer): void {
    if (f.slot >= 0) this.pool.remove(f.slot);
    f.slot = -1;
    this.release(f);
    f.live = false;
  }

  private release(f: Flyer): void {
    if (f.body < 0) return;
    const pb = this.bodies[f.body];
    f.body = -1;
    if (!pb) return;
    pb.busy = false;
    try {
      pb.body.setLinvel({ x: 0, y: 0, z: 0 }, false);
      pb.body.setAngvel({ x: 0, y: 0, z: 0 }, false);
      pb.body.setEnabled(false);
    } catch {
      /* body gone */
    }
  }

  update(dt: number): void {
    const restS = GAS.coverRestS;
    let air = 0;
    for (const f of this.fl) {
      if (!f.live) continue;
      f.t += dt;
      if (f.rest) {
        if (f.t > restS) this.kill(f);
        continue;
      }
      air++;
      if (f.body >= 0) {
        const b = this.bodies[f.body]?.body;
        if (!b) {
          f.body = -1;
          continue;
        }
        const t = b.translation(_bt);
        const r = b.rotation(_br);
        f.x = t.x;
        f.y = t.y + 0.03;
        f.z = t.z;
        f.q.set(r.x, r.y, r.z, r.w);
        if (f.t > 1.5 && (b.isSleeping() || f.t > 14 || f.y < -400)) {
          // settled: keep the pose as a static instance, free the body
          this.release(f);
          f.rest = true;
          f.t = 0;
        }
      } else {
        f.vy -= 9.81 * dt;
        f.x += f.vx * dt;
        f.y += f.vy * dt;
        f.z += f.vz * dt;
        _dq.setFromAxisAngle(_v.set(f.wx, f.wy, f.wz).normalize(), Math.sqrt(f.wx * f.wx + f.wy * f.wy + f.wz * f.wz) * dt);
        f.q.premultiply(_dq);
        if (f.vy < 0 && f.t > 0.3) {
          let g = f.floor;
          try {
            const h = this.ctx.world.groundHeightNear ? this.ctx.world.groundHeightNear(f.x, f.y + 1, f.z) : this.ctx.world.groundHeightAt(f.x, f.z);
            if (Number.isFinite(h)) g = h;
          } catch {
            /* keep the launch height */
          }
          if (f.y <= g + 0.04) {
            f.y = g + 0.04;
            // lie flat, keep a random yaw (+ a little tilt: it landed on rubble)
            _v.set(0, 1, 0);
            f.q.setFromAxisAngle(_v, Math.random() * 6.28);
            _dq.setFromAxisAngle(_v.set(1, 0, 0), (Math.random() - 0.5) * 0.12);
            f.q.multiply(_dq);
            f.rest = true;
            f.t = 0;
            this.ctx.fx.sparks(_p.set(f.x, f.y, f.z), _v.set(0, 1, 0), 0.5);
          }
        }
      }
      if (f.slot >= 0) this.pool.set(f.slot, this.matrix(f));
    }
    this.airborne = air;
  }

  onOriginShift(dx: number, dz: number): void {
    for (const f of this.fl) {
      if (!f.live || f.body >= 0) continue;
      f.x -= dx;
      f.z -= dz;
    }
  }

  /** Physical / total live covers. */
  count(): number {
    let n = 0;
    for (const f of this.fl) if (f.live) n++;
    return n;
  }

  clear(): void {
    for (const f of this.fl) if (f.live) this.kill(f);
  }

  dispose(): void {
    this.clear();
    const world = this.ctx.physics.world;
    for (const pb of this.bodies) {
      try {
        if (world && world.getRigidBody(pb.body.handle)) world.removeRigidBody(pb.body);
      } catch {
        /* already gone */
      }
    }
    this.bodies.length = 0;
  }
}
