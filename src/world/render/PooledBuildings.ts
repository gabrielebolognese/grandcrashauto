import * as THREE from 'three';
import { createFacadeMaterial, createRoofMaterial } from './materials';
import { setUpdateRange } from '../../core/nogc';
import { len3 } from '../../core/math';

/**
 * S05 · Pooled building renderer: the world facade shader (window grids, storefronts, awnings, neon fins, lit
 * windows at night that change over time) for buildings that come and go at runtime (towns, later B01 / B27 cities).
 * ONE pool for every generator: 3 InstancedMeshes (facade boxes, gable roofs, rooftop tanks) = 3 draw calls however
 * many sets are loaded. Sets are added / removed by key with ABSOLUTE positions (Float64); the instance buffers are
 * re-packed (LOCAL = absolute − origin offset) when something changed or the floating origin moved (the meshes are
 * flagged `noOriginShift`). Lots can be hidden one by one (D02 swaps a lot for its live fracture set).
 * Materials: new instances of the city's facade / roof materials (same program cache keys → no new shader compile).
 */

export interface PooledBox {
  x: number;
  z: number;
  /** Bottom (absolute y). */
  y: number;
  w: number;
  h: number;
  d: number;
  yaw: number;
  /** FacadeStyle id (see materials.ts). */
  style: number;
  color: number;
  accent: number;
  seed: number;
  floorH: number;
  baseOff: number;
  groundH: number;
  lit: number;
  /** Lot id (global: D02 hides by it), −1 = none. */
  lot: number;
}

export interface PooledRoof {
  x: number;
  z: number;
  y: number;
  /** Along the ridge (local X), across, height. */
  w: number;
  d: number;
  h: number;
  yaw: number;
  color: number;
  lot: number;
}

export interface PooledTank {
  x: number;
  z: number;
  y: number;
  r: number;
  h: number;
  color: number;
  lot: number;
}

interface SetRec {
  key: string;
  visible: boolean;
  nb: number;
  bPos: Float64Array; // x, z per box (absolute)
  bM: Float32Array; // 12: column-major 3×3 rotation·scale + y (x, z added at pack time) — [m0..m10, y]
  bC: Float32Array; // 3
  bSt: Float32Array; // 4
  bEx: Float32Array; // 4
  bAc: Float32Array; // 3
  bLot: Int32Array;
  nr: number;
  rPos: Float64Array;
  rM: Float32Array;
  rC: Float32Array;
  rLot: Int32Array;
  nt: number;
  tPos: Float64Array;
  tM: Float32Array;
  tC: Float32Array;
  tLot: Int32Array;
}

const _c = new THREE.Color();

function packRot(out: Float32Array, o: number, yaw: number, sx: number, sy: number, sz: number, y: number): void {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  // column-major (three Matrix4.elements): X axis, Y axis, Z axis
  out[o] = c * sx;
  out[o + 1] = 0;
  out[o + 2] = -s * sx;
  out[o + 3] = 0;
  out[o + 4] = sy;
  out[o + 5] = 0;
  out[o + 6] = s * sz;
  out[o + 7] = 0;
  out[o + 8] = c * sz;
  out[o + 9] = y;
  out[o + 10] = 0;
  out[o + 11] = 0;
}

export class PooledBuildingRenderer {
  readonly group = new THREE.Group();
  boxMesh: THREE.InstancedMesh;
  roofMesh: THREE.InstancedMesh;
  tankMesh: THREE.InstancedMesh;
  readonly facade: THREE.MeshStandardMaterial;
  readonly roofMat: THREE.MeshStandardMaterial;
  readonly tankMat: THREE.MeshStandardMaterial;
  private sets = new Map<string, SetRec>();
  private hidden = new Set<number>();
  private dirty = true;
  private offX = NaN;
  private offZ = NaN;
  readonly stats = { sets: 0, boxes: 0, roofs: 0, tanks: 0, packs: 0 };

  constructor(cap: { boxes?: number; roofs?: number; tanks?: number } = {}) {
    this.facade = createFacadeMaterial();
    this.roofMat = createRoofMaterial();
    this.tankMat = new THREE.MeshStandardMaterial({ roughness: 0.7, metalness: 0.1 });
    this.boxMesh = this.makeBoxMesh(cap.boxes ?? 2048);
    this.roofMesh = this.makeSimple(gableGeometry(), this.roofMat, cap.roofs ?? 1024);
    this.tankMesh = this.makeSimple(tankGeometry(), this.tankMat, cap.tanks ?? 64);
    this.group.name = 'pooled-buildings';
    this.group.userData.noOriginShift = true;
    this.group.add(this.boxMesh, this.roofMesh, this.tankMesh);
  }

