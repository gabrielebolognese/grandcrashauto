import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { makeNpcGhostMaterial } from '../../npc/material';
import { setUpdateRange } from '../../npc/nogc';
import type { CharacterHandle } from '../characters/types';

const N = 8;
const SHARED = ['position', 'normal', 'aSkin', 'aPart'];
const NAMES = ['iAnimA', 'iAnimB', 'iCol0', 'iCol1', 'iExtra'];

/**
 * H08 · afterimages: up to 8 frozen copies of the hero (ONE InstancedMesh, the C01 skinned geometry shared like an H04
 * shell, `makeNpcGhostMaterial`: additive ki-coloured fresnel + slice smear). Each slot owns one raw C01 pose row: the
 * hero's live row is copied into it at spawn (CharacterPool.snapshot), so the ghost keeps that pose. LOCAL matrices,
 * the mesh is `noOriginShift` and the matrices are shifted here. Fades on REAL time (barrage stops freeze the world).
 */
export class Ghosts {
  private mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private attrs: THREE.InstancedBufferAttribute[] = [];
  private gA: THREE.InstancedBufferAttribute | null = null;
  private gV: THREE.InstancedBufferAttribute | null = null;
  private rows = new Int32Array(N).fill(-1);
  // per slot: matrix + 5 attrs (snapshot), colour, motion, life
  private readonly m = new Float32Array(N * 16);
  private readonly a = new Float32Array(N * 20);
  private readonly col = new Float32Array(N * 3);
  private readonly mv = new Float32Array(N * 4);
  private readonly age = new Float32Array(N);
  private readonly life = new Float32Array(N);
  private readonly alpha0 = new Float32Array(N);
  private readonly m16 = new Float32Array(16);
  private readonly a20 = new Float32Array(20);
  private live = 0;
  private next = 0;
  spawned = 0;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const ch = this.ctx.characters;
    if (!ch?.skinGeometry || !ch.snapshot || !ch.uniforms) return;
    try {
      const src = ch.skinGeometry();
      const g = new THREE.BufferGeometry();
      if (src.index) g.setIndex(src.index);
      for (const n of SHARED) {
        const at = src.getAttribute(n);
        if (at) g.setAttribute(n, at);
      }
      const mk = (name: string) => {
        const at = new THREE.InstancedBufferAttribute(new Float32Array(N * 4), 4);
        at.setUsage(THREE.DynamicDrawUsage);
        g.setAttribute(name, at);
        return at;
      };
      this.attrs = NAMES.map(mk);
      this.gA = mk('iGhost');
      this.gV = mk('iGhostV');
      this.mat = makeNpcGhostMaterial(ch.uniforms);
      const mesh = new THREE.InstancedMesh(g, this.mat, N);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.count = 0;
      mesh.visible = false;
      mesh.castShadow = mesh.receiveShadow = false;
      mesh.renderOrder = 3;
      mesh.name = 'hero-ghosts';
      mesh.userData.noOriginShift = true;
      mesh.userData.owner = 'heroBlink';
      this.mesh = mesh;
      this.ctx.engine.scene.add(mesh);
      for (let i = 0; i < N; i++) this.rows[i] = ch.acquireRow(false);
      warmMaterials(this.ctx, [{ material: this.mat, instanced: true, geometry: g }]);
    } catch (err) {
      reportError('[heroBlink] ghosts init failed', err);
      this.dispose();
    }
  }

  /**
   * A ghost of the hero's body as drawn last frame, moved by (dx, dy, dz) from where it stood. alpha 0..1 (start), life s,
   * colour (linear rgb), motion direction (world, any length; 0 = none) for the smear. False = no body / not drawn.
   */
  spawn(body: CharacterHandle | null, dx: number, dy: number, dz: number, alpha: number, life: number, col: readonly number[], mx: number, my: number, mz: number, smear: number): boolean {
    const ch = this.ctx.characters;
    if (!this.mesh || !body || !ch?.snapshot) return false;
    const i = this.next;
    this.next = (this.next + 1) % N;
    const ok = ch.snapshot(body, this.rows[i], this.m16, this.a20);
    if (!ok) return false;
    const m = this.m, o = i * 16;
    for (let k = 0; k < 16; k++) m[o + k] = this.m16[k];
    m[o + 12] += dx;
    m[o + 13] += dy;
    m[o + 14] += dz;
    this.a.set(this.a20, i * 20);
    this.col[i * 3] = col[0];
    this.col[i * 3 + 1] = col[1];
    this.col[i * 3 + 2] = col[2];
    const ml = Math.sqrt(mx * mx + my * my + mz * mz);
    this.mv[i * 4] = ml > 1e-4 ? mx / ml : 0;
    this.mv[i * 4 + 1] = ml > 1e-4 ? my / ml : 0;
    this.mv[i * 4 + 2] = ml > 1e-4 ? mz / ml : 0;
    this.mv[i * 4 + 3] = ml > 1e-4 ? smear : 0;
    this.age[i] = 0;
    this.life[i] = Math.max(0.05, life);
    this.alpha0[i] = alpha;
    this.spawned++;
    return true;
  }

  /** The newest ghost's feet position (LOCAL) → out; false = none alive. */
  newest(out: THREE.Vector3): boolean {
    const i = (this.next + N - 1) % N;
    if (this.age[i] >= this.life[i]) return false;
    out.set(this.m[i * 16 + 12], this.m[i * 16 + 13], this.m[i * 16 + 14]);
    return true;
  }

  get count(): number {
    return this.live;
  }

  /** Per frame (real dt): fade, compact the live ghosts into the instances. */
  update(realDt: number): void {
    const mesh = this.mesh;
    if (!mesh) return;
    let n = 0;
    const im = mesh.instanceMatrix.array as Float32Array;
    const ga = this.gA!.array as Float32Array;
    const gv = this.gV!.array as Float32Array;
    for (let i = 0; i < N; i++) {
      if (this.age[i] >= this.life[i]) continue;
      this.age[i] += realDt;
      const u = this.age[i] / this.life[i];
      if (u >= 1) continue;
      const k = this.alpha0[i] * (1 - u) * (1 - u);
      for (let j = 0; j < 16; j++) im[n * 16 + j] = this.m[i * 16 + j];
      for (let a = 0; a < 5; a++) {
        const dst = this.attrs[a].array as Float32Array;
        for (let j = 0; j < 4; j++) dst[n * 4 + j] = this.a[i * 20 + a * 4 + j];
      }
      ga[n * 4] = this.col[i * 3];
      ga[n * 4 + 1] = this.col[i * 3 + 1];
      ga[n * 4 + 2] = this.col[i * 3 + 2];
      ga[n * 4 + 3] = k;
      for (let j = 0; j < 4; j++) gv[n * 4 + j] = this.mv[i * 4 + j];
      n++;
    }
    this.live = n;
    mesh.count = n;
    mesh.visible = n > 0;
    if (n === 0) return;
    setUpdateRange(mesh.instanceMatrix, n * 16);
    for (const at of this.attrs) setUpdateRange(at, n * 4);
    setUpdateRange(this.gA!, n * 4);
    setUpdateRange(this.gV!, n * 4);
  }

  clear(): void {
    this.age.fill(0);
    this.life.fill(0);
    this.live = 0;
    if (this.mesh) {
      this.mesh.count = 0;
      this.mesh.visible = false;
    }
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < N; i++) {
      this.m[i * 16 + 12] -= dx;
      this.m[i * 16 + 14] -= dz;
    }
  }

  dispose(): void {
    const ch = this.ctx.characters;
    for (let i = 0; i < N; i++) {
      if (this.rows[i] >= 0) ch?.releaseRow(this.rows[i]);
      this.rows[i] = -1;
    }
    const mesh = this.mesh;
    this.mesh = null;
    if (mesh) {
      mesh.removeFromParent();
      const g = mesh.geometry;
      // the shared buffers belong to the C01 hero LOD mesh: detach them so dispose() only frees ours
      for (const n of SHARED) g.deleteAttribute(n);
      g.setIndex(null);
      g.dispose();
      mesh.dispose();
    }
    // the material stays alive (its program may be shared by nothing else, but a re-create compiles the same key);
    // dispose it anyway: the feature is gone
    this.mat?.dispose();
    this.mat = null;
  }
}
