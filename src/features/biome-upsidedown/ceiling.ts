import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { plateRadius, platesInRect, type CeilPeak, type CeilPlate } from '../../terrain/gen/ceiling';
import { hash2, noiseFor } from '../../terrain/gen/noise';
import type { DestructibleHandle } from '../damage/types';
import { UC } from './config';
import { PLATE_FAR, PLATE_MID, PLATE_NEAR, PLATE_NEAR_LOW, PlateBuilder, TREE_STRIDE, hangTreeGeometry, puffGeometry, spikeGeometry, type PlateLod } from './geo';
import { createUpsideMaterial } from './material';
import { len2 } from '../../core/math';

export const NAME = 'upsidedown';
/** D01 owner of the peak roots (blasts from our own drops pass it as sourceRef). */
export const ROOT_OWNER = { b24: 'peakRoot' };

/** A plate shell flattened for merging (positions relative to the plate centre, Y absolute). */
interface LodData {
  pos: Float32Array;
  col: Float32Array;
  kind: Float32Array;
  idx: Uint32Array;
}

export interface PlateRT {
  P: CeilPlate;
  /** The biome check (any of 9 footprint points in the upside-down lands). */
  ok: boolean;
  /** Horizontal distance from the focus to the footprint (m, 0 under it). */
  d: number;
  near: THREE.Mesh | null;
  nearData: LodData | null;
  building: boolean;
  trees: Float32Array | null;
  mid: LodData | null;
  midPending: boolean;
  far: LodData | null;
  col: RAPIER.Collider | null;
  colPending: boolean;
  stamp: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _y = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Color();
const _v = new THREE.Vector3();

function toData(g: THREE.BufferGeometry): LodData {
  const I = g.getIndex()!;
  const idx = new Uint32Array(I.count);
  for (let i = 0; i < I.count; i++) idx[i] = I.getX(i);
  return {
    pos: g.getAttribute('position').array as Float32Array,
    col: g.getAttribute('color').array as Float32Array,
    kind: g.getAttribute('aKind').array as Float32Array,
    idx,
  };
}

function buildSync(P: CeilPlate, lod: PlateLod, seed: number): LodData {
  const b = new PlateBuilder(P, noiseFor(seed), lod, seed, 0);
  while (!b.step(64));
  const g = b.geometry();
  const d = toData(g);
  g.dispose();
  return d;
}

/**
 * B24 · the ceiling: plates (near shells built in slices, mid / far shells merged into ONE mesh), hanging peaks (two
 * instanced bands), the hanging forest and the cloud fringe (instanced), plate trimesh + peak hull colliders near the
 * player, D01 handles on the peak roots. Everything ABSOLUTE in the records; meshes sit at an ABSOLUTE anchor (the scan
 * centre) minus the origin offset (top-level scene children: core shifts them), rebuilt from the records.
 */
export class Ceiling {
  readonly plates = new Map<number, PlateRT>();
  readonly mat: THREE.MeshStandardMaterial;
  readonly farMesh: THREE.Mesh;
  readonly peakNear: THREE.InstancedMesh;
  readonly peakFar: THREE.InstancedMesh;
  readonly forest: THREE.InstancedMesh;
  readonly puffs: THREE.InstancedMesh;
  readonly peakNearGeo: THREE.BufferGeometry;
  readonly peakFarGeo: THREE.BufferGeometry;
  /** ABSOLUTE anchor of the merged / instanced meshes. */
  anchorX = 0;
  anchorZ = 0;
  private scanX = NaN;
  private scanZ = NaN;
  private refreshT = 0;
  private stamp = 0;
  active = false;
  private farSig = '';
  private farDirty = true;
  private instDirty = true;
  /** Peaks gone (dropped): hidden, no colliders, no handles. Cleared by a world restore. */
  readonly dropped = new Set<number>();
  private peakCols = new Map<number, RAPIER.Collider>();
  private handles = new Map<number, DestructibleHandle>();
  /** Peak roots whose HP ran out (queued by D01 callbacks, handled in update). */
  readonly pendingDrops: number[] = [];
  private hits: { key: number; p: THREE.Vector3; amount: number }[] = [];
  /** Set by the system: a peak root broke (the drop starts). */
  onRootBroken: ((pk: CeilPeak) => void) | null = null;
  onRootHit: ((pk: CeilPeak, at: THREE.Vector3, amount: number) => void) | null = null;
  /** The anchor moved (rescan): the cities rewrite their instances. */
  onRescan: (() => void) | null = null;
  readonly stats = { plates: 0, accepted: 0, near: 0, far: 0, peaks: 0, trees: 0, puffs: 0, colliders: 0, handles: 0, tris: 0 };
  /** Peaks drawn this refresh (for commands): accepted, not dropped. */
  readonly peaks: CeilPeak[] = [];

