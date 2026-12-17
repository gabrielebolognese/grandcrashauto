import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { PORTS } from './config';
import { DECK_Y, type PortSite, type Yard } from './gen';
import type { PortKit } from './kit';

/**
 * T5-N03 · yard life: straddle carriers threading the aisles (up one, down the next) and rubber-tyred yard gantries
 * creeping along the blocks, each carrying a box. Kinematic bodies near the player (they shove cars); ram a carrier
 * faster than 8 m/s and it TIPS: a 60 t dynamic body that keeps its tumble until it rests.
 * T5-N03-b: yard gantries (RTGs) tip too: ram a leg faster than 10 m/s, or blast one: the 25 m portal goes over
 * sideways (a 120 t body) and, as it lands, crushes the stacks it falls across (D01 crush → columns promote).
 */

interface Mover {
  kind: 0 | 1;
  /** aisle / block index, position along v, direction, speed */
  lane: number;
  v: number;
  dir: number;
  speed: number;
  slot: number;
  body: RAPIER_T.RigidBody | null;
  tipped: boolean;
  wait: number;
  /** s until the tipped RTG's crush lands on the stacks (< 0 = done) */
  crushT: number;
  /** fall side (±1 along the RTG's local x) */
  side: number;
}

/** Port callbacks (sound + fx of a tip, the landing crush). */
export interface LifeHost {
  lifeTipped(kind: 0 | 1, p: THREE.Vector3): void;
  lifeCrush(p: THREE.Vector3, dirX: number, dirZ: number): void;
  /** the stack under a tipping RTG comes loose (LOCAL centre, radius, push direction) */
  lifeShove(p: THREE.Vector3, r: number, dirX: number, dirZ: number): void;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

export class Life {
  private movers: Mover[] = [];
  private bodiesOn = false;

  constructor(private ctx: GameContext, private kit: PortKit, private P: PortSite, private Y: Yard, private host: LifeHost | null = null) {
    const n = Math.min(PORTS.life.carriers, Math.max(1, Y.aisles.length));
    const h = P.seed;
    for (let k = 0; k < n; k++) {
      const lane = Math.floor(((k + 0.5) / n) * Y.aisles.length) % Math.max(1, Y.aisles.length);
      this.movers.push({ kind: 0, lane, v: Y.aisleV0 + ((h >>> k) % 97) / 97 * (Y.aisleV1 - Y.aisleV0), dir: k % 2 ? 1 : -1, speed: PORTS.life.speed * (0.8 + ((h >>> (k + 3)) % 5) * 0.1), slot: -1, body: null, tipped: false, wait: 0, crushT: -1, side: 1 });
    }
    const nr = Math.min(PORTS.life.rtgs, Y.blocks.length);
    for (let k = 0; k < nr; k++) {
      const lane = Math.floor(((k + 0.3) / nr) * Y.blocks.length) % Y.blocks.length;
      this.movers.push({ kind: 1, lane, v: Y.blocks[lane].v, dir: k % 2 ? 1 : -1, speed: 0.8, slot: -1, body: null, tipped: false, wait: 0, crushT: -1, side: 1 });
    }
    for (const m of this.movers) m.slot = (m.kind === 0 ? kit.carriers : kit.rtgs).add(this.matrix(m, _m), new THREE.Color(0xffffff));
  }

  private uOf(m: Mover): number {
    return m.kind === 0 ? this.Y.aisles[m.lane] ?? 0 : this.Y.blocks[m.lane].u;
  }

  private matrix(m: Mover, out: THREE.Matrix4): THREE.Matrix4 {
    const P = this.P;
    const o = this.ctx.origin.offset;
    const u = this.uOf(m);
    _p.set(P.ax + P.tx * u - P.nx * m.v - o.x, DECK_Y, P.az + P.tz * u - P.nz * m.v - o.z);
    _q.setFromAxisAngle(UP, P.yaw + Math.PI + (m.dir > 0 ? 0 : Math.PI));
    return out.compose(_p, _q, _s);
  }

