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
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _v = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

export class Life {
  private movers: Mover[] = [];
  private bodiesOn = false;

  constructor(private ctx: GameContext, private kit: PortKit, private P: PortSite, private Y: Yard) {
    const n = Math.min(PORTS.life.carriers, Math.max(1, Y.aisles.length));
    const h = P.seed;
    for (let k = 0; k < n; k++) {
      const lane = Math.floor(((k + 0.5) / n) * Y.aisles.length) % Math.max(1, Y.aisles.length);
      this.movers.push({ kind: 0, lane, v: Y.aisleV0 + ((h >>> k) % 97) / 97 * (Y.aisleV1 - Y.aisleV0), dir: k % 2 ? 1 : -1, speed: PORTS.life.speed * (0.8 + ((h >>> (k + 3)) % 5) * 0.1), slot: -1, body: null, tipped: false, wait: 0 });
    }
    const nr = Math.min(PORTS.life.rtgs, Y.blocks.length);
    for (let k = 0; k < nr; k++) {
      const lane = Math.floor(((k + 0.3) / nr) * Y.blocks.length) % Y.blocks.length;
      this.movers.push({ kind: 1, lane, v: Y.blocks[lane].v, dir: k % 2 ? 1 : -1, speed: 0.8, slot: -1, body: null, tipped: false, wait: 0 });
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
          b.translation(_p);
          b.rotation(_q);
          _m.compose(_p, _q, _s);
          (m.kind === 0 ? this.kit.carriers : this.kit.rtgs).set(m.slot, _m);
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
      // rammed: a carrier tips over
      if (m.kind === 0 && focus) {
        _p.setFromMatrixPosition(_m);
        const dx = focus.x - _p.x, dz = focus.z - _p.z;
        const sp = Math.sqrt(vel.x * vel.x + vel.z * vel.z);
        if (dx * dx + dz * dz < 7 * 7 && sp > 8 && Math.abs(focus.y - _p.y - 3) < 7) this.tip(m, vel);
      }
    }
  }

  private tip(m: Mover, vel: THREE.Vector3): void {
    m.tipped = true;
    const w = this.ctx.physics.world;
    if (m.body) {
      try {
        w.removeRigidBody(m.body);
      } catch {
        /* gone */
      }
    }
    this.matrix(m, _m);
    _p.setFromMatrixPosition(_m);
    _q.setFromRotationMatrix(_m);
    const b = w.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(_p.x, _p.y, _p.z).setRotation(_q).setAngularDamping(0.2));
    // mass high up: the box hangs 2–5 m, the frame tops out at 14 m
    const c = w.createCollider(RAPIER.ColliderDesc.cuboid(2.7, 7, 4.8).setTranslation(0, 7, 0).setMass(60000).setFriction(0.7).setCollisionGroups(groups(G.DEBRIS, G.ALL)), b);
    this.ctx.physics.tag(c, { kind: 'prop', material: 'metal' });
    _v.copy(vel).multiplyScalar(0.25);
    _v.y = 0.5;
    b.setLinvel(_v, true);
    b.setAngvel({ x: vel.z * 0.08, y: 0, z: -vel.x * 0.08 }, true);
    m.body = b;
    this.ctx.physicsBudget?.track(b, { owner: 'ports', priority: 3 });
    this.ctx.events.emit('toast', { text: '🏗️ straddle carrier down!', ms: 1200 });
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
