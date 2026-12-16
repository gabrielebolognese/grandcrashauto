import * as THREE from 'three';
import { addUpdateRange } from '../../core/nogc';

/**
 * D04 · ring buffer of POLAR patches (one draw call per buffer). A patch = an optional centre vertex + `rings` × `segs`
 * vertices on circles of radius rings[i] (in "units": rc for craters, the mark radius for scorch marks), conformed to
 * the sampled ground at creation. Rings sit where the crater profile bends (inner wall foot, crest, outer foot), so
 * the decal / rim hugs the ground with few vertices. Vertex data is ROOT-relative (the root is a top-level group
 * shifted by core's floating origin); dead slots are collapsed by the shader (aMark.x = −1) or zero-area (rims).
 */
export interface PatchLayout {
  /** Ring radii in units, ascending (the last one = the patch extent). */
  rings: readonly number[];
  segs: number;
  /** A centre vertex (fan) inside the first ring. */
  centre: boolean;
}

export class PatchTemplate {
  /** Vertices / indices per slot. */
  readonly vps: number;
  readonly ips: number;
  /** Unit offsets and ring radius per vertex; ring index per vertex (−1 = centre). */
  readonly ox: Float32Array;
  readonly oz: Float32Array;
  readonly rho: Float32Array;
  readonly ring: Int16Array;
  readonly index: number[];
  readonly nRings: number;
  readonly segs: number;
  readonly c: number;

  constructor(readonly layout: PatchLayout) {
    const { rings, segs, centre } = layout;
    this.nRings = rings.length;
    this.segs = segs;
    this.c = centre ? 1 : 0;
    this.vps = this.c + rings.length * segs;
    this.ox = new Float32Array(this.vps);
    this.oz = new Float32Array(this.vps);
    this.rho = new Float32Array(this.vps);
    this.ring = new Int16Array(this.vps);
    if (centre) this.ring[0] = -1;
    for (let i = 0; i < rings.length; i++) {
      for (let j = 0; j < segs; j++) {
        const k = this.c + i * segs + j;
        const a = (j / segs) * Math.PI * 2;
        this.ox[k] = Math.cos(a) * rings[i];
        this.oz[k] = Math.sin(a) * rings[i];
        this.rho[k] = rings[i];
        this.ring[k] = i;
      }
    }
    // winding: up-facing (centre, next, cur) and (inner cur, inner next, outer cur) + (inner next, outer next, outer cur)
    const idx: number[] = [];
    const v = (i: number, j: number) => this.c + i * segs + (((j % segs) + segs) % segs);
    if (centre) for (let j = 0; j < segs; j++) idx.push(0, v(0, j + 1), v(0, j));
    for (let i = 0; i < rings.length - 1; i++) {
      for (let j = 0; j < segs; j++) {
        idx.push(v(i, j), v(i, j + 1), v(i + 1, j));
        idx.push(v(i, j + 1), v(i + 1, j + 1), v(i + 1, j));
      }
    }
    this.index = idx;
    this.ips = idx.length;
  }

  /** Vertex index of (ring, seg) in a slot. */
  at(i: number, j: number): number {
    const s = this.segs;
    return this.c + i * s + (((j % s) + s) % s);
  }

  /** Index of the ring whose radius is closest to `r` (units). */
  ringNear(r: number): number {
    const R = this.layout.rings;
    let best = 0;
    for (let i = 1; i < R.length; i++) if (Math.abs(R[i] - r) < Math.abs(R[best] - r)) best = i;
    return best;
  }
}

export interface PatchAttrs {
  decal: boolean;
}

/** Slot store over one BufferGeometry + Mesh. */
export class PatchBuffer {
  readonly geo = new THREE.BufferGeometry();
  readonly mesh: THREE.Mesh;
  readonly pos: THREE.BufferAttribute;
  readonly nrm: THREE.BufferAttribute;
  /** Decal buffers: aUv (2), aMark (4: kind, birth, life, seed), aMark2 (4: unitR, heat0, flags, sinkAt),
   *  aMark3 (4: bowl depth, rim height, lip radius (units of rc), spare): the shader's fake bowl + its sun shadow. */
  readonly uv: THREE.BufferAttribute | null = null;
  readonly mk: THREE.BufferAttribute | null = null;
  readonly mk2: THREE.BufferAttribute | null = null;
  readonly mk3: THREE.BufferAttribute | null = null;
  /** Rim buffers: vertex colours. */
  readonly col: THREE.BufferAttribute | null = null;
  private used: Uint8Array;
  private freeList: number[] = [];
  private hi = 0;
  live = 0;

