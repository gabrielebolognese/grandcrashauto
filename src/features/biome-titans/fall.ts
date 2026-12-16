import * as THREE from 'three';
import { len2 } from '../../core/math';

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _ax = new THREE.Vector3();

/**
 * B16 · Fallen pose of a titan about its trunk's edge (titan frame: base at the origin, trunk up +Y): the trunk tips
 * by θ toward the unit direction (dirX, dirZ) about the pivot R0·0.75 out from the axis on that side (θ = π/2: lying,
 * its axis 0.75·R0 above the base level, starting 0.75·R0 ahead of the base). Shared by the near titans (falls, far
 * bands of fallen ones) and the B16-b landmarks (the fallen titan bridge's span and its broken-off root end).
 */
export function fallMatrix(site: { R0: number }, dirX: number, dirZ: number, theta: number, out: THREE.Matrix4): THREE.Matrix4 {
  const l = len2(dirX, dirZ) || 1;
  const dx = dirX / l, dz = dirZ / l;
  const px = dx * site.R0 * 0.75, pz = dz * site.R0 * 0.75;
  _q.setFromAxisAngle(_ax.set(dz, 0, -dx), theta);
  _m.makeTranslation(-px, 0, -pz);
  _m2.makeRotationFromQuaternion(_q);
  return out.makeTranslation(px, 0, pz).multiply(_m2).multiply(_m);
}