  update(dt: number, focus: THREE.Vector3 | null, vel: THREE.Vector3, wantBodies: boolean): void {
    const Y = this.Y;
    if (wantBodies !== this.bodiesOn) this.setBodies(wantBodies);
    for (const m of this.movers) {
      if (m.tipped) {
        const b = m.body;
        if (!b) continue;
        try {
          if (!this.ctx.physics.world.getRigidBody(b.handle)) throw new Error('gone');
          b.translation(_p);
          b.rotation(_q);
          _m.compose(_p, _q, _s);
          (m.kind === 0 ? this.kit.carriers : this.kit.rtgs).set(m.slot, _m);
          if (m.crushT > 0 && (m.crushT -= dt) <= 0) {
            // the portal lands across the aisle: crush where its top girder comes down (pivot leg 12 m + 22 m tall)
            _a.set(m.side, 0, 0).applyQuaternion(this.baseQ(m, _q));
            this.matrix(m, _m);
            _p.set(_m.elements[12] + _a.x * 31, DECK_Y + 9, _m.elements[14] + _a.z * 31);
            this.host?.lifeCrush(_p, _a.x, _a.z);
          }
        } catch {
          m.body = null;
        }
        continue;
      }
      if (m.wait > 0) m.wait -= dt;
      else {
        m.v += m.dir * m.speed * dt;
        const lo = m.kind === 0 ? Y.aisleV0 + 8 : Y.blocks[m.lane].v - Y.blocks[m.lane].hv + 6;
        const hi = m.kind === 0 ? Y.aisleV1 - 8 : Y.blocks[m.lane].v + Y.blocks[m.lane].hv - 6;
        if (m.v > hi || m.v < lo) {
          m.v = Math.max(lo, Math.min(hi, m.v));
          m.dir = -m.dir;
          m.wait = m.kind === 0 ? 2 : 6;
          if (m.kind === 0 && Y.aisles.length > 1 && m.dir < 0) m.lane = (m.lane + 1) % Y.aisles.length;
        }
      }
      this.matrix(m, _m);
      (m.kind === 0 ? this.kit.carriers : this.kit.rtgs).set(m.slot, _m);
      if (m.body) {
        _p.setFromMatrixPosition(_m);
        _q.setFromRotationMatrix(_m);
        m.body.setNextKinematicTranslation(_p);
        m.body.setNextKinematicRotation(_q);
      }
      // rammed: a carrier tips over; an RTG goes when a leg is hit hard
      if (focus && this.bodiesOn) {
        _p.setFromMatrixPosition(_m);
        const dx = focus.x - _p.x, dz = focus.z - _p.z;
        const sp = Math.sqrt(vel.x * vel.x + vel.z * vel.z);
        if (m.kind === 0) {
          if (dx * dx + dz * dz < 7 * 7 && sp > 8 && Math.abs(focus.y - _p.y - 3) < 7) this.tip(m, vel);
        } else if (sp > 10 && dx * dx + dz * dz < 18 * 18 && focus.y - _p.y < 24) {
          // local frame of the gantry: x across the block (legs at ±12), z along it
          _q.setFromRotationMatrix(_m);
          _a.set(dx, 0, dz).applyQuaternion(_q.invert());
          if (Math.abs(_a.z) < 6.5 && Math.abs(Math.abs(_a.x) - 12) < 3.4) this.tip(m, vel);
        }
      }
    }
  }

  /** The mover's upright rotation (yaw only). */
  private baseQ(m: Mover, out: THREE.Quaternion): THREE.Quaternion {
    return out.setFromAxisAngle(UP, this.P.yaw + Math.PI + (m.dir > 0 ? 0 : Math.PI));
  }

