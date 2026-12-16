import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { createFractureFacadeMaterial, fracturize } from '../damage/facadeMaterial';
import { addUpdateRange } from '../../core/nogc';

/** Physical instance capacity (the highest quality budget + one building of headroom). */
export const CHUNK_CAP = 6400;

/** Attribute indices for dirty ranges. */
export const A_MAT = 0, A_COL = 1, A_STYLE = 2, A_EXTRA = 3, A_ACC = 4, A_PIECE = 5, A_PARENT = 6, A_LOOK = 7;

/**
 * ONE InstancedMesh for every live building's chunks (D02): the world's bottom-anchored unit box with D01's fracture
 * facade material, so each chunk draws its piece of the parent section's facade (windows, shop signs and night
 * lights line up exactly with the intact building). Per instance: matrix (section T·R × T(piece) × S(size), relative
 * to the root), wall colour, the facade's aStyle / aExtra / aAccent, aPiece (chunk bottom-centre in the section
 * frame), aParent (section size), aLook (hot glow). Live buildings own contiguous slot ranges (first fit); broken
 * chunks keep their slot with a degenerate matrix. The root is a top-level group the floating origin shifts:
 * root-relative coordinates = ABSOLUTE − (rootAbsX, rootAbsZ), constant until a re-base (root drift > 4 km).
 */
export class ChunkMesh {
  readonly root = new THREE.Group();
  mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.Material | null = null;
  M: Float32Array = new Float32Array(0);
  C: Float32Array = new Float32Array(0);
  ST: Float32Array = new Float32Array(0);
  EX: Float32Array = new Float32Array(0);
  AC: Float32Array = new Float32Array(0);
  PC: Float32Array = new Float32Array(0);
  PA: Float32Array = new Float32Array(0);
  LK: Float32Array = new Float32Array(0);
  private attrs: THREE.BufferAttribute[] = [];
  private lo = new Int32Array(8).fill(0x7fffffff);
  private hi = new Int32Array(8).fill(-1);
  private ranges: { start: number; n: number }[] = [];
  /** Highest used slot + 1 (= draw count). */
  count = 0;
  /** Slots owned by live buildings. */
  used = 0;
  rootAbsX = 0;
  rootAbsZ = 0;

  /** cap = instance capacity; custom = a set's own facade material (B27 neon…), fracturized once, not disposed here. */
  constructor(private ctx: GameContext, readonly cap = CHUNK_CAP, private custom: THREE.Material | null = null) {}

