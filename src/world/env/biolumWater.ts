import type * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { BIOLUM_UNIFORMS } from './biolum';

/**
 * F18-b (T7): the ocean's bioEmission on the terrain's lake polygons and O01 river strips. Same field texture, colour,
 * intensity, sparkle and rain twinkles as the ocean grid (src/world/env/biolum.ts GLSL_BIOLUM), minus the leviathan.
 * Own uniform names (uBioT / uBioO / uBioR) so it never collides with what the host shader already declares.
 * Host: `patchBiolumWater(shader, foamExpr, capsExpr)` inside its onBeforeCompile (fragment must have vTWorld, the
 * terrain's LOCAL world-position varying, which addHaze adds).
 */
const GLSL_BIOLUM_WATER = /* glsl */ `
uniform sampler2D uBioTex;
uniform vec4 uBioBounds;
uniform float uBiolum;
uniform vec3 uBioColor;
uniform float uBioT;
uniform vec3 uBioO;
uniform float uBioR;
float bioWHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float bioWNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(bioWHash(i), bioWHash(i + vec2(1.0, 0.0)), u.x), mix(bioWHash(i + vec2(0.0, 1.0)), bioWHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
vec3 bioWater(vec2 xz, float foam, float caps) {
  if (uBiolum <= 0.001) return vec3(0.0);
  vec2 uv = (xz - uBioBounds.xy) * uBioBounds.z;
  float ex = 0.0;
  if (uv.x > 0.0 && uv.y > 0.0 && uv.x < 1.0 && uv.y < 1.0) ex = texture2D(uBioTex, uv).r;
  vec2 a = xz + uBioO.xz;
  float sparkle = 0.6 + 0.4 * bioWNoise(a * 0.7 + uBioT * 0.8);
  float tw = 0.0;
  if (uBioR > 0.01) {
    vec2 cell = floor(a * 0.5);
    float h = bioWHash(cell + floor(uBioT * 7.0 + bioWHash(cell) * 7.0));
    tw = step(1.0 - uBioR * 0.05, h) * 1.5;
  }
  return uBioColor * ((0.55 * foam + 2.2 * ex * ex + 0.35 * caps + tw) * sparkle * uBiolum);
}
`;

export function patchBiolumWater(shader: THREE.WebGLProgramParametersWithUniforms, foamExpr: string, capsExpr: string): void {
  shader.uniforms.uBioTex = BIOLUM_UNIFORMS.uBioTex;
  shader.uniforms.uBioBounds = BIOLUM_UNIFORMS.uBioBounds;
  shader.uniforms.uBiolum = BIOLUM_UNIFORMS.uBiolum;
  shader.uniforms.uBioColor = BIOLUM_UNIFORMS.uBioColor;
  shader.uniforms.uBioT = GLOBAL_UNIFORMS.uTime;
  shader.uniforms.uBioO = GLOBAL_UNIFORMS.uOrigin;
  shader.uniforms.uBioR = GLOBAL_UNIFORMS.uRain;
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>\n${GLSL_BIOLUM_WATER}`)
    .replace('#include <aomap_fragment>', `totalEmissiveRadiance += bioWater(vTWorld.xz, ${foamExpr}, ${capsExpr});\n#include <aomap_fragment>`);
}
