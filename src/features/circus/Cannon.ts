import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { emitDustRing, emitMuzzle } from '../heavy/fxkit';
import { CIRCUS } from './config';
import { L } from './layout';

const DEG = Math.PI / 180;
const NARC = 40;
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _m = new THREE.Matrix4();

/**
 * T8-N03 · the human cannon: a red-and-gold barrel (9 m) on a turntable on a circus wagon, aimed by yaw (relative to
 * the wagon) and elevation 15–70°, muzzle speed by power (28–75 m/s). Its dotted ballistic preview (40 points, drag
 * free, arcade gravity) shows while someone aims. fire() = recoil, the muzzle blast (smoke, flash, dust ring, boom),
 * and the shot's LOCAL muzzle point + velocity for whoever flies.
 */
export class Cannon {
  readonly turret: THREE.Mesh;
  readonly barrel: THREE.Mesh;
  readonly arc: THREE.LineSegments;
  private arcPos: Float32Array;
  /** Aim (rad, relative to the wagon's forward), elevation (rad), power 0..1. */
  yaw = 0;
  elev = 38 * DEG;
  power = 0.4;
  private recoil = 0;
  /** Aim targets the barrel eases to (NPC show / commands). */
  tYaw = 0;
  tElev = 38 * DEG;
  showArc = false;
  dead = false;

  constructor(
    private ctx: GameContext,
    private root: THREE.Object3D,
    turretGeo: THREE.BufferGeometry,
    barrelGeo: THREE.BufferGeometry,
    mat: THREE.Material,
    arcMat: THREE.LineBasicMaterial,
  ) {
    const c = L.cannon;
    this.turret = new THREE.Mesh(turretGeo, mat);
    this.turret.position.set(c.x, c.pivotY, c.z);
    this.turret.rotation.y = c.yaw;
    this.turret.castShadow = true;
    this.turret.name = 'circus.cannon';
    this.barrel = new THREE.Mesh(barrelGeo, mat);
    this.barrel.castShadow = true;
    this.barrel.name = 'circus.barrel';
    this.turret.add(this.barrel);
    root.add(this.turret);
    this.arcPos = new Float32Array(NARC * 3);
    const g = new THREE.BufferGeometry();
    const a = new THREE.BufferAttribute(this.arcPos, 3);
    a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', a);
    this.arc = new THREE.LineSegments(g, arcMat);
    this.arc.frustumCulled = false;
    this.arc.visible = false;
    this.arc.name = 'circus.arc';
    this.arc.userData.noOriginShift = true;
    this.arc.userData.owner = 'circus';
    ctx.engine.scene.add(this.arc);
    this.pose();
  }

  get speed(): number {
    const C = CIRCUS.cannon;
    return C.speedMin + (C.speedMax - C.speedMin) * this.power;
  }

  private pose(): void {
    this.turret.rotation.y = L.cannon.yaw + this.yaw;
    this.barrel.rotation.x = -this.elev;
    this.barrel.position.set(0, 0, -this.recoil);
  }

  /** LOCAL muzzle point and unit direction. */
  muzzle(outP: THREE.Vector3, outD: THREE.Vector3): void {
    this.barrel.updateWorldMatrix(true, false);
    outP.set(0, 0, L.cannon.barrel - 2.2).applyMatrix4(this.barrel.matrixWorld);
    outD.set(0, 0, 1).transformDirection(this.barrel.matrixWorld);
  }

  /** LOCAL breech point (where you climb in). */
  breech(out: THREE.Vector3): THREE.Vector3 {
    this.barrel.updateWorldMatrix(true, false);
    return out.set(0, 0, -2.2).applyMatrix4(this.barrel.matrixWorld);
  }

