import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { WONDER_UNIFORMS } from '../wonders/material';

/**
 * B20 · ONE material for every mechanism (two BatchedMeshes: static frames, moving parts). Per vertex `aMat` =
 * (kind, param, glow): kinds 0 brass (param = verdigris patina) · 1 polished brass · 2 copper (patina) · 3 verdigris ·
 * 4 steel · 5 dark iron (rust speckle) · 6 clock face (glows warm at night × glow) · 7 glow (lamps, furnaces, signal
 * lenses: × the instance tint, much brighter at night) · 8 hazard stripes · 9 stone. The batching colour is DATA:
 * rgb = tint (signal green / red, a seized gear's soot), a = heat (overclock red-hot glow). Detail works in object
 * metres (position × instance scale). W04's far squash + the giant-scale haze like the B21 furniture.
 */

export const CLOCKWORK_UNIFORMS = {
  /** Seconds (wrapped): heat shimmer flicker. */
  uCTime: { value: 0 },
};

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

const VERT_PARS = /* glsl */ `
attribute vec3 aMat;
${FAR_SQUASH_PARS}
uniform vec4 uTHaze;
varying vec3 vCMat;
varying vec4 vCInst;
varying vec3 vCObj;
varying vec3 vCWorld;
varying float vCDist;
`;

const COLOR_VERT = /* glsl */ `
#if defined( USE_COLOR_ALPHA ) || defined( USE_COLOR )
  vColor = vec4(color.rgb, 1.0);
#endif
#ifdef USE_BATCHING_COLOR
  vCInst = getBatchingColor(getIndirectIndex(gl_DrawID));
#else
  vCInst = vec4(1.0, 1.0, 1.0, 0.0);
#endif
`;

const VERT_MAIN = /* glsl */ `
{
  vCMat = aMat;
  mat4 tm = modelMatrix;
  #ifdef USE_BATCHING
    tm = tm * batchingMatrix;
  #endif
  vec3 sc = vec3(length(tm[0].xyz), length(tm[1].xyz), length(tm[2].xyz));
  vCObj = position * sc;
  vec4 ww = tm * vec4(position, 1.0);
  vCWorld = ww.xyz;
  float d = length(mvPosition.xyz);
  vCDist = d;
  if (uTHaze.z > 0.5 && d > uTSquash.x) gl_Position = projectionMatrix * farSquash(mvPosition);
}
`;

const FRAG_PARS = /* glsl */ `
uniform vec3 uFogColor;
uniform float uFogFar;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform vec4 uWHaze;
uniform float uCTime;
varying vec3 vCMat;
varying vec4 vCInst;
varying vec3 vCObj;
varying vec3 vCWorld;
varying float vCDist;
float cHash(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
float cNoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = mix(mix(cHash(i), cHash(i + vec3(1.0, 0.0, 0.0)), f.x), mix(cHash(i + vec3(0.0, 1.0, 0.0)), cHash(i + vec3(1.0, 1.0, 0.0)), f.x), f.y);
  float b = mix(mix(cHash(i + vec3(0.0, 0.0, 1.0)), cHash(i + vec3(1.0, 0.0, 1.0)), f.x), mix(cHash(i + vec3(0.0, 1.0, 1.0)), cHash(i + vec3(1.0, 1.0, 1.0)), f.x), f.y);
  return mix(a, b, f.z);
}
${HAZE_AMOUNT_PARS}
float cHazeK() {
  float hz = hazeAmount(vCDist, cameraPosition.y, vCWorld.y, uFogFar);
  if (uHHaze.w < 0.5) hz = min(hz, mix(1.0, 0.85, smoothstep(300.0, 1000.0, vCWorld.y)));
  return hz;
}
float cRough = 0.5;
float cMetal = 0.0;
vec3 cGlow = vec3(0.0);
`;

