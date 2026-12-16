import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { TERRAIN_UNIFORMS } from '../../terrain/material';
import { NEON_UNIFORMS } from '../../terrain/neon/shader';
import { SKY_UNIFORMS } from '../../world/env/shaders';

/**
 * B23 · Neon kit materials (ShaderMaterials, no lights, no defines that change at runtime: each compiles once).
 *  - tubes: instanced hexagonal prisms between two points (instanceMatrix columns = radial basis × r, the segment,
 *    the 2nd radial basis × r, the start). Core = opaque HDR district colour; halo = the same geometry fattened ×
 *    `uHaloMul`, additive, soft from the view angle (glow on every tier, bloom or not). Both have a pixel-width floor
 *    (far edges stay ≥ ~1.4 px / ~7 px, dimmed by the widening: "far glow points").
 *  - bodies: dark mirror glass (fake sky reflection from the live sky uniforms, fresnel), climbing scan bands in the
 *    instance colour pulsing on the beat.
 *  - rings: instanced tori spinning about their vertical axis in the vertex shader (per-instance phase / speed), core
 *    + halo like the tubes.
 * All: the terrain's radial depth squash (render past the far plane in the right order), a thin far haze.
 */

/** Per-frame values the kit writes (pixel size, the surge of a drop, the gate flash). */
export const KIT_UNIFORMS = {
  /** Radians per pixel (vertical). */
  uPxAngle: { value: 0.0012 },
  /** Bass-drop surge 0..1 (everything flares). */
  uSurge: { value: 0 },
  /** Low tier: halos only within this distance (m); 0 = everywhere. */
  uHaloDist: { value: 0 },
};

const COMMON_VERT = /* glsl */ `
uniform vec3 uTSquash;
uniform vec4 uTHaze;
uniform float uPxAngle;
vec4 neonProject(vec3 wp) {
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  float d = length(mv.xyz);
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    mv.xyz *= d2 / d;
  }
  return projectionMatrix * mv;
}
`;

const COMMON_FRAG = /* glsl */ `
uniform vec3 uFogColor;
uniform float uFogFar;
uniform float uFogDensity;
float neonHaze(float d) {
  float hd = mix(15000.0, max(uFogFar * 0.75, 80.0), clamp(uFogDensity, 0.0, 1.0));
  return clamp(1.0 - exp(-pow(d / hd, 1.3)), 0.0, 0.94);
}
`;

const TUBE_VERT = /* glsl */ `
${COMMON_VERT}
uniform float uHaloMul;
uniform float uMinPx;
uniform float uHaloDist;
varying vec3 vCol;
varying float vI;
varying float vDist;
varying float vEdge;
void main() {
  vec3 A = instanceMatrix[3].xyz;
  vec3 S = instanceMatrix[1].xyz;
  vec3 s1 = instanceMatrix[0].xyz;
  vec3 s2 = instanceMatrix[2].xyz;
  float r = max(length(s1), 1e-3);
  vec3 onAxis = (modelMatrix * vec4(A + S * position.y, 1.0)).xyz;
  float dist = length(onAxis - cameraPosition);
  float rr = r * uHaloMul;
  float k = max(1.0, uMinPx * uPxAngle * dist / rr);
  vec3 radial = mat3(modelMatrix) * (s1 * position.x + s2 * position.z);
  vec3 wp = onAxis + radial * (uHaloMul * k);
  gl_Position = neonProject(wp);
  if (uHaloDist > 0.0 && uHaloMul > 1.5 && dist > uHaloDist) gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
  vDist = dist;
  vec3 c = vec3(1.0);
  #ifdef USE_INSTANCING_COLOR
    c = instanceColor;
  #endif
  vCol = c;
  vI = max(1.0 / k, 0.22);
  vec3 V = normalize(cameraPosition - wp);
  vEdge = abs(dot(normalize(radial), V));
}
`;

