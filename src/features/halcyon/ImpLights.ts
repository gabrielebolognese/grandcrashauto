import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { DECK_HW, DECK_Y, DECK_Z0, DECK_Z1, ISLAND, PODS } from './model';

/**
 * T7-N02-b · the far Halcyon at night: ~70 light dots on the impostor (one Points draw, only while it is dark): red
 * port / green starboard nav lights, butter deck-edge rows, the blue centreline the spec asked for, a white island
 * strobe, red beacons on every fan pod (they go dark when the pod burns or tears off) and a slow red belly beacon.
 * Ship frame (+Z bow, +X port). Attributes: aCol, aKind (0 steady, 1 strobe, 2 beacon), aPod (−1 or the pod).
 */

const VS = /* glsl */ `
attribute vec3 aCol;
attribute float aKind;
attribute float aPod;
uniform float uTime;
uniform float uNight;
uniform float uPx;
uniform float uPod[6];
varying vec3 vCol;
varying float vA;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  float a = smoothstep(0.12, 0.6, uNight);
  float ph = fract(uTime * (aKind > 1.5 ? 0.75 : 0.9) + position.z * 0.0031 + aPod * 0.17);
  float size = uPx;
  if (aKind > 0.5 && aKind < 1.5) { a *= step(ph, 0.07); size *= 1.8; }
  else if (aKind > 1.5) { a *= 0.15 + 0.85 * smoothstep(0.0, 0.12, ph) * (1.0 - smoothstep(0.25, 0.55, ph)); size *= 1.3; }
  if (aPod > -0.5) a *= uPod[int(aPod + 0.5)];
  vA = a;
  vCol = aCol;
  gl_PointSize = size;
  if (a < 0.01) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}`;

const FS = /* glsl */ `
varying vec3 vCol;
varying float vA;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float k = smoothstep(0.5, 0.05, length(c));
  gl_FragColor = vec4(vCol * (k * vA * 2.2), k * vA);
}`;

export function buildImpLights(): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const kind: number[] = [];
  const pod: number[] = [];
  const add = (x: number, y: number, z: number, r: number, g: number, b: number, k: number, p = -1) => {
    pos.push(x, y, z);
    col.push(r, g, b);
    kind.push(k);
    pod.push(p);
  };
  // deck edges (butter, dim) + nav lights at the corners (port red, starboard green)
  for (let z = DECK_Z0 + 12; z <= 150; z += 36) {
    add(DECK_HW - 1, DECK_Y + 0.5, z, 0.9, 0.72, 0.38, 0);
    add(-DECK_HW + 1, DECK_Y + 0.5, z, 0.9, 0.72, 0.38, 0);
  }
  add(DECK_HW, DECK_Y + 1, 150, 1, 0.12, 0.08, 0);
  add(DECK_HW, DECK_Y + 1, DECK_Z0 + 6, 1, 0.12, 0.08, 0);
  add(-DECK_HW, DECK_Y + 1, 150, 0.1, 1, 0.3, 0);
  add(-DECK_HW, DECK_Y + 1, DECK_Z0 + 6, 0.1, 1, 0.3, 0);
  // blue centreline + bow / stern whites
  for (let z = DECK_Z0 + 8; z <= 140; z += 28) add(2, DECK_Y + 0.4, z, 0.35, 0.6, 1, 0);
  add(0, DECK_Y + 1, DECK_Z1 - 2, 1, 0.95, 0.85, 0);
  add(0, DECK_Y + 1, DECK_Z0 - 1, 1, 0.95, 0.85, 0);
  // island: white strobe on the mast, red beacon, lit bridge windows
  const ix = (ISLAND.x0 + ISLAND.x1) / 2;
  add(ix, ISLAND.top + 4, 4, 1, 1, 1, 1);
  add(ix, ISLAND.top + 1, -14, 1, 0.15, 0.1, 2);
  for (let z = ISLAND.z0 + 6; z < ISLAND.z1; z += 9) add(ISLAND.x1 + 0.5, ISLAND.top - 8, z, 1, 0.85, 0.55, 0);
  // pods: a red beacon on top + a white strobe on the outboard tip (dark once the pod is gone)
  PODS.forEach((p, i) => {
    add(p.x, p.y + 6, p.z, 1, 0.15, 0.1, 2, i);
    add(p.x + Math.sign(p.x) * 13, p.y, p.z - 20, 1, 1, 1, 1, i);
  });
  // belly beacon
  add(0, -23, 0, 1, 0.12, 0.08, 2);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aCol', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('aKind', new THREE.Float32BufferAttribute(kind, 1));
  g.setAttribute('aPod', new THREE.Float32BufferAttribute(pod, 1));
  g.computeBoundingSphere();
  return g;
}

/** One per ship (its own pod mask); the program is shared (same source). */
export function impLightMaterial(px: number): THREE.ShaderMaterial {
  const m = new THREE.ShaderMaterial({
    vertexShader: VS,
    fragmentShader: FS,
    uniforms: {
      uTime: GLOBAL_UNIFORMS.uTime,
      uNight: GLOBAL_UNIFORMS.uNight,
      uPx: { value: px },
      uPod: { value: [1, 1, 1, 1, 1, 1] },
    },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    fog: false,
  });
  m.name = 'halcyon-implights';
  return m;
}