const FRAG_COLOR = /* glsl */ `
{
  float kind = floor(vCMat.x + 0.5);
  float prm = vCMat.y;
  float gl = vCMat.z;
  vec3 tint = vCInst.rgb;
  const vec3 VERD = vec3(0.10, 0.40, 0.28);
  float pat = cNoise(vCObj * 0.06) * 0.65 + cNoise(vCObj * 0.23) * 0.35;
  if (kind == 0.0 || kind == 2.0) {
    // brass / copper: brushed, verdigris patina in the creases (param = amount)
    float pm = smoothstep(0.62 - prm * 0.3, 0.8, pat) * prm;
    diffuseColor.rgb *= 0.92 + 0.12 * cNoise(vCObj * vec3(0.9, 0.05, 0.9));
    diffuseColor.rgb = mix(diffuseColor.rgb, VERD, pm * 0.85);
    cRough = mix(kind == 0.0 ? 0.36 : 0.32, 0.78, pm);
    cMetal = mix(0.88, 0.2, pm);
  } else if (kind == 1.0) {
    cRough = 0.16;
    cMetal = 1.0;
  } else if (kind == 3.0) {
    diffuseColor.rgb = mix(diffuseColor.rgb, VERD, 0.35 + 0.5 * smoothstep(0.35, 0.75, pat) * max(prm, 0.4));
    cRough = 0.72;
    cMetal = 0.3;
  } else if (kind == 4.0) {
    diffuseColor.rgb *= 0.9 + 0.12 * cNoise(vCObj * 0.4);
    cRough = 0.3;
    cMetal = 0.82;
  } else if (kind == 5.0) {
    float rust = smoothstep(0.66, 0.9, pat);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.26, 0.11, 0.05), rust * 0.7);
    cRough = 0.62 + rust * 0.3;
    cMetal = 0.55 * (1.0 - rust);
  } else if (kind == 6.0) {
    cRough = 0.7;
    cGlow = diffuseColor.rgb * vec3(1.0, 0.86, 0.62) * gl * (0.04 + 1.5 * uNight);
  } else if (kind == 7.0) {
    diffuseColor.rgb *= tint;
    cGlow = diffuseColor.rgb * gl * (0.5 + 3.2 * uNight);
    cRough = 0.4;
  } else if (kind == 8.0) {
    float s = step(0.5, fract((vCObj.x + vCObj.y + vCObj.z) / 5.0));
    diffuseColor.rgb = mix(vec3(0.05, 0.05, 0.06), diffuseColor.rgb, s);
    cRough = 0.55;
    cMetal = 0.1;
  } else {
    diffuseColor.rgb *= 0.9 + 0.15 * pat;
    cRough = 0.85;
  }
  if (kind != 7.0) diffuseColor.rgb *= tint;
  // overclock heat: red-hot glow, a flicker
  float heat = vCInst.a;
  if (heat > 0.001) {
    float fl = 0.85 + 0.15 * sin(uCTime * 23.0 + vCObj.x * 0.2 + vCObj.y * 0.3);
    cGlow += vec3(1.0, 0.32, 0.06) * heat * heat * 2.4 * fl;
  }
}
`;

export function createClockworkMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.5, fog: false });
  mat.name = 'clockwork.mechanisms';
  try {
    ctx.env.patchMaterial?.(mat, 'building');
  } catch {
    /* optional (wetness) */
  }
  chain(mat, 'clockwork-mech-v1', (shader) => {
    const G = GLOBAL_UNIFORMS;
    shader.uniforms.uTSquash = HORIZON_UNIFORMS.uTSquash;
    shader.uniforms.uTHaze = HORIZON_UNIFORMS.uTHaze;
    shader.uniforms.uHHaze = HORIZON_UNIFORMS.uHHaze;
    shader.uniforms.uFogColor = G.uFogColor;
    shader.uniforms.uFogFar = G.uFogFar;
    shader.uniforms.uSunDir = G.uSunDir;
    shader.uniforms.uSunColor = G.uSunColor;
    shader.uniforms.uNight = G.uNight;
    shader.uniforms.uWHaze = WONDER_UNIFORMS.uWHaze;
    shader.uniforms.uCTime = CLOCKWORK_UNIFORMS.uCTime;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <color_vertex>', COLOR_VERT)
      .replace('#include <fog_vertex>', '#include <fog_vertex>\n' + VERT_MAIN);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + FRAG_COLOR)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = cRough;')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = cMetal;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
totalEmissiveRadiance += cGlow;`,
      )
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
{
  float hz = cHazeK();
  vec3 V = (vCWorld - cameraPosition) / max(vCDist, 1e-3);
  vec3 hazeCol = uFogColor * uWHaze.z + uSunColor * pow(max(dot(V, uSunDir), 0.0), 6.0) * (1.0 - uNight) * 0.18;
  vec3 base = max(gl_FragColor.rgb - cGlow, vec3(0.0));
  gl_FragColor.rgb = mix(base, hazeCol, hz) + cGlow * (1.0 - 0.5 * hz);
}`,
      );
  });
  return mat;
}
