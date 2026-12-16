import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import { CLONES } from './config';

const VERT = /* glsl */ `
attribute float aA;
attribute float aU;
attribute float aS;
varying float vA;
varying float vU;
varying float vS;
void main() {
  vA = aA;
  vU = aU;
  vS = aS;
  gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
}`;

const FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uGlow;
varying float vA;
varying float vU;
varying float vS;
void main() {
  float edge = 1.0 - abs(vS);
  float a = vA * pow(1.0 - vU, 1.6) * (0.25 + 0.75 * edge * edge);
  vec3 core = mix(uColor, vec3(1.0), edge * edge * (1.0 - vU) * 0.7);
  gl_FragColor = vec4(core * a * uGlow, a);
}`;

const _t = new THREE.Vector3();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();

/**
 * Y12 · the swarm's glowing ki trails: ONE ribbon mesh for every clone (camera-facing strips of `trailPts` points per
 * clone, head = the live position, the rest sampled every `trailEvery` s of game time). One draw call, additive,
 * LOCAL positions in our own arrays (noOriginShift + `shift()`).
 */
export class Trails {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly geometry: THREE.BufferGeometry;
  private readonly P: number;
  private readonly pts: Float32Array;
  private readonly on: Uint8Array;
  private readonly alpha: Float32Array;
  private readonly pos: THREE.BufferAttribute;
  private readonly aA: THREE.BufferAttribute;
  private sampleT = 0;
  private used = 0;

  constructor(private readonly cap: number) {
    const P = (this.P = Math.max(3, Math.round(CLONES.trailPts)));
    const nv = cap * P * 2;
    this.pts = new Float32Array(cap * P * 3);
    this.on = new Uint8Array(cap);
    this.alpha = new Float32Array(cap);
    const g = new THREE.BufferGeometry();
    this.pos = new THREE.BufferAttribute(new Float32Array(nv * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.aA = new THREE.BufferAttribute(new Float32Array(nv), 1).setUsage(THREE.DynamicDrawUsage);
    const u = new Float32Array(nv);
    const s = new Float32Array(nv);
    for (let c = 0; c < cap; c++)
      for (let k = 0; k < P; k++) {
        const v = (c * P + k) * 2;
        u[v] = u[v + 1] = k / (P - 1);
        s[v] = -1;
        s[v + 1] = 1;
      }
    const idx: number[] = [];
    for (let c = 0; c < cap; c++)
      for (let k = 0; k < P - 1; k++) {
        const a = (c * P + k) * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    g.setAttribute('position', this.pos);
    g.setAttribute('aA', this.aA);
    g.setAttribute('aU', new THREE.BufferAttribute(u, 1));
    g.setAttribute('aS', new THREE.BufferAttribute(s, 1));
    g.setIndex(idx);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.geometry = g;
    this.material = new THREE.ShaderMaterial({
      name: 'clones-trails',
      uniforms: { uColor: { value: new THREE.Color(1, 0.86, 0.5) }, uGlow: { value: 1.6 } },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.name = 'clones-trails';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 11.5;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'clones';
  }

  setColor(c: readonly number[]): void {
    (this.material.uniforms.uColor.value as THREE.Color).setRGB(c[0], c[1], c[2]);
  }

  /** Start / restart clone i's trail at a point (all points collapsed there). */
  start(i: number, x: number, y: number, z: number): void {
    const b = i * this.P * 3;
    for (let k = 0; k < this.P; k++) {
      this.pts[b + k * 3] = x;
      this.pts[b + k * 3 + 1] = y;
      this.pts[b + k * 3 + 2] = z;
    }
    this.on[i] = 1;
  }

  stop(i: number): void {
    this.on[i] = 0;
  }

  /** Head of clone i this frame + its brightness 0..1 (0 = the tail still drains, nothing new). */
  head(i: number, x: number, y: number, z: number, a: number): void {
    if (!this.on[i]) return;
    const b = i * this.P * 3;
    this.pts[b] = x;
    this.pts[b + 1] = y;
    this.pts[b + 2] = z;
    this.alpha[i] = a;
  }

  shift(dx: number, dz: number): void {
    const p = this.pts;
    for (let i = 0; i < p.length; i += 3) {
      p[i] -= dx;
      p[i + 2] -= dz;
    }
  }

  clear(): void {
    this.on.fill(0);
    this.mesh.visible = false;
  }

  /** Per frame: sample (game time), rebuild the strips of the first n clones facing the camera. */
  update(dt: number, n: number, cam: THREE.Vector3): void {
    const P = this.P;
    const p = this.pts;
    this.sampleT -= dt;
    const sample = this.sampleT <= 0;
    if (sample) this.sampleT = CLONES.trailEvery;
    const pos = this.pos.array as Float32Array;
    const aa = this.aA.array as Float32Array;
    const W = CLONES.trailWidth;
    let any = false;
    for (let c = 0; c < n; c++) {
      const b = c * P * 3;
      const vb = c * P * 2;
      if (!this.on[c]) {
        for (let k = 0; k < P * 2; k++) aa[vb + k] = 0;
        continue;
      }
      if (sample) p.copyWithin(b + 3, b, b + (P - 1) * 3);
      const a = this.alpha[c];
      any = true;
      for (let k = 0; k < P; k++) {
        const o = b + k * 3;
        const k2 = k < P - 1 ? o + 3 : o - 3;
        _t.set(p[o] - p[k2], p[o + 1] - p[k2 + 1], p[o + 2] - p[k2 + 2]);
        if (k === P - 1) _t.negate();
        _v.set(cam.x - p[o], cam.y - p[o + 1], cam.z - p[o + 2]);
        _s.crossVectors(_t, _v);
        const l = _s.length();
        const w = W * (1 - (k / (P - 1)) * 0.85);
        if (l > 1e-6) _s.multiplyScalar(w / l);
        else _s.set(w, 0, 0);
        const v = (vb + k * 2) * 3;
        pos[v] = p[o] - _s.x;
        pos[v + 1] = p[o + 1] - _s.y;
        pos[v + 2] = p[o + 2] - _s.z;
        pos[v + 3] = p[o] + _s.x;
        pos[v + 4] = p[o + 1] + _s.y;
        pos[v + 5] = p[o + 2] + _s.z;
        aa[vb + k * 2] = aa[vb + k * 2 + 1] = a;
      }
    }
    const nn = Math.max(n, this.used);
    this.used = n;
    this.mesh.visible = any;
    if (!any && nn === 0) return;
    setUpdateRange(this.pos, nn * P * 2 * 3);
    setUpdateRange(this.aA, nn * P * 2);
    this.geometry.setDrawRange(0, Math.max(n, 1) * (P - 1) * 6);
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}
