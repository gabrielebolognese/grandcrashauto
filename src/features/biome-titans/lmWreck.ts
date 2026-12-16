import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { LandmarkModel, LmPart } from './lmModel';

/**
 * B16-b · A landmark piece coming down (the fallen titan bridge's span halves, a stump wall section, a Root Gate
 * half): a rigid rod about a hinge (φ'' = 3g / 2L · sin(θ0 + φ): θ0 = the centre of mass's tilt from vertical, so a
 * level cantilever (θ0 = π/2) sags and a wall (θ0 ≈ 0) topples), optionally tearing free at `release` into a tumbling
 * free fall, until one of its probe points touches the ground: then it lies there. Its colliders ride a kinematic body
 * the whole way (a car on the bridge deck goes down with it), switched to fixed where it lands. Landmark frame
 * (origin = the model's position, world axes). No allocations per frame.
 */

export interface PieceDef {
  name: string;
  parts: LmPart[];
  /** Hinge point and unit axis (landmark frame): +φ about it is the way it falls. */
  pivot: THREE.Vector3;
  axis: THREE.Vector3;
  /** Rod length (m) and the centre of mass's tilt from vertical toward the fall at rest (rad). */
  rod: number;
  theta0: number;
  om0: number;
  /** φ at which the hinge tears (→ free fall); Infinity = hinged until it lands. */
  release: number;
  /** Rest points tested against the ground (landmark frame). */
  probes: THREE.Vector3[];
  /** Rest centre (free phase). */
  c0: THREE.Vector3;
  /** Landing dust / crush size (m). */
  size: number;
  /** Free from the start (no hinge). */
  drop?: boolean;
}

export interface PieceHost {
  /** The piece hit the ground (LOCAL point, size m, energy 0..1). */
  landed(piece: Piece, pos: THREE.Vector3, size: number, k: number): void;
}

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };

export class Piece {
  /** 1 hinged, 2 free, 3 landed. */
  st = 1;
  phi = 0;
  om: number;
  t = 0;
  readonly p = new THREE.Vector3();
  readonly q = new THREE.Quaternion();
  readonly v = new THREE.Vector3();
  readonly w = new THREE.Vector3();
  /** Rest → now (landmark frame). */
  readonly m = new THREE.Matrix4();
  readonly body: RAPIER.RigidBody;
  private frame = 0;

  constructor(private ctx: GameContext, private model: LandmarkModel, readonly def: PieceDef, private host: PieceHost) {
    this.om = def.om0;
    this.body = model.pieceBody(true);
    for (const p of def.parts) {
      model.removeColliders(p);
      model.addColliders(p, this.body);
    }
    if (def.drop) this.toFree();
    else this.hingeMatrix();
  }

  get moving(): boolean {
    return this.st !== 3;
  }

  /** Advance (game dt). False once it lies still. */
  step(dt: number): boolean {
    if (this.st === 3) return false;
    const d = this.def;
    this.t += dt;
    const n = dt > 0.025 ? 2 : 1;
    const h = dt / n;
    for (let i = 0; i < n; i++) {
      if (this.st === 1) {
        this.om += ((3 * 9.81) / (2 * d.rod)) * Math.sin(d.theta0 + this.phi) * h;
        this.phi += this.om * h;
        if (this.phi >= d.release) {
          this.hingeMatrix();
          this.toFree();
        }
      } else {
        this.v.y -= 9.81 * h;
        this.v.multiplyScalar(1 - 0.04 * h);
        this.p.addScaledVector(this.v, h);
        const wl = this.w.length();
        if (wl > 1e-5) {
          _q.setFromAxisAngle(_v.copy(this.w).multiplyScalar(1 / wl), wl * h);
          this.q.premultiply(_q).normalize();
        }
      }
    }
    if (this.st === 1) this.hingeMatrix();
    else this.freeMatrix();
    this.apply(false);
    // ground contact (every 2nd frame) or a 40 s cap
    if (++this.frame % 2 === 0 || this.t > 40) this.contact();
    return this.st !== 3;
  }

