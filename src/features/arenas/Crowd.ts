import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import { STADIUM, rowDepth, rowTop } from './gen';
import { crowdGeometry, crowdUniforms, makeCrowdMaterial, writeSection, type CrowdUniforms, type Flood } from './kit';

/**
 * S06 · A crowd: one InstancedMesh-style draw of 2-triangle cards (one per fan) for a whole arena. Seats come from
 * stand sections (the standard stand profile: 28 rows, see gen.ts STADIUM) and corner fans (the profile revolved
 * about a corner). Each fan rides its section through the material's section texture (a falling section carries its
 * fans); `aVis` hides fans who became ragdolls. Arena-local coordinates (the mesh is a child of the arena root).
 */

export interface SectionDef {
  /** Section-texture row (unique per arena). */
  row: number;
  /** Front-centre point (arena-local) + outward yaw + width (m). */
  x: number;
  z: number;
  yaw: number;
  w: number;
  /** Share of home shirts (0..1). */
  home: number;
  /** Rows used (default all 28). */
  rows?: number;
  /** Profile scale (bleachers: 0.5 = half-size rows; default 1). */
  k?: number;
}

export interface ArcDef {
  row: number;
  /** Corner point (arena-local) and the angle range (THREE yaw: direction (sin a, cos a)). */
  cx: number;
  cz: number;
  a0: number;
  a1: number;
  home: number;
}

const SEAT = 0.72;
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();

export class Crowd {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly uniforms: CrowdUniforms;
  readonly count: number;
  /** Arena-local seat bases (x, y, z per fan). */
  readonly seats: Float32Array;
  /** Section row of each fan. */
  readonly sec: Uint16Array;
  readonly vis: Float32Array;
  private visAttr: THREE.InstancedBufferAttribute;
  /** Fans of each section row: [start, end) (fans are sorted by row). */
  readonly start: Int32Array;
  readonly end: Int32Array;
  /** CPU copy of each row's delta matrix (identity at rest; null = gone). */
  private deltas: (THREE.Matrix4 | null)[];
  hidden = 0;
  private dirtyLo = Infinity;
  private dirtyHi = -1;

