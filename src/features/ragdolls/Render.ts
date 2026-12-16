import * as THREE from 'three';
import type { Appearance } from '../../npc/appearance';
import { makeNpcDepthMaterial, makeNpcMaterial } from '../../npc/material';
import { buildFar, buildHero, buildMid } from '../../npc/model';
import type { NpcSkin } from '../../npc/skin';

interface Lod {
  mesh: THREE.InstancedMesh;
  animA: THREE.InstancedBufferAttribute;
  animB: THREE.InstancedBufferAttribute;
  col0: THREE.InstancedBufferAttribute;
  col1: THREE.InstancedBufferAttribute;
  extra: THREE.InstancedBufferAttribute;
  attrs: THREE.InstancedBufferAttribute[];
  cap: number;
  n: number;
}

/**
 * C03 · ragdoll bodies on screen: 3 instanced LOD meshes sharing the pedestrian program (hero mesh with real shadows
 * for the nearest few, mid skinned mesh, far rigid boxes), every body reading its pose from a LivePoses row
 * (iAnimA.x = −(row + 1)). Instance matrix = T(anchor) · S(scale). ≤ 3 draw calls (+1 shadow depth), 0 when empty.
 */
export class RagdollRender {
  readonly root = new THREE.Group();
  private lods: Lod[] = [];
  drawCalls = 0;

  constructor(skin: NpcSkin, caps: readonly [number, number, number]) {
    const geos = [buildHero(), buildMid(), buildFar()];
    geos.forEach((g, li) => {
      const cap = caps[li];
      const mk = () => {
        const a = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
        a.setUsage(THREE.DynamicDrawUsage);
        return a;
      };
      const L = { animA: mk(), animB: mk(), col0: mk(), col1: mk(), extra: mk(), cap, n: 0 } as Lod;
      L.attrs = [L.animA, L.animB, L.col0, L.col1, L.extra];
      g.setAttribute('iAnimA', L.animA);
      g.setAttribute('iAnimB', L.animB);
      g.setAttribute('iCol0', L.col0);
      g.setAttribute('iCol1', L.col1);
      g.setAttribute('iExtra', L.extra);
      const mesh = new THREE.InstancedMesh(g, makeNpcMaterial(skin.uniforms, li === 2), cap);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.count = 0;
      mesh.visible = false;
      mesh.receiveShadow = true;
      mesh.name = `ragdolls-lod${li}`;
      if (li === 0) mesh.customDepthMaterial = makeNpcDepthMaterial(skin.uniforms, false);
      L.mesh = mesh;
      this.lods.push(L);
      this.root.add(mesh);
    });
    this.root.name = 'ragdolls';
    this.root.userData.noOriginShift = true; // instance matrices are rewritten from shifted anchors every frame
  }

  setShadows(on: boolean): void {
    this.lods[0].mesh.castShadow = on;
  }

  cap(lod: number): number {
    return this.lods[lod].cap;
  }
  count(lod: number): number {
    return this.lods[lod].n;
  }

  begin(): void {
    for (const L of this.lods) L.n = 0;
  }

  /** One body. Returns false when that LOD is full. */
  push(lod: number, ax: number, ay: number, az: number, s: number, row: number, app: Appearance, soot: number, fade: number): boolean {
    const L = this.lods[lod];
    if (L.n >= L.cap) return false;
    const k = L.n++;
    const m = L.mesh.instanceMatrix.array as Float32Array;
    const o = k * 16;
    m[o] = s;
    m[o + 1] = 0;
    m[o + 2] = 0;
    m[o + 3] = 0;
    m[o + 4] = 0;
    m[o + 5] = s;
    m[o + 6] = 0;
    m[o + 7] = 0;
    m[o + 8] = 0;
    m[o + 9] = 0;
    m[o + 10] = s;
    m[o + 11] = 0;
    m[o + 12] = ax;
    m[o + 13] = ay;
    m[o + 14] = az;
    m[o + 15] = 1;
    const q = k * 4;
    const a = L.animA.array as Float32Array;
    a[q] = -(row + 1);
    a[q + 1] = 0;
    a[q + 2] = 0;
    a[q + 3] = 0;
    const b = L.animB.array as Float32Array;
    b[q] = 0;
    b[q + 1] = 0;
    b[q + 2] = 0;
    b[q + 3] = fade;
    const c0 = L.col0.array as Float32Array;
    c0[q] = app.skin;
    c0[q + 1] = app.top;
    c0[q + 2] = app.bottom;
    c0[q + 3] = app.shoes;
    const c1 = L.col1.array as Float32Array;
    c1[q] = app.hair;
    c1[q + 1] = app.acc;
    c1[q + 2] = app.inner;
    c1[q + 3] = app.flags;
    const ex = L.extra.array as Float32Array;
    ex[q] = 0;
    ex[q + 1] = 0;
    ex[q + 2] = app.shape;
    ex[q + 3] = soot;
    return true;
  }

  end(): void {
    let dc = 0;
    for (const L of this.lods) {
      const n = L.n;
      L.mesh.count = n;
      L.mesh.visible = n > 0;
      if (n === 0) continue;
      dc++;
      for (const a of L.attrs) {
        a.clearUpdateRanges();
        a.addUpdateRange(0, n * 4);
        a.needsUpdate = true;
      }
      L.mesh.instanceMatrix.clearUpdateRanges();
      L.mesh.instanceMatrix.addUpdateRange(0, n * 16);
      L.mesh.instanceMatrix.needsUpdate = true;
    }
    this.drawCalls = dc;
  }

  dispose(): void {
    for (const L of this.lods) {
      L.mesh.geometry.dispose();
      (L.mesh.material as THREE.Material).dispose();
      L.mesh.customDepthMaterial?.dispose();
      L.mesh.dispose();
    }
    this.lods.length = 0;
    this.root.removeFromParent();
  }
}
