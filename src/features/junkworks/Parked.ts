import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { SpawnHandle } from '../../game/registry';
import { G, groups } from '../../core/Physics';
import { JUNK } from './config';
import type { JunkLayout } from './Build';
import { JunkVisual } from './Visual';
import { balloonPop, type LooseParts } from './Loose';

/**
 * T6-N15 · A Junkworks machine parked in the world (Spawn ▸ Junkworks): one dynamic compound body, a collider per
 * part (wheels = cylinders that roll, brakes on: high angular damping), the same visual as a driven one. Bolts work
 * the same way: contacts / blasts tear parts off into loose bodies (rockets fly, tanks blow). No AI.
 */

const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 };
const _av = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const CYL_Q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2);

export class ParkedMachine implements SpawnHandle {
  readonly visual: JunkVisual;
  body: RAPIER.RigidBody | null = null;
  private cols: (RAPIER.Collider | null)[] = [];
  readonly on: Uint8Array;
  private stress: Float32Array;
  private queue: number[] = [];
  /** T6-N15-b: balloons that touched something (popped on the next step) */
  private pops: number[] = [];
  private _pos = new THREE.Vector3();
  dead = false;

  constructor(private ctx: GameContext, readonly L: JunkLayout, private loose: LooseParts, private byCol: Map<number, { pm: ParkedMachine; part: number }>, at: THREE.Vector3, yaw: number) {
    this.visual = new JunkVisual(L);
    this.visual.update(0);
    this.visual.root.userData.owner = 'junkworks';
    const n = L.parts.length;
    this.on = new Uint8Array(n).fill(1);
    this.stress = new Float32Array(n);
    const world = ctx.physics.world;
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(at.x, at.y + 0.05, at.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setAngularDamping(0.6).setLinearDamping(0.08).setCcdEnabled(true),
    );
    this.body = body;
    const thr = Math.max(300, L.mass) * 0.6 * 60;
    for (let i = 0; i < n; i++) {
      const lp = L.parts[i];
      const d = lp.placed.def;
      let desc: RAPIER.ColliderDesc;
      if (d.kind === 'wheel') {
        const r = d.radius ?? lp.half.y;
        _q.copy(lp.quat).multiply(CYL_Q);
        desc = RAPIER.ColliderDesc.cylinder(Math.max(0.05, lp.half.x * 0.9), r).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(2.5);
      } else desc = RAPIER.ColliderDesc.cuboid(Math.max(0.05, lp.half.x), Math.max(0.05, lp.half.y), Math.max(0.05, lp.half.z)).setFriction(0.7);
      desc
        .setTranslation(lp.pos.x, lp.pos.y, lp.pos.z)
        .setMass(Math.max(2, lp.mass))
        .setCollisionGroups(groups(G.PARKED, G.ALL))
        .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
        .setContactForceEventThreshold(d.kind === 'balloon' ? JUNK.balloonPopForce : thr);
      const c = world.createCollider(desc, body);
      ctx.physics.tag(c, { kind: 'parkedCar', material: 'metal' });
      this.cols.push(c);
      byCol.set(c.handle, { pm: this, part: i });
    }
    const v = this.visual.root;
    v.position.copy(at);
    v.quaternion.copy(q);
    ctx.engine.scene.add(v);
    ctx.physicsBudget.track(body, { owner: 'junkworks', priority: 5, onRemove: () => this.despawn(false) });
  }

  get alive(): boolean {
    return !this.dead;
  }

  get position(): THREE.Vector3 | null {
    if (this.dead || !this.body) return null;
    const t = this.body.translation(_rt);
    return this._pos.set(t.x, t.y, t.z);
  }

  onContact(part: number, force: number): void {
    if (this.dead || !this.on[part]) return;
    if (this.L.parts[part].placed.def.kind === 'balloon') {
      if (this.pops.length < 16) this.pops.push(part);
      return;
    }
    this.stress[part] += force * this.ctx.physics.dt;
    if (this.stress[part] > this.L.parts[part].placed.def.bolt * JUNK.boltScale) this.queue.push(part);
  }

  onBlast(at: THREE.Vector3, radius: number, impulse: number): void {
    const b = this.body;
    if (this.dead || !b) return;
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    for (let i = 0; i < this.L.parts.length; i++) {
      if (!this.on[i]) continue;
      _p.copy(this.L.parts[i].pos).applyQuaternion(_q).add(_a.set(t.x, t.y, t.z));
      const d = _p.distanceTo(at);
      if (d > radius * 1.2) continue;
      if (this.L.parts[i].placed.def.kind === 'balloon') {
        if (this.pops.length < 16) this.pops.push(i);
        continue;
      }
      this.stress[i] += impulse * (1 - d / (radius * 1.2)) * JUNK.blastToBolt * 1000;
      if (this.stress[i] > this.L.parts[i].placed.def.bolt * JUNK.boltScale) this.queue.push(i);
    }
  }