  constructor(readonly ctx: GameContext) {
    this.mat = createUpsideMaterial(ctx);
    this.farMesh = new THREE.Mesh(new THREE.BufferGeometry(), this.mat);
    this.peakNearGeo = spikeGeometry(20, 26);
    this.peakFarGeo = spikeGeometry(9, 8);
    this.peakNear = this.inst(this.peakNearGeo, 192, 'peaks.near');
    this.peakFar = this.inst(this.peakFarGeo, 320, 'peaks.far');
    this.forest = this.inst(hangTreeGeometry(), UC.forestCap, 'forest');
    this.puffs = this.inst(puffGeometry(), 1600, 'fringe');
    this.farMesh.name = 'upsidedown.plates.far';
    this.farMesh.frustumCulled = false;
    this.farMesh.userData.owner = NAME;
  }

  private inst(g: THREE.BufferGeometry, cap: number, name: string): THREE.InstancedMesh {
    const m = new THREE.InstancedMesh(g, this.mat, cap);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3).fill(1), 3);
    m.count = 0;
    m.frustumCulled = false;
    m.name = `upsidedown.${name}`;
    m.userData.owner = NAME;
    return m;
  }

  init(): void {
    const scene = this.ctx.engine.scene;
    for (const m of [this.farMesh, this.peakNear, this.peakFar, this.forest, this.puffs]) {
      m.visible = false;
      scene.add(m);
    }
    warmMaterials(this.ctx, [
      { material: this.mat, geometry: this.peakFarGeo },
      { material: this.mat, instanced: 'color', geometry: this.peakFarGeo },
    ]);
  }

  get seed(): number {
    return CONFIG.game.seed;
  }

  focusAbs(out: THREE.Vector3): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return out.set(f.x + o.x, f.y, f.z + o.z);
  }

  private view(): number {
    const lv = this.ctx.quality.level;
    return lv === 'low' ? UC.viewLow : lv === 'medium' ? UC.viewMedium : UC.view;
  }

  setActive(on: boolean): void {
    if (on === this.active) return;
    this.active = on;
    for (const m of [this.farMesh, this.peakNear, this.peakFar, this.forest, this.puffs]) m.visible = on;
    for (const rt of this.plates.values()) if (rt.near) rt.near.visible = on;
    if (!on) {
      this.dropColliders();
      this.dropHandles();
    } else {
      this.scanX = NaN;
      this.refreshT = 0;
    }
  }

  // ─────────────────────────────── scan ───────────────────────────────

  /** The biome check of a plate (any of 9 footprint points in the upside-down lands). */
  accept(P: CeilPlate): boolean {
    const T = this.ctx.terrain;
    const forced = T?.forcedBiome ?? '';
    if (forced) return forced === 'upsidedown' || forced === 'B24';
    if (!T?.regionAt) return false;
    const o = this.ctx.origin.offset;
    try {
      for (let k = 0; k < 9; k++) {
        const th = (k / 8) * Math.PI * 2;
        const f = k === 8 ? 0 : 0.75;
        const x = P.ax + Math.cos(th) * plateRadius(P, th) * f;
        const z = P.az + Math.sin(th) * plateRadius(P, th) * f;
        const r = T.regionAt(x - o.x, z - o.z);
        if (r && (r.key === 'upsidedown' || (r.keyB === 'upsidedown' && r.t > 0.45))) return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  private rescan(fx: number, fz: number): void {
    this.scanX = fx;
    this.scanZ = fz;
    this.anchorX = Math.round(fx / 1000) * 1000;
    this.anchorZ = Math.round(fz / 1000) * 1000;
    const V = this.view();
    const st = ++this.stamp;
    const list = platesInRect(this.seed, fx - V, fz - V, fx + V, fz + V, []);
    for (const P of list) {
      let rt = this.plates.get(P.key);
      if (!rt) {
        rt = { P, ok: this.accept(P), d: 1e9, near: null, nearData: null, building: false, trees: null, mid: null, midPending: false, far: null, col: null, colPending: false, stamp: st };
        this.plates.set(P.key, rt);
      }
      rt.stamp = st;
    }
    for (const [k, rt] of this.plates) {
      if (rt.stamp === st) continue;
      this.dropPlate(rt);
      this.plates.delete(k);
    }
    this.farDirty = true;
    this.instDirty = true;
    this.onRescan?.();
  }

  private dropPlate(rt: PlateRT): void {
    this.disposeNear(rt);
    if (rt.col) this.ctx.physics.removeCollider(rt.col);
    rt.col = null;
  }

  private disposeNear(rt: PlateRT): void {
    if (rt.near) {
      rt.near.removeFromParent();
      rt.near.geometry.dispose();
      rt.near = null;
    }
    rt.nearData = null;
    rt.trees = null;
  }

  // ─────────────────────────────── update ───────────────────────────────

  update(realDt: number): void {
    if (!this.active) return;
    const f = this.focusAbs(_v);
    if (!Number.isFinite(this.scanX) || len2(f.x - this.scanX, f.z - this.scanZ) > UC.rescanMove) this.rescan(f.x, f.z);
    if ((this.refreshT -= realDt) <= 0) {
      this.refreshT = 0.4;
      this.refresh(f.x, f.y, f.z);
    }
    if (this.farDirty) this.rebuildFar();
    if (this.instDirty) this.rebuildInstances(f.x, f.z);
    // D01 callbacks only queue
    while (this.pendingDrops.length) {
      const key = this.pendingDrops.pop()!;
      const pk = this.peakByKey(key);
      if (pk && !this.dropped.has(key)) this.dropPeak(pk);
    }
    if (this.hits.length) {
      for (const h of this.hits) {
        const pk = this.peakByKey(h.key);
        if (pk) this.onRootHit?.(pk, h.p, h.amount);
      }
      this.hits.length = 0;
    }
  }

  peakByKey(key: number): CeilPeak | null {
    const rt = this.plates.get(Math.floor(key / 16));
    if (!rt) return null;
    for (const pk of rt.P.peaks) if (pk.key === key) return pk;
    return null;
  }

  /** Hide a peak for good (the drop system takes over) — also called by commands. */
  dropPeak(pk: CeilPeak): void {
    if (this.dropped.has(pk.key)) return;
    this.dropped.add(pk.key);
    const c = this.peakCols.get(pk.key);
    if (c) this.ctx.physics.removeCollider(c);
    this.peakCols.delete(pk.key);
    const h = this.handles.get(pk.key);
    this.handles.delete(pk.key);
    if (h) {
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    this.instDirty = true;
    this.onRootBroken?.(pk);
  }

  /** World restore: the peaks hang again. */
  restore(): void {
    this.dropped.clear();
    this.instDirty = true;
    this.refreshT = 0;
  }

  private refresh(fx: number, fy: number, fz: number): void {
    const lv = this.ctx.quality.level;
    const near = lv === 'high' ? UC.maxNear : lv === 'medium' ? Math.min(2, UC.maxNear) : 1;
    const nearDist = this.ctx.quality.level === 'low' ? UC.nearDistLow : UC.nearDist;
    const cand: PlateRT[] = [];
    let acc = 0;
    for (const rt of this.plates.values()) {
      const P = rt.P;
      const dc = len2(P.ax - fx, P.az - fz);
      rt.d = Math.max(0, dc - P.R);
      if (!rt.ok) continue;
      acc++;
      if (rt.d < nearDist) cand.push(rt);
    }
    cand.sort((a, b) => a.d - b.d);
    const want = new Set<PlateRT>(cand.slice(0, near));
    for (const rt of this.plates.values()) {
      if (want.has(rt)) {
        if (!rt.near && !rt.building) this.buildNear(rt);
      } else if (rt.near && rt.d > nearDist * 1.25) {
        this.disposeNear(rt);
        this.farDirty = true;
        this.instDirty = true;
      }
    }
    this.stats.plates = this.plates.size;
    this.stats.accepted = acc;
    this.refreshColliders(fx, fz);
    this.refreshHandles(fx, fy, fz);
    this.farDirty ||= this.sig() !== this.farSig;
  }

  private buildNear(rt: PlateRT): void {
    rt.building = true;
    const lv = this.ctx.quality.level;
    const cap = Math.floor((lv === 'low' ? UC.forestCapLow : lv === 'medium' ? UC.forestCapMedium : UC.forestCap) / Math.max(1, UC.maxNear));
    const b = new PlateBuilder(rt.P, noiseFor(this.seed), this.ctx.quality.level === 'low' ? PLATE_NEAR_LOW : PLATE_NEAR, this.seed, cap);
    this.ctx.tasks.enqueue(
      NAME,
      () => {
        if (!this.plates.has(rt.P.key)) return true;
        if (!b.step(5)) return false;
        rt.building = false;
        if (!this.active || rt.near) return true;
        const g = b.geometry();
        const m = new THREE.Mesh(g, this.mat);
        m.name = 'upsidedown.plate.near';
        m.userData.owner = NAME;
        m.frustumCulled = false;
        const o = this.ctx.origin.offset;
        m.position.set(rt.P.ax - o.x, 0, rt.P.az - o.z);
        m.visible = this.active;
        this.ctx.engine.scene.add(m);
        rt.near = m;
        rt.nearData = null;
        rt.trees = new Float32Array(b.trees);
        this.farDirty = true;
        this.instDirty = true;
        return true;
      },
      1,
    );
  }

  /** Signature of what the far mesh should hold: (key, lod) of every accepted plate that is not drawn near. */
  private sig(): string {
    let s = '';
    for (const rt of this.plates.values()) {
      if (!rt.ok || rt.near) continue;
      s += rt.P.key + (rt.d < 12000 && rt.mid ? 'm' : 'f') + ',';
    }
    return s;
  }

  private rebuildFar(): void {
    this.farDirty = false;
    const parts: { d: LodData; x: number; z: number }[] = [];
    for (const rt of this.plates.values()) {
      if (!rt.ok || rt.near) continue;
      let d: LodData | null = null;
      if (rt.d < 12000) {
        if (rt.mid) d = rt.mid;
        else if (!rt.midPending) {
          rt.midPending = true;
          this.ctx.tasks.enqueue(NAME, () => {
            rt.mid = buildSync(rt.P, PLATE_MID, this.seed);
            rt.midPending = false;
            this.farDirty = true;
            return true;
          });
        }
      }
      if (!d) d = rt.far ??= buildSync(rt.P, PLATE_FAR, this.seed);
      parts.push({ d, x: rt.P.ax - this.anchorX, z: rt.P.az - this.anchorZ });
    }
    this.farSig = this.sig();
    let nv = 0;
    let ni = 0;
    for (const p of parts) {
      nv += p.d.pos.length / 3;
      ni += p.d.idx.length;
    }
    const pos = new Float32Array(nv * 3);
    const col = new Float32Array(nv * 3);
    const kind = new Float32Array(nv);
    const idx = new Uint32Array(ni);
    let v = 0;
    let i = 0;
    for (const p of parts) {
      const n = p.d.pos.length / 3;
      for (let k = 0; k < n; k++) {
        pos[(v + k) * 3] = p.d.pos[k * 3] + p.x;
        pos[(v + k) * 3 + 1] = p.d.pos[k * 3 + 1];
        pos[(v + k) * 3 + 2] = p.d.pos[k * 3 + 2] + p.z;
      }
      col.set(p.d.col, v * 3);
      kind.set(p.d.kind, v);
      for (let k = 0; k < p.d.idx.length; k++) idx[i + k] = p.d.idx[k] + v;
      v += n;
      i += p.d.idx.length;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aKind', new THREE.BufferAttribute(kind, 1));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    const old = this.farMesh.geometry;
    this.farMesh.geometry = g;
    old.dispose();
    const o = this.ctx.origin.offset;
    this.farMesh.position.set(this.anchorX - o.x, 0, this.anchorZ - o.z);
    this.stats.far = parts.length;
    this.farMesh.visible = this.active && parts.length > 0;
    this.stats.tris = ni / 3;
  }

  // ─────────────────────────────── instances ───────────────────────────────

  private rebuildInstances(fx: number, fz: number): void {
    this.instDirty = false;
    const o = this.ctx.origin.offset;
    const ax = this.anchorX;
    const az = this.anchorZ;
    const seed = this.seed;
    // peaks
    let nn = 0;
    let nf = 0;
    this.peaks.length = 0;
    for (const rt of this.plates.values()) {
      if (!rt.ok) continue;
      for (const pk of rt.P.peaks) {
        if (pk.kind === 3 || this.dropped.has(pk.key)) continue;
        this.peaks.push(pk);
        const near = len2(pk.ax - fx, pk.az - fz) < UC.peakNear;
        const mesh = near ? this.peakNear : this.peakFar;
        const i = near ? nn : nf;
        if (i >= (mesh.instanceMatrix.count ?? 0)) continue;
        _p.set(pk.ax - ax, pk.rootY, pk.az - az);
        _q.setFromAxisAngle(_y, pk.yaw);
        _s.set(pk.rootR, pk.len, pk.rootR);
        _m.compose(_p, _q, _s);
        mesh.setMatrixAt(i, _m);
        const t = 0.82 + 0.3 * pk.tone;
        _c.setRGB(t, t * (pk.kind === 1 ? 0.95 : 1), t * (pk.kind === 1 ? 0.92 : 1));
        mesh.setColorAt(i, _c);
        if (near) nn++;
        else nf++;
      }
    }
    this.finishInst(this.peakNear, nn, ax, az, o);
    this.finishInst(this.peakFar, nf, ax, az, o);
    // hanging forest (near plates)
    let nt = 0;
    const cap = this.forest.instanceMatrix.count;
    for (const rt of this.plates.values()) {
      const T = rt.trees;
      if (!rt.near || !T) continue;
      for (let k = 0; k + TREE_STRIDE <= T.length && nt < cap; k += TREE_STRIDE) {
        _p.set(T[k] + rt.P.ax - ax, T[k + 1], T[k + 2] + rt.P.az - az);
        _q.setFromAxisAngle(_y, T[k + 4]);
        const sc = T[k + 3];
        _s.set(sc * 0.55, sc, sc * 0.55);
        _m.compose(_p, _q, _s);
        this.forest.setMatrixAt(nt, _m);
        const tt = T[k + 5];
        _c.setRGB(0.8 + 0.3 * tt, 0.9 + 0.2 * tt, 0.75 + 0.25 * (1 - tt));
        this.forest.setColorAt(nt, _c);
        nt++;
      }
    }
    this.finishInst(this.forest, nt, ax, az, o);
    // cloud fringe along the rims of the plates within fringeDist
    let np = 0;
    const pcap = this.puffs.instanceMatrix.count;
    const fd = this.ctx.quality.level === 'low' ? UC.fringeDist * 0.6 : UC.fringeDist;
    for (const rt of this.plates.values()) {
      if (!rt.ok || rt.d > fd) continue;
      const P = rt.P;
      const n = Math.max(12, Math.round((2 * Math.PI * P.R) / (rt.d < 5000 ? 240 : 420)));
      for (let k = 0; k < n && np < pcap; k++) {
        const h1 = hash2(seed, P.ci * 997 + k, P.cj, 7990);
        const h2 = hash2(seed, P.ci * 997 + k, P.cj, 7991);
        const th = ((k + (h1 - 0.5) * 0.7) / n) * Math.PI * 2;
        const R = plateRadius(P, th) * (0.995 + 0.03 * h2);
        _p.set(P.ax + Math.cos(th) * R - ax, P.under + P.thick * (0.22 + 0.2 * h1), P.az + Math.sin(th) * R - az);
        _q.setFromAxisAngle(_y, h2 * 6.28);
        const sz = (rt.d < 5000 ? 150 : 230) + 130 * h2;
        _s.set(sz, sz * (0.42 + 0.25 * h1), sz * (0.8 + 0.4 * h1));
        _m.compose(_p, _q, _s);
        this.puffs.setMatrixAt(np, _m);
        const w = 0.94 + 0.08 * h1;
        _c.setRGB(w, w, w * 1.02);
        this.puffs.setColorAt(np, _c);
        np++;
      }
    }
    this.finishInst(this.puffs, np, ax, az, o);
    this.stats.peaks = nn + nf;
    this.stats.trees = nt;
    this.stats.puffs = np;
    this.stats.near = 0;
    for (const rt of this.plates.values()) if (rt.near) this.stats.near++;
  }

  private finishInst(m: THREE.InstancedMesh, n: number, ax: number, az: number, o: THREE.Vector3): void {
    m.count = n;
    m.visible = this.active && n > 0;
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
    m.position.set(ax - o.x, 0, az - o.z);
  }

  // ─────────────────────────────── colliders ───────────────────────────────

  private tagCol(c: RAPIER.Collider, what: string): RAPIER.Collider {
    this.ctx.physics.tag(c, { kind: 'building', material: 'rock', data: { upsidedown: what } });
    return c;
  }

  private refreshColliders(fx: number, fz: number): void {
    const D = UC.colliderDist;
    const o = this.ctx.origin.offset;
    // plates: trimesh of the mid shell (≈ 2.8k triangles)
    for (const rt of this.plates.values()) {
      const want = rt.ok && rt.d < D;
      if (want && !rt.col && !rt.colPending) {
        rt.colPending = true;
        this.ctx.tasks.enqueue(NAME, () => {
          rt.colPending = false;
          if (!this.active || !this.plates.has(rt.P.key) || rt.col) return true;
          const d = (rt.mid ??= buildSync(rt.P, PLATE_MID, this.seed));
          const off = this.ctx.origin.offset;
          const v = new Float32Array(d.pos.length);
          for (let k = 0; k < d.pos.length; k += 3) {
            v[k] = d.pos[k] + rt.P.ax - off.x;
            v[k + 1] = d.pos[k + 1];
            v[k + 2] = d.pos[k + 2] + rt.P.az - off.z;
          }
          try {
            const desc = R.ColliderDesc.trimesh(v, d.idx, R.TriMeshFlags.FIX_INTERNAL_EDGES).setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
            rt.col = this.tagCol(this.ctx.physics.world.createCollider(desc), 'plate');
          } catch {
            /* degenerate */
          }
          return true;
        });
      } else if (!want && rt.col && rt.d > D * 1.3) {
        this.ctx.physics.removeCollider(rt.col);
        rt.col = null;
      }
    }
    // peaks: one convex hull each
    const P = this.peakFarGeo.getAttribute('position');
    for (const pk of this.peaks) {
      const d = Math.max(0, len2(pk.ax - fx, pk.az - fz) - pk.rootR);
      const has = this.peakCols.get(pk.key);
      if (d < D && !has) {
        const pts = new Float32Array(P.count * 3);
        const c = Math.cos(pk.yaw);
        const s = Math.sin(pk.yaw);
        for (let k = 0; k < P.count; k++) {
          const x = P.getX(k) * pk.rootR;
          const z = P.getZ(k) * pk.rootR;
          pts[k * 3] = pk.ax - o.x + x * c + z * s;
          pts[k * 3 + 1] = pk.rootY + P.getY(k) * pk.len;
          pts[k * 3 + 2] = pk.az - o.z - x * s + z * c;
        }
        const desc = R.ColliderDesc.convexHull(pts);
        if (desc) {
          desc.setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
          this.peakCols.set(pk.key, this.tagCol(this.ctx.physics.world.createCollider(desc), 'peak'));
        }
      } else if (has && d > D * 1.3) {
        this.ctx.physics.removeCollider(has);
        this.peakCols.delete(pk.key);
      }
    }
    // peaks no longer drawn (plate gone / dropped)
    if (this.peakCols.size) {
      for (const [k, c] of this.peakCols) {
        if (this.peaks.some((p) => p.key === k)) continue;
        this.ctx.physics.removeCollider(c);
        this.peakCols.delete(k);
      }
    }
    let n = this.peakCols.size;
    for (const rt of this.plates.values()) if (rt.col) n++;
    this.stats.colliders = n;
  }

  private dropColliders(): void {
    for (const c of this.peakCols.values()) this.ctx.physics.removeCollider(c);
    this.peakCols.clear();
    for (const rt of this.plates.values()) {
      if (rt.col) this.ctx.physics.removeCollider(rt.col);
      rt.col = null;
    }
  }

  // ─────────────────────────────── D01 roots ───────────────────────────────

  private refreshHandles(fx: number, _fy: number, fz: number): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const D = UC.handleDist;
    const o = this.ctx.origin.offset;
    for (const pk of this.peaks) {
      const d = len2(pk.ax - fx, pk.az - fz);
      const h = this.handles.get(pk.key);
      if (d < D && !h) {
        const key = pk.key;
        const hh = dmg.register({
          kind: 'structure',
          material: 'stone',
          center: new THREE.Vector3(pk.ax - o.x, pk.rootY - pk.len * 0.1, pk.az - o.z),
          radius: pk.rootR * 0.95,
          hp: UC.peakHp * (pk.kind === 1 ? 1.5 : 1) * Math.max(0.6, pk.len / 1400),
          owner: ROOT_OWNER,
          height: pk.len,
          onHit: (_h, hit) => {
            if (this.hits.length < 8) this.hits.push({ key, p: hit.point.clone(), amount: hit.amount });
          },
          onDestroyed: () => {
            this.pendingDrops.push(key);
          },
        });
        this.handles.set(key, hh);
      } else if (h && d > D * 1.3) {
        try {
          h.unregister();
        } catch {
          /* gone */
        }
        this.handles.delete(pk.key);
      }
    }
    for (const [k, h] of this.handles) {
      if (this.peaks.some((p) => p.key === k)) continue;
      try {
        h.unregister();
      } catch {
        /* gone */
      }
      this.handles.delete(k);
    }
    this.stats.handles = this.handles.size;
  }

  /** Root handle HP left (0..1) of a peak, or 1 when unknown. */
  rootHp(key: number): number {
    const h = this.handles.get(key);
    return h ? Math.max(0, h.hp) / Math.max(1, h.spec.hp) : 1;
  }

  private dropHandles(): void {
    for (const h of this.handles.values()) {
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    this.handles.clear();
  }

  // ─────────────────────────────── queries ───────────────────────────────

  /** Nearest drawn peak to an ABSOLUTE point (filter optional). */
  nearestPeak(ax: number, az: number, filter?: (pk: CeilPeak) => boolean): CeilPeak | null {
    let best: CeilPeak | null = null;
    let bd = Infinity;
    for (const pk of this.peaks) {
      if (filter && !filter(pk)) continue;
      const d = len2(pk.ax - ax, pk.az - az);
      if (d < bd) {
        bd = d;
        best = pk;
      }
    }
    return best;
  }

  /** Accepted plates (the biome's), nearest first from an ABSOLUTE point. */
  platesByDistance(ax: number, az: number): CeilPlate[] {
    const out: CeilPlate[] = [];
    for (const rt of this.plates.values()) if (rt.ok) out.push(rt.P);
    out.sort((a, b) => len2(a.ax - ax, a.az - az) - len2(b.ax - ax, b.az - az));
    return out;
  }

  accepted(key: number): boolean {
    return !!this.plates.get(key)?.ok;
  }

  /** Make sure the plates around an ABSOLUTE point are scanned now (teleports). */
  ensureAround(ax: number, az: number): void {
    if (!Number.isFinite(this.scanX) || len2(ax - this.scanX, az - this.scanZ) > UC.rescanMove) this.rescan(ax, az);
  }

  dispose(): void {
    this.ctx.tasks.cancel(NAME);
    this.dropColliders();
    this.dropHandles();
    for (const rt of this.plates.values()) this.dropPlate(rt);
    this.plates.clear();
    for (const m of [this.farMesh, this.peakNear, this.peakFar, this.forest, this.puffs]) {
      m.removeFromParent();
      m.geometry.dispose();
    }
    this.mat.dispose();
  }
}
