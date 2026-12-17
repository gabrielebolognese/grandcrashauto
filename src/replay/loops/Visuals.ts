import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import { LOOPS } from '../../features/timeloops/config';

/**
 * T2-N03 · what marks a past self: ONE ghost-ribbon mesh (a camera-facing strip per self in its take colour, trailing
 * while it is on rails) and ONE instanced ring per self (a hologram halo under it, flashing white and fading once it
 * is knocked off: it is "real" now). Two draw calls for all eight. LOCAL positions in our own arrays (noOriginShift
 * + `shift()`).
 */

const VERT = /* glsl */ `
attribute float aA;
attribute float aU;
attribute float aS;
attribute vec3 aC;
varying float vA;
varying float vU;
varying float vS;
varying vec3 vC;
void main() {
  vA = aA;
  vU = aU;
  vS = aS;
  vC = aC;
  gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
}`;

const FRAG = /* glsl */ `
varying float vA;
varying float vU;
varying float vS;
varying vec3 vC;
void main() {
  float edge = 1.0 - abs(vS);
  float a = vA * pow(1.0 - vU, 1.3) * (0.3 + 0.7 * edge * edge);
  vec3 core = mix(vC, vec3(1.0), edge * edge * (1.0 - vU) * 0.55);
  gl_FragColor = vec4(core * a * 1.5, a);
}`;

const _t = new THREE.Vector3();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();

export class Ribbon {
  readonly mesh: THREE.Mesh;
  private readonly material: THREE.ShaderMaterial;
  private readonly geometry: THREE.BufferGeometry;
  private readonly P: number;
  private readonly pts: Float32Array;
  private readonly on: Uint8Array;
  private readonly alpha: Float32Array;
  private readonly pos: THREE.BufferAttribute;
  private readonly aA: THREE.BufferAttribute;
  private readonly aC: THREE.BufferAttribute;
  private sampleT = 0;
  private wasAny = false;

  constructor(private readonly cap: number) {
    const P = (this.P = Math.max(3, Math.round(LOOPS.ribbonPts)));
    const nv = cap * P * 2;
    this.pts = new Float32Array(cap * P * 3);
    this.on = new Uint8Array(cap);
    this.alpha = new Float32Array(cap);
    const g = new THREE.BufferGeometry();
    this.pos = new THREE.BufferAttribute(new Float32Array(nv * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.aA = new THREE.BufferAttribute(new Float32Array(nv), 1).setUsage(THREE.DynamicDrawUsage);
    this.aC = new THREE.BufferAttribute(new Float32Array(nv * 3), 3).setUsage(THREE.DynamicDrawUsage);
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
    g.setAttribute('aC', this.aC);
    g.setAttribute('aU', new THREE.BufferAttribute(u, 1));
    g.setAttribute('aS', new THREE.BufferAttribute(s, 1));
    g.setIndex(idx);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.geometry = g;
    this.material = new THREE.ShaderMaterial({
      name: 'timeloops-ribbon',
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.name = 'timeloops-ribbon';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 11.4;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'timeloops';
    this.mesh.userData.replayIgnore = true;
  }

  get warmMaterial(): THREE.Material {
    return this.material;
  }

  /** Start strip i at a point in a colour (all points collapsed there). */
  start(i: number, x: number, y: number, z: number, color: number): void {
    if (i < 0 || i >= this.cap) return;
    const b = i * this.P * 3;
    for (let k = 0; k < this.P; k++) {
      this.pts[b + k * 3] = x;
      this.pts[b + k * 3 + 1] = y;
      this.pts[b + k * 3 + 2] = z;
    }
    const r = ((color >> 16) & 255) / 255, g = ((color >> 8) & 255) / 255, bl = (color & 255) / 255;
    const c = this.aC.array as Float32Array;
    for (let k = 0; k < this.P * 2; k++) {
      const o = (i * this.P * 2 + k) * 3;
      c[o] = r;
      c[o + 1] = g;
      c[o + 2] = bl;
    }
    setUpdateRange(this.aC, this.cap * this.P * 2 * 3);
    this.on[i] = 1;
    this.alpha[i] = 1;
  }

  /** Head of strip i this frame + brightness (0 = the tail drains, nothing new). */
  head(i: number, x: number, y: number, z: number, a: number): void {
    if (i < 0 || i >= this.cap || !this.on[i]) return;
    const b = i * this.P * 3;
    this.pts[b] = x;
    this.pts[b + 1] = y;
    this.pts[b + 2] = z;
    this.alpha[i] = a;
  }

  stop(i: number): void {
    if (i >= 0 && i < this.cap) this.on[i] = 0;
  }

  clear(): void {
    this.on.fill(0);
    this.mesh.visible = false;
  }

  shift(dx: number, dz: number): void {
    const p = this.pts;
    for (let i = 0; i < p.length; i += 3) {
      p[i] -= dx;
      p[i + 2] -= dz;
    }
  }

  update(dt: number, cam: THREE.Vector3): void {
    const P = this.P, p = this.pts, cap = this.cap;
    this.sampleT -= dt;
    const sample = this.sampleT <= 0;
    if (sample) this.sampleT = LOOPS.ribbonEvery;
    const pos = this.pos.array as Float32Array;
    const aa = this.aA.array as Float32Array;
    const W = LOOPS.ribbonWidth;
    let any = false;
    for (let c = 0; c < cap; c++) {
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
        const w = W * (1 - (k / (P - 1)) * 0.8);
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
    this.mesh.visible = any;
    if (!any && !this.wasAny) return;
    this.wasAny = any;
    setUpdateRange(this.pos, cap * P * 2 * 3);
    setUpdateRange(this.aA, cap * P * 2);
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _sc = new THREE.Vector3();
const _c = new THREE.Color();
const _w = new THREE.Color(1, 1, 1);

/** The take-colour halo rings (one InstancedMesh, additive: black = invisible). */
export class Halos {
  readonly mesh: THREE.InstancedMesh;
  private readonly geo: THREE.RingGeometry;
  private readonly mat: THREE.MeshBasicMaterial;

  constructor(private readonly cap: number) {
    this.geo = new THREE.RingGeometry(0.86, 1, 48, 1);
    this.geo.rotateX(-Math.PI / 2);
    this.mat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false });
    this.mat.name = 'timeloops-halo';
    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.setColorAt(0, _w);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 11.3;
    this.mesh.name = 'timeloops-halos';
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'timeloops';
    this.mesh.userData.replayIgnore = true;
  }

  get warmMaterial(): THREE.Material {
    return this.mat;
  }

  begin(): void {
    this.mesh.count = 0;
  }

  /** One halo: LOCAL centre, radius, colour, brightness 0..1, flash 0..1 (white). */
  add(x: number, y: number, z: number, r: number, color: number, k: number, flash: number): void {
    const i = this.mesh.count;
    if (i >= this.cap || k <= 0.01) return;
    _p.set(x, y, z);
    _sc.set(r, 1, r);
    _q.identity();
    _m.compose(_p, _q, _sc);
    this.mesh.setMatrixAt(i, _m);
    _c.setHex(color).lerp(_w, Math.min(1, flash)).multiplyScalar(k);
    this.mesh.setColorAt(i, _c);
    this.mesh.count = i + 1;
  }

  end(): void {
    const n = this.mesh.count;
    this.mesh.visible = n > 0;
    if (!n) return;
    setUpdateRange(this.mesh.instanceMatrix, n * 16);
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) {
      setUpdateRange(this.mesh.instanceColor, n * 3);
      this.mesh.instanceColor.needsUpdate = true;
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.geo.dispose();
    this.mat.dispose();
  }
}
