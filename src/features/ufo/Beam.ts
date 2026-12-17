import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * Y04 · the tractor beam (scrolling-rings cone + a ground ring, additive, one draw call), the laser (white-hot core,
 * one draw call) and the shadow decal (one draw call). Each mesh's local −Y is its axis: the object is placed at the
 * emitter and rotated so −Y points at the target; lengths and radii are uniforms (no per-frame geometry work).
 */

const FRAG_END = `
#include <tonemapping_fragment>
#include <colorspace_fragment>
}`;

export interface BeamUniforms {
  uTime: { value: number };
  uAlpha: { value: number };
  uRTop: { value: number };
  uRBot: { value: number };
  uLen: { value: number };
  uColor: { value: THREE.Color };
  uDisc: { value: number };
}

function openCylinder(radial: number, discSegs: number): THREE.BufferGeometry {
  const side = new THREE.CylinderGeometry(1, 1, 1, radial, 1, true);
  side.translate(0, -0.5, 0);
  side.deleteAttribute('uv');
  side.setAttribute('aDisc', new THREE.BufferAttribute(new Float32Array(side.getAttribute('position').count), 1));
  if (!discSegs) return side;
  const disc = new THREE.CircleGeometry(1, discSegs);
  disc.rotateX(-Math.PI / 2);
  disc.translate(0, -1, 0);
  disc.deleteAttribute('uv');
  disc.setAttribute('aDisc', new THREE.BufferAttribute(new Float32Array(disc.getAttribute('position').count).fill(1), 1));
  const g = mergeGeometries([side.toNonIndexed(), disc.toNonIndexed()], false)!;
  side.dispose();
  disc.dispose();
  return g;
}

const BEAM_VERT = `
attribute float aDisc;
uniform float uRTop;
uniform float uRBot;
uniform float uLen;
varying float vD;
varying vec2 vRad;
varying float vDisc;
varying vec3 vN;
varying vec3 vView;
void main() {
  float t = -position.y;
  float r = mix(uRTop, uRBot, t);
  vec3 p = vec3(position.x * r, position.y * uLen, position.z * r);
  vD = t * uLen;
  vRad = position.xz;
  vDisc = aDisc;
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vN = normalize(mat3(modelMatrix) * vec3(position.x, 0.0, position.z));
  vView = cameraPosition - wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const BEAM_FRAG = `
