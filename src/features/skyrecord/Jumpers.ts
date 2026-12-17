import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { ClipInfo } from '../../npc/clips';
import { makeNpcDepthMaterial, makeNpcMaterial } from '../../npc/material';
import { buildHero, buildMid, buildStick } from '../../npc/model';
import type { NpcSkin } from '../../npc/skin';
import { setUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';

/** Per-jumper look record (floats): skin top bottom shoes hair acc inner flags shape extW scale (11). */
export const LOOK_N = 11;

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
 * T8-N09 · every record jumper in 3 instanced LOD meshes on the shared C01 skin (hero ≤ lod0, mid ≤ lod1, GPU sticks
 * beyond) = ≤ 3 draw calls for 400 people. The owner calls begin(), add() per visible jumper (LOCAL feet matrix, no
 * scale), end(). Same materials / program keys as the C01 pool: no new shader compiles. The root is noOriginShift:
 * instance matrices are rewritten from the (shifted) SoA every frame.
 */
export class JumperBodies {
  readonly root = new THREE.Group();
  private lods: Lod[] = [];
  private clips: ClipInfo[];
  private cam = new THREE.Vector3();
  private lod0 = 30;
  private lod1 = 150;
  drawn = 0;

  constructor(ctx: GameContext, skin: NpcSkin, cap: number, heroCap: number) {
    this.clips = skin.baked.clips;
    const geos = [buildHero(), buildMid(), buildStick()];
    const caps = [heroCap, cap, cap];
    const warm: Parameters<typeof warmMaterials>[1] = [];
    geos.forEach((g, li) => {
      const c = caps[li];
      const mk = () => {
        const a = new THREE.InstancedBufferAttribute(new Float32Array(c * 4), 4);
        a.setUsage(THREE.DynamicDrawUsage);
        return a;
      };
      const L = { animA: mk(), animB: mk(), col0: mk(), col1: mk(), extra: mk(), cap: c, n: 0 } as Lod;
      L.attrs = [L.animA, L.animB, L.col0, L.col1, L.extra];
      g.setAttribute('iAnimA', L.animA);
      g.setAttribute('iAnimB', L.animB);
      g.setAttribute('iCol0', L.col0);
      g.setAttribute('iCol1', L.col1);
      g.setAttribute('iExtra', L.extra);
      const mat = makeNpcMaterial(skin.uniforms, li === 2);
      const mesh = new THREE.InstancedMesh(g, mat, c);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.count = 0;
      mesh.visible = false;
      mesh.receiveShadow = li === 0;
      mesh.castShadow = li === 0 && !!ctx.quality.current.shadows;
      if (li === 0) mesh.customDepthMaterial = makeNpcDepthMaterial(skin.uniforms, false);
      mesh.name = `skyrecord-jumpers${li}`;
      L.mesh = mesh;
      this.lods.push(L);
      this.root.add(mesh);
      warm.push({ material: mat, instanced: true, geometry: g });
    });
    this.root.name = 'skyrecord-jumpers';
    this.root.userData.noOriginShift = true;
    this.root.userData.owner = 'skyrecord';
    ctx.engine.scene.add(this.root);
    warmMaterials(ctx, warm);
  }

  begin(cam: THREE.Vector3, lod0: number, lod1: number): void {
    this.cam.copy(cam);
    this.lod0 = lod0;
    this.lod1 = lod1;
    for (const L of this.lods) L.n = 0;
  }

  /**
   * One body. m = LOCAL feet matrix (no scale). look = LOOK_N floats at `lo`. Clip A at tA (rows), blended toward clip
   * B at tB by wB (0..1). hy / hp = head yaw / pitch. Returns false when every LOD is full.
   */
  add(m: THREE.Matrix4, look: Float32Array, lo: number, clipA: number, tA: number, clipB: number, tB: number, wB: number, dist: number, hy = 0, hp = 0): boolean {
    let li = dist < this.lod0 ? 0 : dist < this.lod1 ? 1 : 2;
    let L = this.lods[li];
    while (L.n >= L.cap) {
      li++;
      if (li > 2) return false;
      L = this.lods[li];
    }
    const k = L.n++;
    const s = look[lo + 10];
    const e = m.elements;
    const a = L.mesh.instanceMatrix.array as Float32Array;
    const o = k * 16;
    a[o] = e[0] * s;
    a[o + 1] = e[1] * s;
    a[o + 2] = e[2] * s;
    a[o + 3] = 0;
    a[o + 4] = e[4] * s;
    a[o + 5] = e[5] * s;
    a[o + 6] = e[6] * s;
    a[o + 7] = 0;
    a[o + 8] = e[8] * s;
    a[o + 9] = e[9] * s;
    a[o + 10] = e[10] * s;
    a[o + 11] = 0;
    a[o + 12] = e[12];
    a[o + 13] = e[13];
    a[o + 14] = e[14];
    a[o + 15] = 1;
    const q = k * 4;
    const A = L.animA.array as Float32Array;
    const B = L.animB.array as Float32Array;
    this.rows(clipA, tA, A, q);
    A[q + 3] = wB;
    if (wB > 0.002) this.rows(clipB, tB, B, q);
    else this.rows(clipA, tA, B, q);
    B[q + 3] = 1;
    const c0 = L.col0.array as Float32Array;
    c0[q] = look[lo];
    c0[q + 1] = look[lo + 1];
    c0[q + 2] = look[lo + 2];
    c0[q + 3] = look[lo + 3];
    const c1 = L.col1.array as Float32Array;
    c1[q] = look[lo + 4];
    c1[q + 1] = look[lo + 5];
    c1[q + 2] = look[lo + 6];
    c1[q + 3] = look[lo + 7];
    const x = L.extra.array as Float32Array;
    x[q] = hy;
    x[q + 1] = hp;
    x[q + 2] = look[lo + 8];
    x[q + 3] = look[lo + 9];
    this.drawn++;
    return true;
  }

  private rows(clip: number, t: number, out: Float32Array, o: number): void {
    const c = this.clips[clip] ?? this.clips[0];
    let f = t * c.fps;
    let i0: number, i1: number, fr: number;
    if (c.loop) {
      f %= c.frames;
      if (f < 0) f += c.frames;
      i0 = Math.floor(f);
      fr = f - i0;
      i1 = (i0 + 1) % c.frames;
    } else {
      const max = c.frames - 1;
      if (f >= max) {
        i0 = i1 = max;
        fr = 0;
      } else {
        if (f < 0) f = 0;
        i0 = Math.floor(f);
        i1 = i0 + 1;
        fr = f - i0;
      }
    }
    out[o] = c.start + i0;
    out[o + 1] = c.start + i1;
    out[o + 2] = fr;
  }

  /** Clip duration (s) by id (one-shots). */
  duration(clip: number): number {
    return this.clips[clip]?.duration ?? 1;
  }

  end(): void {
    let any = false;
    for (const L of this.lods) {
      const n = L.n;
      L.mesh.count = n;
      L.mesh.visible = n > 0;
      if (n > 0) {
        any = true;
        for (const a of L.attrs) setUpdateRange(a, n * 4);
        setUpdateRange(L.mesh.instanceMatrix, n * 16);
      }
    }
    this.root.visible = any;
    this.drawn = 0;
  }

  setShadows(on: boolean): void {
    this.lods[0].mesh.castShadow = on;
  }

  dispose(): void {
    this.root.removeFromParent();
    for (const L of this.lods) {
      L.mesh.geometry.dispose();
      (L.mesh.material as THREE.Material).dispose();
      L.mesh.customDepthMaterial?.dispose();
      L.mesh.dispose();
    }
    this.lods = [];
  }
}
