import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { TERRAIN_UNIFORMS } from '../../terrain/material';
import { WONDERS } from './config';

/**
 * S01 · ONE material for every wonder (1 draw call per wonder: stone, metal and glow live in vertex attributes):
 *  - `aMat.x` glow (emissive from the vertex colour, brighter at night, hazed less), `aMat.y` metal (roughness /
 *    metalness), BatchedMesh instance colours tint sections (scorch, the Sentinel's eyes);
 *  - procedural masonry + weathering in SECTION space (`position` before the batching matrix), so a falling
 *    voussoir keeps its blocks; detail fades with screen size;
 *  - the terrain's radial depth squash (same uTSquash: depth order with the far terrain/mountain ring is kept),
 *    so a 40 km pyramid renders inside the camera's far plane;
 *  - a giant-scale aerial haze (thinner than the terrain's: silhouettes read from 25+ km in clear air; weather fog
 *    and cloud whiteout still swallow them). TODO(W04): use W04's horizon haze when it lands.
 */

export const WONDER_UNIFORMS = {
  /** x = clear-air haze distance (m), y = max haze in clear air, z = haze colour × , w = glow boost */
  uWHaze: { value: new THREE.Vector4(17000, 0.8, 0.93, 1) },
  /** Ribbon pixel floor: half-width (m) per metre of distance (≈ px size × min px / 2), written per frame. */
  uPxK: { value: 0.0006 },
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
attribute vec2 aMat;
uniform float uPxK;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec2 vMat;
varying vec3 vWLocal;
varying vec3 vWWorld;
varying float vWDist;
`;

/** Ribbons (aMat.y ≥ 1.5: the tether) never get thinner than ~1.5 px below 16 km of altitude (then fade out of sight). */
const VERT_RIBBON = /* glsl */ `
if (aMat.y > 1.5) {
  vec4 cw = vec4(0.0, transformed.y, transformed.z, 1.0);
  #ifdef USE_BATCHING
    cw = batchingMatrix * cw;
  #endif
  cw = modelMatrix * cw;
  float dist = distance(cw.xyz, cameraPosition);
  float wMin = uPxK * dist * (1.0 - smoothstep(16000.0, 22000.0, cw.y));
  transformed.x = sign(transformed.x) * max(abs(transformed.x), wMin * abs(transformed.x) / 3.0);
}
`;

const VERT_MAIN = /* glsl */ `
{
  vMat = vec2(aMat.x, aMat.y - 2.0 * step(1.5, aMat.y));
  vWLocal = position;
  vec4 ww = vec4(transformed, 1.0);
  #ifdef USE_BATCHING
    ww = batchingMatrix * ww;
  #endif
  #ifdef USE_INSTANCING
    ww = instanceMatrix * ww;
  #endif
  ww = modelMatrix * ww;
  vWWorld = ww.xyz;
  float d = length(mvPosition.xyz);
  vWDist = d;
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
varying vec2 vMat;
varying vec3 vWLocal;
varying vec3 vWWorld;
varying float vWDist;
float wHash(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
float wNoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(wHash(i), wHash(i + vec3(1, 0, 0)), f.x), mix(wHash(i + vec3(0, 1, 0)), wHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(wHash(i + vec3(0, 0, 1)), wHash(i + vec3(1, 0, 1)), f.x), mix(wHash(i + vec3(0, 1, 1)), wHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float wHazeK() {
  float fogK = clamp(uFogDensity, 0.0, 1.0);
  float hd = mix(uWHaze.x, max(uFogFar * 0.6, 40.0), fogK);
  float hz = 1.0 - exp(-pow(vWDist / hd, 1.25));
  hz *= exp(-max(0.0, 0.5 * (cameraPosition.y + vWWorld.y)) / 5200.0);
  return clamp(min(hz, mix(uWHaze.y, 1.0, fogK)), 0.0, 1.0);
}
`;

/** Masonry + weathering on the diffuse colour (section space). */
const FRAG_COLOR = /* glsl */ `
{
  vec3 L = vWLocal;
  float px = max(length(fwidth(L)), 1e-3); // metres per pixel
  float detail = 1.0 - smoothstep(0.9, 3.5, px);
  float stone = 1.0 - vMat.y;
  if (detail > 0.001 && stone > 0.5) {
    // blocks 24 × 11 × 24 m, every course staggered
    vec3 g = L / vec3(24.0, 11.0, 24.0);
    float row = floor(g.y);
    g.xz += vec2(0.5 * mod(row, 2.0), 0.37 * mod(row, 3.0));
    vec3 f = abs(fract(g) - 0.5) * vec3(24.0, 11.0, 24.0);
    float edge = min(min(12.0 - f.x, 5.5 - f.y), 12.0 - f.z); // m to the nearest joint
    float joint = 1.0 - smoothstep(0.25, 0.25 + 1.2 * px, edge);
    float blockTone = 0.9 + 0.2 * wHash(floor(g) + 7.0);
    diffuseColor.rgb *= mix(1.0, blockTone * (1.0 - 0.38 * joint), detail);
  }
  // weathering: broad tone patches and long rain streaks (visible from afar too)
  float n1 = wNoise(L * 0.004);
  float streak = wNoise(vec3(L.x * 0.05, L.y * 0.0025, L.z * 0.05));
  diffuseColor.rgb *= mix(1.0, (0.86 + 0.24 * n1) * (0.9 + 0.14 * streak), stone);
}
`;

export function createWonderMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0, fog: false });
  mat.name = 'wonders.solid';
  try {
    ctx.env.patchMaterial?.(mat, 'building');
  } catch {
    /* optional (wetness / snow) */
  }
  chain(mat, 'wonders-solid-v2', (shader) => {
    const G = GLOBAL_UNIFORMS;
    shader.uniforms.uTSquash = TERRAIN_UNIFORMS.uTSquash;
    shader.uniforms.uTHaze = TERRAIN_UNIFORMS.uTHaze;
    shader.uniforms.uFogColor = G.uFogColor;
    shader.uniforms.uFogFar = G.uFogFar;
    shader.uniforms.uFogDensity = G.uFogDensity;
    shader.uniforms.uSunDir = G.uSunDir;
    shader.uniforms.uSunColor = G.uSunColor;
    shader.uniforms.uNight = G.uNight;
    shader.uniforms.uWHaze = WONDER_UNIFORMS.uWHaze;
    shader.uniforms.uPxK = WONDER_UNIFORMS.uPxK;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + VERT_RIBBON)
      .replace('#include <fog_vertex>', '#include <fog_vertex>\n' + VERT_MAIN);
    const fs0 = shader.fragmentShader;
    shader.fragmentShader = fs0
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + FRAG_COLOR)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.3, vMat.y);')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = mix(metalnessFactor, 0.85, vMat.y);')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
vec3 wGlow = diffuseColor.rgb * vMat.x * (0.7 + 2.6 * uNight) * uWHaze.w;
totalEmissiveRadiance += wGlow;`,
      )
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
{
  float hz = wHazeK();
  vec3 V = (vWWorld - cameraPosition) / max(vWDist, 1e-3);
  vec3 hazeCol = uFogColor * uWHaze.z + uSunColor * pow(max(dot(V, uSunDir), 0.0), 6.0) * (1.0 - uNight) * 0.18;
  vec3 base = max(gl_FragColor.rgb - wGlow, vec3(0.0));
  gl_FragColor.rgb = mix(base, hazeCol, hz) + wGlow * (1.0 - 0.6 * hz);
}`,
      );
  });
  applyHaze();
  return mat;
}

/** Live config → uniforms (call when the config may have changed; cheap). */
export function applyHaze(): void {
  const H = WONDERS.haze;
  WONDER_UNIFORMS.uWHaze.value.set(H.distance, H.max, H.colorMul, H.glow);
}
