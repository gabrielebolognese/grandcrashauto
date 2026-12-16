import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { InstancedPool } from '../../core/InstancedPool';
import { libMaterial } from '../../core/materials';
import { archGeo, boxGeo, cylGeo, dishGeo, halfGeo, prismGeo } from './models';

/**
 * S09 · the shared kit: ONE InstancedPool per unit shape for every loaded base (6 draw calls in all), instance colours,
 * the shared 'ic.flat' material. A Piece = one instance placed in a FRAME (a segment's / a thing's LOCAL world matrix):
 * instance matrix = frame × piece.local (the local carries offset, rotation and scale).
 */
export type Shape = 'box' | 'prism' | 'arch' | 'half' | 'dish' | 'cyl';

export interface Piece {
  pool: InstancedPool;
  slot: number;
  local: THREE.Matrix4;
  color: THREE.Color;
}

const ZERO = new THREE.Matrix4().set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();

export class Kit {
  readonly pools: Record<Shape, InstancedPool>;
  private geos: THREE.BufferGeometry[] = [];

  constructor(private ctx: GameContext) {
    const mat = libMaterial('ic.flat', ctx);
    const make = (shape: Shape, geo: THREE.BufferGeometry, capacity: number, shadow: boolean): InstancedPool => {
      this.geos.push(geo);
      const pool = new InstancedPool({ owner: 'bases', name: `bases-${shape}`, geometry: geo, material: mat, capacity, colors: true, castShadow: shadow, receiveShadow: true, ctx });
      pool.object.userData.owner = 'bases';
      ctx.engine.scene.add(pool.object);
      return pool;
    };
    this.pools = {
      box: make('box', boxGeo(), 1024, true),
      prism: make('prism', prismGeo(), 96, true),
      arch: make('arch', archGeo(), 96, true),
      half: make('half', halfGeo(), 24, true),
      dish: make('dish', dishGeo(), 16, true),
      cyl: make('cyl', cylGeo(), 64, true),
    };
  }

  /** A piece: offset (x, y, z) in its frame, size (sx, sy, sz), rotation (rx, ry, rz, XYZ), colour. Not placed yet. */
  piece(shape: Shape, x: number, y: number, z: number, sx: number, sy: number, sz: number, color: number, rx = 0, ry = 0, rz = 0): Piece {
    const local = new THREE.Matrix4().compose(_p.set(x, y, z), _q.setFromEuler(_e.set(rx, ry, rz)), _s.set(sx, sy, sz));
    return { pool: this.pools[shape], slot: -1, local, color: new THREE.Color(color) };
  }

  /** Add the pieces' instances placed in `frame`. */
  add(pieces: Piece[], frame: THREE.Matrix4): void {
    for (const p of pieces) {
      if (p.slot >= 0) continue;
      p.slot = p.pool.add(_m.multiplyMatrices(frame, p.local), p.color);
    }
  }

  /** Move the pieces to `frame` (null = hidden). */
  place(pieces: Piece[], frame: THREE.Matrix4 | null): void {
    for (const p of pieces) {
      if (p.slot < 0) continue;
      p.pool.set(p.slot, frame ? _m.multiplyMatrices(frame, p.local) : ZERO);
    }
  }

  /** Tint the pieces (k = 1: their own colour; < 1 darker: burnt). */
  tint(pieces: Piece[], k: number): void {
    for (const p of pieces) if (p.slot >= 0) p.pool.setColor(p.slot, _c.copy(p.color).multiplyScalar(k));
  }

  remove(pieces: Piece[]): void {
    for (const p of pieces) {
      if (p.slot >= 0) p.pool.remove(p.slot);
      p.slot = -1;
    }
  }

  dispose(): void {
    for (const k of Object.keys(this.pools) as Shape[]) {
      const pool = this.pools[k];
      pool.object.removeFromParent();
      pool.dispose();
    }
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
  }
}

/** LOCAL frame of an ABSOLUTE point + world yaw (+ an optional extra rotation about the frame's own y). */
export function frameAt(ctx: GameContext, ax: number, y: number, az: number, yaw: number, out: THREE.Matrix4): THREE.Matrix4 {
  const o = ctx.origin.offset;
  out.makeRotationY(yaw);
  out.elements[12] = ax - o.x;
  out.elements[13] = y;
  out.elements[14] = az - o.z;
  return out;
}
