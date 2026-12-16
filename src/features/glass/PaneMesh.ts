import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';

/**
 * D06 · registered panes drawn by glass (`registerPanes({ render: true })`: greenhouses, bus shelters): ONE glossy
 * instanced quad set (1 draw call, double-sided, instance tint). Slots are handed out per group; a broken pane is a
 * zero matrix. Matrices relative to the mesh root (top-level: core shifts it).
 */
export class PaneMesh {
  readonly mesh: THREE.InstancedMesh;
  private readonly M: Float32Array;
  private readonly C: Float32Array;
  private lo = Infinity;
  private hi = -1;
  used = 0;
  private readonly freeRanges: number[] = [];
  private readonly col = new THREE.Color();

  constructor(readonly capacity: number) {
    const geo = new THREE.PlaneGeometry(1, 1);
    const mat = new THREE.MeshStandardMaterial({
      color: 0xffffff, roughness: 0.06, metalness: 0.4, transparent: true, opacity: 0.42, side: THREE.DoubleSide, depthWrite: false,
    });
    mat.name = 'glass.panes';
    const mesh = new THREE.InstancedMesh(geo, mat, capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.name = 'glass.panes';
    mesh.userData.owner = 'glass';
    this.mesh = mesh;
    this.M = mesh.instanceMatrix.array as Float32Array;
    this.C = mesh.instanceColor.array as Float32Array;
  }

  get material(): THREE.Material {
    return this.mesh.material as THREE.Material;
  }

  /** Reserve n consecutive slots (−1 = full). */
  reserve(n: number): number {
    for (let i = 0; i < this.freeRanges.length; i += 2) {
      if (this.freeRanges[i + 1] < n) continue;
      const s = this.freeRanges[i];
      this.freeRanges[i] += n;
      this.freeRanges[i + 1] -= n;
      if (this.freeRanges[i + 1] === 0) this.freeRanges.splice(i, 2);
      return s;
    }
    if (this.used + n > this.capacity) return -1;
    const s = this.used;
    this.used += n;
    return s;
  }

  /** Give back a reserved range (its slots are hidden). */
  release(start: number, n: number): void {
    for (let i = 0; i < n; i++) this.hide(start + i);
    this.freeRanges.push(start, n);
  }

  set(slot: number, x: number, y: number, z: number, ux: number, uy: number, uz: number, vx: number, vy: number, vz: number, nx: number, ny: number, nz: number, w: number, h: number, tint: number): void {
    const M = this.M, o = slot * 16;
    M[o] = ux * w; M[o + 1] = uy * w; M[o + 2] = uz * w; M[o + 3] = 0;
    M[o + 4] = vx * h; M[o + 5] = vy * h; M[o + 6] = vz * h; M[o + 7] = 0;
    M[o + 8] = nx; M[o + 9] = ny; M[o + 10] = nz; M[o + 11] = 0;
    M[o + 12] = x; M[o + 13] = y; M[o + 14] = z; M[o + 15] = 1;
    this.col.setHex(tint);
    const C = this.C, c = slot * 3;
    C[c] = this.col.r; C[c + 1] = this.col.g; C[c + 2] = this.col.b;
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
  }

  flush(): void {
    this.mesh.count = this.used;
    this.mesh.visible = this.used > 0;
    if (this.hi < 0) return;
    const lo = this.lo, n = this.hi - lo + 1;
    setUpdateRange(this.mesh.instanceMatrix, n * 16, lo * 16);
    setUpdateRange(this.mesh.instanceColor!, n * 3, lo * 3);
    this.lo = Infinity;
    this.hi = -1;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}
