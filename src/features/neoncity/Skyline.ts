import type { CorridorQuery } from '../../highway/net/corridors';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';
import { setUpdateRange } from '../../core/nogc';
import { addToSkyline, genCell, K_TWIST, metroCells, metrosNear, newSkyline, type Metro, type Skyline } from './gen';
import { FAR_TOP, towerGeometry } from './geometry';
import type { CellClient } from './CellClient';
import { F_DOWN, F_HIDDEN, lin, type TowerDraw } from './Towers';

/** Per quality: skyline reach (m from the city edge), towers per 1 km cell, instance cap. */
const SKY_Q: Record<string, { reach: number; perCell: number; cap: number }> = {
  low: { reach: 12000, perCell: 3, cap: 1500 },
  medium: { reach: 22000, perCell: 5, cap: 4000 },
  high: { reach: 36000, perCell: 8, cap: 9000 },
};
/** Towers per cell kept in a summary (the most any quality draws). */
const KEEP = 8;

interface Entry {
  metro: Metro;
  sky: Skyline | null;
  asked: boolean;
  /** Main-thread fallback progress (cells done). */
  next: number;
  list: number[] | null;
  /** Linear colours (filled once the summary arrives). */
  lr: Float32Array | null;
  lg: Float32Array | null;
  lb: Float32Array | null;
  /** Main-thread fallback: the summary being built. */
  partial: Skyline | null;
  /** Worker attempts (2 failures → main thread). */
  tries: number;
}

const _sph = new THREE.Sphere();
const _cam = new THREE.PerspectiveCamera();
const _pm = new THREE.Matrix4();

/**
 * B27-b · far skyline impostor: every neon metropolis within 12 / 22 / 36 km (quality) reads on the horizon. The
 * summary of a city (its 8 tallest towers per 1 km cell) comes from the cell worker (main-thread sliced fallback);
 * ONE InstancedMesh with the tower renderer's far-LOD geometry + material (same program: edges, windows on the beat,
 * blackouts, haze, W04 depth squash) draws the towers the live renderer does not: beyond its draw radius, cells not
 * generated yet, cities other than the live one. Destroyed towers of the live city stay gone. Rebuilt when the
 * camera moved 150 m / turned 6° (≥ 0.25 s apart) or a summary arrived; root re-based on every rebuild.
 */
export class SkylineRenderer {
  readonly root = new THREE.Group();
  mesh: THREE.InstancedMesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private tw: Float32Array = new Float32Array(0);
  private twAttr: THREE.InstancedBufferAttribute | null = null;
  private entries = new Map<string, Entry>();
  private scanT = 0;
  private rebuildT = 0;
  private dirty = true;
  private lastCam = new THREE.Vector3(1e12, 0, 0);
  private lastQuat = new THREE.Quaternion();
  private frustum = new THREE.Frustum();
  drawn = 0;
  private capAll = SKY_Q.high.cap;

  constructor(
    private readonly ctx: GameContext,
    private readonly client: CellClient,
  ) {
    this.root.name = 'neoncity.skyline';
    this.root.userData.perfOwner = 'neoncity';
  }

  init(material: THREE.Material): void {
    const cap = this.capAll;
    const geo = towerGeometry(5);
    this.tw = new Float32Array(cap * 4);
    const twA = new THREE.InstancedBufferAttribute(this.tw, 4);
    twA.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aTw', twA);
    const mesh = new THREE.InstancedMesh(geo, material, cap);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.name = 'neoncity.skyline';
    mesh.userData.perfOwner = 'neoncity';
    this.root.add(mesh);
    this.ctx.engine.scene.add(this.root);
    this.mesh = mesh;
    this.geo = geo;
    this.twAttr = twA;
  }

  private q(): { reach: number; perCell: number; cap: number } {
    return SKY_Q[this.ctx.quality.level] ?? SKY_Q.high;
  }

  markDirty(): void {
    this.dirty = true;
  }

