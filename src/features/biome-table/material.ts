import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { WONDER_UNIFORMS } from '../wonders/material';

/**
 * B21 · ONE material for every piece of giant furniture (the whole room in one BatchedMesh draw). Per vertex `aMat` =
 * (kind, param, tinted): kinds 0 wood (grain along axis `param` 0 x / 1 y / 2 z) · 1 porcelain · 2 paper (page lines) ·
 * 3 cloth (param 1 = placemat stripes) · 4 plastic · 5 metal · 6 glow (lamp shade / bulb: emissive × param, brighter at
 * night) · 7 coffee · 8 domino (ivory, a divider, pips from the instance data) · 9 card (white face + suit, blue lattice
 * back) · 10 matte paint. `tinted` vertices take the instance colour (book covers, toy paint, card suits). The batching
 * colour is DATA (rgb = tint / domino pips / 8, a = hit flash), not a multiplier (three's vColor × batching colour is
 * undone). Detail works in the piece's own metres (position × instance scale): a falling chair keeps its grain.
 * W04's FAR_SQUASH (a table 30 km away renders inside the far plane) + the giant-scale haze like the titans.
 */

export const FKIND = { wood: 0, porcelain: 1, paper: 2, cloth: 3, plastic: 4, metal: 5, glow: 6, coffee: 7, domino: 8, card: 9, paint: 10 } as const;

