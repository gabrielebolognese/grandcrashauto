import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { SQ, SQUASH_GLSL } from './squash';

/**
 * T7-N09 · ONE draw call for every soft sprite of the raid: flak puffs (dark smoke), burst flashes, the glow of a coned
 * plane, balloon fires, falling impostor bombers' fire trails. Premultiplied-alpha blending: smoke = alpha, glows =
 * pure additive (alpha 0) in the same mesh. Positions LOCAL, rebuilt every frame by the owners (begin → add → end),
 * radially squashed in the shader so 3 km-high bursts stay inside the far plane.
 */
const VERT = /* glsl */ `
attribute vec4 iPos;
attribute vec4 iCol;
attribute vec2 iK;
varying vec2 vUv;
varying vec4 vCol;
varying vec2 vK;
${SQUASH_GLSL}
void main() {
  vec4 mv = viewMatrix * vec4(iPos.xyz, 1.0);
  float d = max(1.0, length(mv.xyz));
  vec4 m2 = sqMv(mv);
  float k = length(m2.xyz) / d;
  float a = iK.y * 6.2831;
  float c = cos(a), s = sin(a);
  vec2 q = vec2(c * position.x - s * position.y, s * position.x + c * position.y);
  m2.xy += q * iPos.w * k;
  gl_Position = projectionMatrix * m2;
  vUv = position.xy * 2.0;
  vCol = iCol;
  vK = iK;
}
`;

const FRAG = /* glsl */ `
varying vec2 vUv;
varying vec4 vCol;
varying vec2 vK;
float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  float r = length(vUv);
  if (r > 1.0) discard;
  if (vK.x < 0.5) {
    // smoke: a lumpy soft ball
    float n = vn(vUv * 2.7 + vK.y * 17.0) * 0.6 + vn(vUv * 5.3 - vK.y * 9.0) * 0.4;
    float a = smoothstep(1.0, 0.25, r + (n - 0.5) * 0.55) * vCol.a;
    if (a < 0.004) discard;
    gl_FragColor = vec4(vCol.rgb * a, a);
  } else {
    float g = exp(-r * r * 4.5) * vCol.a;
    gl_FragColor = vec4(vCol.rgb * g, 0.0);
  }
}
`;

export class Sprites {
  readonly mesh: THREE.Mesh;
  private geo: THREE.InstancedBufferGeometry;
  private P: Float32Array;
  private C: Float32Array;
  private K: Float32Array;
  private aP: THREE.InstancedBufferAttribute;
  private aC: THREE.InstancedBufferAttribute;
  private aK: THREE.InstancedBufferAttribute;
  readonly material: THREE.ShaderMaterial;
  n = 0;

  constructor(ctx: GameContext, readonly cap: number) {
    const base = new THREE.PlaneGeometry(1, 1);
    const g = new THREE.InstancedBufferGeometry();
    g.index = base.index;
    g.setAttribute('position', base.getAttribute('position'));
    this.P = new Float32Array(cap * 4);
    this.C = new Float32Array(cap * 4);
    this.K = new Float32Array(cap * 2);
    this.aP = new THREE.InstancedBufferAttribute(this.P, 4).setUsage(THREE.DynamicDrawUsage);
    this.aC = new THREE.InstancedBufferAttribute(this.C, 4).setUsage(THREE.DynamicDrawUsage);
    this.aK = new THREE.InstancedBufferAttribute(this.K, 2).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iPos', this.aP);
    g.setAttribute('iCol', this.aC);
    g.setAttribute('iK', this.aK);
    g.instanceCount = 0;
    this.geo = g;
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uSq: SQ, uTime: GLOBAL_UNIFORMS.uTime },
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      fog: false,
    });
    const m = new THREE.Mesh(g, this.material);
    m.name = 'searchlight:sprites';
    m.frustumCulled = false;
    m.renderOrder = 6;
    m.userData.noOriginShift = true;
    m.userData.owner = 'searchlight';
    m.visible = false;
    this.mesh = m;
    ctx.engine.scene.add(m);
  }

  begin(): void {
    this.n = 0;
  }

  /** A smoke ball (alpha blended). */
  smoke(x: number, y: number, z: number, size: number, r: number, g: number, b: number, a: number, seed: number): void {
    this.put(x, y, z, size, r, g, b, a, 0, seed);
  }

  /** An additive glow (colours may exceed 1 for bloom). */
  glow(x: number, y: number, z: number, size: number, r: number, g: number, b: number, a: number): void {
    this.put(x, y, z, size, r, g, b, a, 1, 0);
  }

  private put(x: number, y: number, z: number, size: number, r: number, g: number, b: number, a: number, mode: number, seed: number): void {
    const i = this.n;
    if (i >= this.cap || !(size > 0.01) || !(a > 0.002)) return;
    this.n = i + 1;
    const P = this.P, C = this.C, K = this.K;
    P[i * 4] = x;
    P[i * 4 + 1] = y;
    P[i * 4 + 2] = z;
    P[i * 4 + 3] = size;
    C[i * 4] = r;
    C[i * 4 + 1] = g;
    C[i * 4 + 2] = b;
    C[i * 4 + 3] = a;
    K[i * 2] = mode;
    K[i * 2 + 1] = seed;
  }

  end(): void {
    const n = this.n;
    this.geo.instanceCount = n;
    this.mesh.visible = n > 0;
    if (!n) return;
    setUpdateRange(this.aP, n * 4);
    setUpdateRange(this.aC, n * 4);
    setUpdateRange(this.aK, n * 2);
    this.aP.needsUpdate = true;
    this.aC.needsUpdate = true;
    this.aK.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.material.dispose();
  }
}