  init(): void {
    const { ctx } = this;
    this.root.name = 'citydamage-chunks';
    ctx.engine.scene.add(this.root);
    const o = ctx.origin?.offset;
    this.rootAbsX = o?.x ?? 0;
    this.rootAbsZ = o?.z ?? 0;
    let mat: THREE.Material;
    try {
      if (this.custom) {
        const c = this.custom as THREE.Material & { __d02Fracture?: boolean };
        if (!c.__d02Fracture) {
          c.__d02Fracture = true;
          fracturize(c, c.name || c.uuid.slice(0, 8));
        }
        mat = c;
      } else mat = createFractureFacadeMaterial();
    } catch (err) {
      reportError('[citydamage] fracture facade material failed', err);
      mat = new THREE.MeshStandardMaterial({ color: 0xa9a39a, roughness: 0.92 });
    }
    // the same weather patch as the intact buildings (wet / snowy facades), else live buildings would look dry
    try {
      ctx.env.patchMaterial?.(mat, 'building');
    } catch (err) {
      reportError('[citydamage] env patch failed', err);
    }
    this.mat = mat;
    const geo = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
    geo.deleteAttribute('uv');
    const N = this.cap;
    const mk = (name: string, size: number) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(N * size), size);
      a.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute(name, a);
      return a;
    };
    const aStyle = mk('aStyle', 4), aExtra = mk('aExtra', 4), aAccent = mk('aAccent', 3), aPiece = mk('aPiece', 4), aParent = mk('aParent', 4), aLook = mk('aLook', 4);
    const mesh = new THREE.InstancedMesh(geo, mat, N);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(N * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = !!ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    mesh.name = 'citydamage-chunks';
    mesh.visible = false;
    mesh.userData.warmup = true; // compiled at boot while hidden
    this.mesh = mesh;
    this.root.add(mesh);
    this.M = mesh.instanceMatrix.array as Float32Array;
    // InstancedMesh starts with identity matrices: degenerate every slot (no unit box at the root origin)
    this.M.fill(0);
    for (let s = 0; s < N; s++) this.M[s * 16 + 15] = 1;
    this.C = mesh.instanceColor.array as Float32Array;
    this.ST = aStyle.array as Float32Array;
    this.EX = aExtra.array as Float32Array;
    this.AC = aAccent.array as Float32Array;
    this.PC = aPiece.array as Float32Array;
    this.PA = aParent.array as Float32Array;
    this.LK = aLook.array as Float32Array;
    this.attrs = [mesh.instanceMatrix, mesh.instanceColor, aStyle, aExtra, aAccent, aPiece, aParent, aLook];
  }

  setShadows(on: boolean): void {
    if (this.mesh) this.mesh.castShadow = on;
  }

  /** A contiguous slot range for n chunks (first fit), or -1 when full. */
  alloc(n: number): number {
    if (!this.mesh || n <= 0) return -1;
    let pos = 0;
    let at = this.ranges.length;
    for (let i = 0; i < this.ranges.length; i++) {
      const r = this.ranges[i];
      if (r.start - pos >= n) {
        at = i;
        break;
      }
      pos = r.start + r.n;
    }
    if (pos + n > this.cap) return -1;
    this.ranges.splice(at, 0, { start: pos, n });
    this.used += n;
    this.refreshCount();
    return pos;
  }

  free(start: number): void {
    const i = this.ranges.findIndex((r) => r.start === start);
    if (i < 0) return;
    const n = this.ranges[i].n;
    this.ranges.splice(i, 1);
    this.used -= n;
    for (let s = start; s < start + n; s++) this.hide(s);
    this.refreshCount();
  }

  freeAll(): void {
    this.ranges.length = 0;
    this.used = 0;
    this.count = 0;
    if (this.mesh) {
      this.mesh.count = 0;
      this.mesh.visible = false;
    }
  }

  private refreshCount(): void {
    const last = this.ranges[this.ranges.length - 1];
    this.count = last ? last.start + last.n : 0;
    if (this.mesh) {
      this.mesh.count = this.count;
      this.mesh.visible = this.count > 0;
    }
  }

  /** Degenerate matrix (no fragments): a broken / crushed chunk keeps its slot. */
  hide(slot: number): void {
    const M = this.M, o = slot * 16;
    for (let q = 0; q < 16; q++) M[o + q] = 0;
    M[o + 15] = 1;
    this.mark(A_MAT, slot);
  }

  mark(attr: number, slot: number): void {
    if (slot < this.lo[attr]) this.lo[attr] = slot;
    if (slot > this.hi[attr]) this.hi[attr] = slot;
  }

  markRange(attr: number, a: number, b: number): void {
    if (a < this.lo[attr]) this.lo[attr] = a;
    if (b > this.hi[attr]) this.hi[attr] = b;
  }

  /** Upload the dirty ranges (once per frame). */
  flush(): void {
    for (let i = 0; i < 8; i++) {
      const hi = this.hi[i];
      if (hi < 0) continue;
      const lo = this.lo[i];
      const a = this.attrs[i];
      if (a) {
        addUpdateRange(a, lo * a.itemSize, (hi - lo + 1) * a.itemSize);
        a.needsUpdate = true;
      }
      this.lo[i] = 0x7fffffff;
      this.hi[i] = -1;
    }
  }

  dispose(): void {
    if (this.mesh) {
      this.mesh.geometry.dispose();
      this.mesh.dispose();
      this.root.remove(this.mesh);
    }
    if (!this.custom) this.mat?.dispose();
    this.mesh = null;
    this.mat = null;
    this.root.removeFromParent();
    this.ranges.length = 0;
  }
}
