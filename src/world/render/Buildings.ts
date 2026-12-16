import * as THREE from 'three';
import type { BoxPart, RoofPart, TankPart } from '../gen/model';
import { createFacadeMaterial, createRoofMaterial } from './materials';
import { len3 } from '../../core/math';
import { setUpdateRange, addUpdateRange } from '../../core/nogc';

/**
 * All buildings as 3 instanced meshes (facade boxes, gable roofs, rooftop tanks). Instances are grouped per 100 m
 * chunk; the visible set (loaded chunks + all towers for the skyline) is re-packed when streaming changes, sorted
 * front-to-back around the focus to help early-z (facade shader is the most expensive fragment work in the city).
 */
const tmpM = new THREE.Matrix4();
const tmpQ = new THREE.Quaternion();
const tmpP = new THREE.Vector3();
const tmpS = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const tmpC = new THREE.Color();

interface Packed {
  m: Float32Array; // 16 per instance
  c: Float32Array; // 3
  st: Float32Array; // 4
  ex: Float32Array; // 4
  ac: Float32Array; // 3
  cx: Float32Array; // centre x (sorting)
  cz: Float32Array;
  tower: Uint8Array;
  count: number;
  /** T6 hook (D02): lot id per part (-1 = none) + its instance slot after the last rebuild (-1 = not drawn). */
  lot: Int32Array;
  slot: Int32Array;
}

const chunkKeyOf = (x: number, z: number, cs: number) => `${Math.floor(x / cs)},${Math.floor(z / cs)}`;

export class BuildingRenderer {
  readonly group = new THREE.Group();
  readonly boxMesh: THREE.InstancedMesh;
  readonly roofMesh: THREE.InstancedMesh;
  readonly tankMesh: THREE.InstancedMesh;
  readonly facade: THREE.MeshStandardMaterial;
  readonly roofMat: THREE.MeshStandardMaterial;
  readonly tankMat: THREE.MeshStandardMaterial;
  private boxChunks = new Map<string, Packed>();
  private roofChunks = new Map<string, { m: Float32Array; c: Float32Array; count: number; lot?: Int32Array }>();
  private tankChunks = new Map<string, { m: Float32Array; c: Float32Array; count: number; lot?: Int32Array }>();
  /** T6 hook (D02): lots replaced by destructible-city live buildings / rubble (skipped by rebuild). */
  readonly hiddenLots = new Set<number>();
  private lotParts = new Map<number, Packed[]>();
  private last: { loaded: Set<string>; x: number; z: number } | null = null;
  private towerKeys = new Set<string>();
  private order: Int32Array;
  private dist: Float32Array;
  /** Detail level: 0 full, 1 = skip small parts (high altitude). */
  detail = 0;
  /** ASK-T1 (Z07-b): > 0 = tiny trims (style 4, < 3 m tall) farther than this (m) from the focus are skipped (phones). */
  trimDist = 0;

  constructor(parts: BoxPart[], roofs: RoofPart[], tanks: TankPart[], private chunkSize: number, facade?: THREE.Material, roofMat?: THREE.Material, tankMat?: THREE.Material, opts?: { tankSegs?: number }) {
    this.facade = (facade as THREE.MeshStandardMaterial) ?? createFacadeMaterial();
    this.roofMat = (roofMat as THREE.MeshStandardMaterial) ?? createRoofMaterial();
    this.tankMat = (tankMat as THREE.MeshStandardMaterial) ?? new THREE.MeshStandardMaterial({ roughness: 0.7, metalness: 0.1 });
    const boxGeo = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
    this.boxMesh = new THREE.InstancedMesh(boxGeo, this.facade, Math.max(1, parts.length));
    const nb = Math.max(1, parts.length);
    boxGeo.setAttribute('aStyle', new THREE.InstancedBufferAttribute(new Float32Array(nb * 4), 4));
    boxGeo.setAttribute('aExtra', new THREE.InstancedBufferAttribute(new Float32Array(nb * 4), 4));
    boxGeo.setAttribute('aAccent', new THREE.InstancedBufferAttribute(new Float32Array(nb * 3), 3));
    this.boxMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(nb * 3), 3);
    this.order = new Int32Array(nb);
    this.dist = new Float32Array(nb);

