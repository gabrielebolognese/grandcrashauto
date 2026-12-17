import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/** Drape height grid resolution (cells per side). */
export const DRAPE_N = 12;

/**
 * T8-N02 · glossy vinyl for the parade balloons (MeshStandard + onBeforeCompile, one program for all: same cache key,
 * each balloon clones the material for its own uniforms). Vertex: each vertex is pulled toward its lobe centre by
 * (1 − P) × 0.8 (uneven per lobe) with wrinkles growing as it empties; Puff's spines grow with uSpine; the drape mode
 * drops every vertex (world space) onto a 12 × 12 height grid sampled once under the skin (rooftops, cars, billboards).
 * Fragment: seam gores from the uv, a glow on flagged lobes (stronger at night), a dithered dissolve (uFade).
 */
export interface VinylUniforms {
  uP: { value: number };
  uSpine: { value: number };
  uDrape: { value: number };
  uDrapeT: { value: number };
  uDrapeC: { value: THREE.Vector3 };
  uGridMin: { value: THREE.Vector2 };
  uGridStep: { value: number };
  uGrid: { value: Float32Array };
  uFade: { value: number };
  uGlow: { value: number };
  uWob: { value: number };
}

export function makeVinyl(): { mat: THREE.MeshStandardMaterial; u: VinylUniforms } {
  const u: VinylUniforms = {
    uP: { value: 1 },
    uSpine: { value: 0 },
    uDrape: { value: 0 },
    uDrapeT: { value: 0 },
    uDrapeC: { value: new THREE.Vector3() },
    uGridMin: { value: new THREE.Vector2() },
    uGridStep: { value: 1 },
    uGrid: { value: new Float32Array(DRAPE_N * DRAPE_N) },
    uFade: { value: 1 },
    uGlow: { value: 0.2 },
    uWob: { value: 0 },
  };
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.32, metalness: 0.05, side: THREE.DoubleSide });
  mat.name = 'parade.vinyl';
  attach(mat, u);
  return { mat, u };
}

/** A clone with its own uniforms (same program). */
export function cloneVinyl(base: THREE.MeshStandardMaterial): { mat: THREE.MeshStandardMaterial; u: VinylUniforms } {
  const { u } = makeVinyl();
  const mat = base.clone();
  attach(mat, u);
  return { mat, u };
}

function attach(mat: THREE.MeshStandardMaterial, u: VinylUniforms): void {
  mat.customProgramCacheKey = () => 'parade-vinyl-v1';
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u);
    sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    sh.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    sh.vertexShader = sh.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec4 aLobe;
uniform float uP;
uniform float uSpine;
uniform float uDrape;
uniform float uDrapeT;
uniform vec3 uDrapeC;
uniform vec2 uGridMin;
uniform float uGridStep;
uniform vec4 uGrid[${(DRAPE_N * DRAPE_N) / 4}];
uniform float uTime;
uniform float uWob;
varying vec2 vPvUv;
varying float vPvFlag;
float pvCell(int i, int j) { int k = clamp(j, 0, ${DRAPE_N - 1}) * ${DRAPE_N} + clamp(i, 0, ${DRAPE_N - 1}); return uGrid[k >> 2][k & 3]; }
float pvGround(vec2 p) {
  vec2 g = (p - uGridMin) / uGridStep;
  vec2 f = fract(g);
  ivec2 c = ivec2(floor(g));
  float a = mix(pvCell(c.x, c.y), pvCell(c.x + 1, c.y), f.x);
  float b = mix(pvCell(c.x, c.y + 1), pvCell(c.x + 1, c.y + 1), f.x);
  return mix(a, b, f.y);
}`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
vPvUv = uv;
vPvFlag = aLobe.w;
{
  vec3 pvC = aLobe.xyz;
  float pvD = 1.0 - uP;
  float pvUn = 0.7 + 0.6 * fract(sin(dot(pvC, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
  float pvK = clamp(pvD * 0.8 * pvUn, 0.0, 0.9);
  if (aLobe.w == 1.0) pvK = 1.0 - (0.12 + 0.88 * uSpine);
  transformed = pvC + (transformed - pvC) * (1.0 - pvK);
  float pvR = length(position - pvC);
  float pvW = sin(position.x * 1.7 + position.y * 0.9 + uTime * 0.7) * sin(position.z * 1.3 - position.y * 1.1);
  transformed += objectNormal * pvW * pvD * pvD * 0.35 * min(pvR, 6.0);
  // streamers sway (Glim) and every skin breathes a little in the wind
  float pvS = mod(aLobe.w, 8.0) >= 4.0 ? 1.0 : 0.0;
  float pvH = max(0.0, pvC.y + 12.0 - position.y);
  transformed.x += pvS * sin(uTime * 1.3 + position.y * 0.25 + pvC.z) * pvH * 0.08 * (1.0 + uWob);
  transformed.z += pvS * cos(uTime * 1.1 + position.y * 0.21 + pvC.x) * pvH * 0.06 * (1.0 + uWob);
}
if (uDrape > 0.0) {
  vec4 pvWp = modelMatrix * vec4(transformed, 1.0);
  pvWp.xz = uDrapeC.xz + (pvWp.xz - uDrapeC.xz) * (1.0 + 0.35 * uDrape);
  float pvG = pvGround(pvWp.xz) + 0.12 + max(0.0, pvWp.y - uDrapeC.y) * 0.04;
  float pvFall = pvWp.y - 4.9 * uDrapeT * uDrapeT;
  pvWp.y = max(pvG, pvFall);
  transformed = (inverse(modelMatrix) * pvWp).xyz;
}`,
      );
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uFade;
uniform float uGlow;
uniform float uNight;
varying vec2 vPvUv;
varying float vPvFlag;`,
      )
      .replace(
        '#include <clipping_planes_fragment>',
        `#include <clipping_planes_fragment>
if (uFade < 0.999) {
  float pvN = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  if (pvN > uFade) discard;
}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
{
  float pvG = fract(vPvUv.x * 8.0);
  float pvSeam = min(pvG, 1.0 - pvG);
  diffuseColor.rgb *= mix(0.78, 1.0, smoothstep(0.0, 0.035, pvSeam));
}`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
{
  float pvF = mod(vPvFlag, 4.0) >= 2.0 ? 1.0 : 0.0;
  totalEmissiveRadiance += diffuseColor.rgb * (uGlow * uNight * 0.6 + pvF * (0.35 + 1.4 * uNight) * min(1.0, uGlow * 3.0));
}`,
      );
  };
}
