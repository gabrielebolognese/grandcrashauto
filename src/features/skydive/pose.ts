import * as THREE from 'three';
import { HIP_H } from '../../npc/rig';

/** Hip height of the rig: the lying clips (skydive, flyFwd) pivot the body about this point. */
export const HIP = HIP_H;
/** Harness (shoulders) above the feet, upright under a canopy. */
export const HARNESS = 1.45;

const _ry = new THREE.Matrix4();
const _rx = new THREE.Matrix4();
const _rz = new THREE.Matrix4();
const _t = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();

/**
 * Feet-origin matrix of a body: upright → plain yaw at the feet; lying (the skydive / flail clips are belly down with
 * the head toward +Z) → yaw, then pitch (+ = head down) and roll (+ = right side down) about the hip point.
 */
export function bodyMatrix(feet: THREE.Vector3, yaw: number, pitch: number, roll: number, out: THREE.Matrix4, upright = false): THREE.Matrix4 {
  if (upright) return out.makeRotationY(yaw).setPosition(feet);
  _ry.makeRotationY(yaw);
  _rx.makeRotationX(pitch);
  _rz.makeRotationZ(roll);
  out.makeTranslation(feet.x, feet.y + HIP, feet.z).multiply(_ry).multiply(_rx).multiply(_rz);
  return out.multiply(_t.makeTranslation(0, -HIP, 0));
}

const easeOutBack = (x: number): number => {
  const c1 = 1.9, c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
};

/**
 * A jumper under a canopy: feet (LOCAL), heading, bank (rad, + = turning right: the system leans in), deploy 0..1,
 * time (flutter). Writes the canopy's top-centre / rotation / scale and the hanging body's feet matrix.
 */
export function canopyPose(
  feet: THREE.Vector3, heading: number, bank: number, deploy: number, t: number, lineLen: number,
  center: THREE.Vector3, q: THREE.Quaternion, scale: THREE.Vector3, body: THREE.Matrix4, pitch = 0.1,
): void {
  _e.set(pitch, heading, bank, 'YZX');
  q.setFromEuler(_e);
  const ls = deploy < 0.2 ? Math.max(0.08, deploy / 0.2) : 1;
  _v.set(0, lineLen * ls, 0).applyQuaternion(q);
  center.set(feet.x, feet.y + HARNESS, feet.z).add(_v);
  if (deploy < 0.2) scale.set(0.08, 0.12, 0.22);
  else {
    const e = Math.min(1, (deploy - 0.2) / 0.8);
    const fl = Math.sin(t * 23) * 0.04 * (1 - e);
    scale.set(0.15 + 0.85 * easeOutBack(e) + fl, 0.35 + 0.65 * e, 0.4 + 0.6 * e - fl);
  }
  // the body hangs from the harness, leaning with the canopy (less: the risers swing)
  _e.set(0, heading, bank * 0.85, 'YZX');
  _q.setFromEuler(_e);
  body.makeRotationFromQuaternion(_q);
  _v.set(0, -HARNESS, 0).applyQuaternion(_q);
  body.setPosition(feet.x + _v.x, feet.y + HARNESS + _v.y, feet.z + _v.z);
}
