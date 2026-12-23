import * as THREE from 'three';
import { addUpdateRange, setUpdateRange } from '../core/nogc';
import type { FxSharedUniforms } from './ParticlePool';

/**
 * Z06 · Ribbons: ONE draw call for every smoke / exhaust / tracer / contrail trail. N trails × 64 segments, each
 * segment an instance of a 4-vertex quad (endpoints A → B with their own birth time and tangent), camera-facing in
 * the vertex shader, width / opacity / drift by age per kind. The CPU appends at most one segment per trail per frame
 * (between commits the newest "tip" segment is rewritten so there is no gap behind the emitter) and uploads only the
 * written instances. Positions live in the fx root's space (core shifts the root on floating-origin moves): nothing to
 * shift. fx.clearAll kills them through the shared uClear uniform; the crash-replay rewind window through uCut.
 *
 *   const id = fx.ribbon.open({ width: 0.6, color: '#555', life: 4, kind: 'smoke' });   // -1 = none free
 *   fx.ribbon.push(id, x, y, z);   // every frame while it flies (LOCAL position)
 *   fx.ribbon.close(id);           // stops emitting; the trail fades out by itself
 */

export type RibbonKind = 'smoke' | 'exhaust' | 'tracer' | 'contrail';
const KIND_ID: Record<RibbonKind, number> = { smoke: 0, exhaust: 1, tracer: 2, contrail: 3 };

export interface RibbonOpen {
  /** Start width (m); smoke / contrail widen with age. */
  width: number;
  color: THREE.ColorRepresentation;
  /** Seconds a point lives. */
  life: number;
  kind: RibbonKind;
  /** Opacity 0..1 (default 0.8; tracers 1). */
  alpha?: number;
}

export interface RibbonApi {
  open(o: RibbonOpen): number;
  push(id: number, x: number, y: number, z: number): void;
  close(id: number): void;
}

export const SEGS = 64;
const STRIDE = 20;

const VERT = /* glsl */ `
uniform float uFxTime;
uniform float uClear;
uniform vec2 uCut;
uniform vec3 uRbWind;
uniform float uRbMinW;
attribute vec4 r0; // A.xyz, birth A
attribute vec4 r1; // B.xyz, birth B
attribute vec4 r2; // tangent A, packed rgb
attribute vec4 r3; // tangent B, width
attribute vec4 r4; // life, kind, seed, alpha
varying vec4 vC;
varying vec3 vP; // side, along (birth), kind
varying float vAdd;
#include <fog_pars_vertex>
void main() {
  float side = position.x;
  float e = position.y;
  float birth = mix(r0.w, r1.w, e);
  float bornA = r0.w;
  float life = r4.x;
  float age = uFxTime - birth;
  if (life <= 0.0 || uFxTime - bornA > life || age < -0.05 || bornA < uClear || (bornA > uCut.x && bornA < uCut.y)) {
    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
    vC = vec4(0.0); vP = vec3(0.0); vAdd = 0.0;
    #ifdef USE_FOG
      vFogDepth = 0.0;
    #endif
    return;
  }
  age = max(age, 0.0);
  float t = clamp(age / life, 0.0, 1.0);
  float k = r4.y;
  float w0 = r3.w;
  float a0 = r4.w;
  float w; float a; float drift; float rise; float add;
  if (k < 0.5) {        // smoke: billows wide, rises, drifts with the wind
    w = w0 * (1.0 + 3.2 * sqrt(t));
    a = a0 * smoothstep(0.0, 0.1, age) * pow(1.0 - t, 1.4);
    drift = 0.8; rise = 1.1 * (1.0 - 0.5 * t); add = 0.0;
  } else if (k < 1.5) { // exhaust: thin, short, faint
    w = w0 * (1.0 + 1.5 * t);
    a = a0 * (1.0 - t) * (1.0 - t);
    drift = 0.5; rise = 0.4; add = 0.15;
  } else if (k < 2.5) { // tracer: a hot glowing streak
    w = w0 * (1.0 - 0.5 * t);
    a = a0 * pow(1.0 - t, 2.5);
    drift = 0.0; rise = 0.0; add = 1.0;
  } else {              // contrail: white vapour spreading slowly
    w = w0 * (1.0 + 7.0 * sqrt(t));
    a = a0 * smoothstep(0.0, 0.3, age) * (1.0 - smoothstep(0.55, 1.0, t));
    drift = 1.0; rise = 0.05; add = 0.0;
  }
  vec3 p = mix(r0.xyz, r1.xyz, e);
  p += uRbWind * (age * drift);
  p.y += age * rise;
  vec3 wp = (modelMatrix * vec4(p, 1.0)).xyz;
  vec3 T = normalize(mix(r2.xyz, r3.xyz, e) + vec3(0.0, 1e-5, 0.0));
  vec3 V = wp - cameraPosition;
  float dist = length(V);
  vec3 sd = cross(T, V / max(dist, 1e-3));
  float sl = length(sd);
  sd = sl > 1e-3 ? sd / sl : vec3(1.0, 0.0, 0.0);
  float wd = max(w, dist * uRbMinW);
  a *= w / wd;
  // near the lens: fade (fill-rate + no white-out when the camera flies through a trail)
  a *= smoothstep(1.0, 4.0, dist);
  wp += sd * (side * wd * 0.5);
  vec4 mvPosition = viewMatrix * vec4(wp, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  float pk = r2.w;
  float cr = floor(pk / 65536.0);
  float cg = floor((pk - cr * 65536.0) / 256.0);
  float cb = pk - cr * 65536.0 - cg * 256.0;
  vC = vec4(vec3(cr, cg, cb) / 255.0, a);
  vP = vec3(side, birth * 3.0 + r4.z * 17.0, k);
  vAdd = add;
  #include <fog_vertex>
}
`;

