import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { sharedStandard, libMaterial } from '../../core/materials';
import { PARKING } from './config';
import { HX } from './gen';
import { buildCage } from './helixMesh';
import type { Deck } from './Deck';

/**
 * T5-N02 · Vertigo's glass car elevator: a kinematic platform (+ side walls, doors that close while it moves) inside the
 * glass shaft. Stop on it (speed < 1.5 m/s for 0.8 s) and it goes to the other end: 2.4 m/s for 3 s, then 6 m/s
 * (≈ 25 s for 134 m). It comes to you when you wait at either door. A broken tower turns it into a falling box.
 */

const _q = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _tr = { x: 0, y: 0, z: 0 };
const _rt = { x: 0, y: 0, z: 0 };
const _rr = { x: 0, y: 0, z: 0, w: 1 };

export type LiftState = 'bottom' | 'top' | 'up' | 'down' | 'broken';

export class Elevator {
  readonly cage = new THREE.Group();
  private doorMesh: THREE.Mesh | null = null;
  body: RAPIER_T.RigidBody | null = null;
  private doors: RAPIER_T.Collider[] = [];
  state: LiftState = 'bottom';
  /** platform top, deck-local metres above the street */
  y = 0;
  v = 0;
  private t = 0;
  private dwell = 0;
  private callT = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private lastY = NaN;
  /** The player stands / sits on the platform (last fixed step). */
  riding = false;
  /** Seconds the player has waited at a door (the context button shows). */
  near: 'bottom' | 'top' | null = null;
  readonly top: number;
  private readonly cageYaw = Math.PI / 2 - HX.doorG;
  private readonly unCage = new THREE.Quaternion().setFromAxisAngle(_up, -(Math.PI / 2 - HX.doorG));
  rides = 0;
  /** `parking lift`: go as soon as the player is on the platform (no dwell). */
  pending = false;

  constructor(private deck: Deck) {
    this.top = deck.m.floors * deck.m.floorH;
  }

