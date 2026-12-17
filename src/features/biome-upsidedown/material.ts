import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { WONDER_UNIFORMS } from '../wonders/material';

/**
 * B24 · materials of the upside-down lands:
 *  - `createUpsideMaterial`: ONE MeshStandard (vertex colours × instance colours, flat shading) for every solid thing
 *    up there (plates, hanging peaks, hanging forest, cloud fringe, inverted towers, decks, pylons, falling spikes).
 *    Per-vertex `aKind`: 0 plain · 1 facade (a window grid in object metres: glass by day, warm windows lit at night,
 *    shining DOWN) · 2 roof lamps (the towers' bottoms glow at night) · 3 glow (lamp beads). W04's far squash + the
 *    giant-scale haze (B20 style), so a plate 25 km away still reads.
 *  - `createRibbonMaterial`: the up-falls (instanced ribbons of white water climbing to the ceiling + their pools),
 *    streaks scrolling UP, foam at the foot, spray at the top.
 *  - `createShaftMaterial`: additive sunbeams falling through the gaps between plates.
 */

export const UPSIDE_UNIFORMS = {
  /** Seconds (wrapped at 1,000): ribbon scroll, ripples. */
  uUTime: { value: 0 },
  /** 0..1 city lights on (quality: off on low). */
  uULights: { value: 1 },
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
attribute float aKind;
${FAR_SQUASH_PARS}
uniform vec4 uTHaze;
varying float vUKind;
varying float vUInst;
varying vec3 vUObj;
varying vec3 vUWorld;
varying float vUDist;
`;

const VERT_MAIN = /* glsl */ `
{
  vUKind = aKind;
  mat4 tm = modelMatrix;
  #ifdef USE_INSTANCING
    tm = tm * instanceMatrix;
    vUInst = float(gl_InstanceID);
  #else
    vUInst = 0.0;
  #endif
  vec3 sc = vec3(length(tm[0].xyz), length(tm[1].xyz), length(tm[2].xyz));
  vUObj = position * sc;
  vec4 ww = tm * vec4(position, 1.0);
  vUWorld = ww.xyz;
  float d = length(mvPosition.xyz);
  vUDist = d;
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
uniform float uULights;
varying float vUKind;
varying float vUInst;
varying vec3 vUObj;
varying vec3 vUWorld;
varying float vUDist;
float uHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
${HAZE_AMOUNT_PARS}
float uHazeK() {
  float hz = hazeAmount(vUDist, cameraPosition.y, vUWorld.y, uFogFar);
  if (uHHaze.w < 0.5) hz = min(hz, mix(1.0, 0.85, smoothstep(300.0, 1000.0, vUWorld.y)));
  return hz;
}
vec3 uGlow = vec3(0.0);
`;

const FRAG_COLOR = /* glsl */ `
{
  float kind = floor(vUKind + 0.5);
  if (kind == 1.0) {
    // facade: windows 3.6 m wide, floors 4 m (object metres; the towers hang, so floors count from the deck down)
    vec2 fp = vec2(vUObj.x + vUObj.z, vUObj.y);
    vec2 cell = fp / vec2(3.6, 4.0);
    vec2 f = fract(cell);
    float px = max(length(fwidth(cell)), 1e-4);
    float fade = 1.0 - smoothstep(0.35, 0.9, px);
    float win = step(0.2, f.x) * step(f.x, 0.8) * step(0.24, f.y) * step(f.y, 0.78);
    float h = uHash(floor(cell) + vec2(vUInst * 7.13, vUInst * 3.31));
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.30, 0.36, 0.50) * (0.8 + 0.4 * h), win * 0.72 * fade);
    float lit = step(0.42, h) * uNight * uULights;
    // far away the grid melts into a warm average
    uGlow = vec3(1.0, 0.78, 0.5) * (win * fade + 0.3 * (1.0 - fade)) * lit * 1.6;
  } else if (kind == 2.0) {
    // roof lamps: the towers' bottoms (their roofs) shine down at night
    float r = uHash(vec2(vUInst * 1.7, 9.1));
    uGlow = mix(vec3(1.0, 0.85, 0.6), vec3(0.75, 0.85, 1.0), r) * uNight * uULights * 1.2;
  } else if (kind == 3.0) {
    uGlow = diffuseColor.rgb * (0.25 + 2.2 * uNight);
  }
}
`;

export function createUpsideMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0, flatShading: true, fog: false });
  mat.name = 'upsidedown.solid';
  // no env wet patch: these geometries carry no normals (flat shading), the patch reads objectNormal
  void ctx;
  chain(mat, 'upsidedown-solid-v1', (shader) => {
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
    shader.uniforms.uULights = UPSIDE_UNIFORMS.uULights;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <fog_vertex>', '#include <fog_vertex>\n' + VERT_MAIN);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + FRAG_COLOR)
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
totalEmissiveRadiance += uGlow;`,
      )
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
{
  float hz = uHazeK();
  vec3 V = (vUWorld - cameraPosition) / max(vUDist, 1e-3);
  vec3 hazeCol = uFogColor * uWHaze.z + uSunColor * pow(max(dot(V, uSunDir), 0.0), 6.0) * (1.0 - uNight) * 0.18;
  vec3 base = max(gl_FragColor.rgb - uGlow, vec3(0.0));
  gl_FragColor.rgb = mix(base, hazeCol, hz) + uGlow * (1.0 - 0.5 * hz);
}`,
      );
  });
  return mat;
}

// ─────────────────────────────── up-fall ribbons + pools ───────────────────────────────

/**
 * Instanced template: part 0 = a ribbon of 3 crossed strips (u −1..1 across, v 0..1 up), part 1 = the pool disc
 * (u = radius 0..1, v = angle 0..1). Per instance: aO = (x, y, z: LOCAL foot on the water, H height to the ceiling),
 * aS = (width m, pool radius m, tone 0..1, on 0..1).
 */
const RIBBON_VERT = /* glsl */ `
attribute vec3 aPart;
attribute vec4 aO;
attribute vec4 aS;
uniform float uUTime;
${FAR_SQUASH_PARS}
uniform vec4 uTHaze;
varying vec3 vRW;
varying vec2 vRUv;
varying float vRPart;
varying float vRTone;
varying float vRDist;
varying float vRH;
void main() {
  float part = aPart.z;
  vec3 p;
  if (part < 0.5) {
    // ribbon: strip k of 3 (yaw k·60°), sways and twists as it climbs, wider at the foot and at the top (spray)
    float u = aPart.x;
    float v = aPart.y;
    float k = position.z;
    float H = aO.w;
    float y = v * H;
    float w = aS.x * (1.0 + 0.6 * (1.0 - smoothstep(0.0, 0.08, v)) + 1.4 * smoothstep(0.93, 1.0, v));
    float a = k * 1.0472 + v * 2.2 + aS.z * 6.28;
    float sway = sin(v * 7.0 + uUTime * 0.6 + aS.z * 9.0) * aS.x * 0.35 * smoothstep(0.0, 0.2, v);
    p = vec3(cos(a) * u * w * 0.5 + sway, y, sin(a) * u * w * 0.5 + sway * 0.6);
    vRUv = vec2(u, y);
    vRH = H;
  } else {
    // pool disc at the foot
    float r = aPart.x * aS.y;
    float t = aPart.y * 6.2832;
    p = vec3(cos(t) * r, 0.05, sin(t) * r);
    vRUv = vec2(aPart.x, aPart.y);
    vRH = 0.0;
  }
  vec4 wp = vec4(aO.xyz + p, 1.0);
  wp = modelMatrix * wp;
  vRW = wp.xyz;
  vRPart = part;
  vRTone = aS.z;
  vec4 mv = viewMatrix * wp;
  vRDist = length(mv.xyz);
  if (aS.w < 0.01) mv = vec4(0.0, 0.0, 2.0, 1.0);
  gl_Position = projectionMatrix * (uTHaze.z > 0.5 && vRDist > uTSquash.x ? farSquash(mv) : mv);
}`;

const RIBBON_FRAG = /* glsl */ `
uniform float uUTime;
uniform vec3 uFogColor;
uniform float uFogFar;
uniform vec3 uSunColor;
uniform float uNight;
varying vec3 vRW;
varying vec2 vRUv;
varying float vRPart;
varying float vRTone;
varying float vRDist;
varying float vRH;
float rHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float rNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(rHash(i), rHash(i + vec2(1.0, 0.0)), f.x), mix(rHash(i + vec2(0.0, 1.0)), rHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
${HAZE_AMOUNT_PARS}
void main() {
  vec3 col;
  float a;
  vec3 deep = vec3(0.24, 0.55, 0.72);
  vec3 white = vec3(0.94, 0.98, 1.0);
  float day = 1.0 - 0.7 * uNight;
  if (vRPart < 0.5) {
    // streaks racing UP (y in metres), soft edges, foam at the foot, a bright spray band at the top
    float u = vRUv.x;
    float y = vRUv.y;
    float s1 = rNoise(vec2(u * 5.0 + vRTone * 13.0, y / 14.0 - uUTime * 1.9));
    float s2 = rNoise(vec2(u * 11.0 - vRTone * 7.0, y / 6.0 - uUTime * 3.1));
    float streak = smoothstep(0.35, 0.9, s1 * 0.65 + s2 * 0.35);
    float edge = 1.0 - smoothstep(0.55, 1.0, abs(u));
    float foot = 1.0 - smoothstep(0.0, 26.0, y);
    float top = smoothstep(vRH - 120.0, vRH, y);
    col = mix(deep, white, 0.45 + 0.55 * streak);
    col = mix(col, white, max(foot, top) * 0.8);
    col *= mix(vec3(1.0), uSunColor, 0.25) * day;
    a = edge * (0.42 + 0.5 * streak + 0.3 * max(foot, top));
    a *= 1.0 - smoothstep(vRH - 20.0, vRH + 1.0, y) * 0.6;
  } else {
    // pool: blue water, rings racing out from the foot, a foam ring at the up-fall
    float r = vRUv.x;
    float ring = smoothstep(0.75, 1.0, sin((r * 9.0 - uUTime * 2.4) * 3.1416) * 0.5 + 0.5);
    col = mix(vec3(0.16, 0.42, 0.6), vec3(0.36, 0.72, 0.86), ring * 0.4 + (1.0 - r) * 0.3);
    col = mix(col, white, (1.0 - smoothstep(0.0, 0.28, r)) * 0.8);
    col *= day;
    a = 0.9 * (1.0 - smoothstep(0.92, 1.0, r));
  }
  float hz = hazeAmount(vRDist, cameraPosition.y, vRW.y, uFogFar);
  col = mix(col, uFogColor, hz);
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export function createRibbonMaterial(): THREE.ShaderMaterial {
  const G = GLOBAL_UNIFORMS;
  return new THREE.ShaderMaterial({
    name: 'upsidedown.upfall',
    vertexShader: RIBBON_VERT,
    fragmentShader: RIBBON_FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uUTime: UPSIDE_UNIFORMS.uUTime,
      uTSquash: HORIZON_UNIFORMS.uTSquash,
      uTHaze: HORIZON_UNIFORMS.uTHaze,
      uHHaze: HORIZON_UNIFORMS.uHHaze,
      uFogColor: G.uFogColor,
      uFogFar: G.uFogFar,
      uSunColor: G.uSunColor,
      uNight: G.uNight,
    },
  });
}

// ─────────────────────────────── light shafts ───────────────────────────────

/** Per instance: aA = (x, y, z top LOCAL, length m), aB = (dir x, y, z, width m), aC = (strength, seed). */
const SHAFT_VERT = /* glsl */ `
attribute vec4 aA;
attribute vec4 aB;
attribute vec2 aC;
varying vec2 vSUv;
varying float vSK;
varying float vSSeed;
void main() {
  vec3 axis = normalize(aB.xyz);
  // fade a beam the camera is inside / right next to (it would cover the screen)
  vec3 c2t = cameraPosition - (modelMatrix * vec4(aA.xyz, 1.0)).xyz;
  float along0 = clamp(dot(c2t, axis), 0.0, aA.w);
  float dAxis = length(c2t - axis * along0);
  vec3 top = (modelMatrix * vec4(aA.xyz, 1.0)).xyz;
  vec3 mid = top + axis * aA.w * 0.5;
  vec3 side = normalize(cross(axis, normalize(mid - cameraPosition)));
  float v = position.y;
  float u = position.x;
  vec3 p = top + axis * (v * aA.w) + side * u * aB.w * (0.8 + 0.5 * v);
  vSUv = vec2(u, v);
  vSK = aC.x * smoothstep(aB.w * 1.5, aB.w * 6.0, dAxis);
  vSSeed = aC.y;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
  if (aC.x < 0.002) gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
}`;

const SHAFT_FRAG = /* glsl */ `
uniform vec3 uSunColor;
uniform float uUTime;
varying vec2 vSUv;
varying float vSK;
varying float vSSeed;
void main() {
  float u = abs(vSUv.x);
  float v = vSUv.y;
  float across = pow(max(0.0, 1.0 - u), 1.6);
  float along = smoothstep(0.0, 0.12, v) * (1.0 - smoothstep(0.55, 1.0, v));
  float motes = 0.85 + 0.15 * sin(v * 40.0 + vSSeed * 20.0 - uUTime * 0.7 + vSUv.x * 3.0);
  float a = across * along * motes * vSK;
  gl_FragColor = vec4(uSunColor * vec3(1.0, 0.93, 0.78) * a * 0.075, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export function createShaftMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'upsidedown.shafts',
    vertexShader: SHAFT_VERT,
    fragmentShader: SHAFT_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    uniforms: { uSunColor: GLOBAL_UNIFORMS.uSunColor, uUTime: UPSIDE_UNIFORMS.uUTime },
  });
}
