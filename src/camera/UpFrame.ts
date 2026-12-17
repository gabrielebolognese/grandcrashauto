import * as THREE from 'three';

/**
 * T2-N14 · the camera's "up frame" (pocket planets). While `on`, the car pipeline of the rig (CarFrame → chase / hood /
 * orbit / death cinematic) works in a VIRTUAL space: the real world rotated about `c` (the planet centre, LOCAL) by
 * `qi`, so the car always looks upright on a north pole and every controller composes exactly as on Earth. The rig
 * turns its final pose back (`q`, virtual → real) before shake and writes the camera. `q` is parallel-transported
 * frame to frame (no twist at the south pole), so driving a great circle keeps the chase heading steady.
 * Camera code that queries the real world with a virtual point (occlusion rays, the ground clamp) must convert or skip.
 */
export const UP_FRAME = {
  /** The virtual space is live this frame (car pipeline only; planes / characters get a horizon roll instead). */
  on: false,
  /** Rotation centre (LOCAL; shifts with the origin). */
  c: new THREE.Vector3(),
  /** virtual → real */
  q: new THREE.Quaternion(),
  /** real → virtual */
  qi: new THREE.Quaternion(),
  /** Chase distance / height multiplier (orbit view: the whole planet in shot). */
  pull: 1,
};

/** Real (LOCAL) point → virtual, in place. */
export function upToVirtual(p: THREE.Vector3): THREE.Vector3 {
  return p.sub(UP_FRAME.c).applyQuaternion(UP_FRAME.qi).add(UP_FRAME.c);
}

/** Virtual point → real (LOCAL), in place. */
export function upToReal(p: THREE.Vector3): THREE.Vector3 {
  return p.sub(UP_FRAME.c).applyQuaternion(UP_FRAME.q).add(UP_FRAME.c);
}
