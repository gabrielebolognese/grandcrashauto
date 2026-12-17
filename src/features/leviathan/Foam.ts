import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { setUpdateRange } from '../../core/nogc';

/**
 * T7-N07 · white water on the sea in ONE draw call: independent quads in a ring (the spray tunnel's boiling foam
 * behind the wing roots, the two wingtip vortex wash lines, the skip splash scars). Additive white that fades to
 * black (= invisible) with age: every 0.2 s the used quads are re-tinted (≤ cap × 12 floats, no allocation).
 * The mesh is a top-level scene child (core shifts it on origin shifts): vertices are mesh-local (LOCAL point −
 * mesh.position), so no originShift handler is needed.
 */
export class Foam {
  readonly mesh: THREE.Mesh;
  private readonly pos: Float32Array;
  private readonly col: Float32Array;
  private readonly born: Float32Array;
  private readonly peak: Float32Array;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly colAttr: THREE.BufferAttribute;
  private readonly mat: THREE.MeshBasicMaterial;
  private head = 0;
  private used = 0;
  private tintT = 0;
  private dirtyLo = Infinity;
  private dirtyHi = -1;
  private live = 0;

  constructor(private ctx: GameContext, readonly cap: number, private life: number, owner: string) {
    const g = new THREE.BufferGeometry();
    this.pos = new Float32Array(cap * 12);
    this.col = new Float32Array(cap * 12);
    this.born = new Float32Array(cap).fill(-1e9);
    this.peak = new Float32Array(cap);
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
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.mat = new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4, side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    this.mesh.userData.owner = owner;
    this.mesh.visible = false;
  }

  get material(): THREE.Material {
    return this.mat;
  }

  attach(): void {
    if (!this.mesh.parent) this.ctx.engine.scene.add(this.mesh);
  }

  /** One foam quad from a to b (LOCAL, on the water), half-width hw, brightness 0..1. */
  quad(ax: number, ay: number, az: number, bx: number, by: number, bz: number, hw: number, k: number): void {
    let dx = bx - ax, dz = bz - az;
    const l = Math.sqrt(dx * dx + dz * dz);
    if (l < 1e-3) return;
    dx /= l;
    dz /= l;
    const nx = -dz * hw, nz = dx * hw;
    const o = this.mesh.position;
    const i = this.head;
    const p = this.pos;
    const k12 = i * 12;
    p[k12] = ax + nx - o.x;
    p[k12 + 1] = ay - o.y;
    p[k12 + 2] = az + nz - o.z;
    p[k12 + 3] = ax - nx - o.x;
    p[k12 + 4] = ay - o.y;
    p[k12 + 5] = az - nz - o.z;
    p[k12 + 6] = bx + nx - o.x;
    p[k12 + 7] = by - o.y;
    p[k12 + 8] = bz + nz - o.z;
    p[k12 + 9] = bx - nx - o.x;
    p[k12 + 10] = by - o.y;
    p[k12 + 11] = bz - nz - o.z;
    this.born[i] = this.ctx.engine.time;
    this.peak[i] = Math.max(0, Math.min(1, k));
    this.tint(i, 1);
    if (i < this.dirtyLo) this.dirtyLo = i;
    if (i > this.dirtyHi) this.dirtyHi = i;
    this.head = (i + 1) % this.cap;
    if (this.used < this.cap) this.used++;
    this.live = this.life;
    this.mesh.visible = true;
  }

  private tint(i: number, f: number): void {
    const c = this.col;
    const k = this.peak[i] * f;
    // foam white with a faint aqua edge (centre line brighter: vertices 0/1 = start edge, 2/3 = end edge)
    const r = 0.78 * k, g = 0.9 * k, b = 0.95 * k;
    let j = i * 12;
    for (let v = 0; v < 4; v++) {
      c[j] = r;
      c[j + 1] = g;
      c[j + 2] = b;
      j += 3;
    }
  }

  clear(): void {
    this.head = 0;
    this.used = 0;
    this.born.fill(-1e9);
    this.mesh.geometry.setDrawRange(0, 0);
    this.mesh.visible = false;
    this.dirtyLo = Infinity;
    this.dirtyHi = -1;
  }

  /** Once per frame (REAL dt): fade (5 Hz) + upload what changed. */
  update(realDt: number): void {
    if (!this.mesh.visible) return;
    this.tintT -= realDt;
    this.live -= realDt;
    if (this.tintT <= 0) {
      this.tintT = 0.2;
      const now = this.ctx.engine.time;
      for (let i = 0; i < this.used; i++) {
        const a = (now - this.born[i]) / this.life;
        this.tint(i, a >= 1 ? 0 : (1 - a) * (1 - a));
      }
      if (this.used) {
        this.dirtyLo = 0;
        this.dirtyHi = this.used - 1;
      }
      if (this.live < -0.5) {
        // everything faded: hide until the next quad
        this.mesh.visible = false;
        return;
      }
    }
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
    this.mat.dispose();
  }
}
