import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { WONDER_UNIFORMS } from '../wonders/material';

/**
 * B16 · ONE material for every titan part (instanced far / mid bands and the near BatchedMesh): bark, leaves, the
 * canopy city and lamps live in vertex attributes:
 *  - `aMat.x` glow (lamps, the airstrip's edge, emissive × night), `aMat.y` kind: 0 bark (grooves from `aBark`, moss
 *    on top-facing bark), 1 leaves (clumpy speckle, sun-side lift), 2 city walls (window grid in building space,
 *    warm lit windows at night), 3 roofs / decks (plain);
 *  - W04's FAR_SQUASH (uTSquash: a titan 40 km away renders inside the camera's far plane, depth order with the far
 *    terrain kept) and W04's aerial perspective `hazeAmount` (the terrain's near haze + the horizon haze, tall points
 *    capped so giants always read), tinted like the wonders' haze (WONDER_UNIFORMS.uWHaze.z, a warm sun-side glow).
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

const VERT_PARS = /* glsl */ `
attribute vec2 aMat;
attribute vec2 aBark;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec2 vTMat;
varying vec2 vBark;
varying vec3 vTWorld;
varying vec3 vTWN;
varying vec3 vCity;
varying vec3 vLN;
varying float vTDist;
`;

const VERT_MAIN = /* glsl */ `
{
  vTMat = aMat;
  vBark = aBark;
  vLN = normal;
  mat4 tm = modelMatrix;
  #ifdef USE_BATCHING
    tm = tm * batchingMatrix;
  #endif
  #ifdef USE_INSTANCING
    tm = tm * instanceMatrix;
  #endif
  vec4 ww = tm * vec4(position, 1.0);
  vTWorld = ww.xyz;
  vTWN = normalize(mat3(tm) * normal);
  vCity = position * vec3(length(tm[0].xyz), length(tm[1].xyz), length(tm[2].xyz));
  float d = length(mvPosition.xyz);
  vTDist = d;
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
uniform vec3 uMoss;
varying vec2 vTMat;
varying vec2 vBark;
varying vec3 vTWorld;
varying vec3 vTWN;
varying vec3 vCity;
varying vec3 vLN;
varying float vTDist;
float tHash(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
float tNoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(tHash(i), tHash(i + vec3(1, 0, 0)), f.x), mix(tHash(i + vec3(0, 1, 0)), tHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(tHash(i + vec3(0, 0, 1)), tHash(i + vec3(1, 0, 1)), f.x), mix(tHash(i + vec3(0, 1, 1)), tHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
${HAZE_AMOUNT_PARS}
float tHazeK() {
  float hz = hazeAmount(vTDist, cameraPosition.y, vTWorld.y, uFogFar);
  // horizon off (the horizon command, no outer ring): still let the tall parts read through the haze
  if (uHHaze.w < 0.5) hz = min(hz, mix(1.0, 0.85, smoothstep(300.0, 1000.0, vTWorld.y)));
  return hz;
}
`;

/** Bark grooves + moss, leaf clumps, the city's window grid (diffuse); the lit windows go to emissive below. */
const FRAG_COLOR = /* glsl */ `
float tWin = 0.0;
{
  float kind = vTMat.y;
  if (kind < 0.5) {
    // bark: vertical grooves (aBark.x = grooves around, aBark.y = metres along / 40), faded below a pixel
    float px = max(fwidth(vBark.x), 1e-4);
    float detail = 1.0 - smoothstep(0.25, 0.7, px);
    float wob = 0.35 * sin(vBark.y * 1.7 + vBark.x * 0.37) + 0.2 * sin(vBark.y * 5.1);
    float g = 0.5 + 0.5 * sin((vBark.x + wob) * 6.2832);
    float groove = smoothstep(0.55, 0.95, g);
    diffuseColor.rgb *= mix(1.0, 1.0 - 0.42 * groove, detail);
    float n1 = tNoise(vTWorld * 0.011);
    diffuseColor.rgb *= 0.84 + 0.3 * n1;
    // moss on top-facing bark (limbs, root arches, the buttress flare)
    float moss = smoothstep(0.25, 0.75, vTWN.y) * (0.55 + 0.45 * tNoise(vTWorld * 0.03 + 3.1));
    diffuseColor.rgb = mix(diffuseColor.rgb, uMoss * (0.8 + 0.4 * n1), moss * 0.85);
  } else if (kind < 1.5) {
    // leaves: clumps of light and shade, a lift on the sun side
    float n1 = tNoise(vTWorld * 0.045);
    float n2 = tNoise(vTWorld * 0.16 + 7.0);
    diffuseColor.rgb *= 0.7 + 0.42 * n1 + 0.18 * n2;
    float sunSide = max(dot(vTWN, uSunDir), 0.0) * (1.0 - uNight);
    diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.18, 1.25, 0.85), sunSide * 0.5);
  } else if (kind < 2.5) {
    // city walls: a window grid on vertical faces (building space, metres)
    if (abs(vLN.y) < 0.5) {
      float wu = abs(vLN.x) > 0.5 ? vCity.z : vCity.x;
      float fu = fract(wu / 4.2);
      float fv = fract(vCity.y / 3.6);
      float px = max(fwidth(wu / 4.2), 1e-4);
      float detail = 1.0 - smoothstep(0.3, 0.6, px);
      float w = step(0.3, fu) * step(fu, 0.82) * step(0.32, fv) * step(fv, 0.82) * step(3.0, vCity.y);
      w *= detail;
      tWin = w * step(0.42, tHash(floor(vec3(wu / 4.2, vCity.y / 3.6, vTWorld.x * 0.01 + vTWorld.z * 0.013))));
      diffuseColor.rgb *= mix(1.0, 0.42, w);
    }
  }
}
`;

export const TITAN_UNIFORMS = {
  uMoss: { value: new THREE.Color(0x5f7a3e) },
};

export function createTitanMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0, fog: false });
  mat.name = 'titans.solid';
  try {
    ctx.env.patchMaterial?.(mat, 'building');
  } catch {
    /* optional (wetness / snow) */
  }
  chain(mat, 'titans-solid-v2', (shader) => {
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
    shader.uniforms.uMoss = TITAN_UNIFORMS.uMoss;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <fog_vertex>', '#include <fog_vertex>\n' + VERT_MAIN);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + FRAG_COLOR)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = vTMat.y > 1.5 && vTMat.y < 2.5 ? 0.62 : vTMat.y > 0.5 && vTMat.y < 1.5 ? 0.96 : roughnessFactor;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
vec3 tGlow = diffuseColor.rgb * vTMat.x * (0.6 + 2.4 * uNight) + vec3(1.0, 0.74, 0.42) * tWin * (0.05 + 1.6 * uNight);
totalEmissiveRadiance += tGlow;`,
      )
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
{
  float hz = tHazeK();
  vec3 V = (vTWorld - cameraPosition) / max(vTDist, 1e-3);
  vec3 hazeCol = uFogColor * uWHaze.z + uSunColor * pow(max(dot(V, uSunDir), 0.0), 6.0) * (1.0 - uNight) * 0.18;
  vec3 base = max(gl_FragColor.rgb - tGlow, vec3(0.0));
  gl_FragColor.rgb = mix(base, hazeCol, hz) + tGlow * (1.0 - 0.55 * hz);
}`,
      );
  });
  return mat;
}