  /** Aim the barrel at elevation e (rad) so the drag-free arc lands at LOCAL p (speed solved, power set). */
  aimAt(p: THREE.Vector3, e: number, speedK = 1): number {
    this.root.updateWorldMatrix(true, false);
    _v.copy(p);
    _m.copy(this.root.matrixWorld).invert();
    _v.applyMatrix4(_m); // site frame
    const c = L.cannon;
    const dx = _v.x - c.x, dz = _v.z - c.z;
    this.tYaw = Math.atan2(dx, dz) - c.yaw;
    while (this.tYaw > Math.PI) this.tYaw -= Math.PI * 2;
    while (this.tYaw < -Math.PI) this.tYaw += Math.PI * 2;
    this.tElev = e;
    const R = Math.sqrt(dx * dx + dz * dz) - (L.cannon.barrel - 2.2) * Math.cos(e);
    const dy = _v.y - (c.pivotY + (L.cannon.barrel - 2.2) * Math.sin(e));
    const g = 14;
    const den = 2 * Math.cos(e) ** 2 * (R * Math.tan(e) - dy);
    const v = den > 0 ? Math.sqrt((g * R * R) / den) * speedK : CIRCUS.cannon.speedMax;
    const C = CIRCUS.cannon;
    this.power = Math.max(0, Math.min(1, (v - C.speedMin) / (C.speedMax - C.speedMin)));
    return v;
  }

  /** Recoil + muzzle blast; returns the muzzle (outP) and velocity (outV), LOCAL. */
  fire(outP: THREE.Vector3, outV: THREE.Vector3, speed = this.speed): void {
    this.muzzle(outP, _d);
    outV.copy(_d).multiplyScalar(speed);
    this.recoil = 0.9;
    const ctx = this.ctx;
    emitMuzzle(ctx, outP, _d, 2.4);
    _v.copy(this.turret.position);
    this.root.localToWorld(_v.setY(0.2));
    emitDustRing(ctx, _v, 4, 12, 7, 0.78, 2.2);
    try {
      ctx.fx.flash?.(outP.x, outP.y, outP.z, 2200, 7, 60);
      ctx.fx.smoke(outP, 1.2);
    } catch {
      /* fx */
    }
    ctx.audio.cineCircus?.cannonBoom(outP, 0.6 + 0.4 * this.power);
    ctx.events.emit('circus.fired', { position: outP, speed });
  }

  update(dt: number, realDt: number): void {
    const C = CIRCUS.cannon;
    // ease toward the targets (the show / commands); the player writes yaw/elev directly + sets targets equal
    const k = Math.min(1, realDt * 2.5);
    this.yaw += (this.tYaw - this.yaw) * k;
    this.elev += (this.tElev - this.elev) * k;
    this.elev = Math.max(C.elevMin * DEG, Math.min(C.elevMax * DEG, this.elev));
    this.recoil = Math.max(0, this.recoil - dt * 1.6);
    this.pose();
    if (this.showArc) this.writeArc();
    this.arc.visible = this.showArc;
  }

  private writeArc(): void {
    this.muzzle(_v, _d);
    const sp = this.speed;
    const vx = _d.x * sp, vy = _d.y * sp, vz = _d.z * sp;
    const g = 14;
    // flight time to come back to the muzzle's height minus 6 m, a dot every step
    const T = (vy + Math.sqrt(vy * vy + 2 * g * 6)) / g;
    const st = T / (NARC / 2);
    const a = this.arcPos;
    for (let i = 0; i < NARC / 2; i++) {
      const t0 = i * st, t1 = t0 + st * 0.45;
      const o = i * 6;
      a[o] = _v.x + vx * t0;
      a[o + 1] = _v.y + vy * t0 - 0.5 * g * t0 * t0;
      a[o + 2] = _v.z + vz * t0;
      a[o + 3] = _v.x + vx * t1;
      a[o + 4] = _v.y + vy * t1 - 0.5 * g * t1 * t1;
      a[o + 5] = _v.z + vz * t1;
    }
    (this.arc.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  }

  dispose(): void {
    this.turret.removeFromParent();
    this.arc.removeFromParent();
    this.arc.geometry.dispose();
  }
}