const FRAG = /* glsl */ `
uniform vec3 uSunColor;
uniform vec3 uAmbient;
uniform float uDim;
varying vec4 vC;
varying vec3 vP;
varying float vAdd;
#include <fog_pars_fragment>
float rbHash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float rbNoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(rbHash(i), rbHash(i + vec2(1.0, 0.0)), f.x), mix(rbHash(i + vec2(0.0, 1.0)), rbHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  if (vC.a < 0.003) discard;
  float s = vP.x;
  float edge = 1.0 - s * s;
  float a = vC.a;
  vec3 rgb;
  if (vAdd > 0.5) {
    // tracer: white-hot core, coloured rim
    a *= edge * edge;
    rgb = mix(vC.rgb, vec3(1.0), smoothstep(0.55, 1.0, edge)) * 2.2;
  } else {
    float n = rbNoise(vec2(vP.y, s * 1.7 + 4.0)) * 0.6 + rbNoise(vec2(vP.y * 3.1, s * 3.3)) * 0.4;
    a *= edge * (0.45 + 0.8 * n);
    float lit = 0.55 + 0.45 * (1.0 - abs(s)) + 0.2 * n;
    rgb = vC.rgb * mix(uAmbient, uSunColor, clamp(lit, 0.0, 1.2)) * uDim;
  }
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      float fogFactor = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    rgb = mix(rgb, fogColor * (1.0 - vAdd), fogFactor);
  #endif
  gl_FragColor = vec4(rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  a = min(a, 0.95);
  gl_FragColor = vec4(gl_FragColor.rgb * a, a * (1.0 - vAdd));
}
`;

const _c = new THREE.Color();

export class Ribbons implements RibbonApi {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  n = 0;
  /** T1 hook (Z10): trails opened at once (≤ n): the quality governor's cap, no reallocation. */
  limit = Infinity;
  private geo!: THREE.InstancedBufferGeometry;
  private buf!: THREE.InstancedInterleavedBuffer;
  private data!: Float32Array;
  /** Per trail: 0 free · 1 open · 2 closed (fading). */
  private state!: Uint8Array;
  private head!: Int32Array;
  private hasPt!: Uint8Array;
  /** Per trail: last committed point (root space) xyz, its time, its tangent xyz, colour, width, life, kind, seed, alpha. */
  private tr!: Float32Array;
  private deadAt!: Float64Array;
  private dirty!: Int32Array;
  private nDirty = 0;
  private aliveUntil = -1;
  private readonly wind: { value: THREE.Vector3 };
  private readonly minW = { value: 0.0012 };
  opened = 0;
  refused = 0;
  private warm = 0;
  private dMin = 1 << 30;
  private dMax = -1;

