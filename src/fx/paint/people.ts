import * as THREE from 'three';

/**
 * T8-N05 · fresh paint on people, GPU only: the last 8 big splats (LOCAL centre + radius, colour + birth on the paint
 * clock). The NPC material (src/npc/material.ts) tints every person standing inside one of them (pedestrians, static
 * crowds, pool characters, ragdolls: one program family), with per-vertex blotches; it fades out over `uPaintPeople.w`
 * seconds. No CPU writes per person. The paint layer shifts the centres on originShift.
 */
export const PEOPLE_PAINT = {
  uPaintS: { value: Array.from({ length: 8 }, () => new THREE.Vector4(0, -1e6, 0, 0)) },
  uPaintC: { value: Array.from({ length: 8 }, () => new THREE.Vector4(1, 1, 1, -1e6)) },
  /** x = paint clock, w = fade seconds. */
  uPaintPeople: { value: new THREE.Vector4(0, 0, 0, 45) },
};

export const PEOPLE_PAINT_GLSL = /* glsl */ `
uniform vec4 uPaintS[8];
uniform vec4 uPaintC[8];
uniform vec4 uPaintPeople;
vec3 npcPaintTint(vec3 c, vec3 bindP) {
#ifdef USE_INSTANCING
  vec3 wp = (modelMatrix * instanceMatrix * vec4(0.0, 1.0, 0.0, 1.0)).xyz;
#else
  vec3 wp = (modelMatrix * vec4(0.0, 1.0, 0.0, 1.0)).xyz;
#endif
  float best = 0.0;
  vec3 pc = c;
  for (int i = 0; i < 8; i++) {
    vec4 S = uPaintS[i];
    if (S.w <= 0.0) continue;
    vec3 dd = wp - S.xyz;
    float d2 = dot(dd, dd);
    if (d2 > S.w * S.w) continue;
    float age = uPaintPeople.x - uPaintC[i].w;
    float k = (1.0 - smoothstep(0.65, 1.0, sqrt(d2) / S.w)) * (1.0 - smoothstep(uPaintPeople.w * 0.6, uPaintPeople.w, age)) * step(0.0, age);
    if (k > best) { best = k; pc = uPaintC[i].rgb; }
  }
  if (best <= 0.0) return c;
  // blotches: a hash of the bind-space position, so the shirt gets splashes, not a uniform dye
  float h = fract(sin(dot(floor(bindP * 7.0 + uPaintPeople.x * 0.0), vec3(12.9898, 78.233, 37.719))) * 43758.5453);
  float blot = smoothstep(0.25, 0.65, h) * 0.85 + 0.15;
  return mix(c, pc, best * blot * 0.9);
}
`;