  /** Tip a mover over (dynamic body). vel = LOCAL push velocity (the car / the blast). Only where colliders exist. */
  tip(m: Mover, vel: THREE.Vector3): boolean {
    if (m.tipped || !this.bodiesOn) return false;
    m.tipped = true;
    const w = this.ctx.physics.world;
    if (m.body) {
      try {
        if (w.getRigidBody(m.body.handle)) w.removeRigidBody(m.body);
      } catch {
        /* gone */
      }
      m.body = null;
    }
    this.matrix(m, _m);
    _p.setFromMatrixPosition(_m);
    _q.setFromRotationMatrix(_m);
    const b = w.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(_p.x, _p.y, _p.z).setRotation(_q).setAngularDamping(0.15).setCcdEnabled(true));
    if (m.kind === 0) {
      // mass high up: the box hangs 2–5 m, the frame tops out at 14 m
      const c = w.createCollider(RAPIER.ColliderDesc.cuboid(2.7, 7, 4.8).setTranslation(0, 7, 0).setMass(60000).setFriction(0.7).setCollisionGroups(groups(G.DEBRIS, G.ALL)), b);
      this.ctx.physics.tag(c, { kind: 'prop', material: 'metal' });
      _v.copy(vel).multiplyScalar(0.25);
      _v.y = 0.5;
      b.setLinvel(_v, true);
      b.setAngvel({ x: vel.z * 0.08, y: 0, z: -vel.x * 0.08 }, true);
    } else {
      // a portal: two leg frames + the top girder, the weight up in the girder and the cab
      const grp = groups(G.DEBRIS, G.ALL);
      for (const sx of [-12, 12]) {
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(0.8, 11, 4.6).setTranslation(sx, 11, 0).setMass(30000).setFriction(0.7).setCollisionGroups(grp), b);
        this.ctx.physics.tag(c, { kind: 'prop', material: 'metal' });
      }
      const top = w.createCollider(RAPIER.ColliderDesc.cuboid(12.6, 1.2, 4.6).setTranslation(0, 22.6, 0).setMass(60000).setFriction(0.7).setCollisionGroups(grp), b);
      this.ctx.physics.tag(top, { kind: 'prop', material: 'metal' });
      // fall sideways (local ±x), the side the push comes from
      this.baseQ(m, _q);
      _a.set(1, 0, 0).applyQuaternion(_q);
      const along = vel.x * _a.x + vel.z * _a.z;
      m.side = along >= 0 ? 1 : -1;
      // spin about the local z axis: +x side down = rotation −z
      _a.set(0, 0, 1).applyQuaternion(_q).multiplyScalar(-m.side * (0.35 + Math.min(0.5, Math.abs(along) * 0.012)));
      b.setAngvel(_a, true);
      _a.set(m.side, 0, 0).applyQuaternion(_q).multiplyScalar(1.2 + Math.min(3, Math.abs(along) * 0.05));
      b.setLinvel(_a, true);
      m.crushT = 2.1;
      // its own block's upper tiers come loose and go over with it (else the far leg snags on the static stack)
      _a.set(m.side, 0, 0).applyQuaternion(_q);
      _p.setFromMatrixPosition(_m);
      this.host?.lifeShove(_p, 9.5, _a.x, _a.z);
    }
    m.body = b;
    this.ctx.physicsBudget?.track(b, { owner: 'ports', priority: 3 });
    _p.setFromMatrixPosition(_m);
    this.host?.lifeTipped(m.kind, _p);
    return true;
  }

  /** A blast (LOCAL centre): carriers / RTGs within reach tip away from it. Returns how many went. */
  blast(c: THREE.Vector3, r: number, imp: number): number {
    if (!this.bodiesOn || imp < 6) return 0;
    let n = 0;
    for (const m of this.movers) {
      if (m.tipped) continue;
      this.matrix(m, _m);
      _p.setFromMatrixPosition(_m);
      const dx = _p.x - c.x, dz = _p.z - c.z;
      const reach = r + (m.kind === 0 ? 6 : 12);
      const d2 = dx * dx + dz * dz;
      if (d2 > reach * reach) continue;
      const d = Math.sqrt(d2) || 1;
      const f = 1 - d / reach;
      if (m.kind === 1 && f * imp < 5) continue;
      _v.set((dx / d) * (8 + imp * f), 0, (dz / d) * (8 + imp * f));
      if (this.tip(m, _v)) n++;
    }
    return n;
  }

  /** Port reset: tipped machines stand up again (back on their lanes). */
  reset(): void {
    const w = this.ctx.physics.world;
    for (const m of this.movers) {
      if (!m.tipped) continue;
      if (m.body) {
        try {
          if (w.getRigidBody(m.body.handle)) {
            this.ctx.physicsBudget?.untrack(m.body);
            w.removeRigidBody(m.body);
          }
        } catch {
          /* gone */
        }
      }
      m.body = null;
      m.tipped = false;
      m.crushT = -1;
    }
    if (this.bodiesOn) {
      this.bodiesOn = false;
      this.setBodies(true);
    }
  }

  /** Tip the standing mover of a kind nearest a LOCAL point (command), pushed away from it. */
  tipNearest(f: THREE.Vector3, kind: 0 | 1): boolean {
    let best: Mover | null = null, bd = Infinity;
    for (const m of this.movers) {
      if (m.tipped || m.kind !== kind) continue;
      this.matrix(m, _m);
      const d = (_m.elements[12] - f.x) ** 2 + (_m.elements[14] - f.z) ** 2;
      if (d < bd) {
        bd = d;
        best = m;
      }
    }
    if (!best) return false;
    this.matrix(best, _m);
    _v.set(_m.elements[12] - f.x, 0, _m.elements[14] - f.z);
    if (_v.lengthSq() < 1) _v.set(1, 0, 0);
    _v.setLength(kind === 1 ? 22 : 14);
    return this.tip(best, _v);
  }

  get tippedCount(): number {
    let n = 0;
    for (const m of this.movers) if (m.tipped) n++;
    return n;
  }

  private setBodies(on: boolean): void {
    this.bodiesOn = on;
    const w = this.ctx.physics.world;
    for (const m of this.movers) {
      if (m.tipped) continue;
      if (!on) {
        if (m.body) {
          try {
            if (w.getRigidBody(m.body.handle)) w.removeRigidBody(m.body);
          } catch {
            /* gone */
          }
        }
        m.body = null;
        continue;
      }
      if (m.body) continue;
      this.matrix(m, _m);
      _p.setFromMatrixPosition(_m);
      _q.setFromRotationMatrix(_m);
      const b = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(_p.x, _p.y, _p.z).setRotation(_q));
      const grp = groups(G.WORLD, G.ALL);
      if (m.kind === 0) {
        for (const sx of [-2.4, 2.4]) {
          const c = w.createCollider(RAPIER.ColliderDesc.cuboid(0.4, 7, 4.6).setTranslation(sx, 7, 0).setCollisionGroups(grp), b);
          this.ctx.physics.tag(c, { kind: 'staticProp', material: 'metal' });
        }
      } else {
        for (const sx of [-12, 12]) {
          const c = w.createCollider(RAPIER.ColliderDesc.cuboid(0.7, 11, 4.6).setTranslation(sx, 11, 0).setCollisionGroups(grp), b);
          this.ctx.physics.tag(c, { kind: 'staticProp', material: 'metal' });
        }
      }
      m.body = b;
    }
  }

  dispose(): void {
    const w = this.ctx.physics.world;
    for (const m of this.movers) {
      (m.kind === 0 ? this.kit.carriers : this.kit.rtgs).remove(m.slot);
      if (m.body) {
        try {
          if (w.getRigidBody(m.body.handle)) {
            if (m.tipped) this.ctx.physicsBudget?.untrack(m.body);
            w.removeRigidBody(m.body);
          }
        } catch {
          /* gone */
        }
      }
      m.body = null;
    }
    this.movers.length = 0;
  }
}
