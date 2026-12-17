import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * T8-N03 · the big top's canvas material: red / cream stripes (24 pairs) with a gold scalloped valance at the eave,
 * a red crown, and the burn field (an NS × rings RGBA8 texture: R = burnt (≥ ~0.9 = a hole, discarded with a ragged
 * edge), G = burning now (embers + flame glow), B = char). uGlow = the fire inside: the whole canvas glows like a
 * lantern. One program for every tent (same cache key); each tent clones the material for its own uniforms.
 */
export interface CanvasUniforms {
  uBurn: { value: THREE.Texture | null };
  uGlow: { value: number };
  uEaveV: { value: number };
  uRed: { value: THREE.Color };
  uCream: { value: THREE.Color };
  uGold: { value: THREE.Color };
}

export function makeCanvasMaterial(eaveV: number): { mat: THREE.MeshStandardMaterial; u: CanvasUniforms } {
  const u: CanvasUniforms = {
    uBurn: { value: null },
    uGlow: { value: 0 },
    uEaveV: { value: eaveV },
    uRed: { value: new THREE.Color(0xd9433b) },
    uCream: { value: new THREE.Color(0xfff1dc) },
    uGold: { value: new THREE.Color(0xffc94a) },
  };
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.82, metalness: 0, side: THREE.DoubleSide });
  mat.name = 'circus.canvas';
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uBurn = u.uBurn;
    sh.uniforms.uGlow = u.uGlow;
    sh.uniforms.uEaveV = u.uEaveV;
    sh.uniforms.uRed = u.uRed;
    sh.uniforms.uCream = u.uCream;
    sh.uniforms.uGold = u.uGold;
    sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vCv;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvCv = uv;');
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec2 vCv;
uniform sampler2D uBurn;
uniform float uGlow;
uniform float uEaveV;
uniform float uTime;
uniform vec3 uRed;
uniform vec3 uCream;
uniform vec3 uGold;
float cvHash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
vec4 cvB = texture2D(uBurn, vCv);
float cvN = cvHash(floor(vCv * vec2(520.0, 90.0)));
if (cvB.r > 0.86 + 0.12 * cvN) discard;
float cvS = step(0.5, fract(vCv.x * 24.0));
vec3 cvBase = mix(uCream, uRed, cvS);
// gold scalloped valance hanging under the eave, a red crown at the top
float cvSc = abs(sin(vCv.x * 3.14159 * 48.0));
float cvVal = step(uEaveV - 0.03 - 0.025 * cvSc, vCv.y) * step(vCv.y, uEaveV + 0.006);
cvBase = mix(cvBase, uGold, cvVal);
cvBase = mix(cvBase, uRed, step(0.965, vCv.y));
// soot creeping ahead of the flames, charcoal where it burnt
float cvChar = clamp(cvB.b * 1.25, 0.0, 1.0);
cvBase = mix(cvBase, vec3(0.07, 0.055, 0.045), cvChar);
diffuseColor.rgb *= cvBase;`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
float cvFl = 0.7 + 0.3 * sin(uTime * 13.0 + vCv.x * 90.0 + vCv.y * 40.0);
float cvEdge = smoothstep(0.5, 0.86, cvB.r);
totalEmissiveRadiance += vec3(1.0, 0.42, 0.1) * (cvB.g * 2.6 * cvFl + cvEdge * (0.5 + 3.0 * cvB.g));
// the lantern: fire inside lights the whole canvas (cream stripes glow brighter)
totalEmissiveRadiance += cvBase * vec3(1.0, 0.55, 0.25) * uGlow * (0.6 + 0.4 * cvFl) * (1.0 - cvChar) * 1.5;`,
      );
  };
  mat.customProgramCacheKey = () => 'circus-canvas-v1';
  return { mat, u };
}
