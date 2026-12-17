import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../../core/uniforms';

/**
 * F16 · meteor shower streaks: ONE instanced mesh of sky-space quads (max 24 alive), animated entirely on the GPU from
 * per-instance attributes written once at spawn (start / end directions, start time, duration, brightness, kind):
 * no per-frame CPU work. Drawn on a sphere of 0.85 × camera.far around the camera (onBeforeRender), additive.
 * Kinds: 0 streak (white-green head, fading tail), 1 bolide (bright, wide), 2 train (the glowing trail a bolide leaves,
 * the whole path fading over seconds).
 */

const VERT = /* glsl */ `
uniform float uTime;
uniform float uR;
attribute vec3 aFrom;
attribute vec3 aTo;
attribute vec4 aInfo; // t0, duration, brightness, kind
varying float vAlong;
varying float vAcross;
varying float vB;
varying float vKind;
varying float vFade;
void main() {
  float p = (uTime - aInfo.x) / max(aInfo.y, 1e-3);
  float kind = aInfo.w;
  vKind = kind;
  vAlong = position.x;
  vAcross = position.y;
  vB = aInfo.z;
  if (p < 0.0 || p > 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vFade = 0.0; return; }
  vec3 head;
  vec3 tail;
  if (kind > 1.5) {
    head = aTo; tail = aFrom;
    vFade = (1.0 - p) * (1.0 - p);
  } else {
    float len = kind > 0.5 ? 0.35 : 0.25;
    head = normalize(mix(aFrom, aTo, p));
    tail = normalize(mix(aFrom, aTo, max(0.0, p - len)));
    vFade = smoothstep(0.0, 0.08, p) * (1.0 - smoothstep(0.75, 1.0, p));
  }
  vec3 d = normalize(mix(tail, head, position.x));
  vec3 camPos = cameraPosition;
  vec3 along = head - tail;
  vec3 across = normalize(cross(along + vec3(1e-5, 0.0, 0.0), d));
  float w = (kind > 1.5 ? 0.0016 : kind > 0.5 ? 0.0022 : 0.0009) * uR;
  vec3 wp = camPos + d * uR + across * position.y * w;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const FRAG = /* glsl */ `
varying float vAlong;
varying float vAcross;
varying float vB;
varying float vKind;
varying float vFade;
void main() {
  float across = 1.0 - abs(vAcross);
  float a = across * across * vFade * vB;
  vec3 c;
  if (vKind > 1.5) {
    c = vec3(0.5, 0.9, 0.7) * 0.5;
  } else {
    a *= pow(vAlong, 1.6);
    c = mix(vec3(0.55, 1.0, 0.7), vec3(1.0, 1.0, 0.95), smoothstep(0.75, 1.0, vAlong));
    c *= vKind > 0.5 ? 6.0 : 2.4;
  }
  if (a < 0.002) discard;
  gl_FragColor = vec4(c * a, 1.0);
}
`;

export const METEOR_MAX = 24;

export class Meteors {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private from: THREE.InstancedBufferAttribute;
  private to: THREE.InstancedBufferAttribute;
  private info: THREE.InstancedBufferAttribute;
  private next = 0;
  private cap = METEOR_MAX;
  /** Streaks spawned in the last 60 s (agent state). */
  private times: number[] = [];

  constructor() {
    const base = new THREE.PlaneGeometry(1, 2, 6, 1);
    base.translate(0.5, 0, 0);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = base.index;
    geo.setAttribute('position', base.getAttribute('position'));
    this.from = new THREE.InstancedBufferAttribute(new Float32Array(METEOR_MAX * 3), 3);
    this.to = new THREE.InstancedBufferAttribute(new Float32Array(METEOR_MAX * 3), 3);
    this.info = new THREE.InstancedBufferAttribute(new Float32Array(METEOR_MAX * 4).fill(-1e6), 4);
    for (const a of [this.from, this.to, this.info]) a.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aFrom', this.from);
    geo.setAttribute('aTo', this.to);
    geo.setAttribute('aInfo', this.info);
    geo.instanceCount = METEOR_MAX;
    this.material = new THREE.ShaderMaterial({
      name: 'env.meteors',
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uR: { value: 1000 } },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = 'env.meteors';
    this.mesh.userData.owner = 'env';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1001;
    this.mesh.visible = false;
    this.mesh.onBeforeRender = (_r, _s, camera) => {
      this.material.uniforms.uR.value = ((camera as THREE.PerspectiveCamera).far || 1000) * 0.85;
    };
  }

  setCap(n: number): void {
    this.cap = Math.max(1, Math.min(METEOR_MAX, n));
  }

  /** Spawn one: from / to = unit sky directions, start now (uTime), dur s, kind 0 streak / 1 bolide / 2 train. */
  spawn(from: THREE.Vector3, to: THREE.Vector3, dur: number, bright: number, kind: number, delay = 0): void {
    const i = this.next;
    this.next = (this.next + 1) % this.cap;
    const t = GLOBAL_UNIFORMS.uTime.value + delay;
    this.from.setXYZ(i, from.x, from.y, from.z);
    this.to.setXYZ(i, to.x, to.y, to.z);
    this.info.setXYZW(i, t, dur, bright, kind);
    this.from.needsUpdate = true;
    this.to.needsUpdate = true;
    this.info.needsUpdate = true;
    if (kind === 0 || kind === 1) {
      this.times.push(t);
      if (this.times.length > 200) this.times.shift();
    }
  }

  /** Streaks in the last minute. */
  perMinute(): number {
    const now = GLOBAL_UNIFORMS.uTime.value;
    let n = 0;
    for (const t of this.times) if (now - t < 60) n++;
    return n;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
