import * as THREE from 'three';

export type Which = 'a' | 'b';

/** One portal ring. Pose LOCAL (pos / quat) + ABSOLUTE x/z (abs, re-derived on origin shifts). Disc normal = local +Z. */
export interface Ring {
  id: number;
  which: Which;
  pair: Pair;
  /** Instance slot in the meshes (0..5). */
  slot: number;
  readonly pos: THREE.Vector3;
  readonly quat: THREE.Quaternion;
  /** World normal (front of the disc) and the in-plane axes (local +X / +Y in world). */
  readonly n: THREE.Vector3;
  readonly ux: THREE.Vector3;
  readonly uy: THREE.Vector3;
  /** ABSOLUTE x / z (y is shared). */
  ax: number;
  az: number;
  r: number;
  /** Disc open 0..1 (animated) and its target. */
  open: number;
  openTo: number;
  /** A flat ring on the ground: things driving / walking onto it fall in. */
  hole: boolean;
  flash: number;
  /** Eject tilt: from → to over tiltDur (real s), tiltT < 0 = none. */
  readonly tiltFrom: THREE.Quaternion;
  readonly tiltTo: THREE.Quaternion;
  tiltT: number;
  /** Born (real clock) and the grow-in. */
  born: number;
  /** Next candidate poll (game s). */
  pollT: number;
}

export interface Pair {
  id: number;
  a: Ring | null;
  b: Ring | null;
  born: number;
  crossings: number;
  /** Infinite drop: passes of the body looping now (0 = none) and the last pass time (real s). */
  loopPasses: number;
  loopAt: number;
  /** Which ring the next key press moves (the older one once both exist). */
  nextMove: Which;
}

const FLIP = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const _qi = new THREE.Quaternion();
const _qr = new THREE.Quaternion();
const _o = new THREE.Vector3();

export function makeRing(id: number, which: Which, pair: Pair, slot: number, born: number): Ring {
  return {
    id,
    which,
    pair,
    slot,
    pos: new THREE.Vector3(),
    quat: new THREE.Quaternion(),
    n: new THREE.Vector3(0, 0, 1),
    ux: new THREE.Vector3(1, 0, 0),
    uy: new THREE.Vector3(0, 1, 0),
    ax: 0,
    az: 0,
    r: 24,
    open: 0,
    openTo: 1,
    hole: false,
    flash: 1,
    tiltFrom: new THREE.Quaternion(),
    tiltTo: new THREE.Quaternion(),
    tiltT: -1,
    born,
    pollT: 0,
  };
}

/** Refresh the derived axes after pos / quat changed (offset = the origin offset, for ABSOLUTE x/z). */
export function refresh(r: Ring, off: { x: number; z: number }): void {
  r.n.set(0, 0, 1).applyQuaternion(r.quat);
  r.ux.set(1, 0, 0).applyQuaternion(r.quat);
  r.uy.set(0, 1, 0).applyQuaternion(r.quat);
  r.ax = r.pos.x + off.x;
  r.az = r.pos.z + off.z;
}

export function twin(r: Ring): Ring | null {
  return r.which === 'a' ? r.pair.b : r.pair.a;
}

/** Signed distance of a point to the disc plane (+ = in front). */
export function side(r: Ring, x: number, y: number, z: number): number {
  return r.n.x * (x - r.pos.x) + r.n.y * (y - r.pos.y) + r.n.z * (z - r.pos.z);
}

/** In-plane distance from the ring centre of a point (projected onto the disc). */
export function radial(r: Ring, x: number, y: number, z: number): number {
  const dx = x - r.pos.x, dy = y - r.pos.y, dz = z - r.pos.z;
  const a = r.ux.x * dx + r.ux.y * dy + r.ux.z * dz;
  const b = r.uy.x * dx + r.uy.y * dy + r.uy.z * dz;
  return Math.sqrt(a * a + b * b);
}

/** The rotation that carries things from ring `from` to ring `to` (in through one face, out of the same face of the twin). */
export function relRot(from: Ring, to: Ring, out: THREE.Quaternion): THREE.Quaternion {
  _qi.copy(from.quat).invert();
  return out.copy(to.quat).multiply(FLIP).multiply(_qi);
}

/** Map a point through the pair (in place). In-plane offsets scale with the size ratio. */
export function mapPoint(from: Ring, to: Ring, p: THREE.Vector3, q?: THREE.Quaternion): THREE.Vector3 {
  const rot = q ?? relRot(from, to, _qr);
  _o.copy(p).sub(from.pos).applyQuaternion(rot).multiplyScalar(to.r / Math.max(0.01, from.r));
  return p.copy(to.pos).add(_o);
}

/** A rotation from yaw (rad, 0 = +Z) that stands the ring upright facing that way. */
export function uprightQuat(yaw: number, out: THREE.Quaternion): THREE.Quaternion {
  return out.setFromAxisAngle(_o.set(0, 1, 0), yaw);
}

/** Flat facing up (a hole) or down (face-down in the sky), keeping a yaw for the crackle seam. */
export function flatQuat(up: boolean, yaw: number, out: THREE.Quaternion): THREE.Quaternion {
  out.setFromAxisAngle(_o.set(0, 1, 0), yaw);
  _qi.setFromAxisAngle(_o.set(1, 0, 0), up ? -Math.PI / 2 : Math.PI / 2);
  return out.multiply(_qi);
}

/** Compass heading (deg, 0 = north = -Z, 90 = east) → yaw (rad, 0 = +Z). */
export function headingToYaw(deg: number): number {
  return Math.PI - (deg * Math.PI) / 180;
}

export function yawToHeading(yaw: number): number {
  return ((((Math.PI - yaw) * 180) / Math.PI) % 360 + 360) % 360;
}