  constructor(sections: SectionDef[], arcs: ArcDef[], fans: number, rows: number, seed: number, flood: Flood, wave: (x: number, z: number) => number) {
    // every candidate seat, by section row
    const cand: number[][] = [];
    for (let r = 0; r < rows; r++) cand.push([]);
    const S = STADIUM;
    for (const s of sections) {
      const n = Math.max(1, Math.floor(s.w / SEAT));
      const cs = Math.cos(s.yaw), sn = Math.sin(s.yaw);
      const nr = Math.min(S.rows, s.rows ?? S.rows);
      const k = s.k ?? 1;
      for (let r = 0; r < nr; r++) {
        const d = rowDepth(r) * k, y = rowTop(r) * k;
        for (let k = 0; k < n; k++) {
          const u = -s.w / 2 + (k + 0.5) * (s.w / n);
          // section-local (u across, d outward) → arena: x' = (cos, −sin) u + (sin, cos) d
          const x = s.x + u * cs + d * sn, z = s.z - u * sn + d * cs;
          cand[s.row].push(x, y, z, s.home, r / (S.rows - 1));
        }
      }
    }
    for (const a of arcs) {
      for (let r = 0; r < S.rows; r++) {
        const d = rowDepth(r), y = rowTop(r);
        const arc = Math.abs(a.a1 - a.a0) * d;
        const n = Math.max(1, Math.floor(arc / SEAT));
        for (let k = 0; k < n; k++) {
          const t = a.a0 + (a.a1 - a.a0) * ((k + 0.5) / n);
          cand[a.row].push(a.cx + Math.sin(t) * d, y, a.cz + Math.cos(t) * d, a.home, r / (S.rows - 1));
        }
      }
    }
    let total = 0;
    for (const c of cand) total += c.length / 5;
    const fill = Math.min(1, fans / Math.max(1, total));
    // seeded occupancy (front rows and the middle of the stands fuller)
    let h = (seed | 0) ^ 0x5bd1e995;
    const rnd = () => {
      h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
      h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
      h ^= h >>> 15;
      return (h >>> 0) / 4294967296;
    };
    const pick: number[] = [];
    const rowOf: number[] = [];
    for (let r = 0; r < rows; r++) {
      const c = cand[r];
      for (let i = 0; i < c.length; i += 5) {
        const rowK = c[i + 4];
        const p = fill * (1.18 - 0.36 * rowK);
        if (rnd() < p) {
          pick.push(c[i], c[i + 1], c[i + 2], c[i + 3], rowK);
          rowOf.push(r);
        }
      }
    }
    const N = rowOf.length;
    this.count = N;
    this.seats = new Float32Array(N * 3);
    this.sec = new Uint16Array(N);
    this.vis = new Float32Array(N).fill(1);
    this.start = new Int32Array(rows).fill(0);
    this.end = new Int32Array(rows).fill(0);
    const aSeat = new Float32Array(N * 4);
    const aInfo = new Float32Array(N * 4);
    let prev = -1;
    for (let i = 0; i < N; i++) {
      const o = i * 5;
      const r = rowOf[i];
      if (r !== prev) {
        for (let q = prev + 1; q <= r; q++) this.start[q] = i;
        prev = r;
      }
      this.end[r] = i + 1;
      this.seats[i * 3] = pick[o];
      this.seats[i * 3 + 1] = pick[o + 1];
      this.seats[i * 3 + 2] = pick[o + 2];
      this.sec[i] = r;
      aSeat[i * 4] = pick[o];
      aSeat[i * 4 + 1] = pick[o + 1];
      aSeat[i * 4 + 2] = pick[o + 2];
      aSeat[i * 4 + 3] = pick[o + 3];
      aInfo[i * 4] = r;
      aInfo[i * 4 + 1] = wave(pick[o], pick[o + 2]);
      aInfo[i * 4 + 2] = rnd();
      aInfo[i * 4 + 3] = pick[o + 4];
    }
    for (let q = prev + 1; q < rows; q++) this.start[q] = this.end[q] = N;
    const geo = crowdGeometry(N);
    geo.setAttribute('aSeat', new THREE.InstancedBufferAttribute(aSeat, 4));
    geo.setAttribute('aInfo', new THREE.InstancedBufferAttribute(aInfo, 4));
    this.visAttr = new THREE.InstancedBufferAttribute(this.vis, 1);
    this.visAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aVis', this.visAttr);
    // bounds for culling: every seat ± a card
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < N; i++) {
      const x = this.seats[i * 3], y = this.seats[i * 3 + 1], z = this.seats[i * 3 + 2];
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (z < z0) z0 = z;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
      if (z > z1) z1 = z;
    }
    if (N > 0) {
      geo.boundingBox = new THREE.Box3(new THREE.Vector3(x0 - 2, y0 - 2, z0 - 2), new THREE.Vector3(x1 + 2, y1 + 3, z1 + 2));
      geo.boundingSphere = geo.boundingBox.getBoundingSphere(new THREE.Sphere());
      // a fallen section carries its fans far from the rest pose: generous radius
      geo.boundingSphere.radius += 40;
    }
    this.uniforms = crowdUniforms(flood, rows);
    this.material = makeCrowdMaterial(this.uniforms);
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = 'arena-crowd';
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.deltas = [];
    for (let r = 0; r < rows; r++) this.deltas.push(new THREE.Matrix4());
  }

  /** The section's delta matrix (arena-local, rest → now); null = the section is gone (its fans vanish). */
  setSection(row: number, m: THREE.Matrix4 | null): void {
    if (row < 0 || row >= this.deltas.length) return;
    if (!m) this.deltas[row] = null;
    else (this.deltas[row] ??= new THREE.Matrix4()).copy(m);
    writeSection(this.uniforms.uSecTex.value, row, m);
  }

  /** Current arena-local position of fan i (its section's delta applied) → out. */
  fanPos(i: number, out: THREE.Vector3): THREE.Vector3 {
    out.set(this.seats[i * 3], this.seats[i * 3 + 1], this.seats[i * 3 + 2]);
    const d = this.deltas[this.sec[i]];
    if (d) out.applyMatrix4(d);
    return out;
  }

  hide(i: number): void {
    if (this.vis[i] === 0) return;
    this.vis[i] = 0;
    this.hidden++;
    if (i < this.dirtyLo) this.dirtyLo = i;
    if (i > this.dirtyHi) this.dirtyHi = i;
  }

  /** Every fan back in their seat (restore). */
  showAll(): void {
    if (!this.hidden) return;
    this.vis.fill(1);
    this.hidden = 0;
    this.dirtyLo = 0;
    this.dirtyHi = this.count - 1;
  }

  /** Hide the visible fans of a section row; returns how many. */
  hideRow(row: number): number {
    let n = 0;
    for (let i = this.start[row]; i < this.end[row]; i++)
      if (this.vis[i]) {
        this.hide(i);
        n++;
      }
    return n;
  }

  /**
   * Fans within r m of an arena-local point (their current pose): calls fn(i, distance) for each visible one,
   * nearest rows first is NOT guaranteed; `rows` (optional) limits the search to those section rows.
   */
  near(x: number, y: number, z: number, r: number, fn: (i: number, d: number) => void): void {
    const r2 = r * r;
    for (let row = 0; row < this.deltas.length; row++) {
      const s0 = this.start[row], s1 = this.end[row];
      if (s1 <= s0) continue;
      const d = this.deltas[row];
      if (!d) continue;
      for (let i = s0; i < s1; i++) {
        if (!this.vis[i]) continue;
        _v.set(this.seats[i * 3], this.seats[i * 3 + 1], this.seats[i * 3 + 2]).applyMatrix4(d);
        const dx = _v.x - x, dy = _v.y - y, dz = _v.z - z;
        const q = dx * dx + dy * dy + dz * dz;
        if (q < r2) fn(i, Math.sqrt(q));
      }
    }
  }

  /** Upload the aVis changes (once per frame at most). */
  flush(): void {
    if (this.dirtyHi < 0) return;
    const a = this.visAttr;
    setUpdateRange(a, this.dirtyHi - this.dirtyLo + 1, this.dirtyLo);
    a.needsUpdate = true;
    this.dirtyLo = Infinity;
    this.dirtyHi = -1;
  }

  /** All section matrices back to identity. */
  resetSections(): void {
    _m.identity();
    for (let r = 0; r < this.deltas.length; r++) this.setSection(r, _m);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.uniforms.uSecTex.value.dispose();
  }
}