  private makeBoxMesh(n: number): THREE.InstancedMesh {
    const g = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
    g.setAttribute('aStyle', new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4));
    g.setAttribute('aExtra', new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4));
    g.setAttribute('aAccent', new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3));
    const m = new THREE.InstancedMesh(g, this.facade, n);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
    return this.setup(m, 'pooled-boxes');
  }

  private makeSimple(g: THREE.BufferGeometry, mat: THREE.Material, n: number): THREE.InstancedMesh {
    const m = new THREE.InstancedMesh(g, mat, n);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
    return this.setup(m, 'pooled-simple');
  }

  private setup(m: THREE.InstancedMesh, name: string): THREE.InstancedMesh {
    m.name = name;
    m.count = 0;
    m.frustumCulled = false; // spans every loaded set; per-instance culling is not worth it
    m.castShadow = true;
    m.receiveShadow = true;
    m.matrixAutoUpdate = false;
    m.userData.noOriginShift = true;
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    return m;
  }

  has(key: string): boolean {
    return this.sets.has(key);
  }

  /** Add (or replace) a set of buildings (ABSOLUTE coordinates). */
  add(key: string, boxes: PooledBox[], roofs: PooledRoof[], tanks: PooledTank[] = []): void {
    this.remove(key);
    const nb = boxes.length, nr = roofs.length, nt = tanks.length;
    const S: SetRec = {
      key, visible: true,
      nb, bPos: new Float64Array(nb * 2), bM: new Float32Array(nb * 12), bC: new Float32Array(nb * 3), bSt: new Float32Array(nb * 4), bEx: new Float32Array(nb * 4), bAc: new Float32Array(nb * 3), bLot: new Int32Array(nb),
      nr, rPos: new Float64Array(nr * 2), rM: new Float32Array(nr * 12), rC: new Float32Array(nr * 3), rLot: new Int32Array(nr),
      nt, tPos: new Float64Array(nt * 2), tM: new Float32Array(nt * 12), tC: new Float32Array(nt * 3), tLot: new Int32Array(nt),
    };
    for (let i = 0; i < nb; i++) {
      const b = boxes[i];
      S.bPos[i * 2] = b.x;
      S.bPos[i * 2 + 1] = b.z;
      packRot(S.bM, i * 12, b.yaw, b.w, b.h, b.d, b.y);
      _c.setHex(b.color);
      S.bC[i * 3] = _c.r;
      S.bC[i * 3 + 1] = _c.g;
      S.bC[i * 3 + 2] = _c.b;
      _c.setHex(b.accent);
      S.bAc[i * 3] = _c.r;
      S.bAc[i * 3 + 1] = _c.g;
      S.bAc[i * 3 + 2] = _c.b;
      S.bSt[i * 4] = b.style;
      S.bSt[i * 4 + 1] = b.seed;
      S.bSt[i * 4 + 2] = b.floorH;
      S.bSt[i * 4 + 3] = b.baseOff;
      S.bEx[i * 4] = b.groundH;
      S.bEx[i * 4 + 1] = b.lit;
      S.bEx[i * 4 + 2] = 0;
      S.bEx[i * 4 + 3] = 0;
      S.bLot[i] = b.lot;
    }
    for (let i = 0; i < nr; i++) {
      const r = roofs[i];
      S.rPos[i * 2] = r.x;
      S.rPos[i * 2 + 1] = r.z;
      packRot(S.rM, i * 12, r.yaw, r.w, r.h, r.d, r.y);
      _c.setHex(r.color);
      S.rC[i * 3] = _c.r;
      S.rC[i * 3 + 1] = _c.g;
      S.rC[i * 3 + 2] = _c.b;
      S.rLot[i] = r.lot;
    }
    for (let i = 0; i < nt; i++) {
      const t = tanks[i];
      S.tPos[i * 2] = t.x;
      S.tPos[i * 2 + 1] = t.z;
      packRot(S.tM, i * 12, 0, t.r, t.h, t.r, t.y);
      _c.setHex(t.color);
      S.tC[i * 3] = _c.r;
      S.tC[i * 3 + 1] = _c.g;
      S.tC[i * 3 + 2] = _c.b;
      S.tLot[i] = t.lot;
    }
    this.sets.set(key, S);
    this.dirty = true;
  }

  remove(key: string): void {
    const S = this.sets.get(key);
    if (!S) return;
    for (let i = 0; i < S.nb; i++) this.hidden.delete(S.bLot[i]);
    this.sets.delete(key);
    this.dirty = true;
  }

  /** Show / hide a whole set (far towns beyond the camera's reach). */
  setVisible(key: string, on: boolean): void {
    const S = this.sets.get(key);
    if (!S || S.visible === on) return;
    S.visible = on;
    this.dirty = true;
  }

  /** S05 blackout: every box of a set loses power (windows, shop neon and storefront glow go dark; 0 = lit). */
  setPower(key: string, off: number): void {
    const S = this.sets.get(key);
    if (!S) return;
    for (let i = 0; i < S.nb; i++) S.bEx[i * 4 + 3] = off;
    this.dirty = true;
  }

  /** D02: hide / show one lot's instances (boxes, roofs, tanks with that lot id). */
  setLotHidden(lot: number, hidden: boolean): void {
    if (lot < 0 || hidden === this.hidden.has(lot)) return;
    if (hidden) this.hidden.add(lot);
    else this.hidden.delete(lot);
    this.dirty = true;
  }

  isLotHidden(lot: number): boolean {
    return this.hidden.has(lot);
  }

  markDirty(): void {
    this.dirty = true;
  }

  /** Re-pack when something changed or the origin moved. offX / offZ = ctx.origin.offset. */
  update(offX: number, offZ: number): void {
    if (!this.dirty && offX === this.offX && offZ === this.offZ) return;
    this.dirty = false;
    this.offX = offX;
    this.offZ = offZ;
    this.stats.packs++;
    let nb = 0, nr = 0, nt = 0;
    for (const S of this.sets.values()) {
      if (!S.visible) continue;
      nb += S.nb;
      nr += S.nr;
      nt += S.nt;
    }
    if (nb > this.boxMesh.instanceMatrix.count) this.growBoxes(nb);
    if (nr > this.roofMesh.instanceMatrix.count) this.roofMesh = this.regrow(this.roofMesh, gableGeometry(), this.roofMat, nr);
    if (nt > this.tankMesh.instanceMatrix.count) this.tankMesh = this.regrow(this.tankMesh, tankGeometry(), this.tankMat, nt);
    const hid = this.hidden;
    // boxes
    {
      const m = this.boxMesh;
      const M = m.instanceMatrix.array as Float32Array;
      const C = m.instanceColor!.array as Float32Array;
      const g = m.geometry;
      const aSt = g.getAttribute('aStyle') as THREE.InstancedBufferAttribute;
      const aEx = g.getAttribute('aExtra') as THREE.InstancedBufferAttribute;
      const aAc = g.getAttribute('aAccent') as THREE.InstancedBufferAttribute;
      const St = aSt.array as Float32Array, Ex = aEx.array as Float32Array, Ac = aAc.array as Float32Array;
      let n = 0;
      for (const S of this.sets.values()) {
        if (!S.visible) continue;
        for (let i = 0; i < S.nb; i++) {
          if (hid.size && hid.has(S.bLot[i])) continue;
          const o = n * 16, q = i * 12;
          M[o] = S.bM[q];
          M[o + 1] = S.bM[q + 1];
          M[o + 2] = S.bM[q + 2];
          M[o + 3] = 0;
          M[o + 4] = S.bM[q + 3];
          M[o + 5] = S.bM[q + 4];
          M[o + 6] = S.bM[q + 5];
          M[o + 7] = 0;
          M[o + 8] = S.bM[q + 6];
          M[o + 9] = S.bM[q + 7];
          M[o + 10] = S.bM[q + 8];
          M[o + 11] = 0;
          M[o + 12] = S.bPos[i * 2] - offX;
          M[o + 13] = S.bM[q + 9];
          M[o + 14] = S.bPos[i * 2 + 1] - offZ;
          M[o + 15] = 1;
          for (let k = 0; k < 3; k++) {
            C[n * 3 + k] = S.bC[i * 3 + k];
            Ac[n * 3 + k] = S.bAc[i * 3 + k];
          }
          for (let k = 0; k < 4; k++) {
            St[n * 4 + k] = S.bSt[i * 4 + k];
            Ex[n * 4 + k] = S.bEx[i * 4 + k];
          }
          n++;
        }
      }
      m.count = n;
      m.visible = n > 0;
      for (const a of [m.instanceMatrix, m.instanceColor!, aSt, aEx, aAc]) {
        setUpdateRange(a, Math.max(1, n) * a.itemSize);
        a.needsUpdate = true;
      }
      this.stats.boxes = n;
    }
    this.stats.roofs = this.packSimple(this.roofMesh, 'r', offX, offZ);
    this.stats.tanks = this.packSimple(this.tankMesh, 't', offX, offZ);
    this.stats.sets = this.sets.size;
  }

  private packSimple(m: THREE.InstancedMesh, which: 'r' | 't', offX: number, offZ: number): number {
    const M = m.instanceMatrix.array as Float32Array;
    const C = m.instanceColor!.array as Float32Array;
    const hid = this.hidden;
    let n = 0;
    for (const S of this.sets.values()) {
      if (!S.visible) continue;
      const cnt = which === 'r' ? S.nr : S.nt;
      const pos = which === 'r' ? S.rPos : S.tPos;
      const rm = which === 'r' ? S.rM : S.tM;
      const col = which === 'r' ? S.rC : S.tC;
      const lot = which === 'r' ? S.rLot : S.tLot;
      for (let i = 0; i < cnt; i++) {
        if (hid.size && hid.has(lot[i])) continue;
        const o = n * 16, q = i * 12;
        M[o] = rm[q];
        M[o + 1] = rm[q + 1];
        M[o + 2] = rm[q + 2];
        M[o + 3] = 0;
        M[o + 4] = rm[q + 3];
        M[o + 5] = rm[q + 4];
        M[o + 6] = rm[q + 5];
        M[o + 7] = 0;
        M[o + 8] = rm[q + 6];
        M[o + 9] = rm[q + 7];
        M[o + 10] = rm[q + 8];
        M[o + 11] = 0;
        M[o + 12] = pos[i * 2] - offX;
        M[o + 13] = rm[q + 9];
        M[o + 14] = pos[i * 2 + 1] - offZ;
        M[o + 15] = 1;
        C[n * 3] = col[i * 3];
        C[n * 3 + 1] = col[i * 3 + 1];
        C[n * 3 + 2] = col[i * 3 + 2];
        n++;
      }
    }
    m.count = n;
    m.visible = n > 0;
    for (const a of [m.instanceMatrix, m.instanceColor!]) {
      setUpdateRange(a, Math.max(1, n) * a.itemSize);
      a.needsUpdate = true;
    }
    return n;
  }

  private growBoxes(n: number): void {
    let cap = this.boxMesh.instanceMatrix.count;
    if (n <= cap) return;
    while (cap < n) cap *= 2;
    const old = this.boxMesh;
    this.boxMesh = this.makeBoxMesh(cap);
    this.group.remove(old);
    old.geometry.dispose();
    old.dispose();
    this.group.add(this.boxMesh);
  }

  private regrow(old: THREE.InstancedMesh, g: THREE.BufferGeometry, mat: THREE.Material, n: number): THREE.InstancedMesh {
    let cap = old.instanceMatrix.count;
    while (cap < n) cap *= 2;
    const m = this.makeSimple(g, mat, cap);
    this.group.remove(old);
    old.geometry.dispose();
    old.dispose();
    this.group.add(m);
    return m;
  }

  dispose(): void {
    for (const m of [this.boxMesh, this.roofMesh, this.tankMesh]) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.group.removeFromParent();
    this.facade.dispose();
    this.roofMat.dispose();
    this.tankMat.dispose();
    this.sets.clear();
    this.hidden.clear();
  }
}

