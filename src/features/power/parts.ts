import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { libMaterial } from '../../core/materials';
import { Geo, pylonGeometry, rotorGeometry, turbineGeometry } from '../../terrain/scatterModels';

/**
 * S11 · wreck geometry (scale 1, the scatter's own models cut into pieces) and a tiny instanced slot pool.
 * Turbine (scatter model): tower frustum r 2.1 → 1.1 over 60 m, nacelle 59.5–62.6 m, rotor hub 62 m up and 3.2 m in
 * front of the axis, three 29 m blades. Pylon: 30 m lattice, arms at 22 / 27 m.
 */

const C = (hex: number) => new THREE.Color(hex);
const WHITE = 0xf4f6f8;

/** Tower halves, centred on their segment (D03 frames are segment centres): 30 m each at scale 1. */
export const TOWER_H = 60;
export const HUB_Y = 62;
export const HUB_FWD = 3.2;
export const BLADE_L = 29.2;
export const PYLON_H = 30;
export const PYLON_ATTACH = 27;

export function towerLowGeometry(): THREE.BufferGeometry {
  const g = new Geo();
  g.frustum(8, -15, 2.1, 15, 1.6, C(WHITE), null);
  g.box(-2.2, -15, -2.2, 2.2, -14.4, 2.2, C(0xc9c6c2));
  // a torn ring at the waist (darker: the fold shows)
  g.frustum(8, 14.2, 1.65, 15, 1.6, C(0x9aa0a6), null);
  return g.build();
}

export function towerHighGeometry(): THREE.BufferGeometry {
  const g = new Geo();
  g.frustum(8, -15, 1.6, 15, 1.1, C(WHITE), null);
  g.frustum(8, -15, 1.62, -14.2, 1.58, C(0x9aa0a6), null);
  return g.build();
}

/** Nacelle, centred (hub side +Z). */
export function nacelleGeometry(): THREE.BufferGeometry {
  const g = new Geo();
  g.box(-1.3, -1.55, -3.5, 1.3, 1.55, 3.5, C(WHITE));
  g.box(-0.9, -0.9, 3.5, 0.9, 0.9, 4.6, C(0xe8eaec));
  g.box(-0.5, -1.55, -0.5, 0.5, -1.0, 0.5, C(0x8a9098)); // yaw bearing stub
  return g.build();
}

/** One blade, centred, along +X (root at −X), flat in X/Y, both faces. */
export function bladeGeometry(): THREE.BufferGeometry {
  const g = new Geo();
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const h = BLADE_L / 2;
  const w = C(0xf7f8fa), d = C(0xe4e7ea);
  const p0 = v(-h, 0.9, 0.12), p1 = v(-h, -0.5, 0.12), p2 = v(h, -0.15, 0.02), p3 = v(h, 0.35, 0.02);
  g.quadV(p0, p1, p2, p3, w);
  g.quadV(p3, p2, p1, p0, d);
  // root cuff
  g.box(-h - 0.4, -0.6, -0.4, -h + 0.6, 0.6, 0.4, C(0xd0d4d8));
  return g.build();
}

/** The scatter pylon, centred on its 30 m height. */
export function pylonCentredGeometry(): THREE.BufferGeometry {
  const g = pylonGeometry();
  g.translate(0, -PYLON_H / 2, 0);
  g.computeBoundingSphere();
  return g;
}

export { rotorGeometry, turbineGeometry };

/**
 * Instanced slots for wreck parts: one draw call per kind, hidden slots = zero matrix. Instance matrices are LOCAL
 * minus the mesh position (the mesh is a top-level scene child: core shifts it on origin shifts, stored matrices stay
 * right). alloc() recycles the oldest slot when full (its owner's `steal` runs first).
 */
export class PartMesh {
  readonly mesh: THREE.InstancedMesh;
  private free: number[] = [];
  private born: Float64Array;
  private steal: (((slot: number) => void) | null)[];
  private stamp = 0;
  private dirty = false;
  private static readonly ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
  private static readonly M = new THREE.Matrix4();

  constructor(ctx: GameContext, geometry: THREE.BufferGeometry, readonly cap: number, name: string, shadow = true) {
    this.mesh = new THREE.InstancedMesh(geometry, libMaterial('vc.flat', ctx), cap);
    this.mesh.name = `power.${name}`;
    this.mesh.userData.owner = 'power';
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = shadow;
    this.mesh.receiveShadow = false;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < cap; i++) {
      this.mesh.setMatrixAt(i, PartMesh.ZERO);
      this.free.push(cap - 1 - i);
    }
    this.born = new Float64Array(cap);
    this.steal = new Array(cap).fill(null);
    this.mesh.visible = false;
  }

  get used(): number {
    return this.cap - this.free.length;
  }

  alloc(steal: ((slot: number) => void) | null): number {
    let s = this.free.pop();
    if (s === undefined) {
      let best = 0;
      for (let i = 1; i < this.cap; i++) if (this.born[i] < this.born[best]) best = i;
      s = best;
      const f = this.steal[s];
      this.steal[s] = null;
      if (f) f(s);
      // the owner released it inside steal(): take it back off the free list
      const k = this.free.lastIndexOf(s);
      if (k >= 0) this.free.splice(k, 1);
    }
    this.born[s] = ++this.stamp;
    this.steal[s] = steal;
    this.mesh.visible = true;
    return s;
  }

  /** Slot pose from a LOCAL world matrix. */
  set(slot: number, m: THREE.Matrix4): void {
    if (slot < 0) return;
    const M = PartMesh.M.copy(m);
    const p = this.mesh.position;
    M.elements[12] -= p.x;
    M.elements[13] -= p.y;
    M.elements[14] -= p.z;
    this.mesh.setMatrixAt(slot, M);
    this.dirty = true;
  }

  hide(slot: number): void {
    if (slot < 0) return;
    this.mesh.setMatrixAt(slot, PartMesh.ZERO);
    this.dirty = true;
  }

  release(slot: number): void {
    if (slot < 0 || this.free.includes(slot)) return;
    this.hide(slot);
    this.steal[slot] = null;
    this.born[slot] = 0;
    this.free.push(slot);
    if (this.free.length === this.cap) this.mesh.visible = false;
  }

  flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  releaseAll(): void {
    for (let i = 0; i < this.cap; i++) {
      const f = this.steal[i];
      this.steal[i] = null;
      if (f) f(i);
    }
    this.free.length = 0;
    for (let i = 0; i < this.cap; i++) {
      this.mesh.setMatrixAt(i, PartMesh.ZERO);
      this.born[i] = 0;
      this.free.push(this.cap - 1 - i);
    }
    this.mesh.visible = false;
    this.dirty = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}