  private hingeMatrix(): void {
    const d = this.def;
    _q.setFromAxisAngle(d.axis, this.phi);
    // T(pivot) · R · T(−pivot)
    this.m.makeRotationFromQuaternion(_q);
    _v.copy(d.pivot).applyQuaternion(_q);
    this.m.setPosition(d.pivot.x - _v.x, d.pivot.y - _v.y, d.pivot.z - _v.z);
    this.q.copy(_q);
  }

  private freeMatrix(): void {
    // T(p) · R(q) · T(−c0)
    this.m.makeRotationFromQuaternion(this.q);
    _v.copy(this.def.c0).applyQuaternion(this.q);
    this.m.setPosition(this.p.x - _v.x, this.p.y - _v.y, this.p.z - _v.z);
  }

  /** Tear free: its current centre, the hinge's velocity at it, a tumble. */
  private toFree(): void {
    const d = this.def;
    this.st = 2;
    this.p.copy(d.c0).applyMatrix4(this.m);
    // ω × (centre − pivot)
    _v.copy(d.axis).multiplyScalar(this.om);
    this.v.crossVectors(_v, _v2.copy(this.p).sub(d.pivot));
    this.w.copy(_v).multiplyScalar(0.85);
    this.w.x += (Math.random() - 0.5) * 0.05;
    this.w.y += (Math.random() - 0.5) * 0.08;
    this.w.z += (Math.random() - 0.5) * 0.05;
    if (d.drop) {
      this.q.identity();
      this.p.copy(d.c0);
    }
  }

  /** Instances + the body's pose from `m`. `fixed` = it lies still now. */
  private apply(fixed: boolean): void {
    for (const p of this.def.parts) this.model.setPartMatrix(p, this.m);
    const o = this.model.mesh.position;
    const e = this.m.elements;
    _t.x = o.x + e[12];
    _t.y = o.y + e[13];
    _t.z = o.z + e[14];
    _r.x = this.q.x;
    _r.y = this.q.y;
    _r.z = this.q.z;
    _r.w = this.q.w;
    const b = this.body;
    if (!b.isValid()) return;
    if (fixed) {
      b.setBodyType(R.RigidBodyType.Fixed, true);
      b.setTranslation(_t, true);
      b.setRotation(_r, true);
    } else {
      b.setNextKinematicTranslation(_t);
      b.setNextKinematicRotation(_r);
    }
  }

  private contact(): void {
    const o = this.model.mesh.position;
    let best = Infinity;
    let bi = -1;
    for (let i = 0; i < this.def.probes.length; i++) {
      _v.copy(this.def.probes[i]).applyMatrix4(this.m).add(o);
      let g = -Infinity;
      try {
        g = this.ctx.world.groundHeightAt(_v.x, _v.z);
      } catch {
        /* streaming */
      }
      const gap = _v.y - g;
      if (gap < best) {
        best = gap;
        bi = i;
      }
    }
    if (best > 1.5 && this.t <= 40) return;
    this.st = 3;
    this.apply(true);
    _v.copy(this.def.probes[Math.max(0, bi)]).applyMatrix4(this.m).add(o);
    const speed = this.st === 3 ? Math.max(this.v.length(), this.om * this.def.rod) : 0;
    this.host.landed(this, _v.clone(), this.def.size, Math.min(1, 0.35 + speed / 40));
  }

  /** The rest → final transform (persisted: a rebuilt landmark lies the same way). */
  matrixArray(): number[] {
    return this.m.toArray();
  }
}

/** Put a part straight where it once landed (a rebuilt wrecked landmark): instance + a fixed body with its colliders. */
export function placeWreck(model: LandmarkModel, part: LmPart, mat: readonly number[]): void {
  _m.fromArray(mat);
  model.setPartMatrix(part, _m);
  const b = model.pieceBody(false);
  _q.setFromRotationMatrix(_m);
  const o = model.mesh.position;
  b.setTranslation({ x: o.x + mat[12], y: o.y + mat[13], z: o.z + mat[14] }, true);
  b.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
  model.removeColliders(part);
  model.addColliders(part, b);
}