  constructor(readonly T: PatchTemplate, readonly slots: number, material: THREE.Material, decal: boolean) {
    const n = T.vps * slots;
    this.used = new Uint8Array(slots);
    for (let s = slots - 1; s >= 0; s--) this.freeList.push(s);
    const dyn = <A extends THREE.BufferAttribute>(a: A): A => {
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this.pos = dyn(new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    this.nrm = dyn(new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    this.geo.setAttribute('position', this.pos);
    this.geo.setAttribute('normal', this.nrm);
    if (decal) {
      this.uv = dyn(new THREE.BufferAttribute(new Float32Array(n * 2), 2));
      const mk = new Float32Array(n * 4);
      for (let i = 0; i < n; i++) mk[i * 4] = -1; // every slot starts dead (collapsed in the shader)
      this.mk = dyn(new THREE.BufferAttribute(mk, 4));
      this.mk2 = dyn(new THREE.BufferAttribute(new Float32Array(n * 4), 4));
      this.mk3 = dyn(new THREE.BufferAttribute(new Float32Array(n * 4), 4));
      this.geo.setAttribute('aUv', this.uv);
      this.geo.setAttribute('aMark', this.mk);
      this.geo.setAttribute('aMark2', this.mk2);
      this.geo.setAttribute('aMark3', this.mk3);
    } else {
      this.col = dyn(new THREE.BufferAttribute(new Float32Array(n * 3), 3));
      this.geo.setAttribute('color', this.col);
    }
    const big = n > 65535;
    const ix = big ? new Uint32Array(T.ips * slots) : new Uint16Array(T.ips * slots);
    for (let s = 0; s < slots; s++) {
      const base = s * T.vps;
      const o = s * T.ips;
      for (let k = 0; k < T.ips; k++) ix[o + k] = base + T.index[k];
    }
    this.geo.setIndex(new THREE.BufferAttribute(ix, 1));
    this.geo.setDrawRange(0, 0);
    this.mesh = new THREE.Mesh(this.geo, material);
    this.mesh.frustumCulled = false; // vertex data spans the whole world: culling is per fragment (depth / fade)
    this.mesh.matrixAutoUpdate = true;
    this.mesh.visible = false;
  }

  get free(): number {
    return this.freeList.length;
  }

  alloc(): number {
    const s = this.freeList.pop();
    if (s === undefined) return -1;
    this.used[s] = 1;
    this.live++;
    if (s + 1 > this.hi) {
      this.hi = s + 1;
      this.geo.setDrawRange(0, this.hi * this.T.ips);
    }
    this.mesh.visible = true;
    return s;
  }

  release(s: number): void {
    if (s < 0 || s >= this.slots || !this.used[s]) return;
    this.used[s] = 0;
    this.live--;
    this.freeList.push(s);
    const T = this.T;
    if (this.mk) {
      const a = this.mk.array as Float32Array;
      const o = s * T.vps * 4;
      for (let k = 0; k < T.vps; k++) a[o + k * 4] = -1;
      addUpdateRange(this.mk, o, T.vps * 4);
    } else {
      // rims: zero-area (every vertex at the slot's first one)
      const p = this.pos.array as Float32Array;
      const o = s * T.vps * 3;
      for (let k = 1; k < T.vps; k++) {
        p[o + k * 3] = p[o];
        p[o + k * 3 + 1] = p[o + 1] - 50;
        p[o + k * 3 + 2] = p[o + 2];
      }
      p[o + 1] -= 50;
      addUpdateRange(this.pos, o, T.vps * 3);
    }
    while (this.hi > 0 && !this.used[this.hi - 1]) this.hi--;
    this.geo.setDrawRange(0, this.hi * T.ips);
    if (this.live === 0) this.mesh.visible = false;
  }

  /** Every slot dead at once (restore). */
  releaseAll(): void {
    for (let s = 0; s < this.slots; s++) if (this.used[s]) this.release(s);
  }

  /** Flag the slot's ranges for upload (after writing its arrays). */
  touch(s: number, what: { pos?: boolean; nrm?: boolean; uv?: boolean; mk?: boolean; mk2?: boolean; mk3?: boolean; col?: boolean }): void {
    const v = this.T.vps;
    if (what.pos) addUpdateRange(this.pos, s * v * 3, v * 3);
    if (what.nrm) addUpdateRange(this.nrm, s * v * 3, v * 3);
    if (what.uv && this.uv) addUpdateRange(this.uv, s * v * 2, v * 2);
    if (what.mk && this.mk) addUpdateRange(this.mk, s * v * 4, v * 4);
    if (what.mk2 && this.mk2) addUpdateRange(this.mk2, s * v * 4, v * 4);
    if (what.mk3 && this.mk3) addUpdateRange(this.mk3, s * v * 4, v * 4);
    if (what.col && this.col) addUpdateRange(this.col, s * v * 3, v * 3);
  }

  /**
   * Normals of slot `s` from its written positions (polar neighbours: tangent along the ring × radial), up-facing.
   */
  normals(s: number): void {
    const T = this.T;
    const p = this.pos.array as Float32Array;
    const nn = this.nrm.array as Float32Array;
    const base = s * T.vps;
    const R = T.nRings;
    for (let i = 0; i < R; i++) {
      for (let j = 0; j < T.segs; j++) {
        const k = base + T.at(i, j);
        const a = (base + T.at(i, j + 1)) * 3;
        const b = (base + T.at(i, j - 1)) * 3;
        const tx = p[a] - p[b], ty = p[a + 1] - p[b + 1], tz = p[a + 2] - p[b + 2];
        const o = (base + (i < R - 1 ? T.at(i + 1, j) : T.at(i, j))) * 3;
        const n = i > 0 ? (base + T.at(i - 1, j)) * 3 : T.c ? base * 3 : k * 3;
        const rx = p[o] - p[n], ry = p[o + 1] - p[n + 1], rz = p[o + 2] - p[n + 2];
        // n = t × r
        let x = ty * rz - tz * ry;
        let y = tz * rx - tx * rz;
        let z = tx * ry - ty * rx;
        if (y < 0) {
          x = -x;
          y = -y;
          z = -z;
        }
        const l = Math.sqrt(x * x + y * y + z * z) || 1;
        nn[k * 3] = x / l;
        nn[k * 3 + 1] = y / l;
        nn[k * 3 + 2] = z / l;
      }
    }
    if (T.c) {
      const q = T.segs >> 2;
      const a = (base + T.at(0, q)) * 3, b = (base + T.at(0, 3 * q)) * 3;
      const c = (base + T.at(0, 0)) * 3, d = (base + T.at(0, 2 * q)) * 3;
      const ux = p[a] - p[b], uy = p[a + 1] - p[b + 1], uz = p[a + 2] - p[b + 2];
      const vx = p[c] - p[d], vy = p[c + 1] - p[d + 1], vz = p[c + 2] - p[d + 2];
      let x = uy * vz - uz * vy;
      let y = uz * vx - ux * vz;
      let z = ux * vy - uy * vx;
      if (y < 0) {
        x = -x;
        y = -y;
        z = -z;
      }
      const l = Math.sqrt(x * x + y * y + z * z) || 1;
      nn[base * 3] = x / l;
      nn[base * 3 + 1] = y / l;
      nn[base * 3 + 2] = z / l;
    }
  }

  /** Add (dx, dz) to every used slot's positions (root re-base). */
  rebase(dx: number, dz: number): void {
    const p = this.pos.array as Float32Array;
    const v = this.T.vps;
    for (let s = 0; s < this.hi; s++) {
      if (!this.used[s]) continue;
      const o = s * v * 3;
      for (let k = 0; k < v; k++) {
        p[o + k * 3] += dx;
        p[o + k * 3 + 2] += dz;
      }
      addUpdateRange(this.pos, o, v * 3);
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
  }
}