    // pack box parts per chunk
    const byChunk = new Map<string, BoxPart[]>();
    for (const p of parts) {
      const k = chunkKeyOf(p.cx, p.cz, chunkSize);
      let a = byChunk.get(k);
      if (!a) byChunk.set(k, (a = []));
      a.push(p);
    }
    for (const [k, list] of byChunk) {
      const n = list.length;
      const pk: Packed = { m: new Float32Array(n * 16), c: new Float32Array(n * 3), st: new Float32Array(n * 4), ex: new Float32Array(n * 4), ac: new Float32Array(n * 3), cx: new Float32Array(n), cz: new Float32Array(n), tower: new Uint8Array(n), count: n, lot: new Int32Array(n).fill(-1), slot: new Int32Array(n).fill(-1) };
      list.forEach((p, i) => {
        tmpQ.setFromAxisAngle(UP, p.yaw);
        tmpM.compose(tmpP.set(p.cx, p.y, p.cz), tmpQ, tmpS.set(p.w, p.h, p.d));
        tmpM.toArray(pk.m, i * 16);
        tmpC.setHex(p.color);
        pk.c.set([tmpC.r, tmpC.g, tmpC.b], i * 3);
        tmpC.setHex(p.accent);
        pk.ac.set([tmpC.r, tmpC.g, tmpC.b], i * 3);
        pk.st.set([p.style, p.seed, p.floorH, p.baseOff], i * 4);
        pk.ex.set([p.groundH, p.lit, p.tower ? 1 : 0, 0], i * 4);
        pk.cx[i] = p.cx;
        pk.cz[i] = p.cz;
        pk.tower[i] = p.tower ? 1 : 0;
        if (p.tower) this.towerKeys.add(k);
        if (p.lot !== undefined && p.lot >= 0) {
          pk.lot[i] = p.lot; // T6 hook (D02)
          const l = this.lotParts.get(p.lot);
          if (!l) this.lotParts.set(p.lot, [pk]);
          else if (!l.includes(pk)) l.push(pk);
        }
      });
      this.boxChunks.set(k, pk);
    }

