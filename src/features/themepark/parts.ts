import * as THREE from 'three';
import { parkMaterial } from './materials';

/**
 * S10 · Every moving / breakable piece of a park in ONE BatchedMesh (1 draw call + its shadow): track pieces, support
 * columns, train cars, the wheel, gondolas, A-frame legs, drop-tower sections and gondola ring, the carousel rotor and
 * horses, stalls. Instance matrices are in the SITE frame (the batch is a child of the park root): callers convert
 * LOCAL (D03 / physics) matrices with `Park.fromLocal`.
 * Build order: `geo()` every geometry first (vertex counts), `create()`, then `add()` instances.
 */
export class Parts {
  mesh: THREE.BatchedMesh | null = null;
  private geos: THREE.BufferGeometry[] = [];
  private ids: number[] = [];
  private instances = 0;
  private static readonly HIDE = new THREE.Matrix4().makeScale(0, 0, 0);

  /** Register a geometry (before create): returns its slot (not the batch id). */
  geo(g: THREE.BufferGeometry): number {
    this.geos.push(g);
    return this.geos.length - 1;
  }

  /** Reserve instances (before create). */
  reserve(n: number): void {
    this.instances += n;
  }

  create(owner: string): THREE.BatchedMesh {
    let verts = 0;
    for (const g of this.geos) verts += g.getAttribute('position').count;
    const b = new THREE.BatchedMesh(Math.max(1, this.instances), Math.max(3, verts), 0, parkMaterial());
    for (const g of this.geos) this.ids.push(b.addGeometry(g));
    b.frustumCulled = false;
    b.castShadow = true;
    b.receiveShadow = true;
    b.name = 'themepark-parts';
    b.userData.owner = owner;
    this.mesh = b;
    return b;
  }

  /** New instance of geometry slot `slot` at a SITE matrix. */
  add(slot: number, m: THREE.Matrix4): number {
    const b = this.mesh!;
    const id = b.addInstance(this.ids[slot]);
    b.setMatrixAt(id, m);
    return id;
  }

  set(id: number, m: THREE.Matrix4): void {
    if (id >= 0) this.mesh?.setMatrixAt(id, m);
  }

  visible(id: number, on: boolean): void {
    if (id >= 0 && this.mesh) {
      this.mesh.setVisibleAt(id, on);
      if (!on) this.mesh.setMatrixAt(id, Parts.HIDE);
    }
  }

  dispose(): void {
    this.mesh?.removeFromParent();
    this.mesh?.dispose();
    this.mesh = null;
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
    this.ids.length = 0;
  }
}
