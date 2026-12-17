import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext } from '../../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../../core/uniforms';
import { libMaterial } from '../../../core/materials';
import { warmMaterials } from '../../../core/warm';

/**
 * Y14 · balloon rendering: every envelope of every fiesta in ONE InstancedMesh (gore lathe ≈ 670 tris, one shader:
 * stripes / chevrons / checkers / spirals / stars / sunburst in 3 colours, inflation morph flat → puffed on its side →
 * upright, deflation into a fluttering streamer, night glow, a burn front eating the fabric bottom-up), one InstancedMesh
 * per special shape (cow, whale, teapot, hot dog: vertex-coloured, same shader states), baskets + burners + crew merged
 * and instanced (1 draw), burner flames = instanced billboards (1 draw). No lights: the glow is emissive.
 * Instances are rewritten every frame from ABSOLUTE positions (meshes are flagged noOriginShift).
 */

export const SPECIALS = ['cow', 'whale', 'teapot', 'hotdog'] as const;
export type SpecialKind = (typeof SPECIALS)[number];
export const SPECIAL_LABEL: Record<SpecialKind, string> = { cow: '"Moo Moo" the cow', whale: '"Big Blue" the whale', teapot: 'the Teapot', hotdog: 'the Hot Dog' };

/** Standard envelope: mouth at the origin, crown at ENV_H; sphere radius ENV_R centred ENV_C over the mouth. */
export const ENV_H = 22;
export const ENV_R = 9;
export const ENV_C = 13;
/** Basket floor → envelope mouth (m). */
export const MOUTH_H = 4.6;
/** Collision spheres of the specials (unit scale, mouth frame: x left, y up, z forward): x, y, z, r. */
export const SPECIAL_SPHERES: Record<SpecialKind, number[]> = {
  cow: [0, 19, -1, 12.5, 0, 25, 16, 7],
  whale: [0, 22, 6, 13, 0, 22, -14, 11, 0, 21, -30, 7],
  teapot: [0, 14, 0, 13.5],
  hotdog: [0, 16, -11, 9.5, 0, 16, 11, 9.5],
};
/** Height of each special's crown over its mouth (m, unit scale). */
export const SPECIAL_H: Record<SpecialKind, number> = { cow: 36, whale: 36, teapot: 30, hotdog: 26 };

const PAT = `
attribute vec4 iState;
attribute vec2 iMisc;
varying vec4 vBState;
varying vec2 vBMisc;
varying vec2 vBUv;
#ifndef BSPECIAL
attribute vec3 iColA;
attribute vec3 iColB;
attribute vec3 iColC;
varying vec3 vColA;
varying vec3 vColB;
varying vec3 vColC;
#endif
uniform float uBTime;
uniform float uBH;
uniform float uBR;
vec3 bRot(vec3 p) {
  float lying = 1.0 - smoothstep(0.55, 1.0, iState.x);
  float a = lying * 1.5707963;
  float c = cos(a), s = sin(a);
  return vec3(p.x, p.y * c - p.z * s, p.y * s + p.z * c);
}
vec3 bMorph(vec3 p) {
  float d = iState.y;
  float hN = clamp(p.y / uBH, 0.0, 1.0);
  // deflated: a streamer fluttering above the mouth
  p.xz *= mix(1.0, 0.12 + 0.1 * hN, d);
  p.y *= mix(1.0, 1.45, d);
  p.x += sin(p.y * 0.35 + uBTime * 9.0 + iMisc.y * 6.28) * d * hN * 2.4;
  p.z += cos(p.y * 0.3 + uBTime * 7.0 + iMisc.y * 3.0) * d * hN * 1.7;
  // inflation: a flat sheet on the ground, puffed up on its side by the fan, then the burner stands it up
  float cold = smoothstep(0.0, 0.55, iState.x);
  float lying = 1.0 - smoothstep(0.55, 1.0, iState.x);
  float puff = mix(0.07, 1.0, cold);
  p.z *= mix(1.0, puff, lying);
  p.x *= mix(1.0, mix(1.35, 1.0, cold), lying);
  p = bRot(p);
  p.y += lying * uBR * puff;
  return p;
}
`;

