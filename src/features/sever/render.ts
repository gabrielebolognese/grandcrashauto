import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { createFacadeMaterial } from '../../world/render/materials';
import { SEVER } from './config';

/** Cool time (s) of cut faces, shared by both materials (written from the config each frame). */
export const SEVER_COOL = { value: 8 };

/** First-fit allocator of contiguous index ranges. */
export class RangeAlloc {
  private ranges: { start: number; n: number }[] = [];
  /** Highest used index + 1. */
  top = 0;
  constructor(readonly cap: number) {}

  alloc(n: number): number {
    if (n <= 0) return -1;
    let pos = 0;
    let at = this.ranges.length;
    for (let i = 0; i < this.ranges.length; i++) {
      const r = this.ranges[i];
      if (r.start - pos >= n) {
        at = i;
        break;
      }
      pos = r.start + r.n;
    }
    if (pos + n > this.cap) return -1;
    this.ranges.splice(at, 0, { start: pos, n });
    this.refresh();
    return pos;
  }

  free(start: number): number {
    const i = this.ranges.findIndex((r) => r.start === start);
    if (i < 0) return 0;
    const n = this.ranges[i].n;
    this.ranges.splice(i, 1);
    this.refresh();
    return n;
  }

  clear(): void {
    this.ranges.length = 0;
    this.top = 0;
  }

  private refresh(): void {
    const last = this.ranges[this.ranges.length - 1];
    this.top = last ? last.start + last.n : 0;
  }
}

const NEEDLE = 'vec3 lp = position * scl;';

/**
 * ONE InstancedMesh for every severed building section (upper pieces AND stumps): the world's facade shader on the
 * bottom-anchored unit box, plus a per-instance discard plane `aClip` in the section frame (x/z centred, y from the
 * base, metres: discard where dot(aClip.xyz, lp) + aClip.w > 0) and the cut glow (`aCutT` = birth uTime, cut flag):
 * a white-hot line along the cut that cools to orange and out over SEVER_COOL s. Matrices are LOCAL (the mesh is
 * noOriginShift: `shift()` moves them). The shadow pass uses a depth material with the same discard.
 */
export class CutFacades {
  mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.Material | null = null;
  private depth: THREE.MeshDepthMaterial | null = null;
  readonly alloc: RangeAlloc;
  M: Float32Array = new Float32Array(0);
  C: Float32Array = new Float32Array(0);
  ST: Float32Array = new Float32Array(0);
  EX: Float32Array = new Float32Array(0);
  AC: Float32Array = new Float32Array(0);
  CL: Float32Array = new Float32Array(0);
  CT: Float32Array = new Float32Array(0);
  private attrs: THREE.BufferAttribute[] = [];
  private dirty = false;

  constructor(private ctx: GameContext, readonly cap = 640) {
    this.alloc = new RangeAlloc(cap);
  }

