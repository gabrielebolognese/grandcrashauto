import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { PORTS } from './config';
import type { PortKit } from './kit';

/**
 * T5-N03 · Live containers: every promoted box is a Rapier cuboid (empty 3.8 t / full 24 t, a 40 ft box twice that)
 * drawn by the live pool. ≤ 80 at a time (30 on phones): the oldest calm ones settle first when the cap is reached.
 * A box calm for `settle` s goes back to its port as static rubble (pool instance + fixed collider); a box that slams
 * in faster than `burstSpeed` (or sits in a blast core) BURSTS: doors fly, its cargo spills (Cargo.ts).
 */

export interface BoxOwner {
  /** a calm box comes to rest: keep it as rubble (LOCAL world matrix incl. scale) */
  rubble(m: THREE.Matrix4, color: THREE.Color, cargo: number, mass: number): void;
  /** a fast box passes through a stack: topple it (LOCAL position + velocity, half height) */
  touch(lb: LiveBox, p: THREE.Vector3, v: THREE.Vector3): void;
}

export interface LiveBox {
  body: RAPIER_T.RigidBody | null;
  slot: number;
  owner: BoxOwner | null;
  color: THREE.Color;
  cargo: number;
  mass: number;
  hx: number;
  hy: number;
  hz: number;
  prevSpeed: number;
  calm: number;
  age: number;
  settleNow: boolean;
  /** promoted by the playable crane (held by the spreader): never settles / bursts while held */
  held: boolean;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _t = new THREE.Vector3();
const _r = new THREE.Quaternion();
const ONE = new THREE.Vector3(1, 1, 1);

export class Boxes {
  readonly list: LiveBox[] = [];
  /** burst callback (the system spills the cargo) */
  onBurst: ((lb: LiveBox, p: THREE.Vector3, v: THREE.Vector3) => void) | null = null;
  readonly stats = { promoted: 0, settled: 0, burst: 0 };

  constructor(private ctx: GameContext, private kit: PortKit) {}

  get cap(): number {
    return this.ctx.quality.isMobile ? PORTS.live.phone : PORTS.live.desktop;
  }

  get free(): number {
    return this.cap - this.list.length;
  }

  /** Make room for n boxes by settling the calmest old ones. Returns how many slots are free afterwards. */
  makeRoom(n: number): number {
    let need = n - this.free;
    if (need <= 0) return this.free;
    // oldest calm boxes first, then the oldest
    for (let pass = 0; pass < 2 && need > 0; pass++) {
      for (let i = 0; i < this.list.length && need > 0; i++) {
        const lb = this.list[i];
        if (lb.held) continue;
        if (pass === 0 && lb.calm < 0.4) continue;
        if (pass === 1 && lb.age < 3) continue;
        this.settle(lb);
        i--;
        need--;
      }
    }
    return this.free;
  }

  /**
   * A live box from a LOCAL world matrix (scale = the box size). velocity / spin LOCAL. null = no room (cap full of
   * young boxes) or the pool is full.
   */
  spawn(m: THREE.Matrix4, color: THREE.Color, cargo: number, massT: number, vel: THREE.Vector3 | null, spin: THREE.Vector3 | null, owner: BoxOwner | null): LiveBox | null {
    if (this.free <= 0 && this.makeRoom(1) <= 0) return null;
    m.decompose(_p, _q, _s);
    const slot = this.kit.live.add(m, color);
    if (slot < 0) return null;
    const w = this.ctx.physics.world;
    const desc = RAPIER.RigidBodyDesc.dynamic().setTranslation(_p.x, _p.y, _p.z).setRotation(_q).setLinearDamping(0.05).setAngularDamping(0.25);
    if (vel) desc.setLinvel(vel.x, vel.y, vel.z);
    if (spin) desc.setAngvel({ x: spin.x, y: spin.y, z: spin.z });
    const body = w.createRigidBody(desc);
    const hx = _s.x / 2, hy = _s.y / 2, hz = _s.z / 2;
    const col = w.createCollider(
      RAPIER.ColliderDesc.cuboid(hx * 0.98, hy * 0.98, hz * 0.98).setMass(massT * 1000).setFriction(0.6).setRestitution(0.04).setCollisionGroups(groups(G.DEBRIS, G.ALL)),
      body,
    );
    this.ctx.physics.tag(col, { kind: 'prop', material: 'metal' });
    const lb: LiveBox = { body, slot, owner, color: color.clone(), cargo, mass: massT, hx, hy, hz, prevSpeed: vel ? vel.length() : 0, calm: 0, age: 0, settleNow: false, held: false };
    this.ctx.physicsBudget?.track(body, {
      owner: 'ports', priority: 2,
      onFreeze: () => {
        lb.settleNow = true;
        return false;
      },
      onRemove: () => this.drop(lb, false),
    });
    this.list.push(lb);
    this.stats.promoted++;
    return lb;
  }