const FRAG_HEAD = `
varying vec4 vBState;
varying vec2 vBMisc;
varying vec2 vBUv;
#ifndef BSPECIAL
varying vec3 vColA;
varying vec3 vColB;
varying vec3 vColC;
#endif
uniform float uBTime;
float bHash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
`;

const FRAG_COLOR = `
{
  float u = vBUv.x, v = vBUv.y;
#ifndef BSPECIAL
  int pat = int(vBMisc.x + 0.5);
  vec3 c = vColA;
  float g = floor(u * 16.0);
  if (pat == 0) {
    c = mod(g, 2.0) < 0.5 ? vColA : vColB;
  } else if (pat == 1) {
    float z = abs(fract(u * 8.0) - 0.5);
    c = fract(v * 5.0 + z) < 0.5 ? vColA : vColB;
  } else if (pat == 2) {
    c = mod(g + floor(v * 9.0), 2.0) < 0.5 ? vColA : vColB;
  } else if (pat == 3) {
    c = fract(u * 4.0 + v * 2.5) < 0.5 ? vColA : vColB;
  } else if (pat == 4) {
    c = vColA;
    if (v > 0.42 && v < 0.82) {
      c = vColB;
      vec2 q = vec2(fract(u * 10.0) - 0.5, fract((v - 0.42) * 5.0) - 0.5);
      float a = atan(q.y, q.x);
      float r = length(q);
      if (r < 0.2 + 0.11 * cos(5.0 * a + 1.5708)) c = vColC;
    }
  } else {
    c = v > 0.5 ? (fract(u * 12.0) < 0.5 ? vColA : vColB) : vColB;
    if (v > 0.86) c = vColC;
  }
  if (v < 0.1 || abs(v - 0.5) < 0.018) c = vColC;
  diffuseColor.rgb = c;
#endif
  // burn front: bottom up, blocky edge, the fabric gone below it
  float w = vBState.w;
  if (w > 0.001) {
    float n = bHash(floor(vBUv * vec2(42.0, 30.0)));
    float front = w * 1.35 - 0.2 + (n - 0.5) * 0.14;
    if (v < front - 0.26) discard;
    float ch = step(v, front);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.05, 0.04, 0.035), ch * 0.92);
  }
}
`;

const FRAG_EMIT = `
{
  float v = vBUv.y;
  // night glow: a lantern lit from the mouth
  float gl = vBState.z;
  totalEmissiveRadiance += diffuseColor.rgb * vec3(1.0, 0.82, 0.6) * gl * (1.5 - 1.0 * v) * 1.6;
  float w = vBState.w;
  if (w > 0.001) {
    float n = bHash(floor(vBUv * vec2(42.0, 30.0)));
    float front = w * 1.35 - 0.2 + (n - 0.5) * 0.14;
    float edge = smoothstep(0.09, 0.0, abs(v - front));
    float ch = step(v, front);
    float fl = 0.55 + 0.45 * sin(uBTime * 13.0 + v * 31.0 + vBUv.x * 40.0);
    totalEmissiveRadiance += vec3(1.0, 0.42, 0.07) * (edge * 4.0 + ch * 0.5 * fl);
  }
}
`;