const GLOW_FRAG = /* glsl */ `
${COMMON_FRAG}
uniform float uNeonBeat;
uniform float uSurge;
uniform float uHalo;
varying vec3 vCol;
varying float vI;
varying float vDist;
varying float vEdge;
void main() {
  float hz = neonHaze(vDist);
  float pulse = 1.0 + 0.45 * uNeonBeat + 1.6 * uSurge;
  vec3 c;
  if (uHalo > 0.5) {
    float a = vEdge * vEdge * vEdge;
    c = vCol * (a * 0.26 * pulse * vI * (1.0 - hz));
  } else {
    c = vCol * pulse * vI;
    c = c * (1.0 - 0.7 * hz) + uFogColor * hz * 0.35;
  }
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const RING_VERT = /* glsl */ `
${COMMON_VERT}
attribute vec2 aSpin;
uniform float uHaloMul;
uniform float uMinPx;
uniform float uHaloDist;
uniform float uTime;
uniform float uTube;
varying vec3 vCol;
varying float vI;
varying float vDist;
varying float vEdge;
void main() {
  // torus in the XY plane (radius 1): the ring stands upright and turns about +Y
  vec3 c0 = normalize(vec3(position.xy, 0.0) + vec3(1e-5, 0.0, 0.0));
  vec3 off = position - c0;
  float scale = length(instanceMatrix[0].xyz);
  vec3 centreW = (modelMatrix * instanceMatrix * vec4(c0, 1.0)).xyz;
  float dist0 = length(centreW - cameraPosition);
  float rr = uTube * scale * uHaloMul;
  float k = max(1.0, uMinPx * uPxAngle * dist0 / rr);
  vec3 lp = c0 + off * (uHaloMul * k);
  float a = aSpin.x + uTime * aSpin.y;
  float ca = cos(a);
  float sa = sin(a);
  lp = vec3(ca * lp.x + sa * lp.z, lp.y, -sa * lp.x + ca * lp.z);
  vec3 nl = normal;
  nl = vec3(ca * nl.x + sa * nl.z, nl.y, -sa * nl.x + ca * nl.z);
  vec4 wp = modelMatrix * instanceMatrix * vec4(lp, 1.0);
  gl_Position = neonProject(wp.xyz);
  if (uHaloDist > 0.0 && uHaloMul > 1.5 && dist0 > uHaloDist) gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
  vDist = dist0;
  vec3 c = vec3(1.0);
  #ifdef USE_INSTANCING_COLOR
    c = instanceColor;
  #endif
  vCol = c;
  vI = max(1.0 / k, 0.22);
  vec3 V = normalize(cameraPosition - wp.xyz);
  vEdge = abs(dot(normalize(mat3(modelMatrix) * mat3(instanceMatrix) * nl), V));
}
`;

const BODY_VERT = /* glsl */ `
${COMMON_VERT}
varying vec3 vWorld;
varying float vY;
varying vec3 vCol;
varying float vDist;
void main() {
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vY = position.y;
  vec3 c = vec3(1.0);
  #ifdef USE_INSTANCING_COLOR
    c = instanceColor;
  #endif
  vCol = c;
  vDist = length(wp.xyz - cameraPosition);
  gl_Position = neonProject(wp.xyz);
}
`;

const BODY_FRAG = /* glsl */ `
${COMMON_FRAG}
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform float uTime;
uniform float uNeonBeat;
uniform float uSurge;
uniform float uBands;
varying vec3 vWorld;
varying float vY;
varying vec3 vCol;
varying float vDist;
void main() {
  vec3 N = normalize(cross(dFdx(vWorld), dFdy(vWorld)));
  vec3 V = normalize(cameraPosition - vWorld);
  if (dot(N, V) < 0.0) N = -N;
  vec3 R = reflect(-V, N);
  vec3 sky = mix(uHorizon, uZenith, smoothstep(-0.02, 0.55, R.y));
  sky *= mix(0.15, 1.0, smoothstep(-0.25, 0.0, R.y));
  float fres = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 3.0);
  vec3 col = vec3(0.0035, 0.003, 0.008) + sky * (0.06 + 0.6 * fres);
  // scan bands climbing the faces, brighter on the beat, flaring on a drop
  float f = fract(vY * uBands - uTime * 0.12);
  float d = min(f, 1.0 - f);
  float fw = fwidth(vY * uBands);
  float line = 1.0 - smoothstep(0.0, fw * 1.5 + 0.004, d - 0.01);
  float pulse = 0.45 + 0.8 * uNeonBeat + 2.2 * uSurge;
  vec3 glow = vCol * (line * pulse + 0.06 * (1.0 - smoothstep(0.0, 0.12, vY)));
  float hz = neonHaze(vDist);
  col = mix(col, uFogColor, hz) + glow * (1.0 - 0.7 * hz);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function shared(): Record<string, THREE.IUniform> {
  const G = GLOBAL_UNIFORMS;
  return {
    uTSquash: TERRAIN_UNIFORMS.uTSquash,
    uTHaze: TERRAIN_UNIFORMS.uTHaze,
    uPxAngle: KIT_UNIFORMS.uPxAngle,
    uFogColor: G.uFogColor,
    uFogFar: G.uFogFar,
    uFogDensity: G.uFogDensity,
    uNeonBeat: NEON_UNIFORMS.uNeonBeat,
    uSurge: KIT_UNIFORMS.uSurge,
    uHaloDist: KIT_UNIFORMS.uHaloDist,
    uTime: G.uTime,
  };
}

/** Tube core (opaque) or halo (additive) material. */
export function createTubeMaterial(halo: boolean): THREE.ShaderMaterial {
  const m = new THREE.ShaderMaterial({
    name: halo ? 'neon.tubeHalo' : 'neon.tube',
    uniforms: { ...shared(), uHaloMul: { value: halo ? 4.2 : 1 }, uMinPx: { value: halo ? 4.5 : 0.75 }, uHalo: { value: halo ? 1 : 0 } },
    vertexShader: TUBE_VERT,
    fragmentShader: GLOW_FRAG,
    transparent: halo,
    depthWrite: !halo,
    blending: halo ? THREE.AdditiveBlending : THREE.NormalBlending,
    fog: false,
  });
  return m;
}

