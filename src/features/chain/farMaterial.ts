import type * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';

/**
 * S07-b · The chain sites' solid materials (the near InstancedMeshes in render.ts and the far BatchedMesh in far.ts)
 * see as far as the terrain does:
 *  - W04's FAR_SQUASH (uTSquash): a vertex beyond 0.6 × the camera far plane is pulled in along its view ray, so a
 *    cooling tower 12 km away renders inside the far plane with its depth order against the squashed terrain kept;
 *  - W04's aerial perspective `hazeAmount` instead of the scene's linear fog (fog: false): the same haze as the
 *    ground they stand on, so the hand-over from the near site to its far silhouette is seamless.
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
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec3 vCWorld;
varying float vCDist;
`;

const VERT_MAIN = /* glsl */ `
{
  mat4 cm = modelMatrix;
  #ifdef USE_BATCHING
    cm = cm * batchingMatrix;
  #endif
  #ifdef USE_INSTANCING
    cm = cm * instanceMatrix;
  #endif
  vCWorld = (cm * vec4(transformed, 1.0)).xyz;
  float cd = length(mvPosition.xyz);
  vCDist = cd;
  if (uTHaze.z > 0.5 && cd > uTSquash.x) {
    float cd2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(cd - uTSquash.x) / uTSquash.z));
    gl_Position = projectionMatrix * vec4(mvPosition.xyz * (cd2 / cd), 1.0);
  }
}
`;

const FRAG_PARS = /* glsl */ `
uniform vec3 uFogColor;
uniform float uFogFar;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
varying vec3 vCWorld;
varying float vCDist;
${HAZE_AMOUNT_PARS}
`;

const FRAG_HAZE = /* glsl */ `
{
  float chz = hazeAmount(vCDist, cameraPosition.y, vCWorld.y, uFogFar);
  vec3 cV = (vCWorld - cameraPosition) / max(vCDist, 1e-3);
  vec3 cHaze = uFogColor + uSunColor * pow(max(dot(cV, uSunDir), 0.0), 6.0) * (1.0 - uNight) * 0.2;
  gl_FragColor.rgb = mix(gl_FragColor.rgb, cHaze, chz);
}
`;

/** Patch a MeshStandardMaterial (vertex colours; fog must be off): far squash + W04 haze. `key` = its program key. */
export function patchChainMaterial(mat: THREE.MeshStandardMaterial, key: string): void {
  mat.fog = false;
  chain(mat, key, (shader) => {
    const G = GLOBAL_UNIFORMS;
    shader.uniforms.uTSquash = HORIZON_UNIFORMS.uTSquash;
    shader.uniforms.uTHaze = HORIZON_UNIFORMS.uTHaze;
    shader.uniforms.uHHaze = HORIZON_UNIFORMS.uHHaze;
    shader.uniforms.uFogColor = G.uFogColor;
    shader.uniforms.uFogFar = G.uFogFar;
    shader.uniforms.uSunDir = G.uSunDir;
    shader.uniforms.uSunColor = G.uSunColor;
    shader.uniforms.uNight = G.uNight;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <fog_vertex>', '#include <fog_vertex>\n' + VERT_MAIN);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('#include <opaque_fragment>', '#include <opaque_fragment>\n' + FRAG_HAZE);
  });
}