    // gable roofs: triangular prism, ridge along local X, base y=0..1
    const roofGeo = gableGeometry();
    this.roofMesh = new THREE.InstancedMesh(roofGeo, this.roofMat, Math.max(1, roofs.length));
    this.roofMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, roofs.length) * 3), 3);
    const rb = new Map<string, RoofPart[]>();
    for (const r of roofs) {
      const k = chunkKeyOf(r.cx, r.cz, chunkSize);
      let a = rb.get(k);
      if (!a) rb.set(k, (a = []));
      a.push(r);
    }
    for (const [k, list] of rb) {
      const m = new Float32Array(list.length * 16), c = new Float32Array(list.length * 3);
      list.forEach((r, i) => {
        tmpQ.setFromAxisAngle(UP, r.yaw);
        tmpM.compose(tmpP.set(r.cx, r.y, r.cz), tmpQ, tmpS.set(r.w, r.h, r.d)).toArray(m, i * 16);
        tmpC.setHex(r.color);
        c.set([tmpC.r, tmpC.g, tmpC.b], i * 3);
      });
      this.roofChunks.set(k, { m, c, count: list.length, lot: Int32Array.from(list, (r) => r.lot ?? -1) });
    }

    const tankGeo = tankGeometry(opts?.tankSegs ?? 12);
    this.tankMesh = new THREE.InstancedMesh(tankGeo, this.tankMat, Math.max(1, tanks.length));
    this.tankMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, tanks.length) * 3), 3);
    const tb = new Map<string, TankPart[]>();
    for (const t of tanks) {
      const k = chunkKeyOf(t.cx, t.cz, chunkSize);
      let a = tb.get(k);
      if (!a) tb.set(k, (a = []));
      a.push(t);
    }
    for (const [k, list] of tb) {
      const m = new Float32Array(list.length * 16), c = new Float32Array(list.length * 3);
      list.forEach((t, i) => {
        tmpM.compose(tmpP.set(t.cx, t.y, t.cz), tmpQ.identity(), tmpS.set(t.r, t.h, t.r)).toArray(m, i * 16);
        tmpC.setHex(t.color);
        c.set([tmpC.r, tmpC.g, tmpC.b], i * 3);
      });
      this.tankChunks.set(k, { m, c, count: list.length, lot: Int32Array.from(list, (t) => t.lot ?? -1) });
    }

    for (const mesh of [this.boxMesh, this.roofMesh, this.tankMesh]) {
      mesh.count = 0;
      mesh.frustumCulled = false; // spans the whole city; culling per instance is not worth it
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.group.add(mesh);
    }
  }

  /** Re-pack visible instances: chunks in `loaded` (keys "cx,cz") + towers anywhere. focus = absolute x,z. */
  rebuild(loaded: Set<string>, focusX: number, focusZ: number): void {
    const bm = this.boxMesh;
    const geo = bm.geometry;
    const aSt = geo.getAttribute('aStyle') as THREE.InstancedBufferAttribute;
    const aEx = geo.getAttribute('aExtra') as THREE.InstancedBufferAttribute;
    const aAc = geo.getAttribute('aAccent') as THREE.InstancedBufferAttribute;
    const ic = bm.instanceColor!;
    this.last = { loaded, x: focusX, z: focusZ };
    const hid = this.hiddenLots.size > 0;
    const td2 = this.trimDist * this.trimDist;
    // gather candidates
    const srcs: { pk: Packed; i: number }[] = [];
    let n = 0;
    for (const [k, pk] of this.boxChunks) {
      pk.slot.fill(-1);
      const full = loaded.has(k);
      if (!full && !this.towerKeys.has(k)) continue;
      for (let i = 0; i < pk.count; i++) {
        if (!full && !pk.tower[i]) continue;
        if (this.detail > 0 && pk.st[i * 4] === 4 && pk.m[i * 16 + 5] < 3) continue; // tiny trims at altitude
        if (hid && this.hiddenLots.has(pk.lot[i])) continue; // T6 hook (D02)
        const d2 = (pk.cx[i] - focusX) ** 2 + (pk.cz[i] - focusZ) ** 2;
        if (td2 > 0 && d2 > td2 && pk.st[i * 4] === 4 && pk.m[i * 16 + 5] < 3) continue; // ASK-T1 (Z07-b): far trims (phones)
        srcs.push({ pk, i });
        this.dist[n] = d2;
        this.order[n] = n;
        n++;
      }
    }
    const ord = Array.from(this.order.subarray(0, n)).sort((a, b) => this.dist[a] - this.dist[b]);
    const M = bm.instanceMatrix.array as Float32Array;
    const C = ic.array as Float32Array;
    const S = aSt.array as Float32Array, E = aEx.array as Float32Array, A = aAc.array as Float32Array;
    for (let o = 0; o < n; o++) {
      const { pk, i } = srcs[ord[o]];
      pk.slot[i] = o;
      M.set(pk.m.subarray(i * 16, i * 16 + 16), o * 16);
      C.set(pk.c.subarray(i * 3, i * 3 + 3), o * 3);
      S.set(pk.st.subarray(i * 4, i * 4 + 4), o * 4);
      E.set(pk.ex.subarray(i * 4, i * 4 + 4), o * 4);
      A.set(pk.ac.subarray(i * 3, i * 3 + 3), o * 3);
    }
    bm.count = n;
    for (const a of [bm.instanceMatrix, ic, aSt, aEx, aAc]) {
      setUpdateRange(a, n * a.itemSize);
      a.needsUpdate = true;
    }
    this.repackSimple(this.roofMesh, this.roofChunks, loaded);
    this.repackSimple(this.tankMesh, this.tankChunks, loaded, this.detail > 0);
  }

  private repackSimple(mesh: THREE.InstancedMesh, chunks: Map<string, { m: Float32Array; c: Float32Array; count: number; lot?: Int32Array }>, loaded: Set<string>, skip = false): void {
    let n = 0;
    const M = mesh.instanceMatrix.array as Float32Array;
    const C = mesh.instanceColor!.array as Float32Array;
    const hid = this.hiddenLots;
    if (!skip)
      for (const [k, ch] of chunks) {
        if (!loaded.has(k)) continue;
        if (hid.size && ch.lot) {
          // T6 hook (D02): item by item, skipping hidden lots
          for (let j = 0; j < ch.count; j++) {
            if (hid.has(ch.lot[j])) continue;
            for (let q = 0; q < 16; q++) M[n * 16 + q] = ch.m[j * 16 + q];
            for (let q = 0; q < 3; q++) C[n * 3 + q] = ch.c[j * 3 + q];
            n++;
          }
          continue;
        }
        M.set(ch.m, n * 16);
        C.set(ch.c, n * 3);
        n += ch.count;
      }
    mesh.count = n;
    for (const a of [mesh.instanceMatrix, mesh.instanceColor!]) {
      setUpdateRange(a, Math.max(1, n) * a.itemSize);
      a.needsUpdate = true;
    }
  }

  /**
   * T6 hook (D02): hide / show one lot's instances (a destructible-city live building or its rubble replaces it).
   * Hiding zeroes the lot's box instances in place (no re-pack: activation stays cheap) and re-packs the small
   * roof / tank layers; showing re-packs everything. Later rebuilds keep skipping hidden lots.
   */
  setLotHidden(lot: number, hidden: boolean): void {
    if (hidden === this.hiddenLots.has(lot)) return;
    if (hidden) this.hiddenLots.add(lot);
    else this.hiddenLots.delete(lot);
    const last = this.last;
    if (!last) return;
    if (!hidden) {
      this.rebuild(last.loaded, last.x, last.z);
      return;
    }
    const M = this.boxMesh.instanceMatrix.array as Float32Array;
    let lo = Infinity, hi = -1;
    for (const pk of this.lotParts.get(lot) ?? []) {
      for (let i = 0; i < pk.count; i++) {
        const o = pk.slot[i];
        if (o < 0 || pk.lot[i] !== lot) continue;
        for (let q = 0; q < 12; q++) M[o * 16 + q] = 0; // zero scale/rotation, keep the translation: degenerate
        pk.slot[i] = -1;
        if (o < lo) lo = o;
        if (o > hi) hi = o;
      }
    }
    if (hi >= 0) {
      addUpdateRange(this.boxMesh.instanceMatrix, lo * 16, (hi - lo + 1) * 16);
      this.boxMesh.instanceMatrix.needsUpdate = true;
    }
    this.repackSimple(this.roofMesh, this.roofChunks, last.loaded);
    this.repackSimple(this.tankMesh, this.tankChunks, last.loaded, this.detail > 0);
  }

  dispose(materials = true): void {
    for (const m of [this.boxMesh, this.roofMesh, this.tankMesh]) {
      m.geometry.dispose();
      m.dispose();
    }
    if (!materials) return;
    this.facade.dispose();
    this.roofMat.dispose();
    this.tankMat.dispose();
  }
}