  /** Remove a live box (no rubble). removeBody = false when the budget removes it itself. */
  drop(lb: LiveBox, removeBody = true): void {
    const i = this.list.indexOf(lb);
    if (i >= 0) this.list.splice(i, 1);
    if (lb.slot >= 0) this.kit.live.remove(lb.slot);
    lb.slot = -1;
    const b = lb.body;
    lb.body = null;
    if (b && removeBody) {
      try {
        const w = this.ctx.physics.world;
        if (w.getRigidBody(b.handle)) {
          this.ctx.physicsBudget?.untrack(b);
          w.removeRigidBody(b);
        }
      } catch {
        /* gone */
      }
    }
  }

  /** Calm → static rubble of its port (or gone when it has none). */
  settle(lb: LiveBox): void {
    const b = lb.body;
    if (b && lb.owner) {
      try {
        b.translation(_p);
        b.rotation(_q);
        _m.compose(_p, _q, _s.set(lb.hx * 2, lb.hy * 2, lb.hz * 2));
        lb.owner.rubble(_m, lb.color, lb.cargo, lb.mass);
      } catch {
        /* body gone */
      }
    }
    this.stats.settled++;
    this.drop(lb);
  }

  /** Burst a live box: the system spills its cargo. */
  burst(lb: LiveBox): void {
    const b = lb.body;
    if (b) {
      try {
        b.translation(_p);
        b.linvel(_v);
      } catch {
        _v.set(0, 0, 0);
      }
    }
    this.stats.burst++;
    this.drop(lb);
    this.onBurst?.(lb, _p, _v);
  }

  /** Per frame: draw, cascade into stacks, burst, settle. */
  update(dt: number): void {
    const burstV = PORTS.burstSpeed;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const lb = this.list[i];
      const b = lb.body;
      if (!b) {
        this.drop(lb);
        continue;
      }
      let valid = false;
      try {
        valid = !!this.ctx.physics.world.getRigidBody(b.handle);
      } catch {
        valid = false;
      }
      if (!valid) {
        lb.body = null;
        this.drop(lb, false);
        continue;
      }
      lb.age += dt;
      b.translation(_p);
      b.rotation(_r);
      b.linvel(_v);
      const sp = _v.length();
      _m.compose(_p, _r, _t.set(lb.hx * 2, lb.hy * 2, lb.hz * 2));
      this.kit.live.set(lb.slot, _m);
      if (lb.held) {
        lb.prevSpeed = sp;
        lb.calm = 0;
        continue;
      }
      // slammed into something: burst
      if (lb.prevSpeed > burstV && sp < lb.prevSpeed * 0.5 && lb.age > 0.15) {
        lb.prevSpeed = sp;
        this.burst(lb);
        continue;
      }
      lb.prevSpeed = sp;
      if (sp > 2.2 && lb.owner) {
        lb.owner.touch(lb, _p, _v);
        if (!lb.body) continue; // made room: it settled meanwhile
      }
      b.angvel(_w);
      if (sp < 0.35 && _w.length() < 0.35) lb.calm += dt;
      else lb.calm = 0;
      if (lb.settleNow || lb.calm > PORTS.settle || _p.y < -40 || lb.age > 60) this.settle(lb);
    }
  }

  /** Every live box within r of a LOCAL point (blasts burst the close ones). */
  forEachNear(c: THREE.Vector3, r: number, fn: (lb: LiveBox, d: number) => void): void {
    for (let i = this.list.length - 1; i >= 0; i--) {
      const lb = this.list[i];
      if (!lb.body) continue;
      lb.body.translation(_t);
      const d = _t.distanceTo(c);
      if (d < r) fn(lb, d);
    }
  }

  clear(owner?: BoxOwner): void {
    for (let i = this.list.length - 1; i >= 0; i--) if (!owner || this.list[i].owner === owner) this.drop(this.list[i]);
  }

  scaleOf(lb: LiveBox, out: THREE.Vector3): THREE.Vector3 {
    return out.set(lb.hx * 2, lb.hy * 2, lb.hz * 2);
  }
}

export { ONE };