export function createRingMaterial(halo: boolean, tube: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: halo ? 'neon.ringHalo' : 'neon.ring',
    uniforms: { ...shared(), uHaloMul: { value: halo ? 4.2 : 1 }, uMinPx: { value: halo ? 4.5 : 0.75 }, uHalo: { value: halo ? 1 : 0 }, uTube: { value: tube } },
    vertexShader: RING_VERT,
    fragmentShader: GLOW_FRAG,
    transparent: halo,
    depthWrite: !halo,
    blending: halo ? THREE.AdditiveBlending : THREE.NormalBlending,
    fog: false,
  });
}

export function createBodyMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'neon.body',
    uniforms: { ...shared(), uZenith: SKY_UNIFORMS.uZenith, uHorizon: SKY_UNIFORMS.uHorizon, uBands: { value: 9 } },
    vertexShader: BODY_VERT,
    fragmentShader: BODY_FRAG,
    fog: false,
  });
}

/** Hexagonal prism along +Y from y = 0 to 1, unit radius in x / z (no caps). */
export function createTubeGeometry(sides = 6): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  for (let k = 0; k < sides; k++) {
    const a = (k / sides) * Math.PI * 2;
    const x = Math.cos(a);
    const z = Math.sin(a);
    pos.push(x, 0, z, x, 1, z);
  }
  for (let k = 0; k < sides; k++) {
    const a0 = k * 2;
    const a1 = ((k + 1) % sides) * 2;
    idx.push(a0, a0 + 1, a1, a1, a0 + 1, a1 + 1); // outward (CCW seen from outside)
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
  return g;
}

/** Square pyramid: base [−1, 1]² at y = 0, apex (0, 1, 0); four faces (no base). */
export function createPyramidGeometry(): THREE.BufferGeometry {
  const A = [0, 1, 0];
  const c = [
    [-1, 0, -1],
    [1, 0, -1],
    [1, 0, 1],
    [-1, 0, 1],
  ];
  const pos: number[] = [];
  for (let k = 0; k < 4; k++) {
    const p = c[k];
    const q = c[(k + 1) % 4];
    pos.push(...q, ...p, ...A);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
  return g;
}

const DECK_VERT = /* glsl */ `
${COMMON_VERT}
attribute float aAlong;
uniform float uSegLen;
varying vec3 vWorld;
varying vec3 vL;
varying vec3 vCol;
varying float vDist;
varying float vAlong;
void main() {
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vL = position;
  vec3 c = vec3(1.0);
  #ifdef USE_INSTANCING_COLOR
    c = instanceColor;
  #endif
  vCol = c;
  vDist = length(wp.xyz - cameraPosition);
  vAlong = aAlong + (position.z + 0.5) * uSegLen;
  gl_Position = neonProject(wp.xyz);
}
`;

const DECK_FRAG = /* glsl */ `
${COMMON_FRAG}
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform float uTime;
uniform float uNeonBeat;
uniform float uSurge;
varying vec3 vWorld;
varying vec3 vL;
varying vec3 vCol;
varying float vDist;
varying float vAlong;
void main() {
  vec3 N = normalize(cross(dFdx(vWorld), dFdy(vWorld)));
  vec3 V = normalize(cameraPosition - vWorld);
  if (dot(N, V) < 0.0) N = -N;
  vec3 R = reflect(-V, N);
  vec3 sky = mix(uHorizon, uZenith, smoothstep(-0.02, 0.55, R.y)) * mix(0.15, 1.0, smoothstep(-0.25, 0.0, R.y));
  float fres = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 3.0);
  vec3 col = vec3(0.004, 0.0035, 0.009) + sky * (0.05 + 0.5 * fres);
  // the top: glowing edges, dashed lane lines, light pulses racing along at 60 m/s
  float top = step(0.45, vL.y);
  float ax = abs(vL.x);
  float edge = smoothstep(0.43, 0.485, ax);
  float lane = (1.0 - smoothstep(0.0, 0.01, abs(ax - 0.17))) * step(0.5, fract(vAlong / 12.0));
  float ph = fract((vAlong - uTime * 60.0) / 420.0) - 0.5;
  float pulse = exp(-ph * ph * 300.0);
  float side = (1.0 - top) * 0.25 * (1.0 + uSurge * 2.0);
  vec3 glow = vCol * ((edge * (0.9 + 0.6 * uNeonBeat) + lane * 0.55 + pulse * (0.35 + 1.4 * edge)) * top + side);
  float hz = neonHaze(vDist);
  col = mix(col, uFogColor, hz) + glow * (1.0 - 0.7 * hz);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** The Ring Road's deck: dark glass slabs with glowing edges, lane dashes and light pulses running along. */
export function createDeckMaterial(segLen: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'neon.deck',
    uniforms: { ...shared(), uZenith: SKY_UNIFORMS.uZenith, uHorizon: SKY_UNIFORMS.uHorizon, uSegLen: { value: segLen } },
    vertexShader: DECK_VERT,
    fragmentShader: DECK_FRAG,
    fog: false,
  });
}
