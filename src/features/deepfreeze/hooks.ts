import { Vector4 } from 'three';

/**
 * T4-N09 · Deep Freeze: tiny leaf hooks read by T3's ocean (three only: safe from src/world).
 *  - `FREEZE_SEA` (x, z LOCAL centre, radius m, amount 0..1): the ocean grid (seas AND the active lake) turns into a
 *    still white-blue ice sheet inside the disc (B08's sea-ice shading, no leads), a grey slush band at the edge, the
 *    waves flattened and the surface lifted to the ice top. Written every frame by the deepfreeze feature.
 */
export const FREEZE_SEA = new Vector4(0, 0, 0, 0);
/** Ice top above the still water level (m): the drawn sheet and the colliders agree. */
export const FREEZE_TOP = 0.35;

export const FREEZE_UNIFORMS = { uFreeze: { value: FREEZE_SEA } };

/** GLSL: 0..1 frozen amount at a LOCAL xz (1 inside, a 70 m feather at the front). */
export const FREEZE_GLSL = /* glsl */ `
uniform vec4 uFreeze;
float freezeK(vec2 xz) {
  if (uFreeze.w <= 0.0) return 0.0;
  float d = length(xz - uFreeze.xy);
  return uFreeze.w * (1.0 - smoothstep(uFreeze.z - 70.0, uFreeze.z, d));
}
`;