  /** Tear part i off (vel / ang = its start velocity, else the body's at that point + a kick). */
  detach(i: number, vel: THREE.Vector3 | null = null, ang: THREE.Vector3 | null = null, fuse = -1): void {
    const b = this.body;
    if (this.dead || !b || !this.on[i]) return;
    let left = 0;
    for (let k = 0; k < this.on.length; k++) left += this.on[k];
    if (left <= 1) return;
    this.on[i] = 0;
    const c = this.cols[i];
    const world = this.ctx.physics.world;
    if (c && world.getCollider(c.handle)) {
      this.byCol.delete(c.handle);
      world.removeCollider(c, true);
    }
    this.cols[i] = null;
    this.visual.hidePart(i);
    const lp = this.L.parts[i];
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    const pos = lp.pos.clone().applyQuaternion(_q).add(_a.set(t.x, t.y, t.z));
    const quat = _q.clone().multiply(lp.quat);
    const lv = b.linvel(_lv), av = b.angvel(_av);
    const v = vel ?? new THREE.Vector3(lv.x + (Math.random() - 0.5) * 3, lv.y + 1.5 + Math.random() * 2, lv.z + (Math.random() - 0.5) * 3);
    const w = ang ?? new THREE.Vector3(av.x + (Math.random() - 0.5) * 4, av.y + (Math.random() - 0.5) * 4, av.z + (Math.random() - 0.5) * 4);
    const d = lp.placed.def;
    this.loose.spawn({ def: d, pos, quat, vel: v, ang: w, burn: d.kind === 'rocket' ? 4 : 0, fuse: fuse >= 0 ? fuse : d.kind === 'tank' ? 0.6 : -1, ghost: 0 });
    this.ctx.events.emit('junkworks.detach', { part: d.id, speed: v.length() });
  }

  /** Every part flies off along its offset (the god menu's mass exploded view for parked machines). */
  explodeAll(): void {
    const b = this.body;
    if (this.dead || !b) return;
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    const lv = b.linvel(_lv);
    let keep = -1;
    for (let i = 0; i < this.L.parts.length; i++) if (this.on[i] && keep < 0) keep = i;
    for (let i = 0; i < this.L.parts.length; i++) {
      if (i === keep || !this.on[i]) continue;
      _a.subVectors(this.L.parts[i].pos, this.L.com).applyQuaternion(_q).multiplyScalar(JUNK.explodeSpeed * 2.2);
      this.detach(i, new THREE.Vector3(lv.x + _a.x, lv.y + _a.y + 4, lv.z + _a.z), new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(JUNK.explodeSpin * 3), 0.4);
    }
    const t = b.translation(_rt);
    const fx = this.ctx.fx as { blast?: (o: { position: THREE.Vector3; tier?: 'small' | 'medium' | 'huge'; radius?: number; source?: string }) => unknown };
    fx.blast?.({ position: new THREE.Vector3(t.x, t.y + 1, t.z), tier: 'medium', radius: JUNK.frameBlast, source: 'junkworks.frame' });
  }

  /** A balloon pops: collider + mesh range gone, shreds + bang (no loose body). */
  private pop(i: number): void {
    const b = this.body;
    if (this.dead || !b || !this.on[i]) return;
    let left = 0;
    for (let k = 0; k < this.on.length; k++) left += this.on[k];
    if (left <= 1) return;
    this.on[i] = 0;
    const c = this.cols[i];
    const world = this.ctx.physics.world;
    if (c && world.getCollider(c.handle)) {
      this.byCol.delete(c.handle);
      world.removeCollider(c, true);
    }
    this.cols[i] = null;
    this.visual.hidePart(i);
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    _p.copy(this.L.parts[i].pos).applyQuaternion(_q).add(_a.set(t.x, t.y, t.z));
    balloonPop(this.ctx, _p, null, this.loose.popSound);
  }

  fixedUpdate(): void {
    while (this.pops.length) this.pop(this.pops.pop()!);
    while (this.queue.length) this.detach(this.queue.pop()!);
    const decay = Math.exp(-this.ctx.physics.dt / Math.max(0.02, JUNK.boltDecay));
    for (let i = 0; i < this.stress.length; i++) this.stress[i] *= decay;
  }

  update(): void {
    const b = this.body;
    if (this.dead || !b) return;
    if (!this.ctx.physics.world.getRigidBody(b.handle)) return this.despawn(false);
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    this.visual.root.position.set(t.x, t.y, t.z);
    this.visual.root.quaternion.set(r.x, r.y, r.z, r.w);
  }

  despawn(removeBody = true): void {
    if (this.dead) return;
    this.dead = true;
    for (const c of this.cols) if (c) this.byCol.delete(c.handle);
    const b = this.body;
    this.body = null;
    if (removeBody && b && this.ctx.physics.world.getRigidBody(b.handle)) this.ctx.physics.removeBody(b);
    this.visual.dispose();
  }
}