export const TABLE_UNIFORMS = {
  /** Lamp shade glow multiplier (the lamp breaks → its instance glow goes via the flash channel). */
  uLampGlow: { value: 1 },
  /** Seconds (wrapped) for the coffee shimmer. */
  uTTime: { value: 0 },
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
uniform vec4 uTHaze;
${FAR_SQUASH_PARS}
varying vec3 vFMat;
varying vec4 vFInst;
varying vec3 vFObj;
varying vec3 vFON;
varying vec3 vFWorld;
varying float vFDist;
`;

/** Replaces <color_vertex>: vertex colour only (alpha 1), the batching colour goes to vFInst as data. */
const COLOR_VERT = /* glsl */ `
#if defined( USE_COLOR_ALPHA ) || defined( USE_COLOR )
  vColor = vec4(color.rgb, 1.0);
#endif
#ifdef USE_BATCHING_COLOR
  vFInst = getBatchingColor(getIndirectIndex(gl_DrawID));
#else
  vFInst = vec4(1.0, 1.0, 1.0, 0.0);
#endif
`;

const VERT_MAIN = /* glsl */ `
{
  vFMat = aMat;
  mat4 tm = modelMatrix;
  #ifdef USE_BATCHING
    tm = tm * batchingMatrix;
  #endif
  #ifdef USE_INSTANCING
    tm = tm * instanceMatrix;
  #endif
  vec3 sc = vec3(length(tm[0].xyz), length(tm[1].xyz), length(tm[2].xyz));
  vFObj = position * sc;
  vFON = normal;
  vec4 ww = tm * vec4(position, 1.0);
  vFWorld = ww.xyz;
  float d = length(mvPosition.xyz);
  vFDist = d;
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
uniform float uLampGlow;
uniform float uTTime;
varying vec3 vFMat;
varying vec4 vFInst;
varying vec3 vFObj;
varying vec3 vFON;
varying vec3 vFWorld;
varying float vFDist;
float fHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float fNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(fHash(i), fHash(i + vec2(1.0, 0.0)), f.x), mix(fHash(i + vec2(0.0, 1.0)), fHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
${HAZE_AMOUNT_PARS}
float fHazeK() {
  float hz = hazeAmount(vFDist, cameraPosition.y, vFWorld.y, uFogFar);
  if (uHHaze.w < 0.5) hz = min(hz, mix(1.0, 0.85, smoothstep(300.0, 1000.0, vFWorld.y)));
  return hz;
}
/** Die layout: is grid point g (−1..1) lit for count n? */
float fPip(vec2 g, float n) {
  float c = (g.x == 0.0 && g.y == 0.0) ? 1.0 : 0.0;
  float d1 = ((g.x == -1.0 && g.y == 1.0) || (g.x == 1.0 && g.y == -1.0)) ? 1.0 : 0.0;
  float d2 = ((g.x == 1.0 && g.y == 1.0) || (g.x == -1.0 && g.y == -1.0)) ? 1.0 : 0.0;
  float m = (g.y == 0.0 && g.x != 0.0) ? 1.0 : 0.0;
  if (n < 0.5) return 0.0;
  if (n < 1.5) return c;
  if (n < 2.5) return d1;
  if (n < 3.5) return max(d1, c);
  if (n < 4.5) return max(d1, d2);
  if (n < 5.5) return max(max(d1, d2), c);
  return max(max(d1, d2), m);
}
float fRough = 0.6;
float fMetal = 0.0;
vec3 fGlow = vec3(0.0);
`;

const FRAG_COLOR = /* glsl */ `
{
  float kind = floor(vFMat.x + 0.5);
  float prm = vFMat.y;
  if (vFMat.z > 0.5 && kind != 8.0 && kind != 9.0) diffuseColor.rgb *= vFInst.rgb;
  vec3 an = abs(vFON);
  if (kind == 0.0) {
    // wood: grain streaks along the axis, growth rings across, fine pores (faded below a pixel)
    float along = prm < 0.5 ? vFObj.x : (prm < 1.5 ? vFObj.y : vFObj.z);
    float acr = prm < 0.5 ? vFObj.z + vFObj.y : (prm < 1.5 ? vFObj.x + vFObj.z : vFObj.x + vFObj.y);
    float px = max(fwidth(acr), 1e-3);
    float wob = fNoise(vec2(along * 0.004, acr * 0.01)) * 9.0;
    float ring = fract((acr + wob) / 7.0);
    float grain = smoothstep(0.0, 0.25, ring) * (1.0 - smoothstep(0.65, 1.0, ring));
    float det = 1.0 - smoothstep(1.5, 5.0, px);
    diffuseColor.rgb *= mix(1.0, 0.86 + 0.18 * grain, det);
    diffuseColor.rgb *= 0.9 + 0.16 * fNoise(vec2(along * 0.01, acr * 0.12));
    fRough = 0.32;
  } else if (kind == 1.0) {
    fRough = 0.12;
  } else if (kind == 2.0) {
    // the page block: fine lines (pages ~1.4 m at this scale)
    float px = max(fwidth(vFObj.y), 1e-3);
    float l = step(0.55, fract(vFObj.y / 1.4));
    diffuseColor.rgb *= mix(1.0, 0.9 + 0.1 * l, 1.0 - smoothstep(0.5, 1.4, px));
    diffuseColor.rgb *= 0.94 + 0.08 * fNoise(vFObj.xz * 0.05);
    fRough = 0.9;
  } else if (kind == 3.0) {
    float w = fNoise(vFObj.xz * 0.6 + vFObj.y * 0.3);
    diffuseColor.rgb *= 0.9 + 0.14 * w;
    if (prm > 0.5 && an.y > 0.5) {
      // placemat: woven stripes along its length, a fringe band at the ends
      float x = abs(vFObj.x);
      float band = step(0.5, fract(x / 38.0));
      vec3 cA = vec3(0.62, 0.13, 0.1);
      vec3 cB = vec3(0.86, 0.78, 0.6);
      diffuseColor.rgb = mix(cA, cB, band) * (0.9 + 0.14 * w);
      if (x > 128.0) diffuseColor.rgb = cB * 0.95;
    }
    fRough = 0.95;
  } else if (kind == 4.0) {
    fRough = 0.24;
  } else if (kind == 5.0) {
    fRough = 0.22;
    fMetal = 0.85;
  } else if (kind == 6.0) {
    fGlow = diffuseColor.rgb * prm * (0.12 + 2.6 * uNight) * uLampGlow * min(1.0, vFInst.r + vFInst.g + vFInst.b);
    fRough = 0.8;
  } else if (kind == 7.0) {
    // coffee: near-black with a slow shimmer, a crema ring at the cup wall
    float r = length(vFObj.xz);
    float sh = 0.5 + 0.5 * sin(r * 0.35 - uTTime * 1.3) * fNoise(vFObj.xz * 0.05 + uTTime * 0.05);
    diffuseColor.rgb *= 0.85 + 0.25 * sh;
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.45, 0.26, 0.12), smoothstep(0.82, 0.98, r / 52.0) * 0.7);
    fRough = 0.04;
  } else if (kind == 8.0) {
    // domino: ivory, a divider across the middle, pips (instance rg × 8) on both big faces
    fRough = 0.18;
    if (an.z > 0.5) {
      float u = vFObj.x;
      float v = vFObj.y;
      float px = max(fwidth(v), 1e-3);
      float div = 1.0 - smoothstep(1.2, 1.2 + px, abs(v - 60.0));
      float n = v > 60.0 ? floor(vFInst.r * 8.0 + 0.5) : floor(vFInst.g * 8.0 + 0.5);
      vec2 q = vec2(u / 17.0, (v - (v > 60.0 ? 90.0 : 30.0)) / 17.0);
      vec2 g = clamp(floor(q + 0.5), vec2(-1.0), vec2(1.0));
      float dd = length(q - g) * 17.0;
      float pip = (1.0 - smoothstep(5.0, 5.0 + px, dd)) * fPip(g, n);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.012, 0.012, 0.015), max(pip, div * 0.9));
    }
  } else if (kind == 9.0) {
    // card: white face with a big suit diamond + corner marks; back = a blue lattice in a white border
    fRough = 0.35;
    if (an.z > 0.5) {
      float u = vFObj.x;
      float v = vFObj.y;
      float px = max(fwidth(u), 1e-3);
      float border = step(8.0, min(100.0 - abs(u), min(v, 142.0 - v)));
      if (vFON.z > 0.0) {
        float dm = abs(u) / 30.0 + abs(v - 71.0) / 42.0;
        float suit = 1.0 - smoothstep(1.0, 1.0 + px / 30.0, dm);
        float c1 = abs(abs(u) - 84.0) / 6.0 + abs(abs(v - 71.0) - 57.0) / 8.0;
        suit = max(suit, 1.0 - smoothstep(1.0, 1.0 + px / 6.0, c1));
        diffuseColor.rgb = mix(vec3(0.95, 0.94, 0.9), vFInst.rgb, suit);
      } else {
        float a = abs(fract((u + v) / 12.0) - 0.5);
        float b = abs(fract((u - v) / 12.0) - 0.5);
        float lat = step(0.38, max(a, b));
        vec3 back = mix(vec3(0.07, 0.12, 0.42), vec3(0.6, 0.65, 0.85), lat * 0.6);
        diffuseColor.rgb = mix(vec3(0.95, 0.94, 0.9), back, border);
      }
    }
  } else {
    fRough = 0.7;
  }
}
`;

export function createFurnitureMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0, fog: false });
  mat.name = 'table.furniture';
  try {
    ctx.env.patchMaterial?.(mat, 'building');
  } catch {
    /* optional (wetness) */
  }
  chain(mat, 'table-furniture-v1', (shader) => {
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
    shader.uniforms.uLampGlow = TABLE_UNIFORMS.uLampGlow;
    shader.uniforms.uTTime = TABLE_UNIFORMS.uTTime;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <color_vertex>', COLOR_VERT)
      .replace('#include <fog_vertex>', '#include <fog_vertex>\n' + VERT_MAIN);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + FRAG_COLOR)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = fRough;')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = fMetal;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
vec3 tGlowAll = fGlow + vec3(1.0, 0.78, 0.5) * vFInst.a;
totalEmissiveRadiance += tGlowAll;`,
      )
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
{
  float hz = fHazeK();
  vec3 V = (vFWorld - cameraPosition) / max(vFDist, 1e-3);
  vec3 hazeCol = uFogColor * uWHaze.z + uSunColor * pow(max(dot(V, uSunDir), 0.0), 6.0) * (1.0 - uNight) * 0.18;
  vec3 base = max(gl_FragColor.rgb - tGlowAll, vec3(0.0));
  gl_FragColor.rgb = mix(base, hazeCol, hz) + tGlowAll * (1.0 - 0.5 * hz);
}`,
      );
  });
  return mat;
}