  constructor(
    private readonly u: FxSharedUniforms,
    private readonly root: THREE.Object3D,
    trails: number,
  ) {
    this.wind = { value: new THREE.Vector3() };
    this.material = new THREE.ShaderMaterial({
      name: 'fx-ribbons',
      uniforms: {
        uFxTime: u.uFxTime,
        uClear: u.uClear,
        uCut: u.uCut,
        uSunColor: u.uSunColor,
        uAmbient: u.uAmbient,
        uDim: u.uDim,
        uRbWind: this.wind,
        uRbMinW: this.minW,
        ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      fog: true,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.alloc(trails);
    this.mesh = new THREE.Mesh(this.geo, this.material);
    this.mesh.name = 'fx-ribbons';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 9;
    this.mesh.visible = false;
    this.mesh.userData.owner = 'fx';
    root.add(this.mesh);
  }

  private alloc(trails: number): void {
    const n = Math.max(4, Math.floor(trails));
    this.n = n;
    this.data = new Float32Array(n * SEGS * STRIDE);
    this.buf = new THREE.InstancedInterleavedBuffer(this.data, STRIDE, 1);
    this.buf.setUsage(THREE.DynamicDrawUsage);
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, 0, 0, 1, 0, 0, -1, 1, 0, 1, 1, 0]), 3));
    g.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 1, 3, 2]), 1));
    for (let i = 0; i < 5; i++) g.setAttribute('r' + i, new THREE.InterleavedBufferAttribute(this.buf, 4, i * 4));
    g.instanceCount = n * SEGS;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    const old = this.geo;
    this.geo = g;
    if (old) {
      this.mesh.geometry = g;
      old.dispose();
    }
    this.state = new Uint8Array(n);
    this.head = new Int32Array(n);
    this.hasPt = new Uint8Array(n);
    this.tr = new Float32Array(n * 14);
    this.deadAt = new Float64Array(n).fill(-1);
    this.dirty = new Int32Array(96);
    this.nDirty = 0;
    this.dMin = 1 << 30;
    this.dMax = -1;
    this.aliveUntil = -1;
  }

  /** Quality change: reallocate (drops live trails; open ids become invalid: push / close ignore them). */
  resize(trails: number): void {
    if (Math.max(4, Math.floor(trails)) === this.n) return;
    this.alloc(trails);
  }

  warmup(frames: number): void {
    this.warm = frames;
  }

  get live(): number {
    let k = 0;
    for (let i = 0; i < this.n; i++) if (this.state[i] !== 0) k++;
    return k;
  }

  open(o: RibbonOpen): number {
    const now = this.u.uFxTime.value;
    let id = -1;
    let oldest = -1;
    let oldT = Infinity;
    const lim = Math.min(this.n, this.limit);
    for (let i = 0; i < lim; i++) {
      const s = this.state[i];
      if (s === 0 || (s === 2 && now > this.deadAt[i])) {
        id = i;
        break;
      }
      if (s === 2 && this.deadAt[i] < oldT) {
        oldT = this.deadAt[i];
        oldest = i;
      }
    }
    if (id < 0 && oldest >= 0) {
      id = oldest;
      // stolen while still fading: hide its old segments
      const d = this.data;
      for (let sgi = 0; sgi < SEGS; sgi++) d[(id * SEGS + sgi) * STRIDE + 16] = 0;
      this.markRange(id * SEGS, SEGS);
    }
    if (id < 0) {
      this.refused++;
      return -1;
    }
    this.opened++;
    this.state[id] = 1;
    this.head[id] = 0;
    this.hasPt[id] = 0;
    const T = this.tr;
    const o0 = id * 14;
    _c.set(o.color);
    T[o0 + 7] = Math.round(Math.min(1, _c.r) * 255) * 65536 + Math.round(Math.min(1, _c.g) * 255) * 256 + Math.round(Math.min(1, _c.b) * 255);
    T[o0 + 8] = Math.max(0.01, o.width);
    T[o0 + 9] = Math.max(0.05, o.life);
    T[o0 + 10] = KIND_ID[o.kind] ?? 0;
    T[o0 + 11] = Math.random();
    T[o0 + 12] = o.alpha ?? (o.kind === 'tracer' ? 1 : 0.8);
    this.deadAt[id] = now + T[o0 + 9];
    return id;
  }

  push(id: number, x: number, y: number, z: number): void {
    if (id < 0 || id >= this.n || this.state[id] !== 1) return;
    const now = this.u.uFxTime.value;
    const rp = this.root.position;
    x -= rp.x;
    y -= rp.y;
    z -= rp.z;
    const T = this.tr;
    const o0 = id * 14;
    if (!this.hasPt[id]) {
      T[o0] = x;
      T[o0 + 1] = y;
      T[o0 + 2] = z;
      T[o0 + 3] = now;
      T[o0 + 4] = T[o0 + 5] = T[o0 + 6] = 0;
      this.hasPt[id] = 1;
      return;
    }
    const dx = x - T[o0];
    const dy = y - T[o0 + 1];
    const dz = z - T[o0 + 2];
    const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (L < 1e-3) return;
    const tx = dx / L;
    const ty = dy / L;
    const tz = dz / L;
    if (T[o0 + 4] === 0 && T[o0 + 5] === 0 && T[o0 + 6] === 0) {
      T[o0 + 4] = tx;
      T[o0 + 5] = ty;
      T[o0 + 6] = tz;
    }
    const life = T[o0 + 9];
    const seg = this.head[id];
    const inst = id * SEGS + seg;
    const d = this.data;
    const b = inst * STRIDE;
    d[b] = T[o0];
    d[b + 1] = T[o0 + 1];
    d[b + 2] = T[o0 + 2];
    d[b + 3] = T[o0 + 3];
    d[b + 4] = x;
    d[b + 5] = y;
    d[b + 6] = z;
    d[b + 7] = now;
    d[b + 8] = T[o0 + 4];
    d[b + 9] = T[o0 + 5];
    d[b + 10] = T[o0 + 6];
    d[b + 11] = T[o0 + 7];
    d[b + 12] = tx;
    d[b + 13] = ty;
    d[b + 14] = tz;
    d[b + 15] = T[o0 + 8];
    d[b + 16] = life;
    d[b + 17] = T[o0 + 10];
    d[b + 18] = T[o0 + 11];
    d[b + 19] = T[o0 + 12];
    this.markRange(inst, 1);
    if (now + life > this.aliveUntil) this.aliveUntil = now + life;
    this.deadAt[id] = now + life;
    // commit: the tip becomes permanent once per life / 56 (64 segments cover the whole life), ≤ once per frame
    if (now - T[o0 + 3] >= life / (SEGS - 8)) {
      this.head[id] = seg + 1 >= SEGS ? 0 : seg + 1;
      T[o0] = x;
      T[o0 + 1] = y;
      T[o0 + 2] = z;
      T[o0 + 3] = now;
      T[o0 + 4] = tx;
      T[o0 + 5] = ty;
      T[o0 + 6] = tz;
    }
  }

  close(id: number): void {
    if (id < 0 || id >= this.n || this.state[id] !== 1) return;
    this.state[id] = 2;
    // the newest segment stays as the last real one
    this.deadAt[id] = this.u.uFxTime.value + this.tr[id * 14 + 9] + 0.1;
  }

  private markRange(inst: number, count: number): void {
    if (inst < this.dMin) this.dMin = inst;
    if (inst + count > this.dMax) this.dMax = inst + count;
    if (this.nDirty < this.dirty.length - 1) {
      this.dirty[this.nDirty++] = inst;
      this.dirty[this.nDirty++] = count;
    } else this.nDirty = this.dirty.length; // many trails this frame: upload the span instead
  }

  /** Per frame (after every push of the frame). */
  update(now: number, wind: THREE.Vector3, fovRad: number, viewH: number): void {
    this.wind.value.copy(wind);
    this.minW.value = (1.5 * 2 * Math.tan(fovRad * 0.5)) / Math.max(240, viewH);
    if (this.nDirty > 0) {
      if (this.nDirty >= this.dirty.length) setUpdateRange(this.buf, (this.dMax - this.dMin) * STRIDE, this.dMin * STRIDE);
      else for (let i = 0; i < this.nDirty; i += 2) addUpdateRange(this.buf, this.dirty[i] * STRIDE, this.dirty[i + 1] * STRIDE);
      this.nDirty = 0;
      this.dMin = 1 << 30;
      this.dMax = -1;
    }
    for (let i = 0; i < this.n; i++) if (this.state[i] === 2 && now > this.deadAt[i]) this.state[i] = 0;
    if (this.warm > 0) {
      this.warm--;
      this.mesh.visible = true;
    } else this.mesh.visible = now <= this.aliveUntil;
  }

  clear(): void {
    this.state.fill(0);
    this.hasPt.fill(0);
    this.aliveUntil = -1;
    this.mesh.visible = this.warm > 0;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.material.dispose();
  }
}