/** Gable prism: base rectangle x∈[-.5,.5], z∈[-.5,.5] at y=0, ridge along x at y=1 (same as Buildings.ts). */
export function gableGeometry(): THREE.BufferGeometry {
  const v: number[] = [];
  const n: number[] = [];
  const push = (a: number[], b: number[], c: number[]) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = len3(nx, ny, nz) || 1;
    nx /= l;
    ny /= l;
    nz /= l;
    v.push(...a, ...b, ...c);
    for (let i = 0; i < 3; i++) n.push(nx, ny, nz);
  };
  const A = [-0.5, 0, -0.5], B = [0.5, 0, -0.5], C = [0.5, 0, 0.5], D = [-0.5, 0, 0.5], R1 = [-0.5, 1, 0], R2 = [0.5, 1, 0];
  push(A, R1, R2);
  push(A, R2, B);
  push(D, C, R2);
  push(D, R2, R1);
  push(A, D, R1);
  push(B, R2, C);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(n, 3));
  return g;
}

function tankGeometry(): THREE.BufferGeometry {
  const body = new THREE.CylinderGeometry(1, 1, 0.62, 12, 1).translate(0, 0.25 + 0.31, 0);
  const cap = new THREE.ConeGeometry(1.05, 0.22, 12, 1).translate(0, 0.25 + 0.62 + 0.11, 0);
  const legs = new THREE.BoxGeometry(1.5, 0.25, 0.12).translate(0, 0.125, 0);
  const legs2 = new THREE.BoxGeometry(0.12, 0.25, 1.5).translate(0, 0.125, 0);
  const pos: number[] = [];
  const nor: number[] = [];
  for (const g of [body, cap, legs, legs2]) {
    const ng = g.toNonIndexed();
    const p = ng.getAttribute('position').array as Float32Array;
    const q = ng.getAttribute('normal').array as Float32Array;
    for (let i = 0; i < p.length; i++) pos.push(p[i]);
    for (let i = 0; i < q.length; i++) nor.push(q[i]);
    ng.dispose();
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return out;
}
