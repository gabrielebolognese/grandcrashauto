import * as THREE from 'three';
import { RAPIER, G, groups } from '../../../core/Physics';
import type { GameContext } from '../../../game/contracts';
import type { FleetSystem } from '../../fleet/FleetSystem';
import { PART } from '../../fleet/types';
import { BUCKLE, CONTAINER } from '../geo';
import type { TrailerRig } from '../TrailerRig';
import { TrailerSense, type Cargo } from './Cargo';

/**
 * V03 · Container: one 12 m, 8 t box on a skeleton trailer (part of the trailer mesh: PART.box + the doors PART.trunk,
 * plus a cargo collider). A hard hit (a jolt at > 25 m/s, a blast, the trailer's death) frees it as an 8 t D01 debris
 * box that keeps the trailer's momentum; above 35 m/s (or on V: the doors) the doors fly and 20 cardboard boxes burst
 * out of the back. R reloads. V05-b: a buckled trailer tears it in two (splitAt): each half stays on its chassis half.
 */

const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _h = new THREE.Vector3();
const _w = new THREE.Vector3();
const _carry = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const CARDBOARD = [0xb08850, 0xc29a62, 0x9c7646, 0xd6b47e];

export class ContainerCargo implements Cargo {
  private on = true;
  private open = false;
  /** V05-b: torn in two by a buckle (the front half's collider only; the rear half rides the buckle's body). */
  private split = false;
  private col: RAPIER.Collider | null = null;
  private sense: TrailerSense;

  constructor(
    private ctx: GameContext,
    private rig: TrailerRig,
  ) {
    this.sense = new TrailerSense(rig);
    this.load();
  }

  get loaded(): number {
    return this.on ? 1 : 0;
  }

  private get fleet(): FleetSystem | null {
    return (this.ctx.fleet as unknown as FleetSystem | undefined) ?? null;
  }

  private load(): void {
    const fv = this.rig.fv;
    this.dropCollider();
    fv.showPart(PART.box);
    fv.showPart(BUCKLE.boxBit);
    fv.showPart(PART.trunk);
    this.on = true;
    this.open = false;
    this.split = false;
    const body = fv.body;
    const fleet = this.fleet;
    if (body && fleet) {
      const s = fv.scale;
      const C = CONTAINER;
      const desc = RAPIER.ColliderDesc.cuboid((C.boxW / 2) * s, (C.boxH / 2) * s, (C.boxL / 2) * s)
        .setTranslation(0, (C.boxY + C.boxH / 2) * s, 0)
        .setDensity(0)
        .setFriction(0.5)
        .setCollisionGroups(groups(G.PARKED, G.ALL))
        .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
        .setContactForceEventThreshold(fv.mass * 160);
      this.col = this.ctx.physics.world.createCollider(desc, body);
      this.ctx.physics.tag(this.col, { kind: 'parkedCar', material: 'metal', data: { fleet: fv.id } });
      fleet.colliders.set(this.col.handle, fv);
    }
    this.sense.reset();
  }

  private dropCollider(): void {
    const c = this.col;
    this.col = null;
    if (!c) return;
    this.fleet?.colliders.delete(c.handle);
    if (c.isValid()) this.ctx.physics.removeCollider(c);
  }

  /** World pose of the container centre (LOCAL coords) + the trailer's velocity there. */
  private pose(): boolean {
    const body = this.rig.fv.body;
    if (!body) return false;
    const s = this.rig.fv.scale;
    const t = body.translation(_rt);
    const r = body.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    _p.set(0, (CONTAINER.boxY + CONTAINER.boxH / 2) * s, 0).applyQuaternion(_q).add(_d.set(t.x, t.y, t.z));
    const vp = body.velocityAtPoint(_p);
    _v.set(vp.x, vp.y, vp.z);
    return true;
  }

  /** The box comes off as an 8 t debris piece; `burst` = doors fly + 20 cardboard boxes. */
  private free(burst: boolean, carry: THREE.Vector3 | null): void {
    if (!this.on || this.split || !this.pose()) return;
    const fv = this.rig.fv;
    const s = fv.scale;
    const dmg = this.ctx.damage;
    this.on = false;
    this.dropCollider();
    fv.hidePart(PART.box);
    fv.hidePart(BUCKLE.boxBit);
    fv.hidePart(PART.trunk);
    if (carry) _v.add(carry);
    const color = fv.paintHex();
    _h.set((CONTAINER.boxW / 2) * s, (CONTAINER.boxH / 2) * s, (CONTAINER.boxL / 2) * s);
    _w.set((Math.random() - 0.5) * 0.8, (Math.random() - 0.5) * 0.6, (Math.random() - 0.5) * 0.8);
    dmg?.debris.spawn({ position: _p, quaternion: _q, half: _h, shape: 'box', look: 'metal', color, velocity: _v.clone(), angular: _w, mass: 8000 * s * s * s, life: 90, collide: 'full' });
    if (burst) this.burst(color);
    this.ctx.events.emit('trucks.spill', { kind: 'container', count: 1 });
    this.ctx.cameraRig.shake(0.3, 0.5);
  }

