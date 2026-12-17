import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';
import { thudSound } from '../absurd/sound';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { MAGNET } from './config';

const _gt = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _gv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _p = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const _vel = new THREE.Vector3();
const MAX = 24;

interface Drop {
  handle: number;
  mass: number;
  fleet: FleetVehicle | null;
  t: number;
  pvx: number; pvy: number; pvz: number;
  maxY: number;
  landed: boolean;
}

/**
 * Y08 · released loads: CCD for `ccdS`, the first hard contact (a step's velocity loss > 45 % above `impactSpeed`)
 * = D01 impact (speed × √(mass t)) + crater + the object's own death (fleet explode); drops from above `filmFromH` get
 * the director (bigMoment with a predicted impact time and a subject riding the body) and a slow-mo dip at impact.
 * Only handles and heights are kept across steps (floating-origin safe: Y never shifts).
 */
export class DropWatch {
  private readonly list: Drop[] = [];
  private readonly subject = new THREE.Object3D();
  private filmed = -1;
  private slowT = 0;

  constructor(private ctx: GameContext, private stats: { impacts: number; lastDropH: number; lastImpactSpeed: number }) {}

  init(): void {
    this.subject.name = 'magnet.dropSubject';
    this.subject.userData.owner = 'magnet';
    this.subject.userData.noOriginShift = true; // written from the body every frame
    this.ctx.engine.scene.add(this.subject);
  }

  get count(): number {
    return this.list.length;
  }

  add(b: RAPIER.RigidBody, mass: number, fleet: FleetVehicle | null, agl: number): void {
    const C = MAGNET;
    if (this.list.length >= MAX) this.drop(0);
    b.enableCcd(true);
    const t = b.translation(_gt);
    const v = b.linvel(_gv);
    this.list.push({ handle: b.handle, mass, fleet, t: 0, pvx: v.x, pvy: v.y, pvz: v.z, maxY: t.y, landed: false });
    this.stats.lastDropH = Math.round(agl);
    if (agl > C.filmFromH && this.filmed < 0) {
      // free fall time to the ground (no drag): vy + g·t = … → t = (vy + √(vy² + 2 g h)) / g
      const g = 9.81;
      const tf = (v.y + Math.sqrt(Math.max(0, v.y * v.y + 2 * g * agl))) / g;
      this.filmed = b.handle;
      this.subject.position.set(t.x, t.y, t.z);
      _p.set(t.x + v.x * tf, t.y - agl, t.z + v.z * tf);
      try {
        this.ctx.events.emit('bigMoment', { position: _p.clone(), score: 2.2, kind: 'magnetDrop', subject: this.subject, predictedAt: tf, radius: 22 });
      } catch (err) {
        reportError('[magnet] bigMoment failed', err);
      }
    }
  }

  private drop(i: number): void {
    const d = this.list[i];
    this.list.splice(i, 1);
    if (d.handle === this.filmed) this.filmed = -1;
    const b = this.ctx.physics.world.getRigidBody(d.handle);
    if (b) b.enableCcd(false);
  }

  fixedUpdate(dt: number): void {
    const C = MAGNET;
    const world = this.ctx.physics.world;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const d = this.list[i];
      const b = world.getRigidBody(d.handle);
      if (!b) {
        this.list.splice(i, 1);
        if (d.handle === this.filmed) this.filmed = -1;
        continue;
      }
      d.t += dt;
      if (d.t > C.ccdS) {
        this.drop(i);
        continue;
      }
      if (d.landed) continue;
      const t = b.translation(_gt);
      if (t.y > d.maxY) d.maxY = t.y;
      const v = b.linvel(_gv);
      const pre = Math.sqrt(d.pvx * d.pvx + d.pvy * d.pvy + d.pvz * d.pvz);
      const dvx = v.x - d.pvx, dvy = v.y - d.pvy, dvz = v.z - d.pvz;
      const dv = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz);
      _vel.set(d.pvx, d.pvy, d.pvz);
      d.pvx = v.x;
      d.pvy = v.y;
      d.pvz = v.z;
      if (pre > C.impactSpeed && dv > 0.45 * pre) {
        d.landed = true;
        this.impact(d, t.x, t.y, t.z, pre);
      }
    }
  }

  private impact(d: Drop, x: number, y: number, z: number, speed: number): void {
    const C = MAGNET;
    const ctx = this.ctx;
    const mt = Math.max(0.2, d.mass / 1000);
    const pos = new THREE.Vector3(x, y, z);
    const fallH = d.maxY - y;
    this.stats.impacts++;
    this.stats.lastImpactSpeed = Math.round(speed);
    const imp = speed * Math.sqrt(mt) * C.dropK;
    try {
      ctx.damage?.apply({ position: pos, radius: 2.5 + Math.min(7, Math.sqrt(mt) * 1.4), impulse: imp, kind: 'impact', source: 'magnet.drop', velocity: _vel.clone() });
    } catch (err) {
      reportError('[magnet] D01 impact failed', err);
    }
    // the object's own death
    const fv = d.fleet;
    if (fv && fv.alive && !fv.dead && speed > 35) fv.explode();
    // crater (D01 'impact' makes none by itself) + the look
    const gy = ctx.world.groundHeightAt(x, z);
    const nearGround = Number.isFinite(gy) && y - gy < 6;
    if (speed > 45 && nearGround) {
      const rc = THREE.MathUtils.clamp((speed / 40) * Math.cbrt(mt) * 1.6, 2.5, 14);
      ctx.craters?.add({ position: new THREE.Vector3(x, gy, z), radius: rc, source: 'magnet.drop', fire: speed > 90 && mt > 4 });
    }
    if (speed > 60 && !fv) ctx.fx.explosionEx?.({ position: pos, radius: 2 + Math.sqrt(mt) * 2, kind: 'impact', nearSurface: nearGround ? 'ground' : null, light: true });
    ctx.fx.dust(pos, Math.min(4, 1 + speed / 30));
    ctx.fx.sparks(pos, _n, Math.min(3, speed / 30));
    ctx.fx.debrisBurst?.({ position: pos, velocity: _p.set(0, Math.min(20, speed * 0.15), 0), count: 6 + Math.min(14, Math.round(mt * 2)), size: 0.5, kind: 'metal' });
    ctx.cameraRig.shake(Math.min(1, 0.3 + speed / 120), 0.8);
    thudSound(ctx, 1);
    ctx.events.emit('magnet.impact', { position: pos, speed, mass: d.mass, fallH });
    if (d.handle !== this.filmed) ctx.events.emit('bigMoment', { position: pos, score: Math.min(2, speed / 40), kind: 'magnetImpact', radius: 18 });
    if (fallH > C.filmFromH) {
      ctx.game.holdTimeScale('magnet', C.slowScale);
      this.slowT = C.slowS;
    }
    if (d.handle === this.filmed) this.filmed = -1;
  }

  update(realDt: number): void {
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('magnet', null);
    }
    if (this.filmed >= 0) {
      const b = this.ctx.physics.world.getRigidBody(this.filmed);
      if (!b) this.filmed = -1;
      else {
        const t = b.translation(_gt);
        this.subject.position.set(t.x, t.y, t.z);
      }
    }
  }

  dispose(): void {
    while (this.list.length) this.drop(this.list.length - 1);
    if (this.slowT > 0) this.ctx.game.holdTimeScale('magnet', null);
    this.slowT = 0;
    this.subject.removeFromParent();
  }
}