  build(): void {
    const ctx = this.deck.ctx;
    const g = buildCage();
    const frame = new THREE.Mesh(g.frame, sharedStandard({ vertexColors: true, flatShading: true, roughness: 0.6, metalness: 0.3, side: THREE.DoubleSide }));
    const glass = new THREE.Mesh(g.glass, libMaterial('glass'));
    const doors = new THREE.Mesh(g.doors, libMaterial('glass'));
    frame.castShadow = true;
    this.doorMesh = doors;
    doors.visible = false;
    this.cage.add(frame, glass, doors);
    this.cage.rotation.y = this.deck.m.yaw;
    this.cage.position.set(0, this.y, 0);
    this.cage.userData.owner = 'parking';
    this.deck.root.add(this.cage);
    const w = ctx.physics.world;
    if (!w) return;
    try {
      const rp = this.deck.root.position;
      _q.setFromAxisAngle(_up, this.deck.m.yaw + this.cageYaw);
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(rp.x, rp.y + this.y, rp.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
      const add = (hx: number, hy: number, hz: number, x: number, y: number, z: number): RAPIER_T.Collider => {
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setFriction(1.0).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
        ctx.physics.tag(c, { kind: 'building', material: 'metal', data: { parkingLift: this.deck.m.id } });
        return c;
      };
      add(4, 0.2, 4, 0, -0.2, 0);
      add(0.05, 1.7, 3.9, 3.95, 1.7, 0);
      add(0.05, 1.7, 3.9, -3.95, 1.7, 0);
      add(4, 0.06, 4, 0, 3.45, 0);
      this.doors = [add(3.9, 1.7, 0.05, 0, 1.7, 3.95), add(3.9, 1.7, 0.05, 0, 1.7, -3.95)];
      for (const d of this.doors) d.setEnabled(false);
      this.body = body;
    } catch (err) {
      reportError('[parking] elevator body failed', err);
    }
  }

  dispose(): void {
    if (this.body) this.deck.ctx.physics.removeBody(this.body);
    this.body = null;
    this.cage.removeFromParent();
    for (const c of this.cage.children) (c as THREE.Mesh).geometry?.dispose();
  }

  /** Send it now (`parking lift`, the context button): toward the other end, or to the player first. */
  go(): string {
    if (this.state === 'broken') return 'error: the elevator is wrecked (parking reset)';
    if (this.state === 'up' || this.state === 'down') return `the elevator is already moving (${Math.round(this.y)} m)`;
    const dir = this.state === 'bottom' ? 'up' : 'down';
    this.start(dir);
    return dir === 'up' ? '⬆ the glass elevator rises: 134 m to the roof in ~25 s' : '⬇ the glass elevator goes down to the street';
  }

  private start(dir: 'up' | 'down'): void {
    this.state = dir;
    this.t = 0;
    this.v = 0;
    this.dwell = 0;
    for (const d of this.doors) d.setEnabled(true);
    if (this.doorMesh) this.doorMesh.visible = true;
    this.deck.hatch(true);
    this.deck.ctx.events.emit('parking.lift', { deck: this.deck.m.id, dir });
  }

  private arrive(at: 'bottom' | 'top'): void {
    this.state = at;
    this.v = 0;
    this.y = at === 'top' ? this.top : 0;
    for (const d of this.doors) d.setEnabled(false);
    if (this.doorMesh) this.doorMesh.visible = false;
    this.deck.hatch(at !== 'top');
    this.callT = 4;
    if (this.riding) this.rides++;
    this.deck.sys.sound.ding(this.deck, this.y);
  }

  /** The tower broke under / around it: it drops as a dynamic box. */
  wreck(): void {
    if (this.state === 'broken') return;
    this.state = 'broken';
    for (const d of this.doors) d.setEnabled(false);
    try {
      this.body?.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      this.body?.setAdditionalMass(4000, true);
    } catch {
      /* gone */
    }
  }

  restore(): void {
    if (!this.body) return;
    try {
      this.body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    } catch {
      /* gone */
    }
    this.state = 'bottom';
    this.y = 0;
    this.v = 0;
    this.writePose();
    for (const d of this.doors) d.setEnabled(false);
    if (this.doorMesh) this.doorMesh.visible = false;
    this.deck.hatch(true);
  }

  private writePose(): void {
    const rp = this.deck.root.position;
    _tr.x = rp.x;
    _tr.y = rp.y + this.y;
    _tr.z = rp.z;
    this.body?.setNextKinematicTranslation(_tr);
  }

  fixedUpdate(dt: number): void {
    const body = this.body;
    if (!body) return;
    const ctx = this.deck.ctx;
    if (this.state === 'broken') return;
    // the player: on the platform? waiting at a door?
    const f = ctx.control?.active?.focus;
    const rp = this.deck.root.position;
    this.riding = false;
    this.near = null;
    let speed = 99;
    if (f) {
      const dx = f.x - rp.x, dz = f.z - rp.z, dy = f.y - rp.y;
      if (Number.isFinite(this.lastX)) {
        const s = Math.sqrt((f.x - this.lastX) ** 2 + (f.y - this.lastY) ** 2 + (f.z - this.lastZ) ** 2) / Math.max(1e-3, dt);
        speed = s > 60 ? 99 : s;
      }
      this.lastX = f.x;
      this.lastY = f.y;
      this.lastZ = f.z;
      const r2 = dx * dx + dz * dz;
      const rel = dy - this.y;
      if (r2 < 3.9 * 3.9 && rel > -0.6 && rel < 3) this.riding = true;
      if (!this.riding && r2 < 34 * 34) {
        if (Math.abs(dy) < 4) this.near = 'bottom';
        else if (Math.abs(dy - this.top) < 4) this.near = 'top';
      }
    }
    if (this.state === 'bottom' || this.state === 'top') {
      this.callT = Math.max(0, this.callT - dt);
      if (this.riding && (speed < PARKING.lift.still || this.pending)) {
        this.dwell += dt;
        if (this.dwell >= PARKING.lift.dwell || this.pending) {
          this.pending = false;
          this.start(this.state === 'bottom' ? 'up' : 'down');
        }
      } else this.dwell = 0;
      // called from the other end: someone waits at the far door
      if (!this.riding && this.callT <= 0 && this.near && this.near !== this.state) this.start(this.near === 'top' ? 'up' : 'down');
      this.writePose();
      return;
    }
    // moving
    this.t += dt;
    const L = PARKING.lift;
    const goal = this.state === 'up' ? this.top : 0;
    const rem = Math.abs(goal - this.y);
    const cruise = this.t < L.slowFor ? L.slow : L.fast;
    const brake = Math.sqrt(2 * L.decel * Math.max(0, rem - 0.02));
    const want = Math.min(cruise, brake + 0.15);
    this.v = this.v < want ? Math.min(want, this.v + L.accel * dt) : Math.max(want, this.v - L.decel * 1.5 * dt);
    const step = Math.min(rem, this.v * dt);
    this.y += this.state === 'up' ? step : -step;
    if (rem - step < 0.005) this.arrive(this.state === 'up' ? 'top' : 'bottom');
    this.writePose();
  }

  /** Visual follows the body (interpolated by the physics step). */
  update(): void {
    const b = this.body;
    if (!b) return;
    const rp = this.deck.root.position;
    if (this.state === 'broken') {
      const t = b.translation(_rt);
      const r = b.rotation(_rr);
      this.cage.position.set(t.x - rp.x, t.y - rp.y, t.z - rp.z);
      _q.set(r.x, r.y, r.z, r.w);
      // the cage geometry already carries the cage yaw: remove it from the body rotation
      this.cage.quaternion.copy(_q).multiply(this.unCage);
      return;
    }
    this.cage.position.set(0, this.y, 0);
  }
}