  /** Doors fly off the back and the load bursts out (D01 debris: cardboard boxes, two door slabs). */
  private burst(color: number): void {
    const dmg = this.ctx.damage;
    const body = this.rig.fv.body;
    if (!dmg || !body || this.open) return;
    this.open = true;
    const s = this.rig.fv.scale;
    const back = _d.set(0, 0, -1).applyQuaternion(_q);
    const left = _w.set(1, 0, 0).applyQuaternion(_q);
    // the doors
    for (const side of [-1, 1]) {
      const p = _p.clone().addScaledVector(back, (CONTAINER.boxL / 2 + 0.2) * s).addScaledVector(left, side * 0.6 * s);
      const v = _v.clone().addScaledVector(back, 5 + Math.random() * 4);
      v.y += 3 + Math.random() * 3;
      dmg.debris.spawn({ position: p, quaternion: _q, half: new THREE.Vector3(0.6 * s, 1.25 * s, 0.04 * s), shape: 'slab', look: 'paint', color, velocity: v, life: 40 });
    }
    // the cargo: cardboard boxes tumbling out of the back
    for (let i = 0; i < 20; i++) {
      const p = _p.clone().addScaledVector(back, (CONTAINER.boxL / 2 - 0.6 - Math.random() * 3) * s);
      p.y += (Math.random() - 0.4) * CONTAINER.boxH * 0.6 * s;
      const v = _v.clone().addScaledVector(back, 4 + Math.random() * 9);
      v.x += (Math.random() - 0.5) * 7;
      v.z += (Math.random() - 0.5) * 7;
      v.y += 2 + Math.random() * 6;
      const e = 0.22 + Math.random() * 0.3;
      dmg.debris.spawn({
        position: p, half: new THREE.Vector3(e * s, e * (0.7 + Math.random() * 0.5) * s, e * (0.8 + Math.random() * 0.6) * s), shape: 'box', look: 'paint',
        color: CARDBOARD[i % CARDBOARD.length], velocity: v, mass: 25 + Math.random() * 40, life: 45,
      });
    }
    this.ctx.events.emit('trucks.spill', { kind: 'boxes', count: 20 });
  }

  fn(): string {
    if (!this.on) return 'No container (R reloads)';
    if (this.split) return 'The container is torn in two';
    if (this.open) return 'The doors are already open';
    if (!this.pose()) return '';
    this.rig.fv.hidePart(PART.trunk);
    this.burst(this.rig.fv.paintHex());
    return 'Doors open: the load pours out';
  }

  fixedUpdate(): void {
    if (!this.rig.alive || !this.on || this.split) return;
    this.sense.step();
    const sn = this.sense;
    if (sn.jolt > 6 && sn.preSpeed > 25) this.free(sn.preSpeed > 35, _carry.copy(sn.lost).multiplyScalar(0.9));
    else if (sn.tilt > 70) this.free(false, null);
  }

  update(): void {
    /* part of the trailer mesh */
  }

  reload(): void {
    this.load();
  }

  /** V05-b: the trailer buckled at `zCut`: the container's collider shrinks to its front half (the rear half's box is on
   *  the buckle's body). */
  splitAt(zCut: number): boolean {
    const fv = this.rig.fv;
    const body = fv.body;
    const fleet = this.fleet;
    if (!this.on || this.split || !body || !fleet) return false;
    this.dropCollider();
    this.split = true;
    const s = fv.scale;
    const C = CONTAINER;
    const z1 = C.boxL / 2;
    if (z1 - zCut < 0.3) return true;
    const desc = RAPIER.ColliderDesc.cuboid((C.boxW / 2) * s, (C.boxH / 2) * s, ((z1 - zCut) / 2) * s)
      .setTranslation(0, (C.boxY + C.boxH / 2) * s, ((z1 + zCut) / 2) * s)
      .setDensity(0)
      .setFriction(0.5)
      .setCollisionGroups(groups(G.PARKED, G.ALL))
      .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
      .setContactForceEventThreshold(fv.mass * 160);
    this.col = this.ctx.physics.world.createCollider(desc, body);
    this.ctx.physics.tag(this.col, { kind: 'parkedCar', material: 'metal', data: { fleet: fv.id } });
    fleet.colliders.set(this.col.handle, fv);
    return true;
  }

  onDeath(): void {
    this.free(true, null);
  }

  dispose(): void {
    this.dropCollider();
  }
}
