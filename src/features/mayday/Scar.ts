import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { setUpdateRange } from '../../core/nogc';

/**
 * T7-N05 · a ground ribbon in ONE draw call: independent quads (4 vertices each) written into a ring, so separate
 * slides never join. Used for the burned slide scar (dark, ≤ 600 m per slide) and for the chosen site's green
 * approach ribbon. The mesh is a top-level scene child (core moves it on origin shifts): vertices are written in
 * mesh-local space (LOCAL point − mesh.position), so nothing here needs an originShift handler.
 */
export class Ribbon {
  readonly mesh: THREE.Mesh;
  private readonly pos: Float32Array;
  private readonly col: Float32Array;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly colAttr: THREE.BufferAttribute;
  private head = 0;
  private used = 0;
  private dirtyLo = Infinity;
  private dirtyHi = -1;

  constructor(private ctx: GameContext, readonly cap: number, material: THREE.Material, owner: string) {
    const g = new THREE.BufferGeometry();
    this.pos = new Float32Array(cap * 4 * 3);
    this.col = new Float32Array(cap * 4 * 3);
    this.posAttr = new THREE.BufferAttribute(this.pos, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.colAttr = new THREE.BufferAttribute(this.col, 3);
    this.colAttr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.posAttr);
    g.setAttribute('color', this.colAttr);
    const idx = new Uint32Array(cap * 6);
    for (let i = 0; i < cap; i++) {
      const v = i * 4, k = i * 6;
      idx[k] = v;
      idx[k + 1] = v + 2;
      idx[k + 2] = v + 1;
      idx[k + 3] = v + 1;
      idx[k + 4] = v + 2;
      idx[k + 5] = v + 3;
    }
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.setDrawRange(0, 0);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7); // never culled (it spans kilometres)
    this.mesh = new THREE.Mesh(g, material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.userData.owner = owner;
    this.mesh.matrixAutoUpdate = true;
    this.mesh.visible = false;
  }

  attach(): void {
    if (!this.mesh.parent) this.ctx.engine.scene.add(this.mesh);
  }

  /**
   * One quad from segment start a to end b (LOCAL points on the ground), half-width hw, colour (r, g, b) at the edges
   * and the centre line (the vertex colours shade it: the scar is blackest in its middle).
   */
  quad(ax: number, ay: number, az: number, bx: number, by: number, bz: number, hw: number, r: number, gg: number, b: number): void {
    let dx = bx - ax, dz = bz - az;
    const l = Math.sqrt(dx * dx + dz * dz);
    if (l < 1e-3) return;
    dx /= l;
    dz /= l;
    const nx = -dz * hw, nz = dx * hw;
    const o = this.mesh.position;
    const i = this.head;
    const p = this.pos, c = this.col;
    let k = i * 12;
    p[k] = ax + nx - o.x;
    p[k + 1] = ay - o.y;
    p[k + 2] = az + nz - o.z;
    p[k + 3] = ax - nx - o.x;
    p[k + 4] = ay - o.y;
    p[k + 5] = az - nz - o.z;
    p[k + 6] = bx + nx - o.x;
    p[k + 7] = by - o.y;
    p[k + 8] = bz + nz - o.z;
    p[k + 9] = bx - nx - o.x;
    p[k + 10] = by - o.y;
    p[k + 11] = bz - nz - o.z;
    for (let v = 0; v < 4; v++) {
      c[k] = r;
      c[k + 1] = gg;
      c[k + 2] = b;
      k += 3;
    }
    if (i < this.dirtyLo) this.dirtyLo = i;
    if (i > this.dirtyHi) this.dirtyHi = i;
    this.head = (i + 1) % this.cap;
    if (this.used < this.cap) this.used++;
    this.mesh.visible = true;
  }

  clear(): void {
    this.head = 0;
    this.used = 0;
    this.mesh.geometry.setDrawRange(0, 0);
    this.mesh.visible = false;
    this.dirtyLo = Infinity;
    this.dirtyHi = -1;
  }

  /** Upload what changed (once per frame, before render). */
  flush(): void {
    if (this.dirtyHi < 0) return;
    const lo = this.dirtyLo, hi = this.dirtyHi;
    setUpdateRange(this.posAttr, (hi - lo + 1) * 12, lo * 12);
    setUpdateRange(this.colAttr, (hi - lo + 1) * 12, lo * 12);
    this.mesh.geometry.setDrawRange(0, this.used * 6);
    this.dirtyLo = Infinity;
    this.dirtyHi = -1;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
  }
}

/** The scar material: burned black-brown, vertex shaded, drawn over the road (polygon offset), no depth write. */
export function scarMaterial(): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    vertexColors: true, transparent: true, opacity: 0.88, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2,
    polygonOffsetUnits: -4, fog: true,
  });
}

/** The site ribbon: glowing green, additive-ish, never fogged away (you see it from 2 000 m). */
export function siteMaterial(): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    vertexColors: true, transparent: true, opacity: 0.55, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3,
    polygonOffsetUnits: -6, fog: false, toneMapped: false, side: THREE.DoubleSide,
  });
}