function gableGeometry(): THREE.BufferGeometry {
  // prism: base rectangle x∈[-.5,.5], z∈[-.5,.5] at y=0, ridge along x at y=1, z=0; flat-shaded faces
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
  // slopes (CCW from outside)
  push(A, R1, R2);
  push(A, R2, B);
  push(D, C, R2);
  push(D, R2, R1);
  // gables
  push(A, D, R1);
  push(B, R2, C);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(n, 3));
  return g;
}

function tankGeometry(segs: number): THREE.BufferGeometry {
  // water tank on legs: cylinder r=1 (scaled) h=0.75 on top of 0.25 legs + cone cap
  const body = new THREE.CylinderGeometry(1, 1, 0.62, segs, 1).translate(0, 0.25 + 0.31, 0);
  const cap = new THREE.ConeGeometry(1.05, 0.22, segs, 1, true).translate(0, 0.25 + 0.62 + 0.11, 0);
  const legs = new THREE.BoxGeometry(1.5, 0.25, 0.12).translate(0, 0.125, 0);
  const legs2 = new THREE.BoxGeometry(0.12, 0.25, 1.5).translate(0, 0.125, 0);
  const geos = [body, cap, legs, legs2].map((g) => g.toNonIndexed());
  const pos: number[] = [];
  const nor: number[] = [];
  for (const g of geos) {
    pos.push(...(g.getAttribute('position').array as Float32Array));
    nor.push(...(g.getAttribute('normal').array as Float32Array));
    g.dispose();
  }
  for (const g of [body, cap, legs, legs2]) g.dispose();
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return out;
}