uniform float uTime;
uniform float uAlpha;
uniform float uDisc;
uniform vec3 uColor;
varying float vD;
varying vec2 vRad;
varying float vDisc;
varying vec3 vN;
varying vec3 vView;
void main() {
  float a;
  if (vDisc > 0.5) {
    float rr = length(vRad);
    float ring = 0.5 + 0.5 * sin(rr * 16.0 - uTime * 5.0);
    a = (1.0 - smoothstep(0.55, 1.0, rr)) * (0.18 + 0.55 * ring * ring) * uDisc;
  } else {
    float f = abs(dot(normalize(vN), normalize(vView)));
    float edge = pow(1.0 - f, 1.6);
    float band = pow(0.5 + 0.5 * sin(vD * 0.3 + uTime * 6.5), 5.0);
    float fine = 0.5 + 0.5 * sin(vD * 1.7 + uTime * 11.0);
    float top = smoothstep(0.0, 8.0, vD);
    a = (0.06 + 0.42 * edge + 0.32 * band * (0.35 + edge) + 0.05 * fine) * top;
  }
  gl_FragColor = vec4(uColor, clamp(a * uAlpha, 0.0, 1.0));
` + FRAG_END;

/** The tractor beam cone + its ground ring. */
export function buildBeam(): { mesh: THREE.Mesh; uniforms: BeamUniforms; material: THREE.ShaderMaterial } {
  const uniforms: BeamUniforms = {
    uTime: { value: 0 }, uAlpha: { value: 0 }, uRTop: { value: 14 }, uRBot: { value: 25 }, uLen: { value: 300 },
    uColor: { value: new THREE.Color(0.35, 1.6, 2.0) }, uDisc: { value: 1 },
  };
  const material = new THREE.ShaderMaterial({
    uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
    vertexShader: BEAM_VERT,
    fragmentShader: BEAM_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(openCylinder(32, 40), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 5;
  return { mesh, uniforms, material };
}

export interface LaserUniforms {
  uTime: { value: number };
  uAlpha: { value: number };
  uR: { value: number };
  uLen: { value: number };
}

const LASER_VERT = `
uniform float uR;
uniform float uLen;
varying float vD;
varying vec3 vN;
varying vec3 vView;
void main() {
  vec3 p = vec3(position.x * uR, position.y * uLen, position.z * uR);
  vD = -position.y * uLen;
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vN = normalize(mat3(modelMatrix) * vec3(position.x, 0.0, position.z));
  vView = cameraPosition - wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const LASER_FRAG = `
uniform float uTime;
uniform float uAlpha;
varying float vD;
varying vec3 vN;
varying vec3 vView;
void main() {
  float f = abs(dot(normalize(vN), normalize(vView)));
  float core = pow(f, 6.0);
  float flick = 0.82 + 0.18 * sin(uTime * 63.0 + vD * 0.21) * sin(uTime * 17.0 - vD * 0.05);
  vec3 col = mix(vec3(2.2, 0.35, 0.9), vec3(7.0, 6.2, 6.6), core);
  float a = (0.25 + 0.75 * pow(f, 1.5)) * flick;
  gl_FragColor = vec4(col, clamp(a * uAlpha, 0.0, 1.0));
` + FRAG_END;

/** The laser lance (a thin open cylinder, white-hot core, pink rim). */
export function buildLaser(): { mesh: THREE.Mesh; uniforms: LaserUniforms; material: THREE.ShaderMaterial } {
  const uniforms: LaserUniforms = { uTime: { value: 0 }, uAlpha: { value: 0 }, uR: { value: 3 }, uLen: { value: 300 } };
  const material = new THREE.ShaderMaterial({
    uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
    vertexShader: LASER_VERT,
    fragmentShader: LASER_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(openCylinder(10, 0), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 6;
  return { mesh, uniforms, material };
}

export interface ShadowUniforms {
  uK: { value: number };
}

const SHADOW_VERT = `
varying vec2 vR;
void main() {
  vR = position.xz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const SHADOW_FRAG = `
uniform float uK;
varying vec2 vR;
void main() {
  float r = length(vR);
  float a = uK * (1.0 - smoothstep(0.62, 1.0, r)) * (0.85 + 0.15 * smoothstep(0.2, 0.5, r));
  gl_FragColor = vec4(0.015, 0.03, 0.1, a);
` + FRAG_END;

/** The big soft shadow under the disc (unit circle on the XZ plane, scaled by the caller). */
export function buildShadow(): { mesh: THREE.Mesh; uniforms: ShadowUniforms; material: THREE.ShaderMaterial } {
  const uniforms: ShadowUniforms = { uK: { value: 0 } };
  const material = new THREE.ShaderMaterial({
    uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
    vertexShader: SHADOW_VERT,
    fragmentShader: SHADOW_FRAG,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
  });
  const g = new THREE.CircleGeometry(1, 56);
  g.rotateX(-Math.PI / 2);
  g.deleteAttribute('uv');
  const mesh = new THREE.Mesh(g, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  return { mesh, uniforms, material };
}

const _up = new THREE.Vector3(0, -1, 0);
const _d = new THREE.Vector3();

/** Place a −Y-axis mesh at `from`, pointing at `to`; returns the length. */
export function aimMesh(mesh: THREE.Object3D, fx: number, fy: number, fz: number, tx: number, ty: number, tz: number): number {
  _d.set(tx - fx, ty - fy, tz - fz);
  const len = _d.length();
  if (len > 1e-3) _d.multiplyScalar(1 / len);
  else _d.set(0, -1, 0);
  mesh.position.set(fx, fy, fz);
  mesh.quaternion.setFromUnitVectors(_up, _d);
  return len;
}
