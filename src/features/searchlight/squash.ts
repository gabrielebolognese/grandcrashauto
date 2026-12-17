import * as THREE from 'three';
import { TERRAIN_UNIFORMS } from '../../terrain/material';

/**
 * T7-N09 · the radial far squash (same shape as the terrain's / P04's SkyImpostors): everything of the raid lives at
 * 600–3 600 m up, well beyond the car / foot camera's far plane on low / medium quality. Beyond the squash start a
 * point is pulled toward the camera (same direction, same angular size), so beams, puffs, balloons and bombers stay
 * on screen. SQ.value = (start, limit, falloff) for the shaders; `apply` does it on the CPU for instanced meshes.
 */
export const SQ = { value: new THREE.Vector3(1e6, 1e6 + 1, 1000) };

export const SQUASH_GLSL = /* glsl */ `
uniform vec3 uSq;
vec4 sqMv(vec4 mv) {
  float d = length(mv.xyz);
  if (d > uSq.x) {
    float d2 = uSq.x + (uSq.y - uSq.x) * (1.0 - exp(-(d - uSq.x) / uSq.z));
    mv.xyz *= d2 / d;
  }
  return mv;
}
`;

/** Once per frame (before anything uses SQ): the terrain's squash, else one from the camera's far plane. */
export function updateSquash(cam: THREE.PerspectiveCamera): void {
  const S = TERRAIN_UNIFORMS.uTSquash.value, H = TERRAIN_UNIFORMS.uTHaze.value;
  if (H.z > 0.5 && S.x < 1e5 && S.y > S.x) SQ.value.set(S.x, S.y, Math.max(1, S.z));
  else {
    const far = cam.far || 1500;
    const s = far * 0.6;
    SQ.value.set(s, far * 0.86, Math.max(200, (30000 - s) / 3.2));
  }
}

/** CPU squash of a LOCAL point around the camera into `out`; returns the scale factor (≤ 1) for its size. */
export function squashPoint(cam: THREE.Vector3, x: number, y: number, z: number, out: THREE.Vector3): number {
  const dx = x - cam.x, dy = y - cam.y, dz = z - cam.z;
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const S = SQ.value;
  let k = 1;
  if (d > S.x) k = (S.x + (S.y - S.x) * (1 - Math.exp(-(d - S.x) / S.z))) / d;
  out.set(cam.x + dx * k, cam.y + dy * k, cam.z + dz * k);
  return k;
}
