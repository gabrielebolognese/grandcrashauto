import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';

/**
 * D06 · broken windows: ONE InstancedMesh of unit quads (1 draw call). Each instance = a hole: dark interior with
 * jagged glass teeth left in the frame (per-instance seed), a faint warm glow at night when the office was lit.
 * Matrices are relative to the mesh root (a top-level scene child: core shifts it on originShift).
 * aHole = (seed 0..1, lit 0|1, kind 0 window · 1 shop · 2 curtain pane · 3 registered pane, aspect w / h).
 */
export class HoleMesh {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshBasicMaterial;
  private readonly aHole: THREE.InstancedBufferAttribute;
  private readonly H: Float32Array;
  private readonly M: Float32Array;
  private lo = Infinity;
  private hi = -1;
  /** Highest used slot + 1. */
  used = 0;
  readonly glow = { value: 0.55 };

  constructor(readonly capacity: number) {
    const geo = new THREE.PlaneGeometry(1, 1);
    this.H = new Float32Array(capacity * 4);
    this.aHole = new THREE.InstancedBufferAttribute(this.H, 4);
    this.aHole.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aHole', this.aHole);
    const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.FrontSide });
    mat.name = 'glass.holes';
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = -2;
    mat.polygonOffsetUnits = -2;
    const glow = this.glow;
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uGNight = GLOBAL_UNIFORMS.uNight;
      sh.uniforms.uGGlow = glow;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec4 aHole; varying vec4 vHole; varying vec2 vUvH;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHole = aHole; vUvH = uv;');
      sh.fragmentShader = sh.fragmentShader
        .replace(
          '#include <common>',
          /* glsl */ `#include <common>
uniform float uGNight; uniform float uGGlow;
varying vec4 vHole; varying vec2 vUvH;
float gHash(float n){ return fract(sin(n * 127.1 + 311.7) * 43758.5453); }`,
        )
        .replace(
          '#include <color_fragment>',
          /* glsl */ `#include <color_fragment>
{
  float seed = vHole.x * 97.0 + 1.0;
  float kind = vHole.z;
  vec2 p = vUvH - 0.5;
  vec2 q = p * vec2(max(0.2, vHole.w), 1.0);
  float ang = atan(q.y, q.x);
  float N = 7.0 + floor(gHash(seed) * 7.0);
  float a = (ang / 6.28318 + 0.5) * N;
  float i0 = floor(a); float f = fract(a);
  float h0 = gHash(i0 + seed * 13.0), h1 = gHash(mod(i0 + 1.0, N) + seed * 13.0);
  // jagged polygon: radii per vertex, a sharp spike on odd ones (teeth pointing at the centre)
  float sp = mod(i0, 2.0) < 0.5 ? 1.0 - abs(f - 0.5) * 2.0 : 0.0;
  float rad = 0.62 + 0.36 * mix(h0, h1, f) - 0.22 * sp * gHash(i0 * 3.1 + seed);
  rad += 0.32 * step(0.62, gHash(seed + 5.0)); // some windows are clean holes, only slivers left
  float bd = max(abs(p.x), abs(p.y)) * 2.0;
  float hole = 1.0 - smoothstep(rad - 0.015, rad + 0.015, bd);
  // glass left in the frame: cool reflective sliver with a bright crack edge
  vec3 sky = mix(vec3(0.42, 0.55, 0.66), vec3(0.6, 0.72, 0.82), vUvH.y);
  vec3 glassC = sky * (1.0 - 0.82 * uGNight) + vec3(0.02, 0.03, 0.05);
  float edge = 1.0 - smoothstep(0.0, 0.05, abs(bd - rad));
  glassC += vec3(0.5, 0.55, 0.6) * edge * (1.0 - hole) * (1.0 - 0.6 * uGNight);
  // dark interior: lighter floor, ceiling shadow; lit offices glow warm at night
  vec3 inside = vec3(0.016, 0.018, 0.024) + vec3(0.05, 0.045, 0.04) * (1.0 - smoothstep(0.0, 0.45, vUvH.y)) * (1.0 - 0.7 * uGNight);
  float lit = vHole.y;
  vec3 warm = mix(vec3(1.0, 0.68, 0.36), vec3(0.75, 0.82, 1.0), step(0.8, gHash(seed + 9.0)));
  inside += warm * uGGlow * uGNight * lit * (0.45 + 0.55 * (1.0 - vUvH.y)) * (kind > 0.5 && kind < 1.5 ? 1.4 : 1.0);
  diffuseColor.rgb = mix(glassC, inside, hole);
}`,
        );
    };
    mat.customProgramCacheKey = () => 'glass-holes-v1';
    this.material = mat;
    const mesh = new THREE.InstancedMesh(geo, mat, capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.name = 'glass.holes';
    mesh.userData.owner = 'glass';
    this.mesh = mesh;
    this.M = mesh.instanceMatrix.array as Float32Array;
  }

  /**
   * Write slot: centre (relative to the mesh root), yaw of the outward normal, size, aHole fields. Plane +Z = normal,
   * +X = the face's u axis.
   */
  set(slot: number, x: number, y: number, z: number, yaw: number, w: number, h: number, seed: number, lit: number, kind: number): void {
    const M = this.M, o = slot * 16;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    // column-major: X axis = (c, 0, −s)·w, Y = (0, 1, 0)·h, Z = (s, 0, c)
    M[o] = c * w; M[o + 1] = 0; M[o + 2] = -s * w; M[o + 3] = 0;
    M[o + 4] = 0; M[o + 5] = h; M[o + 6] = 0; M[o + 7] = 0;
    M[o + 8] = s; M[o + 9] = 0; M[o + 10] = c; M[o + 11] = 0;
    M[o + 12] = x; M[o + 13] = y; M[o + 14] = z; M[o + 15] = 1;
    const H = this.H, a = slot * 4;
    H[a] = seed; H[a + 1] = lit; H[a + 2] = kind; H[a + 3] = w / Math.max(0.05, h);
    this.mark(slot);
  }

  /** Arbitrary orientation (registered panes): basis X = u axis × w, Y = up × h, Z = normal. */
  setBasis(slot: number, x: number, y: number, z: number, ux: number, uy: number, uz: number, vx: number, vy: number, vz: number, nx: number, ny: number, nz: number, w: number, h: number, seed: number, kind: number): void {
    const M = this.M, o = slot * 16;
    M[o] = ux * w; M[o + 1] = uy * w; M[o + 2] = uz * w; M[o + 3] = 0;
    M[o + 4] = vx * h; M[o + 5] = vy * h; M[o + 6] = vz * h; M[o + 7] = 0;
    M[o + 8] = nx; M[o + 9] = ny; M[o + 10] = nz; M[o + 11] = 0;
    M[o + 12] = x; M[o + 13] = y; M[o + 14] = z; M[o + 15] = 1;
    const H = this.H, a = slot * 4;
    H[a] = seed; H[a + 1] = 0; H[a + 2] = kind; H[a + 3] = w / Math.max(0.05, h);
    this.mark(slot);
  }

  hide(slot: number): void {
    const M = this.M, o = slot * 16;
    for (let i = 0; i < 16; i++) M[o + i] = 0;
    this.mark(slot);
  }

  private mark(slot: number): void {
    if (slot < this.lo) this.lo = slot;
    if (slot > this.hi) this.hi = slot;
    if (slot + 1 > this.used) this.used = slot + 1;
  }

  /** Upload the dirty range (once per frame). */
  flush(): void {
    this.mesh.count = this.used;
    this.mesh.visible = this.used > 0;
    if (this.hi < 0) return;
    const lo = this.lo, n = this.hi - lo + 1;
    setUpdateRange(this.mesh.instanceMatrix, n * 16, lo * 16);
    setUpdateRange(this.aHole, n * 4, lo * 4);
    this.lo = Infinity;
    this.hi = -1;
  }

  clear(): void {
    this.M.fill(0);
    this.used = 0;
    this.lo = Infinity;
    this.hi = -1;
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