  init(): void {
    const ctx = this.ctx;
    let mat: THREE.Material;
    try {
      mat = createSeverFacade();
      ctx.env.patchMaterial?.(mat, 'building');
    } catch (err) {
      reportError('[sever] facade material failed', err);
      mat = new THREE.MeshStandardMaterial({ color: 0xb9b3a8, roughness: 0.9 });
    }
    this.mat = mat;
    const geo = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
    geo.deleteAttribute('uv');
    const N = this.cap;
    const mk = (name: string, size: number) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(N * size), size);
      a.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute(name, a);
      return a;
    };
    const aStyle = mk('aStyle', 4), aExtra = mk('aExtra', 4), aAccent = mk('aAccent', 3), aClip = mk('aClip', 4), aCutT = mk('aCutT', 2);
    const mesh = new THREE.InstancedMesh(geo, mat, N);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(N * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = !!ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    mesh.name = 'sever-facades';
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'sever';
    mesh.userData.warmup = true;
    mesh.visible = false;
    try {
      this.depth = createClipDepth();
      mesh.customDepthMaterial = this.depth;
    } catch (err) {
      reportError('[sever] depth material failed', err);
    }
    this.M = mesh.instanceMatrix.array as Float32Array;
    this.M.fill(0);
    for (let s = 0; s < N; s++) this.M[s * 16 + 15] = 1;
    this.C = mesh.instanceColor.array as Float32Array;
    this.ST = aStyle.array as Float32Array;
    this.EX = aExtra.array as Float32Array;
    this.AC = aAccent.array as Float32Array;
    this.CL = aClip.array as Float32Array;
    this.CT = aCutT.array as Float32Array;
    this.attrs = [mesh.instanceMatrix, mesh.instanceColor, aStyle, aExtra, aAccent, aClip, aCutT];
    this.mesh = mesh;
    ctx.engine.scene.add(mesh);
  }

  /** Hide slot (degenerate matrix). */
  hide(slot: number): void {
    const o = slot * 16;
    for (let q = 0; q < 16; q++) this.M[o + q] = 0;
    this.M[o + 15] = 1;
    this.dirty = true;
  }

  release(start: number): void {
    const n = this.alloc.free(start);
    for (let s = start; s < start + n; s++) this.hide(s);
    this.sync();
  }

  sync(): void {
    if (!this.mesh) return;
    this.mesh.count = this.alloc.top;
    this.mesh.visible = this.alloc.top > 0;
    this.dirty = true;
  }

  touch(): void {
    this.dirty = true;
  }

  /** Floating origin: LOCAL matrices move by −delta. */
  shift(dx: number, dz: number): void {
    const M = this.M, n = this.alloc.top;
    for (let s = 0; s < n; s++) {
      const o = s * 16;
      if (M[o] === 0 && M[o + 5] === 0 && M[o + 10] === 0) continue;
      M[o + 12] -= dx;
      M[o + 14] -= dz;
    }
    this.dirty = true;
  }

  setShadows(on: boolean): void {
    if (this.mesh) this.mesh.castShadow = on;
  }

  flush(): void {
    if (!this.dirty || !this.mesh) return;
    this.dirty = false;
    const n = Math.max(1, this.alloc.top);
    for (const a of this.attrs) {
      setUpdateRange(a, n * a.itemSize);
      a.needsUpdate = true;
    }
  }

  dispose(): void {
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.mat?.dispose();
    this.depth?.dispose();
    this.mesh = null;
    this.mat = null;
    this.depth = null;
    this.alloc.clear();
  }
}

