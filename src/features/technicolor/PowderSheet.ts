import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';

/**
 * T8-N05 · the festival's powder sheet: a whole crowd throws at once. ONE instanced draw of soft camera-facing puffs
 * (ring buffer, desktop 1536 / phone 384), each rising from its thrower, blooming and fading on the GPU (no CPU work
 * per frame). The mesh is a top-level scene child (core shifts it); instance positions are relative to it.
 */

const VERT = /* glsl */ `
attribute vec4 aB; // x, y, z (mesh space), seed
attribute vec4 aC; // colour (linear), birth
attribute vec4 aS; // size, rise m/s, life s, drift
uniform float uT;
varying vec2 vUv;
varying vec4 vC;
varying float vSeed;
varying float vD;
varying float vY;
void main() {
  float age = uT - aC.w;
  if (age < 0.0 || age > aS.z) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float k = age / aS.z;
  vec3 p = aB.xyz;
  p.y += aS.y * (1.0 - exp(-age * 1.1)) / 1.1;
  float sd = aB.w * 6.2831;
  p.x += sin(sd + age * 0.7) * aS.w * k;
  p.z += cos(sd * 1.3 + age * 0.6) * aS.w * k;
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vec4 mv = viewMatrix * wp;
  float size = aS.x * (0.35 + 0.9 * sqrt(k));
  mv.xy += position.xy * size;
  vD = length(mv.xyz);
  vY = wp.y;
  gl_Position = projectionMatrix * mv;
  vUv = position.xy;
  float a = smoothstep(0.0, 0.12, age) * (1.0 - smoothstep(0.45, 1.0, k));
  vC = vec4(aC.rgb, a);
  vSeed = aB.w;
}
`;

const FRAG = /* glsl */ `
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogFar;
${HAZE_AMOUNT_PARS}
varying vec2 vUv;
varying vec4 vC;
varying float vSeed;
varying float vD;
varying float vY;
float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  float r = length(vUv);
  float n = vn(vUv * 3.0 + vSeed * 17.0) * 0.6 + vn(vUv * 7.0 - vSeed * 5.0) * 0.4;
  float a = vC.a * (1.0 - smoothstep(0.35 + 0.35 * n, 1.0, r)) * (0.55 + 0.45 * n);
  if (a < 0.01) discard;
  vec3 col = vC.rgb * (0.85 + 0.3 * n) * mix(1.0, 0.35, uNight) + vC.rgb * 0.35 * uNight;
  float hz = hazeAmount(vD, cameraPosition.y, vY, uFogFar);
  col = mix(col, uFogColor, hz);
  gl_FragColor = vec4(col, a * 0.85 * (1.0 - 0.6 * hz));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const _c = new THREE.Color();

export class PowderSheet {
  readonly mesh: THREE.Mesh;
  private geo: THREE.InstancedBufferGeometry;
  private mat: THREE.ShaderMaterial;
  private aB: THREE.InstancedBufferAttribute;
  private aC: THREE.InstancedBufferAttribute;
  private aS: THREE.InstancedBufferAttribute;
  private readonly cap: number;
  private head = 0;
  private filled = 0;
  private lo = Infinity;
  private hi = -1;
  private readonly uT = { value: 0 };
  /** Puffs thrown (stats). */
  thrown = 0;

  constructor(private ctx: GameContext, mobile: boolean) {
    this.cap = mobile ? 384 : 1536;
    const q = new THREE.PlaneGeometry(2, 2);
    const g = new THREE.InstancedBufferGeometry();
    g.setIndex(q.getIndex());
    g.setAttribute('position', q.getAttribute('position'));
    q.dispose();
    const mk = () => new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aB = mk();
    this.aC = mk();
    this.aS = mk();
    g.setAttribute('aB', this.aB);
    g.setAttribute('aC', this.aC);
    g.setAttribute('aS', this.aS);
    g.instanceCount = 0;
    this.geo = g;
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'technicolor-powder',
      uniforms: { uT: this.uT, uNight: G.uNight, uFogColor: G.uFogColor, uFogFar: G.uFogFar, uTHaze: HORIZON_UNIFORMS.uTHaze, uHHaze: HORIZON_UNIFORMS.uHHaze },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
    });
    const m = new THREE.Mesh(g, this.mat);
    m.name = 'technicolor-powder';
    m.frustumCulled = false;
    m.renderOrder = 4;
    m.userData.owner = 'technicolor';
    m.raycast = () => {};
    this.mesh = m;
    ctx.engine.scene.add(m);
    warmMaterials(ctx, [{ material: this.mat, geometry: g }]);
  }

  /**
   * n puffs over a rect (LOCAL centre x, y, z; half sizes hw × hd; yaw) rising `rise` m/s, in the given colours.
   * yAt (optional) = the ground under each puff.
   */
  burst(x: number, y: number, z: number, hw: number, hd: number, yaw: number, n: number, colors: readonly number[], rise = 6, size = 3, life = 5, yAt?: (x: number, z: number) => number): void {
    const B = this.aB.array as Float32Array, C = this.aC.array as Float32Array, S = this.aS.array as Float32Array;
    const mp = this.mesh.position;
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    for (let i = 0; i < n; i++) {
      const s = this.head;
      this.head = (this.head + 1) % this.cap;
      if (this.filled < this.cap) this.filled++;
      const u = (Math.random() * 2 - 1) * hw, v = (Math.random() * 2 - 1) * hd;
      const px = x + u * cy + v * sy, pz = z - u * sy + v * cy;
      const py = yAt ? yAt(px, pz) : y;
      const j = s * 4;
      B[j] = px - mp.x;
      B[j + 1] = py + 1.6 + Math.random() * 0.8 - mp.y;
      B[j + 2] = pz - mp.z;
      B[j + 3] = Math.random();
      _c.setHex(colors[Math.floor(Math.random() * colors.length)] ?? 0xffffff);
      C[j] = _c.r;
      C[j + 1] = _c.g;
      C[j + 2] = _c.b;
      C[j + 3] = this.uT.value + Math.random() * 0.25;
      S[j] = size * (0.7 + 0.6 * Math.random());
      S[j + 1] = rise * (0.6 + 0.8 * Math.random());
      S[j + 2] = life * (0.75 + 0.5 * Math.random());
      S[j + 3] = 1 + Math.random() * 2.5;
      if (s < this.lo) this.lo = s;
      if (s > this.hi) this.hi = s;
    }
    this.thrown += n;
    // a wrap-around burst dirties the whole ring
    if (n >= this.cap) {
      this.lo = 0;
      this.hi = this.cap - 1;
    }
    this.geo.instanceCount = this.filled;
  }

  update(dt: number): void {
    this.uT.value += dt;
    if (this.hi >= this.lo) {
      const start = this.lo * 4, count = (this.hi - this.lo + 1) * 4;
      setUpdateRange(this.aB, count, start);
      setUpdateRange(this.aC, count, start);
      setUpdateRange(this.aS, count, start);
      this.lo = Infinity;
      this.hi = -1;
    }
  }

  clear(): void {
    this.filled = 0;
    this.head = 0;
    this.geo.instanceCount = 0;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
