import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { setUpdateRange } from '../../core/nogc';
import { CELL, K_TWIST, type TowerCell } from './gen';
import { FAR_TOP, towerGeometry } from './geometry';
import { createTowerMaterial, KIND_FAR } from './materials';

/** Per-tower flags (TowerCell.flags). */
export const F_HIDDEN = 1;
export const F_DOWN = 2;

/** Mesh capacities per quality (near kinds 0..4, far). */
const CAPS: Record<string, number[]> = {
  low: [300, 500, 400, 60, 120, 2600],
  medium: [700, 1300, 900, 220, 320, 7000],
  high: [1500, 3000, 2000, 600, 800, 16000],
};

const _v = new THREE.Vector3();
const _box = new THREE.Box3();
const _sph = new THREE.Sphere();
const _m = new THREE.Matrix4();

/** sRGB 0..1 → linear. */
export function lin(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export interface TowerDraw {
  /** Cell + extra per-tower state. */
  cell: TowerCell;
  flags: Uint8Array;
  /** Linear district colour per tower. */
  lr: Float32Array;
  lg: Float32Array;
  lb: Float32Array;
}

/**
 * B27 · Tower renderer: ONE InstancedMesh per tower kind (needle, slab, ziggurat, twisted, ring) for the full models
 * within `nearR`, plus ONE far-LOD mesh (tapered boxes) out to `drawR`. Instances are rebuilt from the cell records
 * when the camera moved / turned enough (cell-level frustum test with a widened frustum, then per-tower spheres on
 * the cells the frustum cuts). The root is a top-level group re-based on every rebuild (instance positions relative to
 * it stay small; core shifts it with the floating origin between rebuilds).
 */
export class TowerRenderer {
  readonly root = new THREE.Group();
  readonly meshes: THREE.InstancedMesh[] = [];
  private tw: Float32Array[] = [];
  private twAttr: THREE.InstancedBufferAttribute[] = [];
  private mats: THREE.ShaderMaterial[] = [];
  private geos: THREE.BufferGeometry[] = [];
  private caps: number[] = CAPS.high;
  rootAbsX = 0;
  rootAbsZ = 0;
  /** Instances drawn per mesh after the last rebuild. */
  readonly counts = new Int32Array(6);
  private cam = new THREE.PerspectiveCamera();
  /** The widened culling frustum of the last rebuild (decks reuse it). */
  readonly frustum = new THREE.Frustum();
  private pm = new THREE.Matrix4();

  constructor(private readonly ctx: GameContext) {
    this.root.name = 'neoncity.towers';
    this.root.userData.perfOwner = 'neoncity';
  }

  init(): void {
    this.caps = CAPS[this.ctx.quality.level] ?? CAPS.high;
    for (let k = 0; k <= KIND_FAR; k++) {
      const geo = towerGeometry(k);
      const mat = createTowerMaterial(k);
      const cap = CAPS.high[k];
      const tw = new Float32Array(cap * 4);
      const twA = new THREE.InstancedBufferAttribute(tw, 4);
      twA.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('aTw', twA);
      const mesh = new THREE.InstancedMesh(geo, mat, cap);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.name = `neoncity.tower${k}`;
      mesh.userData.perfOwner = 'neoncity';
      mesh.visible = false;
      this.root.add(mesh);
      this.meshes.push(mesh);
      this.tw.push(tw);
      this.twAttr.push(twA);
      this.mats.push(mat);
      this.geos.push(geo);
    }
    this.ctx.engine.scene.add(this.root);
  }

  materials(): THREE.ShaderMaterial[] {
    return this.mats;
  }

  setQuality(level: string): void {
    this.caps = CAPS[level] ?? CAPS.high;
  }

  /**
   * Rebuild every instance. cam = LOCAL camera; offX/offZ = origin offset; nearR / drawR in m.
   * Returns the number of towers drawn.
   */
  rebuild(draws: Iterable<TowerDraw>, camera: THREE.PerspectiveCamera, offX: number, offZ: number, nearR: number, drawR: number): number {
    // re-base the root on the camera (instance positions stay small)
    const cp = camera.position;
    this.rootAbsX = Math.round((cp.x + offX) / 64) * 64;
    this.rootAbsZ = Math.round((cp.z + offZ) / 64) * 64;
    this.root.position.set(this.rootAbsX - offX, 0, this.rootAbsZ - offZ);
    this.root.updateMatrixWorld();
    // widened frustum (+18° fov, far = drawR): small turns don't expose missing towers before the next rebuild
    const c = this.cam;
    c.position.copy(cp);
    c.quaternion.copy(camera.quaternion);
    c.fov = Math.min(150, camera.fov + 18);
    c.aspect = camera.aspect * 1.15;
    c.near = 1;
    c.far = drawR + 1500;
    c.updateProjectionMatrix();
    c.updateMatrixWorld(true);
    this.pm.multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.pm);
    const counts = this.counts;
    counts.fill(0);
    const caps = this.caps;
    const camAx = cp.x + offX;
    const camAz = cp.z + offZ;
    const nearR2 = nearR * nearR;
    const drawR2 = drawR * drawR;
    let drawn = 0;
    for (const dr of draws) {
      const cell = dr.cell;
      // cell rect distance
      const x0 = cell.cx * CELL;
      const z0 = cell.cz * CELL;
      const qx = Math.max(x0, Math.min(camAx, x0 + CELL));
      const qz = Math.max(z0, Math.min(camAz, z0 + CELL));
      if ((qx - camAx) ** 2 + (qz - camAz) ** 2 > drawR2) continue;
      // cell box vs frustum (LOCAL)
      _box.min.set(x0 - offX - 80, cell.y - 5, z0 - offZ - 80);
      _box.max.set(x0 + CELL - offX + 80, cell.y + cell.maxH + 5, z0 + CELL - offZ + 80);
      if (!this.frustum.intersectsBox(_box)) continue;
      const inside = this.boxInside(_box);
      const n = cell.n;
      const flags = dr.flags;
      for (let q = 0; q < n; q++) {
        if (flags[q] & (F_HIDDEN | F_DOWN)) continue;
        const ax = cell.x[q];
        const az = cell.z[q];
        const d2 = (ax - camAx) ** 2 + (az - camAz) ** 2;
        if (d2 > drawR2) continue;
        const h = cell.h[q];
        if (!inside) {
          _sph.center.set(ax - offX, cell.y + h * 0.5, az - offZ);
          _sph.radius = h * 0.5 + Math.max(cell.w[q], cell.d[q]);
          if (!this.frustum.intersectsSphere(_sph)) continue;
        }
        let k = cell.kind[q];
        if (d2 > nearR2 || counts[k] >= caps[k]) k = KIND_FAR;
        const slot = counts[k];
        if (slot >= caps[k]) continue;
        counts[k] = slot + 1;
        this.write(k, slot, dr, q, ax - this.rootAbsX, az - this.rootAbsZ);
        drawn++;
      }
    }
    for (let k = 0; k <= KIND_FAR; k++) {
      const mesh = this.meshes[k];
      const n = counts[k];
      mesh.count = n;
      mesh.visible = n > 0;
      if (n > 0) {
        setUpdateRange(mesh.instanceMatrix, n * 16);
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) {
          setUpdateRange(mesh.instanceColor, n * 3);
          mesh.instanceColor.needsUpdate = true;
        }
        setUpdateRange(this.twAttr[k], n * 4);
        this.twAttr[k].needsUpdate = true;
      }
    }
    return drawn;
  }

  private boxInside(b: THREE.Box3): boolean {
    const planes = this.frustum.planes;
    for (let i = 0; i < 6; i++) {
      const p = planes[i];
      // the box corner farthest AGAINST the normal must be inside
      _v.set(p.normal.x > 0 ? b.min.x : b.max.x, p.normal.y > 0 ? b.min.y : b.max.y, p.normal.z > 0 ? b.min.z : b.max.z);
      if (p.distanceToPoint(_v) < 0) return false;
    }
    return true;
  }

  private write(k: number, slot: number, dr: TowerDraw, q: number, rx: number, rz: number): void {
    const cell = dr.cell;
    const M = this.meshes[k].instanceMatrix.array as Float32Array;
    const o = slot * 16;
    const yaw = cell.yaw[q];
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    const w = cell.w[q];
    const h = cell.h[q];
    const d = cell.d[q];
    // base sunk 2 m (the floor is flat, the sink hides seams)
    M[o] = c * w;
    M[o + 1] = 0;
    M[o + 2] = -s * w;
    M[o + 3] = 0;
    M[o + 4] = 0;
    M[o + 5] = h + 2;
    M[o + 6] = 0;
    M[o + 7] = 0;
    M[o + 8] = s * d;
    M[o + 9] = 0;
    M[o + 10] = c * d;
    M[o + 11] = 0;
    M[o + 12] = rx;
    M[o + 13] = cell.y - 2;
    M[o + 14] = rz;
    M[o + 15] = 1;
    const C = this.meshes[k].instanceColor!.array as Float32Array;
    C[slot * 3] = dr.lr[q];
    C[slot * 3 + 1] = dr.lg[q];
    C[slot * 3 + 2] = dr.lb[q];
    const T = this.tw[k];
    const kind = cell.kind[q];
    T[slot * 4] = cell.seed[q];
    T[slot * 4 + 1] = k === KIND_FAR ? FAR_TOP[kind] : cell.param[q];
    T[slot * 4 + 2] = cell.pattern[q];
    T[slot * 4 + 3] = kind === K_TWIST ? 1 : 0;
  }

  /** Local matrix of a drawn tower (D03 / debug): T·R·S in the root frame + root position. */
  matrixOf(cell: TowerCell, q: number, offX: number, offZ: number, out: THREE.Matrix4): THREE.Matrix4 {
    _m.makeRotationY(cell.yaw[q]);
    out.makeScale(cell.w[q], cell.h[q], cell.d[q]).premultiply(_m);
    out.setPosition(cell.x[q] - offX, cell.y, cell.z[q] - offZ);
    return out;
  }

  dispose(): void {
    for (const m of this.meshes) m.dispose();
    for (const g of this.geos) g.dispose();
    for (const m of this.mats) m.dispose();
    this.meshes.length = 0;
    this.root.removeFromParent();
  }
}