function createSeverFacade(): THREE.MeshStandardMaterial {
  const base = createFacadeMaterial();
  const orig = base.onBeforeCompile;
  base.onBeforeCompile = (shader, renderer) => {
    orig.call(base, shader, renderer);
    if (!shader.vertexShader.includes(NEEDLE)) {
      reportError('[sever] the world facade shader changed (no "vec3 lp = position * scl;"): cuts show whole boxes');
      return;
    }
    shader.uniforms.uSevTime = GLOBAL_UNIFORMS.uTime;
    shader.uniforms.uSevCool = SEVER_COOL;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aClip; attribute vec2 aCutT; varying float vSevD; varying vec2 vSevT;')
      .replace(NEEDLE, `${NEEDLE}\nvSevD = dot(aClip.xyz, lp) + aClip.w; vSevT = aCutT;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vSevD; varying vec2 vSevT; uniform float uSevTime; uniform float uSevCool;')
      .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (vSevD > 0.0) discard;')
      .replace(
        '#include <emissivemap_fragment>',
        /* glsl */ `#include <emissivemap_fragment>
{
  float sAge = uSevTime - vSevT.x;
  if (vSevT.y > 0.5 && sAge < uSevCool && sAge > -0.5) {
    float k = clamp(sAge / max(0.1, uSevCool), 0.0, 1.0);
    float dd = abs(vSevD);
    float line = exp(-dd * 1.4) + 0.35 * exp(-dd * 0.25);
    vec3 hot = mix(vec3(1.0, 0.93, 0.8) * 7.0, vec3(1.0, 0.32, 0.04) * 2.6, smoothstep(0.0, 0.3, k));
    totalEmissiveRadiance += hot * line * (1.0 - k) * (1.0 - k);
  }
}`,
      );
  };
  base.customProgramCacheKey = () => 'sever-facade-v1';
  base.name = 'sever-facade';
  return base;
}

function createClipDepth(): THREE.MeshDepthMaterial {
  const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aClip; varying float vSevD;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
#ifdef USE_INSTANCING
vec3 sevScl = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
#else
vec3 sevScl = vec3(1.0);
#endif
vSevD = dot(aClip.xyz, position * sevScl) + aClip.w;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vSevD;')
      .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (vSevD > 0.0) discard;');
  };
  m.customProgramCacheKey = () => 'sever-depth-v1';
  m.name = 'sever-depth';
  return m;
}

/** One cap polygon: its points in its frame (body frame for moving caps, LOCAL for stumps). */
export interface Cap {
  start: number;
  /** Triangle-fan vertex count written ((n − 2) × 3). */
  nv: number;
  pts: Float32Array;
  nx: number; ny: number; nz: number;
  birth: number;
}

/**
 * ONE mesh for every cut face (upper pieces' undersides and stumps' tops): triangle fans in a dynamic buffer, the
 * moving ones rewritten each frame from their piece's matrix (≤ a few hundred vertices). The material is the hot
 * mirror: white-hot → orange → dull concrete grey over SEVER_COOL s, roughness 0.05 → 0.6 (reflects the sky while hot).
 * Positions LOCAL (noOriginShift: `shift()`).
 */
export class CapMesh {
  mesh: THREE.Mesh | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  readonly alloc: RangeAlloc;
  P: Float32Array = new Float32Array(0);
  N: Float32Array = new Float32Array(0);
  B: Float32Array = new Float32Array(0);
  private attrs: THREE.BufferAttribute[] = [];
  private dirty = false;

  constructor(private ctx: GameContext, readonly cap = 9000) {
    this.alloc = new RangeAlloc(cap);
  }

  init(): void {
    const geo = new THREE.BufferGeometry();
    const N = this.cap;
    const pa = new THREE.BufferAttribute(new Float32Array(N * 3), 3).setUsage(THREE.DynamicDrawUsage);
    const na = new THREE.BufferAttribute(new Float32Array(N * 3), 3).setUsage(THREE.DynamicDrawUsage);
    const ba = new THREE.BufferAttribute(new Float32Array(N), 1).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', pa);
    geo.setAttribute('normal', na);
    geo.setAttribute('aBirth', ba);
    geo.setDrawRange(0, 0);
    this.P = pa.array as Float32Array;
    this.N = na.array as Float32Array;
    this.B = ba.array as Float32Array;
    this.attrs = [pa, na, ba];
    const mat = createCapMaterial();
    this.mat = mat;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'sever-caps';
    mesh.frustumCulled = false;
    mesh.castShadow = !!this.ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'sever';
    mesh.userData.warmup = true;
    mesh.visible = false;
    this.mesh = mesh;
    this.ctx.engine.scene.add(mesh);
  }

  /** A cap from an ordered polygon (xyz in its frame), facing (nx, ny, nz). */
  add(poly: Float64Array, n: number, nx: number, ny: number, nz: number, birth: number): Cap | null {
    if (n < 3) return null;
    const nv = (n - 2) * 3;
    const start = this.alloc.alloc(nv);
    if (start < 0) return null;
    const pts = new Float32Array(n * 3);
    for (let i = 0; i < n * 3; i++) pts[i] = poly[i];
    const c: Cap = { start, nv, pts, nx, ny, nz, birth };
    for (let v = start; v < start + nv; v++) this.B[v] = birth;
    this.sync();
    return c;
  }

  /** Write a cap through a transform (elements of a column-major Matrix4, or null = identity). */
  write(c: Cap, m: ArrayLike<number> | null): void {
    const P = this.P, Nn = this.N, pts = c.pts;
    const n = pts.length / 3;
    let nx = c.nx, ny = c.ny, nz = c.nz;
    if (m) {
      const x = m[0] * nx + m[4] * ny + m[8] * nz;
      const y = m[1] * nx + m[5] * ny + m[9] * nz;
      const z = m[2] * nx + m[6] * ny + m[10] * nz;
      nx = x;
      ny = y;
      nz = z;
    }
    let v = c.start * 3;
    for (let t = 1; t + 1 < n; t++) {
      for (let k = 0; k < 3; k++) {
        const i = (k === 0 ? 0 : k === 1 ? t : t + 1) * 3;
        const px = pts[i], py = pts[i + 1], pz = pts[i + 2];
        if (m) {
          P[v] = m[0] * px + m[4] * py + m[8] * pz + m[12];
          P[v + 1] = m[1] * px + m[5] * py + m[9] * pz + m[13];
          P[v + 2] = m[2] * px + m[6] * py + m[10] * pz + m[14];
        } else {
          P[v] = px;
          P[v + 1] = py;
          P[v + 2] = pz;
        }
        Nn[v] = nx;
        Nn[v + 1] = ny;
        Nn[v + 2] = nz;
        v += 3;
      }
    }
    this.dirty = true;
  }

  remove(c: Cap): void {
    this.alloc.free(c.start);
    this.P.fill(0, c.start * 3, (c.start + c.nv) * 3);
    this.sync();
  }

  /** Static (LOCAL) caps move with the origin. */
  shiftCap(c: Cap, dx: number, dz: number): void {
    const p = c.pts;
    for (let i = 0; i < p.length; i += 3) {
      p[i] -= dx;
      p[i + 2] -= dz;
    }
  }

  sync(): void {
    if (!this.mesh) return;
    this.mesh.geometry.setDrawRange(0, this.alloc.top);
    this.mesh.visible = this.alloc.top > 0;
    this.dirty = true;
  }

  setShadows(on: boolean): void {
    if (this.mesh) this.mesh.castShadow = on;
  }

  flush(): void {
    if (!this.dirty || !this.mesh) return;
    this.dirty = false;
    const n = Math.max(3, this.alloc.top);
    for (const a of this.attrs) {
      setUpdateRange(a, n * a.itemSize);
      a.needsUpdate = true;
    }
  }

  dispose(): void {
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
    }
    this.mat?.dispose();
    this.mesh = null;
    this.mat = null;
    this.alloc.clear();
  }
}

function createCapMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ color: 0xc9c6c0, roughness: 0.05, metalness: 0.95, side: THREE.DoubleSide });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uSevTime = GLOBAL_UNIFORMS.uTime;
    shader.uniforms.uSevCool = SEVER_COOL;
    shader.uniforms.uSevOrigin = GLOBAL_UNIFORMS.uOrigin;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aBirth; varying float vSevB; varying vec3 vSevW;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSevB = aBirth; vSevW = (modelMatrix * vec4(position, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying float vSevB; varying vec3 vSevW; uniform float uSevTime; uniform float uSevCool; uniform vec3 uSevOrigin;\nfloat sevH(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }',
      )
      .replace(
        '#include <roughnessmap_fragment>',
        /* glsl */ `#include <roughnessmap_fragment>
float sevK = clamp((uSevTime - vSevB) / max(0.1, uSevCool), 0.0, 1.0);
roughnessFactor = mix(0.04, 0.62, smoothstep(0.15, 1.0, sevK));`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        /* glsl */ `#include <metalnessmap_fragment>
metalnessFactor = mix(0.96, 0.08, smoothstep(0.3, 1.0, sevK));
{
  vec3 ap = vSevW + uSevOrigin;
  float g = sevH(floor(ap.xz * 3.0) + floor(ap.y * 3.0));
  vec3 conc = vec3(0.56, 0.54, 0.51) * (0.9 + 0.12 * g);
  diffuseColor.rgb = mix(diffuseColor.rgb, conc, smoothstep(0.35, 1.0, sevK));
}`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        /* glsl */ `#include <emissivemap_fragment>
{
  float k = sevK;
  vec3 hot = mix(vec3(1.0, 0.95, 0.85) * 5.0, vec3(1.0, 0.42, 0.06) * 2.2, smoothstep(0.0, 0.25, k));
  hot = mix(hot, vec3(0.45, 0.06, 0.0) * 0.6, smoothstep(0.25, 0.7, k));
  totalEmissiveRadiance += hot * (1.0 - smoothstep(0.55, 1.0, k));
}`,
      );
  };
  m.customProgramCacheKey = () => 'sever-cap-v1';
  m.name = 'sever-cap';
  return m;
}

/** Live cool time from the config (call once per frame). */
export function syncCool(): void {
  SEVER_COOL.value = Math.max(0.5, SEVER.coolS);
}
