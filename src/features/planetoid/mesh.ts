import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';

/**
 * T2-N14 · the planet material: flat-shaded vertex colours + `aGlow` (seams / plate walls glow lava-orange as
 * `uSeam` ramps) + a shader-side CORE LIGHT (the lava sun inside a cracked planet lights the walls, the undersides
 * and the buildings: no scene light is ever added, nothing else in the game pays for it). One program for every
 * planet / plate / building / moon mesh. Shared (sharedMaterial): never disposed, compiled once.
 */
export const PLANET_UNIFORMS = {
  /** 0..1 seam glow (rumble ramps it, cracked = 1). */
  uSeam: { value: 0 },
  /** Core light: position (world = scene space), intensity (0 = off), range (m). */
  uCorePos: { value: new THREE.Vector3() },
  uCoreI: { value: 0 },
  uCoreRange: { value: 300 },
  uLava: { value: new THREE.Color(0xff5a1a) },
  uTime: { value: 0 },
};

export function planetMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('planetoid.surface', () => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.92, metalness: 0 });
    m.name = 'planetoid.surface';
    m.onBeforeCompile = (sh) => {
      const U = PLANET_UNIFORMS;
      sh.uniforms.uSeam = U.uSeam;
      sh.uniforms.uCorePos = U.uCorePos;
      sh.uniforms.uCoreI = U.uCoreI;
      sh.uniforms.uCoreRange = U.uCoreRange;
      sh.uniforms.uLava = U.uLava;
      sh.uniforms.uPlTime = U.uTime;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vGlow;\nvarying vec3 vPlW;')
        .replace(
          '#include <worldpos_vertex>',
          '#include <worldpos_vertex>\nvGlow = aGlow;\nvPlW = (modelMatrix * vec4(transformed, 1.0)).xyz;',
        );
      sh.fragmentShader = sh.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nvarying float vGlow;\nvarying vec3 vPlW;\nuniform float uSeam;\nuniform vec3 uCorePos;\nuniform float uCoreI;\nuniform float uCoreRange;\nuniform vec3 uLava;\nuniform float uPlTime;',
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
          {
            float flick = 0.82 + 0.18 * sin(uPlTime * 7.0 + vPlW.x * 0.11 + vPlW.z * 0.07);
            // aGlow < 0 = a lamp / lit window (always on, its own colour); > 0 = seam glow (lava, ramps with uSeam)
            if (vGlow < 0.0) totalEmissiveRadiance += diffuseColor.rgb * (-vGlow);
            else totalEmissiveRadiance += uLava * (vGlow * vGlow * uSeam * 2.6 * flick);
            if (uCoreI > 0.0) {
              vec3 toC = uCorePos - vPlW;
              float d = length(toC);
              float fall = uCoreI / (1.0 + d * d / (uCoreRange * uCoreRange) * 9.0);
              vec3 nW = normalize(cross(dFdx(vPlW), dFdy(vPlW)));
              float lam = max(0.0, dot(nW, toC / max(d, 1e-3)));
              totalEmissiveRadiance += uLava * diffuseColor.rgb * (lam * fall * flick);
            }
          }`,
        );
    };
    m.customProgramCacheKey = () => 'planetoid.surface.v2';
    return m;
  });
}

/** Flat-shaded triangle soup builder (positions + vertex colours + glow), grows by doubling. */
export class Soup {
  pos: Float32Array;
  col: Float32Array;
  glow: Float32Array;
  n = 0;

  constructor(cap = 1024) {
    this.pos = new Float32Array(cap * 3);
    this.col = new Float32Array(cap * 3);
    this.glow = new Float32Array(cap);
  }

  private grow(need: number): void {
    let cap = this.glow.length;
    if (this.n + need <= cap) return;
    while (this.n + need > cap) cap *= 2;
    const p = new Float32Array(cap * 3);
    p.set(this.pos);
    const c = new Float32Array(cap * 3);
    c.set(this.col);
    const g = new Float32Array(cap);
    g.set(this.glow);
    this.pos = p;
    this.col = c;
    this.glow = g;
  }

  vert(x: number, y: number, z: number, c: THREE.Color, glow = 0): void {
    this.grow(1);
    const i = this.n++;
    this.pos[i * 3] = x;
    this.pos[i * 3 + 1] = y;
    this.pos[i * 3 + 2] = z;
    this.col[i * 3] = c.r;
    this.col[i * 3 + 1] = c.g;
    this.col[i * 3 + 2] = c.b;
    this.glow[i] = glow;
  }

  tri(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, col: THREE.Color, ga = 0, gb = 0, gc = 0): void {
    this.vert(a.x, a.y, a.z, col, ga);
    this.vert(b.x, b.y, b.z, col, gb);
    this.vert(c.x, c.y, c.z, col, gc);
  }

  quad(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, col: THREE.Color, glow = 0): void {
    this.tri(a, b, c, col, glow, glow, glow);
    this.tri(a, c, d, col, glow, glow, glow);
  }

  /** A box: centre + half-axis vectors (right-handed: ax × ay = az), outward faces. */
  box(c: THREE.Vector3, ax: THREE.Vector3, ay: THREE.Vector3, az: THREE.Vector3, col: THREE.Color, glow = 0): void {
    const P: THREE.Vector3[] = [];
    for (const [sx, sy, sz] of BOX_SIGNS) P.push(c.clone().addScaledVector(ax, sx).addScaledVector(ay, sy).addScaledVector(az, sz));
    const [p0, p1, p2, p3, p4, p5, p6, p7] = P;
    this.quad(p3, p2, p6, p7, col, glow);
    this.quad(p1, p0, p4, p5, col, glow);
    this.quad(p2, p1, p5, p6, col, glow);
    this.quad(p0, p3, p7, p4, col, glow);
    this.quad(p7, p6, p5, p4, col, glow);
    this.quad(p0, p1, p2, p3, col, glow);
  }

  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos.slice(0, this.n * 3), 3));
    g.setAttribute('color', new THREE.BufferAttribute(this.col.slice(0, this.n * 3), 3));
    g.setAttribute('aGlow', new THREE.BufferAttribute(this.glow.slice(0, this.n), 1));
    g.computeVertexNormals();
    g.computeBoundingSphere();
    return g;
  }
}

const BOX_SIGNS: [number, number, number][] = [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1], [-1, 1, -1], [1, 1, -1], [1, 1, 1], [-1, 1, 1]];

/** Indexed collider mesh builder (positions relative to the body). */
export class ColMesh {
  v: number[] = [];
  i: number[] = [];

  add(x: number, y: number, z: number): number {
    this.v.push(x, y, z);
    return this.v.length / 3 - 1;
  }

  tri(a: number, b: number, c: number): void {
    this.i.push(a, b, c);
  }

  /** Two-sided-safe: a soup triangle from three points. */
  triP(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): void {
    const ia = this.add(a.x, a.y, a.z);
    const ib = this.add(b.x, b.y, b.z);
    const ic = this.add(c.x, c.y, c.z);
    this.tri(ia, ib, ic);
  }

  get empty(): boolean {
    return this.i.length === 0;
  }
}

/** Unit icosphere (shared vertices): positions (unit) + faces. */
export function icosphere(subdiv: number): { v: Float64Array; f: Uint32Array } {
  const t = (1 + Math.sqrt(5)) / 2;
  const verts: number[] = [];
  const add = (x: number, y: number, z: number): number => {
    const l = Math.sqrt(x * x + y * y + z * z);
    verts.push(x / l, y / l, z / l);
    return verts.length / 3 - 1;
  };
  for (const [x, y, z] of [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ]) add(x, y, z);
  let faces = [
    0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8,
    3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1,
  ];
  for (let s = 0; s < subdiv; s++) {
    const cache = new Map<number, number>();
    const mid = (a: number, b: number): number => {
      const k = a < b ? a * 1e6 + b : b * 1e6 + a;
      const hit = cache.get(k);
      if (hit !== undefined) return hit;
      const i = add(verts[a * 3] + verts[b * 3], verts[a * 3 + 1] + verts[b * 3 + 1], verts[a * 3 + 2] + verts[b * 3 + 2]);
      cache.set(k, i);
      return i;
    };
    const nf: number[] = [];
    for (let i = 0; i < faces.length; i += 3) {
      const a = faces[i], b = faces[i + 1], c = faces[i + 2];
      const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      nf.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
    }
    faces = nf;
  }
  return { v: Float64Array.from(verts), f: Uint32Array.from(faces) };
}