  /** Cities known now (status). */
  get cities(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.sky) n++;
    return n;
  }

  /**
   * Per frame. fx / fz = focus ABSOLUTE; live = the metropolis the tower renderer draws (and its cell records),
   * drawR = its draw radius (m).
   */
  update(dt: number, fx: number, fz: number, live: Metro | null, cells: Map<number, TowerDraw>, drawR: number, jump: boolean): void {
    const mesh = this.mesh;
    if (!mesh) return;
    // G07 flat worlds / suspended terrain: no horizon cities
    if ((this.ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended) {
      mesh.visible = false;
      this.dirty = true;
      return;
    }
    const Q = this.q();
    this.scanT -= dt;
    if (this.scanT <= 0 || jump) {
      this.scanT = 2;
      this.scan(fx, fz, Q.reach);
    }
    this.feed();
    if (!this.entries.size) {
      if (mesh.visible) {
        mesh.visible = false;
        mesh.count = 0;
        this.drawn = 0;
      }
      return;
    }
    const cam = this.ctx.engine.camera;
    this.rebuildT -= dt;
    const moved = cam.position.distanceToSquared(this.lastCam) > 150 * 150;
    const turned = 1 - Math.abs(cam.quaternion.dot(this.lastQuat)) > 1 - Math.cos((6 * Math.PI) / 360);
    if (jump || ((this.dirty || moved || turned) && this.rebuildT <= 0)) this.rebuild(Q, live, cells, drawR);
  }

  /** Which cities are within reach (W02 lookups are memoized). */
  private scan(fx: number, fz: number, reach: number): void {
    let l: Metro[] = [];
    try {
      l = metrosNear(fx, fz, reach + 12000);
    } catch (err) {
      reportError('[neoncity] skyline lookup failed', err);
    }
    for (const m of l) {
      const d = Math.sqrt((m.ax - fx) ** 2 + (m.az - fz) ** 2);
      if (d - m.R > reach || this.entries.has(m.key)) continue;
      this.entries.set(m.key, { metro: m, sky: null, asked: false, next: 0, list: null, lr: null, lg: null, lb: null, partial: null, tries: 0 });
    }
    for (const [k, e] of this.entries) {
      const m = e.metro;
      const d = Math.sqrt((m.ax - fx) ** 2 + (m.az - fz) ** 2);
      if (d - m.R > reach + 6000) {
        this.entries.delete(k);
        this.dirty = true;
      }
    }
  }

  /** Summaries: the worker (one at a time), else a main-thread slice (≤ 1 ms per frame). */
  private feed(): void {
    for (const e of this.entries.values()) {
      if (e.sky) continue;
      if (this.client.ok && e.tries < 2) {
        if (e.asked || this.client.skyInFlight > 0) continue;
        e.asked = true;
        e.tries++;
        const ok = this.client.requestSkyline(e.metro, KEEP, (sky) => {
          if (this.entries.get(e.metro.key) !== e) return;
          if (sky) this.accept(e, sky);
          else e.asked = false; // the worker failed: retried (main thread once `ok` is false)
        });
        if (!ok) e.asked = false;
        continue;
      }
      // main thread: one city at a time, sliced
      if (!e.list) e.list = metroCells(e.metro);
      const t0 = performance.now();
      let sk = e.partial ?? newSkyline(e.metro.key, 512);
      try {
        while (e.next < e.list.length && performance.now() - t0 < 1) {
          // ASK-T5-mxr4ft9z: cached highway routes only (a far silhouette: a provisional cell is fine)
          const c = genCell(e.metro, e.list[e.next], e.list[e.next + 1], undefined, SKY_CQ);
          e.next += 2;
          if (c) sk = addToSkyline(sk, c, KEEP);
        }
      } catch (err) {
        reportError('[neoncity] skyline generation failed', err);
        e.next = e.list.length;
      }
      e.partial = sk;
      if (e.next >= e.list.length) {
        e.partial = null;
        e.list = null;
        this.accept(e, sk);
      }
      return;
    }
  }

  private accept(e: Entry, sky: Skyline): void {
    e.sky = sky;
    const n = sky.n;
    e.lr = new Float32Array(n);
    e.lg = new Float32Array(n);
    e.lb = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      e.lr[i] = lin(sky.r[i]);
      e.lg[i] = lin(sky.g[i]);
      e.lb[i] = lin(sky.b[i]);
    }
    this.dirty = true;
  }

  private rebuild(Q: { reach: number; perCell: number; cap: number }, live: Metro | null, cells: Map<number, TowerDraw>, drawR: number): void {
    const mesh = this.mesh!;
    const cam = this.ctx.engine.camera;
    const o = this.ctx.origin.offset;
    this.dirty = false;
    this.rebuildT = 0.25;
    this.lastCam.copy(cam.position);
    this.lastQuat.copy(cam.quaternion);
    const cp = cam.position;
    const camAx = cp.x + o.x;
    const camAz = cp.z + o.z;
    const rootX = Math.round(camAx / 64) * 64;
    const rootZ = Math.round(camAz / 64) * 64;
    this.root.position.set(rootX - o.x, 0, rootZ - o.z);
    this.root.updateMatrixWorld();
    // widened frustum (+14° fov), far = the reach
    _cam.position.copy(cp);
    _cam.quaternion.copy(cam.quaternion);
    _cam.fov = Math.min(150, cam.fov + 14);
    _cam.aspect = cam.aspect * 1.1;
    _cam.near = 1;
    _cam.far = Q.reach + 25000;
    _cam.updateProjectionMatrix();
    _cam.updateMatrixWorld(true);
    _pm.multiplyMatrices(_cam.projectionMatrix, _cam.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(_pm);
    const cap = Math.min(Q.cap, this.capAll);
    const M = mesh.instanceMatrix.array as Float32Array;
    const C = mesh.instanceColor!.array as Float32Array;
    const T = this.tw;
    const drawR2 = drawR * drawR;
    let n = 0;
    for (const e of this.entries.values()) {
      const sk = e.sky;
      if (!sk || !e.lr || !e.lg || !e.lb) continue;
      const m = e.metro;
      const isLive = m === live || (live !== null && m.key === live.key);
      _sph.center.set(m.ax - o.x, m.y + 400, m.az - o.z);
      _sph.radius = m.R + 1200;
      if (!this.frustum.intersectsSphere(_sph)) continue;
      let lastKey = -1;
      let rank = 0;
      for (let i = 0; i < sk.n && n < cap; i++) {
        const ck = sk.cellKey[i];
        if (ck !== lastKey) {
          lastKey = ck;
          rank = 0;
        } else rank++;
        if (rank >= Q.perCell) continue;
        const ax = sk.x[i];
        const az = sk.z[i];
        const d2 = (ax - camAx) ** 2 + (az - camAz) ** 2;
        if (isLive) {
          const rec = cells.get(ck);
          if (rec && (d2 <= drawR2 || rec.flags[sk.q[i]] & (F_HIDDEN | F_DOWN))) continue; // drawn live / destroyed
        }
        const h = sk.h[i];
        _sph.center.set(ax - o.x, m.y + h * 0.5, az - o.z);
        _sph.radius = h * 0.5 + Math.max(sk.w[i], sk.d[i]);
        if (!this.frustum.intersectsSphere(_sph)) continue;
        // instance (same layout as TowerRenderer.write for the far LOD)
        const off = n * 16;
        const yaw = sk.yaw[i];
        const c = Math.cos(yaw);
        const s = Math.sin(yaw);
        const w = sk.w[i];
        const d = sk.d[i];
        M[off] = c * w;
        M[off + 1] = 0;
        M[off + 2] = -s * w;
        M[off + 3] = 0;
        M[off + 4] = 0;
        M[off + 5] = h + 2;
        M[off + 6] = 0;
        M[off + 7] = 0;
        M[off + 8] = s * d;
        M[off + 9] = 0;
        M[off + 10] = c * d;
        M[off + 11] = 0;
        M[off + 12] = ax - rootX;
        M[off + 13] = m.y - 2;
        M[off + 14] = az - rootZ;
        M[off + 15] = 1;
        C[n * 3] = e.lr[i];
        C[n * 3 + 1] = e.lg[i];
        C[n * 3 + 2] = e.lb[i];
        const kind = sk.kind[i];
        T[n * 4] = sk.seed[i];
        T[n * 4 + 1] = FAR_TOP[kind] ?? 0.5;
        T[n * 4 + 2] = sk.pattern[i];
        T[n * 4 + 3] = kind === K_TWIST ? 1 : 0;
        n++;
      }
    }
    mesh.count = n;
    mesh.visible = n > 0;
    this.drawn = n;
    if (n > 0) {
      setUpdateRange(mesh.instanceMatrix, n * 16);
      mesh.instanceMatrix.needsUpdate = true;
      setUpdateRange(mesh.instanceColor!, n * 3);
      mesh.instanceColor!.needsUpdate = true;
      setUpdateRange(this.twAttr!, n * 4);
      this.twAttr!.needsUpdate = true;
    }
  }

  dispose(): void {
    this.entries.clear();
    this.mesh?.dispose();
    this.geo?.dispose();
    this.mesh = null;
    this.geo = null;
    this.root.removeFromParent();
  }
}

/** ASK-T5-mxr4ft9z: the main-thread skyline fallback's cachedOnly corridor query. */
const SKY_CQ: CorridorQuery = { cachedOnly: true, misses: 0 };
