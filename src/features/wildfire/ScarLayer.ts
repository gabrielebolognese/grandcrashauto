import * as THREE from 'three';
import { addUpdateRange, setUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { WILDFIRE } from './config';
import { CELL, F_DOUSED, HALF, type FireGrid } from './FireGrid';

/**
 * D05 · the burn scar layer in ONE draw: a quad per burnt cell draped on its 4 corner heights (sampled at ignition),
 * charcoal with grey ash patches and ember speckles that glow and cool over a minute, a soft noisy edge so neighbours
 * melt into one black burn, fading out over the last minute of `scarLife`. Decal blending (dst × srcAlpha + src):
 * the ground keeps its own lighting. Instances are root-relative (ABSOLUTE − root): the mesh itself is moved by the
 * floating origin; it re-bases when the fire is far from its root.
 */

const VERT = /* glsl */ `
attribute vec4 aC;
attribute vec4 aH;
attribute vec4 aT;
uniform float uTime;
uniform vec3 uOrigin;
varying vec2 vQ;
varying vec2 vW;
varying float vAge;
varying float vFuel;
varying float vSeed;
varying float vDoused;
void main() {
  vec2 c = position.xz;
  float hc = c.x < 0.0 ? (c.y < 0.0 ? aH.x : aH.w) : (c.y < 0.0 ? aH.y : aH.z);
  vec4 wp = modelMatrix * vec4(aC.x + c.x * aC.w * 0.5, hc, aC.z + c.y * aC.w * 0.5, 1.0);
  vec4 mv = viewMatrix * wp;
  // lift grows with distance (the far terrain LOD sits higher / lower than the exact heights)
  mv = viewMatrix * vec4(wp.x, wp.y + 0.14 + max(0.0, -mv.z) * 0.0022, wp.z, 1.0);
  vW = wp.xz + uOrigin.xz;
  vQ = c;
  vAge = uTime - aT.x;
  vFuel = aT.y;
  vSeed = aT.z;
  vDoused = aT.w;
  gl_Position = projectionMatrix * mv;
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uLife;
varying vec2 vQ;
varying vec2 vW;
varying float vAge;
varying float vFuel;
varying float vSeed;
varying float vDoused;
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), u.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), u.x), u.y);
}
void main() {
  float n1 = vn(vW * 0.21 + vSeed * 9.0);
  float edge = 1.0 - smoothstep(0.7, 1.08, max(abs(vQ.x), abs(vQ.y)) + (n1 - 0.5) * 0.5);
  if (edge <= 0.001) discard;
  float n2 = vn(vW * 0.55);
  float n3 = vn(vW * 2.3 + 17.0);
  float fade = 1.0 - smoothstep(uLife - 60.0, uLife, vAge);
  float dark = edge * mix(0.5, 0.9, vFuel) * (0.72 + 0.28 * n2) * fade * (vDoused > 0.5 ? 0.7 : 1.0);
  float cool = exp(-vAge / 22.0) * (vDoused > 0.5 ? 0.12 : 1.0);
  float spk = smoothstep(0.68, 0.95, n3 * (0.6 + 0.4 * n2)) * cool * edge;
  float flick = 0.65 + 0.35 * sin(uTime * 2.3 + n2 * 31.0);
  vec3 emb = vec3(1.0, 0.3, 0.05) * spk * flick * 2.4 + vec3(0.5, 0.08, 0.01) * edge * cool * 0.25 * vFuel;
  float ash = smoothstep(0.62, 0.85, n2) * vFuel * 0.1 * edge * fade;
  gl_FragColor = vec4(emb + vec3(ash), 1.0 - dark);
}
`;

const MAX_SCARS = 8192;

export class ScarLayer {
  readonly mesh: THREE.Mesh;
  readonly geo: THREE.InstancedBufferGeometry;
  readonly mat: THREE.ShaderMaterial;
  private aC: THREE.InstancedBufferAttribute;
  private aH: THREE.InstancedBufferAttribute;
  private aT: THREE.InstancedBufferAttribute;
  private cellOf = new Int32Array(MAX_SCARS);
  private slotOf: Int32Array;
  private gen: Uint32Array;
  n = 0;
  /** ABSOLUTE x/z of the root (the origin offset when the instances were last written relative to it). */
  private rootX = 0;
  private rootZ = 0;
  private dirty = new Int32Array(16);
  private nDirty = 0;
  private dMin = Infinity;
  private dMax = -1;
  private readonly uLife = { value: 600 };
  private readonly attrs: THREE.InstancedBufferAttribute[];

  constructor(private ctx: GameContext, private grid: FireGrid) {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], 3));
    g.setIndex([0, 2, 1, 0, 3, 2]);
    this.aC = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SCARS * 4), 4);
    this.aH = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SCARS * 4), 4);
    this.aT = new THREE.InstancedBufferAttribute(new Float32Array(MAX_SCARS * 4), 4);
    this.attrs = [this.aC, this.aH, this.aT];
    for (const a of this.attrs) a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aC', this.aC);
    g.setAttribute('aH', this.aH);
    g.setAttribute('aT', this.aT);
    g.instanceCount = 0;
    this.geo = g;
    this.slotOf = new Int32Array(grid.cap).fill(-1);
    this.gen = grid.gen;
    const U = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'wildfire.scars',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uTime: U.uTime, uOrigin: U.uOrigin, uLife: this.uLife },
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.SrcAlphaFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
      fog: false,
    });
    const m = new THREE.Mesh(g, this.mat);
    m.name = 'wildfire.scars';
    m.frustumCulled = false;
    m.visible = false;
    m.renderOrder = -27; // after D04's decals (−30..−28), before smoke / fire
    m.userData.perfOwner = 'wildfire';
    this.mesh = m;
    const off = ctx.origin.offset;
    this.rootX = off.x;
    this.rootZ = off.z;
    ctx.engine.scene.add(m); // top-level: the floating origin moves it
  }

  /** Cell i burnt out: its scar appears (cooling embers from now). */
  add(i: number): void {
    if (this.slotOf[i] >= 0 || this.n >= MAX_SCARS) return;
    const s = this.n++;
    this.cellOf[s] = i;
    this.slotOf[i] = s;
    this.write(s, i);
    this.mark(s);
  }

  /** Cell i is being freed: its scar goes (swap-remove). */
  remove(i: number): void {
    const s = this.slotOf[i];
    if (s < 0) return;
    this.slotOf[i] = -1;
    const last = --this.n;
    if (s !== last) {
      const j = this.cellOf[last];
      this.cellOf[s] = j;
      this.slotOf[j] = s;
      this.copy(last, s);
      this.mark(s);
    }
  }

  private write(s: number, i: number): void {
    const g = this.grid;
    const o = s * 4;
    const C = this.aC.array as Float32Array;
    const H = this.aH.array as Float32Array;
    const T = this.aT.array as Float32Array;
    C[o] = g.ix[i] * CELL + HALF - this.rootX;
    C[o + 1] = g.y[i];
    C[o + 2] = g.iz[i] * CELL + HALF - this.rootZ;
    C[o + 3] = CELL * 1.22;
    const c = i * 4;
    H[o] = g.cy[c];
    H[o + 1] = g.cy[c + 1];
    H[o + 2] = g.cy[c + 2];
    H[o + 3] = g.cy[c + 3];
    T[o] = g.endT[i];
    T[o + 1] = Math.min(1, g.fuel[i]);
    T[o + 2] = g.seed[i];
    T[o + 3] = g.flags[i] & F_DOUSED ? 1 : 0;
  }

  private copy(from: number, to: number): void {
    const a = from * 4, b = to * 4;
    for (let k = 0; k < 3; k++) {
      const A = this.attrs[k].array as Float32Array;
      A[b] = A[a];
      A[b + 1] = A[a + 1];
      A[b + 2] = A[a + 2];
      A[b + 3] = A[a + 3];
    }
  }

  private mark(s: number): void {
    if (this.nDirty < this.dirty.length) this.dirty[this.nDirty] = s;
    this.nDirty++;
    if (s < this.dMin) this.dMin = s;
    if (s > this.dMax) this.dMax = s;
  }

  /** Per frame: re-base when far from the root, upload what changed. */
  update(): void {
    this.uLife.value = WILDFIRE.scarLifeS;
    const m = this.mesh;
    // the root drifted far (floating origin moved the mesh): rewrite everything relative to the current origin
    if (Math.abs(m.position.x) > 20000 || Math.abs(m.position.z) > 20000) this.rebase();
    this.geo.instanceCount = this.n;
    m.visible = this.n > 0 && !WILDFIRE.hidden;
    if (this.nDirty === 0) return;
    const attrs = this.attrs;
    if (this.nDirty <= this.dirty.length) {
      for (const a of attrs) {
        for (let k = 0; k < this.nDirty; k++) {
          const s = this.dirty[k];
          if (s < this.n) addUpdateRange(a, s * 4, 4);
        }
        a.needsUpdate = true;
      }
    } else if (this.dMax >= 0) {
      const lo = Math.max(0, this.dMin), hi = Math.min(this.n - 1, this.dMax);
      for (const a of attrs) {
        if (hi >= lo) setUpdateRange(a, (hi - lo + 1) * 4, lo * 4);
        a.needsUpdate = true;
      }
    }
    this.nDirty = 0;
    this.dMin = Infinity;
    this.dMax = -1;
  }

  private rebase(): void {
    const off = this.ctx.origin.offset;
    this.rootX = off.x;
    this.rootZ = off.z;
    this.mesh.position.set(0, 0, 0);
    for (let s = 0; s < this.n; s++) this.write(s, this.cellOf[s]);
    for (const a of this.attrs) {
      setUpdateRange(a, Math.max(1, this.n) * 4);
      a.needsUpdate = true;
    }
    this.nDirty = 0;
    this.dMin = Infinity;
    this.dMax = -1;
  }

  clear(): void {
    for (let s = 0; s < this.n; s++) this.slotOf[this.cellOf[s]] = -1;
    this.n = 0;
    this.geo.instanceCount = 0;
    this.mesh.visible = false;
    this.nDirty = 0;
    this.dMin = Infinity;
    this.dMax = -1;
    // a fresh root at the current origin
    const off = this.ctx.origin.offset;
    this.rootX = off.x;
    this.rootZ = off.z;
    this.mesh.position.set(0, 0, 0);
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