function patchEnvelope(mat: THREE.Material, special: boolean, H: number, R: number, uTime: { value: number }): void {
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uBTime = uTime;
    sh.uniforms.uBH = { value: H };
    sh.uniforms.uBR = { value: R };
    const def = special ? '#define BSPECIAL\n' : '';
    sh.vertexShader = def + sh.vertexShader
      .replace('#include <common>', `#include <common>\n${PAT}`)
      .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>\n  objectNormal = bRot(objectNormal);`)
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
  transformed = bMorph(transformed);
  vBState = iState;
  vBMisc = iMisc;
  vBUv = uv;
#ifndef BSPECIAL
  vColA = iColA; vColB = iColB; vColC = iColC;
#endif`,
      );
    sh.fragmentShader = def + sh.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_HEAD}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${FRAG_COLOR}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${FRAG_EMIT}`);
  };
  mat.customProgramCacheKey = () => (special ? 'skyshow-env-special' : 'skyshow-env');
}

// ───────────────────────────── geometry ─────────────────────────────

function envelopeGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [new THREE.Vector2(1.7, 0), new THREE.Vector2(2.5, 1.4), new THREE.Vector2(3.6, 3.1), new THREE.Vector2(4.8, 4.7)];
  const a0 = (-46 * Math.PI) / 180;
  const N = 11;
  for (let k = 0; k <= N; k++) {
    const a = a0 + ((Math.PI / 2 - a0) * k) / N;
    pts.push(new THREE.Vector2(Math.max(0.001, ENV_R * Math.cos(a)), ENV_C + ENV_R * Math.sin(a)));
  }
  const g = new THREE.LatheGeometry(pts, 24);
  // uv.y = height fraction (the burn front and the bands run on it)
  const pos = g.getAttribute('position');
  const uv = g.getAttribute('uv');
  for (let i = 0; i < pos.count; i++) uv.setY(i, pos.getY(i) / ENV_H);
  return g;
}

function paint(g: THREE.BufferGeometry, color: THREE.ColorRepresentation | ((x: number, y: number, z: number, c: THREE.Color) => void)): THREE.BufferGeometry {
  const n = g.getAttribute('position').count;
  const col = new Float32Array(n * 3);
  const c = new THREE.Color();
  const pos = g.getAttribute('position');
  for (let i = 0; i < n; i++) {
    if (typeof color === 'function') color(pos.getX(i), pos.getY(i), pos.getZ(i), c);
    else c.set(color);
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

function ell(rx: number, ry: number, rz: number, x: number, y: number, z: number, color: Parameters<typeof paint>[1], w = 18, h = 12): THREE.BufferGeometry {
  const g = new THREE.SphereGeometry(1, w, h);
  g.scale(rx, ry, rz);
  g.translate(x, y, z);
  return paint(g, color);
}

function cyl(r0: number, r1: number, len: number, x: number, y: number, z: number, rx: number, rz: number, color: Parameters<typeof paint>[1], seg = 10): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(r1, r0, len, seg, 1);
  g.rotateX(rx);
  g.rotateZ(rz);
  g.translate(x, y, z);
  return paint(g, color);
}

function box(w: number, h: number, d: number, x: number, y: number, z: number, color: THREE.ColorRepresentation): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  g.translate(x, y, z);
  return paint(g, color);
}

/** uv for the specials: x = angle round the vertical, y = height fraction (the burn front). */
function finish(parts: THREE.BufferGeometry[], H: number): THREE.BufferGeometry {
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  const pos = g.getAttribute('position');
  const uv = g.getAttribute('uv');
  for (let i = 0; i < pos.count; i++) {
    uv.setXY(i, Math.atan2(pos.getZ(i), pos.getX(i)) / (Math.PI * 2) + 0.5, Math.min(1, Math.max(0, pos.getY(i) / H)));
  }
  g.computeBoundingSphere();
  return g;
}

const cHash = (x: number, y: number, z: number) => {
  const s = Math.sin(Math.floor(x / 5.5) * 127.1 + Math.floor(y / 5) * 311.7 + Math.floor(z / 6) * 74.7) * 43758.5453;
  return s - Math.floor(s);
};

function specialGeometry(k: SpecialKind): THREE.BufferGeometry {
  const P: THREE.BufferGeometry[] = [];
  const H = SPECIAL_H[k];
  if (k === 'cow') {
    const hide = (x: number, y: number, z: number, c: THREE.Color) => void c.set(cHash(x + 3, y, z) > 0.6 ? 0x22201e : 0xfbf6ee);
    P.push(ell(9, 9.5, 15, 0, 19, -1, hide));
    P.push(ell(6, 6.5, 7, 0, 25, 15, hide));
    P.push(ell(4.2, 3.3, 3.2, 0, 22.5, 21, 0xf2a7a0));
    P.push(ell(1, 0.9, 0.6, -1.6, 22.8, 24, 0x5a2a2a, 8, 6), ell(1, 0.9, 0.6, 1.6, 22.8, 24, 0x5a2a2a, 8, 6));
    P.push(ell(1.1, 1.1, 0.8, -3, 27.5, 20.5, 0x111111, 8, 6), ell(1.1, 1.1, 0.8, 3, 27.5, 20.5, 0x111111, 8, 6));
    P.push(ell(3.4, 1.4, 1.8, -6.8, 29, 13, 0xfbf6ee, 10, 6), ell(3.4, 1.4, 1.8, 6.8, 29, 13, 0xfbf6ee, 10, 6));
    P.push(cyl(0.9, 0.2, 4, -3.5, 32.5, 13.5, 0, 0.5, 0xfff1c8, 8), cyl(0.9, 0.2, 4, 3.5, 32.5, 13.5, 0, -0.5, 0xfff1c8, 8));
    for (const [x, z] of [[-5, 8], [5, 8], [-5, -9], [5, -9]]) {
      P.push(cyl(2.4, 2.2, 9, x, 8.5, z, 0, 0, hide, 10));
      P.push(cyl(2.5, 2.5, 1.6, x, 3.6, z, 0, 0, 0x2a2420, 10));
    }
    P.push(ell(3.2, 2.6, 3.2, 0, 10.5, -4, 0xf2a7a0, 10, 8));
    P.push(cyl(0.5, 0.35, 10, 0, 17, -17.5, 0.5, 0, 0xfbf6ee, 6), ell(1.4, 2, 1.4, 0, 12.5, -20, 0x22201e, 8, 6));
  } else if (k === 'whale') {
    const skin = (x: number, y: number, z: number, c: THREE.Color) => {
      c.set(y < 18.5 ? 0xd9eef7 : 0x2f6fc0);
      if (y >= 18.5 && cHash(x, y * 2, z) > 0.86) c.set(0x5c95dd);
    };
    P.push(ell(12, 11, 24, 0, 22, 2, skin, 22, 14));
    P.push(ell(4, 2.5, 9, 0, 21, -27, skin, 12, 8));
    P.push(ell(11, 1.6, 4.6, 0, 22, -35, 0x2f6fc0, 14, 6));
    P.push(ell(7, 1.3, 3.4, -12, 17, 6, 0x2f6fc0, 10, 6), ell(7, 1.3, 3.4, 12, 17, 6, 0x2f6fc0, 10, 6));
    P.push(ell(1.6, 1.6, 1, -10.2, 24, 17, 0xffffff, 8, 6), ell(1.6, 1.6, 1, 10.2, 24, 17, 0xffffff, 8, 6));
    P.push(ell(0.8, 0.8, 0.6, -10.8, 24, 18, 0x101418, 8, 6), ell(0.8, 0.8, 0.6, 10.8, 24, 18, 0x101418, 8, 6));
    // the spout: a fountain of white puffs on the head
    P.push(cyl(0.8, 1.4, 4, 0, 34.5, 12, 0, 0, 0xe8f6ff, 8), ell(3, 2, 3, 0, 37, 12, 0xf4fbff, 10, 6), ell(2.2, 1.5, 2.2, -2.6, 36, 12, 0xf4fbff, 8, 6), ell(2.2, 1.5, 2.2, 2.6, 36, 12, 0xf4fbff, 8, 6));
  } else if (k === 'teapot') {
    const china = (x: number, y: number, z: number, c: THREE.Color) => {
      const a = Math.atan2(z, x);
      const band = Math.abs(y - 14) < 2.2 || Math.abs(y - 6.5) < 0.9;
      const flower = Math.sin(a * 8) * Math.sin(y * 0.9) > 0.55;
      c.set(band ? 0x2a5bb8 : flower ? 0x4f86e0 : 0xfbfaf6);
    };
    P.push(ell(12, 10, 12, 0, 14, 0, china, 24, 14));
    P.push(cyl(6.5, 6, 3, 0, 24.5, 0, 0, 0, 0x2a5bb8, 16), ell(1.6, 1.6, 1.6, 0, 27.4, 0, 0xfbfaf6, 8, 6));
    P.push(cyl(2.2, 1.2, 12, 0, 18, 13, -0.95, 0, china, 10));
    const handle = new THREE.TorusGeometry(5, 1.2, 8, 16, Math.PI * 1.2);
    handle.rotateZ(-0.6 * Math.PI);
    handle.rotateY(Math.PI / 2);
    handle.translate(0, 15, -11.5);
    P.push(paint(handle, 0xfbfaf6));
  } else {
    P.push(ell(7.5, 5, 16, -4.2, 14.5, 0, 0xe3a35b, 18, 10), ell(7.5, 5, 16, 4.2, 14.5, 0, 0xe3a35b, 18, 10));
    const dog = (x: number, y: number, z: number, c: THREE.Color) => void c.set(y > 18.6 && Math.abs(x - Math.sin(z * 0.55) * 1.6) < 1.2 ? 0xffd23a : 0xb5452f);
    P.push(ell(4.2, 4.2, 21, 0, 17, 0, dog, 16, 10));
    P.push(ell(1.3, 1.3, 0.8, -3.2, 21.5, 14.5, 0xffffff, 8, 6), ell(1.3, 1.3, 0.8, 3.2, 21.5, 14.5, 0xffffff, 8, 6));
    P.push(ell(0.6, 0.6, 0.5, -3.2, 21.6, 15.2, 0x111111, 6, 4), ell(0.6, 0.6, 0.5, 3.2, 21.6, 15.2, 0x111111, 6, 4));
    // skirt down to the mouth
    P.push(cyl(2, 5, 8, 0, 5, 0, 0, 0, 0xe3a35b, 10));
  }
  return finish(P, H);
}

function basketGeometry(): THREE.BufferGeometry {
  const P: THREE.BufferGeometry[] = [];
  P.push(box(1.4, 1.0, 1.1, 0, 0.5, 0, 0x8a6a3e));
  P.push(box(1.5, 0.12, 1.2, 0, 1.05, 0, 0x4e321d));
  // crew (heads and shoulders over the rim)
  const jackets = [0xd8453b, 0x2f6fc0, 0xf2c14e];
  const at = [[-0.38, 0.22], [0.36, 0.2], [0, -0.3]];
  for (let k = 0; k < 3; k++) {
    P.push(box(0.36, 0.32, 0.24, at[k][0], 1.24, at[k][1], jackets[k]));
    P.push(ell(0.13, 0.15, 0.13, at[k][0], 1.55, at[k][1], 0xe8b48c, 8, 6));
  }
  // uprights, burner frame, burner, flexi load tapes to the mouth
  for (const [x, z] of [[-0.66, -0.5], [0.66, -0.5], [-0.66, 0.5], [0.66, 0.5]]) {
    P.push(box(0.05, 2.3, 0.05, x, 2.2, z, 0x9aa0a8));
    const dx = x * 1.6 - x, dz = z * 2.4 - z;
    const len = Math.sqrt(dx * dx + 1.3 * 1.3 + dz * dz);
    const tape = new THREE.BoxGeometry(0.04, len, 0.04);
    tape.rotateZ(-Math.atan2(dx, 1.3));
    tape.rotateX(Math.atan2(dz, 1.3));
    tape.translate(x + dx / 2, 3.35 + 0.65, z + dz / 2);
    P.push(paint(tape, 0x6b6f76));
  }
  P.push(box(1.36, 0.08, 1.04, 0, 3.35, 0, 0x9aa0a8));
  P.push(cyl(0.34, 0.3, 0.5, 0, 3.62, 0, 0, 0, 0xb8bec6, 10));
  const g = mergeGeometries(P, false)!;
  for (const p of P) p.dispose();
  g.computeBoundingSphere();
  return g;
}

// ───────────────────────────── renderer ─────────────────────────────

const FLAME_VS = `
attribute vec4 iF;
attribute float iH;
varying vec2 vQ;
varying float vH;
void main() {
  vec4 mv = modelViewMatrix * vec4(iF.xyz, 1.0);
  float s = iF.w;
  mv.xy += vec2(position.x * s * 0.6, position.y * s * 1.7);
  vQ = position.xy;
  vH = iH;
  gl_Position = projectionMatrix * mv;
}
`;
const FLAME_FS = `
uniform float uT;
varying vec2 vQ;
varying float vH;
void main() {
  float y = vQ.y;
  float x = vQ.x * 2.0 + sin(y * 7.0 - uT * 23.0) * 0.12 * y;
  float w = (1.05 - y) * (0.75 + 0.25 * sin(y * 11.0 - uT * 31.0));
  float a = smoothstep(w, w * 0.25, abs(x)) * smoothstep(1.0, 0.55, y) * smoothstep(0.0, 0.1, y);
  vec3 col = mix(vec3(1.0, 0.97, 0.8), vec3(1.0, 0.38, 0.05), smoothstep(0.05, 0.8, y));
  col = mix(vec3(0.45, 0.6, 1.0), col, smoothstep(0.0, 0.16, y));
  gl_FragColor = vec4(col * a * vH * 1.6, 1.0);
}
`;

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _c = new THREE.Color();
const NO_EXTRA: THREE.InstancedBufferAttribute[] = [];

/**
 * T1 hook (HEALTH-797): the fiesta runs from the first second 2.6 km north of the city, so its batches were drawn
 * (and counted: ~30k tris on phones) even with the camera facing away. Frustum-cull each batch on the union of its
 * instances (no allocation in three's InstancedMesh.computeBoundingSphere), padded for the shader's inflation sway.
 */
function cullable(mesh: THREE.InstancedMesh): void {
  mesh.computeBoundingSphere();
  const bs = mesh.boundingSphere;
  if (bs) bs.radius += 60; // deflated streamers stretch 1.45× tall, lying envelopes rotate: generous pad
  mesh.frustumCulled = true;
}

interface EnvBatch {
  mesh: THREE.InstancedMesh;
  state: THREE.InstancedBufferAttribute;
  misc: THREE.InstancedBufferAttribute;
  n: number;
  cap: number;
}

export class BalloonRender {
  readonly env: EnvBatch;
  readonly cols: THREE.InstancedBufferAttribute[];
  readonly specials: Record<SpecialKind, EnvBatch>;
  readonly baskets: THREE.InstancedMesh;
  readonly flames: THREE.Mesh;
  private nBasket = 0;
  private readonly basketCap: number;
  private nFlame = 0;
  private readonly flameF: THREE.InstancedBufferAttribute;
  private readonly flameH: THREE.InstancedBufferAttribute;
  private readonly flameGeo: THREE.InstancedBufferGeometry;
  private readonly flameCap: number;
  private readonly envMat: THREE.MeshLambertMaterial;
  private readonly specMat: THREE.MeshLambertMaterial;
  private readonly flameMat: THREE.ShaderMaterial;
  private readonly basketGeo: THREE.BufferGeometry;
  readonly uTime = { value: 0 };

  constructor(private ctx: GameContext, cap: number) {
    const scene = ctx.engine.scene;
    this.envMat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    patchEnvelope(this.envMat, false, ENV_H, ENV_R, this.uTime);
    this.specMat = new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true, side: THREE.DoubleSide });
    patchEnvelope(this.specMat, true, 34, 12, this.uTime);
    const eg = envelopeGeometry();
    this.env = this.batch(eg, this.envMat, cap, 'skyshow-envelopes');
    this.cols = [];
    for (const name of ['iColA', 'iColB', 'iColC']) {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3).setUsage(THREE.DynamicDrawUsage);
      eg.setAttribute(name, a);
      this.cols.push(a);
    }
    const sp = {} as Record<SpecialKind, EnvBatch>;
    for (const k of SPECIALS) sp[k] = this.batch(specialGeometry(k), this.specMat, 6, `skyshow-${k}`);
    this.specials = sp;
    // baskets
    this.basketGeo = basketGeometry();
    const bm = libMaterial('vc.flat', ctx);
    this.basketCap = cap + 24;
    this.baskets = new THREE.InstancedMesh(this.basketGeo, bm, this.basketCap);
    this.baskets.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.prep(this.baskets, 'skyshow-baskets');
    // flames
    this.flameCap = cap * 2 + 64;
    const fg = new THREE.InstancedBufferGeometry();
    fg.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0], 3));
    fg.setIndex([0, 1, 2, 0, 2, 3]);
    this.flameF = new THREE.InstancedBufferAttribute(new Float32Array(this.flameCap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.flameH = new THREE.InstancedBufferAttribute(new Float32Array(this.flameCap), 1).setUsage(THREE.DynamicDrawUsage);
    fg.setAttribute('iF', this.flameF);
    fg.setAttribute('iH', this.flameH);
    fg.instanceCount = 0;
    this.flameGeo = fg;
    this.flameMat = new THREE.ShaderMaterial({
      vertexShader: FLAME_VS, fragmentShader: FLAME_FS, uniforms: { uT: this.uTime },
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    });
    this.flames = new THREE.Mesh(fg, this.flameMat);
    this.prep(this.flames, 'skyshow-flames');
    this.flames.renderOrder = 7;
    scene.add(this.env.mesh, this.baskets, this.flames);
    for (const k of SPECIALS) scene.add(this.specials[k].mesh);
    warmMaterials(ctx, [
      { material: this.envMat, instanced: true, geometry: eg },
      { material: this.specMat, instanced: true, geometry: this.specials.cow.mesh.geometry },
      { material: bm, instanced: true, geometry: this.basketGeo },
      { material: this.flameMat, geometry: fg },
    ]);
  }

  private prep(o: THREE.Object3D, name: string): void {
    o.name = name;
    o.frustumCulled = false;
    o.userData.noOriginShift = true;
    o.userData.owner = 'skyshow';
    o.visible = false;
    o.castShadow = false;
    o.receiveShadow = false;
  }

  private batch(g: THREE.BufferGeometry, mat: THREE.Material, cap: number, name: string): EnvBatch {
    const state = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    const misc = new THREE.InstancedBufferAttribute(new Float32Array(cap * 2), 2).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iState', state);
    g.setAttribute('iMisc', misc);
    const mesh = new THREE.InstancedMesh(g, mat, cap);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    this.prep(mesh, name);
    return { mesh, state, misc, n: 0, cap };
  }

  begin(): void {
    this.uTime.value = GLOBAL_UNIFORMS.uTime.value;
    this.env.n = 0;
    for (const k of SPECIALS) this.specials[k].n = 0;
    this.nBasket = 0;
    this.nFlame = 0;
  }

  /** LOCAL position of the mouth (x, y, z), yaw, scale; tilt (rad, falling basket) about the local X axis. */
  private put(b: EnvBatch, x: number, y: number, z: number, yaw: number, scale: number, tilt: number, inflate: number, deflate: number, glow: number, burn: number, pat: number, seed: number): number {
    const i = b.n;
    if (i >= b.cap) return -1;
    b.n++;
    _p.set(x, y, z);
    _e.set(tilt, yaw, 0);
    _q.setFromEuler(_e);
    _s.setScalar(scale);
    _m.compose(_p, _q, _s);
    b.mesh.setMatrixAt(i, _m);
    const st = b.state.array as Float32Array;
    st[i * 4] = inflate;
    st[i * 4 + 1] = deflate;
    st[i * 4 + 2] = glow;
    st[i * 4 + 3] = burn;
    const mi = b.misc.array as Float32Array;
    mi[i * 2] = pat;
    mi[i * 2 + 1] = seed;
    return i;
  }

  envelope(x: number, y: number, z: number, yaw: number, scale: number, tilt: number, inflate: number, deflate: number, glow: number, burn: number, pat: number, seed: number, cA: number, cB: number, cC: number): void {
    const i = this.put(this.env, x, y, z, yaw, scale, tilt, inflate, deflate, glow, burn, pat, seed);
    if (i < 0) return;
    for (let k = 0; k < 3; k++) {
      _c.setHex(k === 0 ? cA : k === 1 ? cB : cC); // T1 hook (HEALTH-797): no per-balloon array per frame
      const a = this.cols[k].array as Float32Array;
      a[i * 3] = _c.r;
      a[i * 3 + 1] = _c.g;
      a[i * 3 + 2] = _c.b;
    }
  }

  special(k: SpecialKind, x: number, y: number, z: number, yaw: number, scale: number, tilt: number, inflate: number, deflate: number, glow: number, burn: number, seed: number): void {
    this.put(this.specials[k], x, y, z, yaw, scale, tilt, inflate, deflate, glow, burn, 0, seed);
  }

  basket(x: number, y: number, z: number, yaw: number, tilt: number): void {
    const i = this.nBasket;
    if (i >= this.basketCap) return;
    this.nBasket++;
    _p.set(x, y, z);
    _e.set(tilt, yaw, tilt * 0.6);
    _q.setFromEuler(_e);
    _s.setScalar(1);
    _m.compose(_p, _q, _s);
    this.baskets.setMatrixAt(i, _m);
  }

  flame(x: number, y: number, z: number, size: number, heat: number): void {
    const i = this.nFlame;
    if (i >= this.flameCap || heat <= 0.01) return;
    this.nFlame++;
    const f = this.flameF.array as Float32Array;
    f[i * 4] = x;
    f[i * 4 + 1] = y;
    f[i * 4 + 2] = z;
    f[i * 4 + 3] = size;
    (this.flameH.array as Float32Array)[i] = Math.min(1.5, heat);
  }

  private flush(b: EnvBatch, extra: THREE.InstancedBufferAttribute[] = NO_EXTRA): void {
    b.mesh.count = b.n;
    b.mesh.visible = b.n > 0;
    if (!b.n) return;
    b.mesh.instanceMatrix.needsUpdate = true;
    b.state.needsUpdate = true;
    b.misc.needsUpdate = true;
    for (const a of extra) a.needsUpdate = true;
    cullable(b.mesh);
  }

  end(): void {
    this.flush(this.env, this.cols);
    for (const k of SPECIALS) this.flush(this.specials[k]);
    this.baskets.count = this.nBasket;
    this.baskets.visible = this.nBasket > 0;
    if (this.nBasket) {
      this.baskets.instanceMatrix.needsUpdate = true;
      cullable(this.baskets);
    }
    this.flameGeo.instanceCount = this.nFlame;
    this.flames.visible = this.nFlame > 0;
    if (this.nFlame) {
      this.flameF.needsUpdate = true;
      this.flameH.needsUpdate = true;
    }
  }

  dispose(): void {
    const objs: THREE.Object3D[] = [this.env.mesh, this.baskets, this.flames];
    for (const k of SPECIALS) objs.push(this.specials[k].mesh);
    for (const o of objs) o.removeFromParent();
    this.env.mesh.geometry.dispose();
    for (const k of SPECIALS) this.specials[k].mesh.geometry.dispose();
    this.basketGeo.dispose();
    this.flameGeo.dispose();
    this.flameMat.dispose();
    // envMat / specMat: their programs may be shared by nothing else; dispose with the feature
    this.envMat.dispose();
    this.specMat.dispose();
  }
}
