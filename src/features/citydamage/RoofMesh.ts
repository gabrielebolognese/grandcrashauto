import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { createRoofMaterial } from '../../world/render/materials';
import { len3 } from '../../core/math';
import { addUpdateRange } from '../../core/nogc';

export const ROOF_CAP = 256;

/**
 * Live gable roofs + rooftop water tanks of live buildings (D02): ONE InstancedMesh (1 draw call) whose geometry holds
 * both shapes; a per-instance `aWhich` (0 gable, 1 tank) collapses the other shape in the vertex shader. Drawn with
 * the world's roof material (+ the same weather patch), so a live house keeps its exact roof until it slides off as
 * debris. Same root-relative convention as ChunkMesh (root shifted by core, rootAbs captured by the system).
 */
export class RoofMesh {
  readonly root = new THREE.Group();
  mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  M: Float32Array = new Float32Array(0);
  C: Float32Array = new Float32Array(0);
  W: Float32Array = new Float32Array(0);
  private ranges: { start: number; n: number }[] = [];
  private lo = 0x7fffffff;
  private hi = -1;
  count = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    const { ctx } = this;
    this.root.name = 'citydamage-roofs';
    ctx.engine.scene.add(this.root);
    let mat: THREE.MeshStandardMaterial;
    try {
      mat = createRoofMaterial();
      const prev = mat.onBeforeCompile;
      mat.onBeforeCompile = (shader, renderer) => {
        prev.call(mat, shader, renderer);
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\nattribute float aPart; attribute float aWhich;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nif (abs(aPart - aWhich) > 0.5) transformed = vec3(0.0);');
      };
      mat.customProgramCacheKey = () => 'citydamage-roof-v1';
      ctx.env.patchMaterial?.(mat, 'building');
    } catch (err) {
      reportError('[citydamage] roof material failed', err);
      mat = new THREE.MeshStandardMaterial({ color: 0xc8644a, roughness: 0.8 });
    }
    this.mat = mat;
    const geo = roofTankGeometry();
    const w = new THREE.InstancedBufferAttribute(new Float32Array(ROOF_CAP), 1);
    w.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aWhich', w);
    const mesh = new THREE.InstancedMesh(geo, mat, ROOF_CAP);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(ROOF_CAP * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = !!ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    mesh.name = 'citydamage-roofs';
    mesh.visible = false;
    mesh.userData.warmup = true;
    this.mesh = mesh;
    this.root.add(mesh);
    this.M = mesh.instanceMatrix.array as Float32Array;
    this.M.fill(0);
    for (let s = 0; s < ROOF_CAP; s++) this.M[s * 16 + 15] = 1;
    this.C = mesh.instanceColor.array as Float32Array;
    this.W = w.array as Float32Array;
  }

  setShadows(on: boolean): void {
    if (this.mesh) this.mesh.castShadow = on;
  }

  alloc(n: number): number {
    if (!this.mesh || n <= 0) return -1;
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
    if (pos + n > ROOF_CAP) return -1;
    this.ranges.splice(at, 0, { start: pos, n });
    this.refresh();
    return pos;
  }

  free(start: number): void {
    const i = this.ranges.findIndex((r) => r.start === start);
    if (i < 0) return;
    const n = this.ranges[i].n;
    this.ranges.splice(i, 1);
    for (let s = start; s < start + n; s++) this.hide(s);
    this.refresh();
  }

  freeAll(): void {
    this.ranges.length = 0;
    this.refresh();
  }

  private refresh(): void {
    const last = this.ranges[this.ranges.length - 1];
    this.count = last ? last.start + last.n : 0;
    if (this.mesh) {
      this.mesh.count = this.count;
      this.mesh.visible = this.count > 0;
    }
  }

  hide(slot: number): void {
    const o = slot * 16;
    for (let q = 0; q < 16; q++) this.M[o + q] = 0;
    this.M[o + 15] = 1;
    this.mark(slot);
  }

  mark(slot: number): void {
    if (slot < this.lo) this.lo = slot;
    if (slot > this.hi) this.hi = slot;
  }

  flush(): void {
    if (this.hi < 0 || !this.mesh) return;
    const lo = this.lo, n = this.hi - lo + 1;
    const m = this.mesh;
    addUpdateRange(m.instanceMatrix, lo * 16, n * 16);
    m.instanceMatrix.needsUpdate = true;
    addUpdateRange(m.instanceColor!, lo * 3, n * 3);
    m.instanceColor!.needsUpdate = true;
    const w = m.geometry.getAttribute('aWhich') as THREE.InstancedBufferAttribute;
    addUpdateRange(w, lo, n);
    w.needsUpdate = true;
    this.lo = 0x7fffffff;
    this.hi = -1;
  }

  dispose(): void {
    if (this.mesh) {
      this.mesh.geometry.dispose();
      this.mesh.dispose();
      this.root.remove(this.mesh);
    }
    this.mat?.dispose();
    this.mesh = null;
    this.mat = null;
    this.root.removeFromParent();
  }
}

/** Gable prism (ridge along X, base y 0..1, x/z ∈ [-0.5, 0.5]) + the world's water tank (r 1, h ~1.1), aPart 0 / 1. */
function roofTankGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const part: number[] = [];
  const tri = (a: number[], b: number[], c: number[]) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = len3(nx, ny, nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    pos.push(...a, ...b, ...c);
    for (let i = 0; i < 3; i++) {
      nor.push(nx, ny, nz);
      part.push(0);
    }
  };
  const A = [-0.5, 0, -0.5], B = [0.5, 0, -0.5], C = [0.5, 0, 0.5], D = [-0.5, 0, 0.5], R1 = [-0.5, 1, 0], R2 = [0.5, 1, 0];
  tri(A, R1, R2);
  tri(A, R2, B);
  tri(D, C, R2);
  tri(D, R2, R1);
  tri(A, D, R1);
  tri(B, R2, C);
  const body = new THREE.CylinderGeometry(1, 1, 0.62, 12, 1).translate(0, 0.25 + 0.31, 0);
  const cap = new THREE.ConeGeometry(1.05, 0.22, 12, 1).translate(0, 0.25 + 0.62 + 0.11, 0);
  const legs = new THREE.BoxGeometry(1.5, 0.25, 0.12).translate(0, 0.125, 0);
  const legs2 = new THREE.BoxGeometry(0.12, 0.25, 1.5).translate(0, 0.125, 0);
  for (const g0 of [body, cap, legs, legs2]) {
    const g = g0.toNonIndexed();
    const p = g.getAttribute('position').array as Float32Array;
    const n = g.getAttribute('normal').array as Float32Array;
    for (let i = 0; i < p.length; i++) {
      pos.push(p[i]);
      nor.push(n[i]);
    }
    for (let i = 0; i < p.length / 3; i++) part.push(1);
    g.dispose();
    g0.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  out.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 1));
  return out;
}
