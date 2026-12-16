import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { WONDER_UNIFORMS } from '../wonders/material';

/**
 * B17 · ONE material for every near bone (the skeleton BatchedMeshes, the tar-pit fossils): vertex-coloured bone with
 * world-space detail (porous pits, hairline cracks, ash settled on the top faces, a darker weathered foot near the
 * ground), the W04 FAR_SQUASH (a 1 km rib cage 4 km away never clips the far plane) and aerial haze, and at night a
 * cold mineral phosphor glow (pale green, veins) × uNight × `uBoneGlow` (0 on low quality).
 */

function chain(mat: THREE.Material, key: string, fn: (shader: THREE.WebGLProgramParametersWithUniforms) => void): void {
  const prev = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  mat.onBeforeCompile = (shader, renderer) => {
    prev.call(mat, shader, renderer);
    fn(shader);
  };
  mat.customProgramCacheKey = () => {
    let k = '';
    try {
      k = prevKey.call(mat);
    } catch {
      /* default */
    }
    return k + '|' + key;
  };
}

export const BONE_UNIFORMS = {
  uBoneGlow: { value: 0.4 },
  uBoneGlowColor: { value: new THREE.Color(0xd8f0c8) },
  uAsh: { value: new THREE.Color(0x8a8480) },
  /** ABSOLUTE origin offset mod 4096 (patterns stay put across origin shifts). */
  uBoneOrigin: { value: new THREE.Vector2() },
};

const VERT_PARS = /* glsl */ `
uniform vec3 uTSquash;
uniform vec4 uTHaze;
uniform vec2 uBoneOrigin;
varying vec3 vBWorld;
varying vec3 vBP;
varying vec3 vBN;
varying float vBDist;
`;

const VERT_MAIN = /* glsl */ `
{
  mat4 tm = modelMatrix;
  #ifdef USE_BATCHING
    tm = tm * batchingMatrix;
  #endif
  #ifdef USE_INSTANCING
    tm = tm * instanceMatrix;
  #endif
  vec4 ww = tm * vec4(position, 1.0);
  vBWorld = ww.xyz;
  vBP = ww.xyz + vec3(uBoneOrigin.x, 0.0, uBoneOrigin.y);
  vBN = normalize(mat3(tm) * normal);
  float d = length(mvPosition.xyz);
  vBDist = d;
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    gl_Position = projectionMatrix * vec4(mvPosition.xyz * (d2 / d), 1.0);
  }
}
`;

const FRAG_PARS = /* glsl */ `
uniform vec3 uFogColor;
uniform float uFogFar;
uniform float uFogDensity;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform vec4 uWHaze;
uniform float uBoneGlow;
uniform vec3 uBoneGlowColor;
uniform vec3 uAsh;
varying vec3 vBWorld;
varying vec3 vBP;
varying vec3 vBN;
varying float vBDist;
float bHash(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
float bNoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(bHash(i), bHash(i + vec3(1, 0, 0)), f.x), mix(bHash(i + vec3(0, 1, 0)), bHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(bHash(i + vec3(0, 0, 1)), bHash(i + vec3(1, 0, 1)), f.x), mix(bHash(i + vec3(0, 1, 1)), bHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
${HAZE_AMOUNT_PARS}
`;

const FRAG_COLOR = /* glsl */ `
float bVein = 0.0;
{
  // porous bone: large mottling, fine pits fading with distance, hairline cracks
  float n1 = bNoise(vBP * 0.018);
  float n2 = bNoise(vBP * 0.09 + 5.1);
  float fine = 1.0 - smoothstep(250.0, 900.0, vBDist);
  float pits = smoothstep(0.72, 0.9, bNoise(vBP * 0.6 + 2.3)) * fine;
  diffuseColor.rgb *= (0.82 + 0.3 * n1) * (0.94 + 0.1 * n2) * (1.0 - 0.32 * pits);
  float cr = abs(bNoise(vBP * 0.05 + 9.7) - 0.5);
  float crack = (1.0 - smoothstep(0.006, 0.03, cr)) * fine;
  diffuseColor.rgb *= 1.0 - 0.45 * crack;
  // ash settled on the top faces
  float top = smoothstep(0.35, 0.85, vBN.y) * (0.5 + 0.5 * bNoise(vBP * 0.04 + 1.7));
  diffuseColor.rgb = mix(diffuseColor.rgb, uAsh, top * 0.45);
  // mineral veins (the night glow follows them)
  float v = abs(bNoise(vBP * 0.012 + 3.3) - 0.5) + 0.35 * abs(bNoise(vBP * 0.05 - 1.1) - 0.5);
  bVein = 1.0 - smoothstep(0.03, 0.12, v);
}
`;

let shared: THREE.MeshStandardMaterial | null = null;

/** The shared bone material (one program for every near bone). Never dispose it while bones may still draw. */
export function boneMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  if (shared) return shared;
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.86, metalness: 0, fog: false });
  mat.name = 'bones.bone';
  try {
    ctx.env.patchMaterial?.(mat, 'building');
  } catch {
    /* optional (wetness) */
  }
  chain(mat, 'bones-bone-v1', (shader) => {
    const G = GLOBAL_UNIFORMS;
    shader.uniforms.uTSquash = HORIZON_UNIFORMS.uTSquash;
    shader.uniforms.uTHaze = HORIZON_UNIFORMS.uTHaze;
    shader.uniforms.uHHaze = HORIZON_UNIFORMS.uHHaze;
    shader.uniforms.uFogColor = G.uFogColor;
    shader.uniforms.uFogFar = G.uFogFar;
    shader.uniforms.uFogDensity = G.uFogDensity;
    shader.uniforms.uSunDir = G.uSunDir;
    shader.uniforms.uSunColor = G.uSunColor;
    shader.uniforms.uNight = G.uNight;
    shader.uniforms.uWHaze = WONDER_UNIFORMS.uWHaze;
    shader.uniforms.uBoneGlow = BONE_UNIFORMS.uBoneGlow;
    shader.uniforms.uBoneGlowColor = BONE_UNIFORMS.uBoneGlowColor;
    shader.uniforms.uAsh = BONE_UNIFORMS.uAsh;
    shader.uniforms.uBoneOrigin = BONE_UNIFORMS.uBoneOrigin;
    shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\n' + VERT_PARS).replace('#include <fog_vertex>', '#include <fog_vertex>\n' + VERT_MAIN);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + FRAG_COLOR)
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
vec3 bGlow = uBoneGlowColor * uNight * uBoneGlow * (0.18 + 0.82 * bVein) * (0.7 + 0.3 * sin(vBP.x * 0.004 + vBP.z * 0.003));
totalEmissiveRadiance += bGlow;`,
      )
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
{
  float hz = hazeAmount(vBDist, cameraPosition.y, vBWorld.y, uFogFar);
  if (uHHaze.w < 0.5) hz = min(hz, mix(1.0, 0.85, smoothstep(300.0, 1000.0, vBWorld.y)));
  vec3 V = (vBWorld - cameraPosition) / max(vBDist, 1e-3);
  vec3 hazeCol = uFogColor * uWHaze.z + uSunColor * pow(max(dot(V, uSunDir), 0.0), 6.0) * (1.0 - uNight) * 0.18;
  vec3 base = max(gl_FragColor.rgb - bGlow, vec3(0.0));
  gl_FragColor.rgb = mix(base, hazeCol, hz) + bGlow * (1.0 - 0.6 * hz);
}`,
      );
  });
  shared = mat;
  return mat;
}
