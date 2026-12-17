import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { setUpdateRange } from '../../core/nogc';
import { FLAT } from './config';

const ACROSS = 5;
const _c = new THREE.Color();

/**
 * T6-N10 · The ironed road: one ribbon mesh (ring buffer of cross sections, 5 vertices across) laid behind every drum,
 * polished to a mirror (low roughness, metal: it reflects the env map's sky), the edges darker. Each machine / runaway
 * drum owns a "run" (a strip id): consecutive points of the same run are joined, a new run starts a fresh piece (the
 * joining quad's indices collapse). Top-level mesh: core shifts it with the origin; vertices are written relative to
 * the mesh position.
 */
export class Strip {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly pos: Float32Array;
  private readonly col: Float32Array;
  private readonly idx: Uint32Array;
  private readonly N: number;
  private head = 0;
  private count = 0;
  /** Run id of each ring point and the last point written per run. */
  private readonly runOf: Int32Array;
  private readonly lastOf = new Map<number, { i: number; x: number; z: number }>();
  private readonly mat: THREE.MeshStandardMaterial;
  private dirtyLo = Infinity;
  private dirtyHi = -1;
  private idxLo = Infinity;
  private idxHi = -1;

  constructor(private ctx: GameContext) {
    const N = (this.N = ctx.quality.level === 'high' ? FLAT.strip.points : FLAT.strip.pointsLow);
    this.pos = new Float32Array(N * ACROSS * 3);
    this.col = new Float32Array(N * ACROSS * 3);
    this.idx = new Uint32Array(N * (ACROSS - 1) * 6);
    this.runOf = new Int32Array(N).fill(-1);
    const g = (this.geo = new THREE.BufferGeometry());
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('color', new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage));
    g.setIndex(new THREE.BufferAttribute(this.idx, 1).setUsage(THREE.DynamicDrawUsage));
    g.computeVertexNormals = () => undefined;
    const nrm = new Float32Array(N * ACROSS * 3);
    for (let i = 1; i < nrm.length; i += 3) nrm[i] = 1;
    g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    this.mat = new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.1, metalness: 0.72, envMapIntensity: 1.35,
      polygonOffset: true, polygonOffsetFactor: -1.5, polygonOffsetUnits: -2,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.name = 'flattener.ironed';
    this.mesh.userData.owner = 'flattener';
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = true;
    this.mesh.renderOrder = -1;
    this.mesh.visible = false; // nothing ironed yet: no draw call (unculled mesh)
    ctx.engine.scene.add(this.mesh);
  }

  get material(): THREE.Material {
    return this.mat;
  }

  private groundAt(x: number, z: number, fallback: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : fallback;
    } catch {
      return fallback;
    }
  }

  /**
   * Lay the strip of run `run` up to (x, z) (LOCAL centre on the ground, y = the drum contact height), heading `yaw`,
   * half width hw. Adds a section every `step` m (the first call of a run only remembers the point).
   */
  lay(run: number, x: number, y: number, z: number, yaw: number, hw: number, step: number): void {
    const last = this.lastOf.get(run);
    if (last) {
      const dx = x - last.x, dz = z - last.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < step * step) return;
      if (d2 > step * step * 36) {
        // jumped (teleport, re-spawn): a new piece
        this.lastOf.delete(run);
        this.lay(run, x, y, z, yaw, hw, step);
        return;
      }
    }
    const i = this.head;
    this.head = (this.head + 1) % this.N;
    if (this.count < this.N) this.count++;
    this.mesh.visible = true;
    // the point we overwrite was the start of a quad from its predecessor and the end of one to its successor
    this.collapse((i + 1) % this.N);
    this.runOf[i] = run;
    const o = this.mesh.position;
    const rx = -Math.cos(yaw), rz = Math.sin(yaw);
    for (let k = 0; k < ACROSS; k++) {
      const u = (k / (ACROSS - 1)) * 2 - 1;
      const vx = x + rx * u * hw, vz = z + rz * u * hw;
      const vy = Math.max(this.groundAt(vx, vz, y), y - hw * 0.35) + 0.05;
      const j = (i * ACROSS + k) * 3;
      this.pos[j] = vx - o.x;
      this.pos[j + 1] = vy - o.y;
      this.pos[j + 2] = vz - o.z;
      // polished centre, darker scuffed edges
      const e = Math.abs(u);
      _c.setRGB(0.36, 0.38, 0.42).multiplyScalar(e > 0.8 ? 0.55 : 1);
      this.col[j] = _c.r;
      this.col[j + 1] = _c.g;
      this.col[j + 2] = _c.b;
    }
    this.markDirty(i);
    if (last && this.runOf[last.i] === run) this.join(last.i, i);
    else this.collapse(i);
    this.lastOf.set(run, { i, x, z });
  }

  /**
   * Quad strip from ring point a to b (b = the quad slot). Front faces must point UP (FrontSide material): the winding
   * follows the sign of (across × along), so a machine reversing over its own strip still draws it face up.
   */
  private join(a: number, b: number): void {
    const q = b * (ACROSS - 1) * 6;
    const P = this.pos;
    const l = a * ACROSS * 3, r = (a * ACROSS + ACROSS - 1) * 3, f = b * ACROSS * 3;
    // y of (a_right − a_left) × (b_left − a_left): > 0 = (a0, a1, b0) is counter-clockwise seen from above
    const ex = P[r] - P[l], ez = P[r + 2] - P[l + 2], gx = P[f] - P[l], gz = P[f + 2] - P[l + 2];
    const up = ez * gx - ex * gz >= 0;
    for (let k = 0; k < ACROSS - 1; k++) {
      const a0 = a * ACROSS + k, a1 = a0 + 1, b0 = b * ACROSS + k, b1 = b0 + 1;
      const o = q + k * 6;
      this.idx[o] = a0;
      this.idx[o + 1] = up ? a1 : b0;
      this.idx[o + 2] = up ? b0 : a1;
      this.idx[o + 3] = a1;
      this.idx[o + 4] = up ? b1 : b0;
      this.idx[o + 5] = up ? b0 : b1;
    }
    this.markIdx(b);
  }

  /** No quad ends at ring point b. */
  private collapse(b: number): void {
    const q = b * (ACROSS - 1) * 6;
    this.idx.fill(0, q, q + (ACROSS - 1) * 6);
    this.markIdx(b);
  }

  private markDirty(i: number): void {
    if (i < this.dirtyLo) this.dirtyLo = i;
    if (i > this.dirtyHi) this.dirtyHi = i;
  }

  private markIdx(i: number): void {
    if (i < this.idxLo) this.idxLo = i;
    if (i > this.idxHi) this.idxHi = i;
  }

  /** End a run (the next lay starts a new piece). */
  end(run: number): void {
    this.lastOf.delete(run);
  }

  /** Once per frame: upload what changed. */
  flush(): void {
    if (this.dirtyHi >= 0) {
      const p = this.geo.getAttribute('position') as THREE.BufferAttribute;
      const c = this.geo.getAttribute('color') as THREE.BufferAttribute;
      const s = this.dirtyLo * ACROSS * 3, n = (this.dirtyHi - this.dirtyLo + 1) * ACROSS * 3;
      setUpdateRange(p, n, s);
      p.needsUpdate = true;
      setUpdateRange(c, n, s);
      c.needsUpdate = true;
      this.dirtyLo = Infinity;
      this.dirtyHi = -1;
    }
    if (this.idxHi >= 0) {
      const ix = this.geo.getIndex()!;
      const per = (ACROSS - 1) * 6;
      setUpdateRange(ix, (this.idxHi - this.idxLo + 1) * per, this.idxLo * per);
      ix.needsUpdate = true;
      this.idxLo = Infinity;
      this.idxHi = -1;
    }
    // a wet road is a mirror
    const w = this.ctx.env?.weather?.wetness ?? 0;
    this.mat.roughness = 0.1 - 0.07 * Math.min(1, w);
  }

  clear(): void {
    this.idx.fill(0);
    this.runOf.fill(-1);
    this.lastOf.clear();
    this.count = 0;
    this.mesh.visible = false;
    this.head = 0;
    this.idxLo = 0;
    this.idxHi = this.N - 1;
  }

  originShift(dx: number, dz: number): void {
    for (const v of this.lastOf.values()) {
      v.x -= dx;
      v.z -= dz;
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
