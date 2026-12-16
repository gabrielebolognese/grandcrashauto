import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, groups, RAPIER } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle, DestructiblePart } from '../damage/types';
import type { StructureHandle } from '../collapse/types';
import { NEON_DISTRICT_COLORS } from '../../terrain/neon/kit';
import { K_NEEDLE, K_RING, K_TWIST } from './gen';
import { towerGeometry } from './geometry';
import { createTowerMaterial } from './materials';
import { F_DOWN, F_HIDDEN } from './Towers';
import type { CellRec } from './NeonCity';

/**
 * B27 · Needle, twisted and ring towers fall through D03 (`ctx.collapse.column`). Each one near you is a D01
 * destructible with 8 segment parts (cheap, no D03 cost until it matters); when a part dies the tower becomes a D03
 * column at once (per-segment colliders, the rest pose written by us) and everything above the broken segment topples
 * AWAY from the hit (a 1 km needle falls for ~15 s and lands across whatever is there: expressways, other towers, you).
 * D03 hands every segment frame to `write`; we draw the segments as slices of the real tower model (the tower shader's
 * CLIP variant: one InstancedMesh per kind, DoubleSide so the cut shows its inside), and once a block lands its neon
 * flickers out over 1.5 s. The tower stays down (F_DOWN) until a world restore.
 */

const SEGS = 8;
const CAP = 160;
const KINDS = [K_NEEDLE, K_TWIST, K_RING];
/** Unit radius of each kind at height fraction y (≈ the geometry's profile, for colliders and D03 boxes). */
function unitR(kind: number, y: number): number {
  if (kind === K_NEEDLE) return y < 0.07 ? 0.48 : y < 0.42 ? 0.4 - 0.2 * (y - 0.07) : y < 0.7 ? 0.27 - 0.25 * (y - 0.42) : y < 0.86 ? 0.15 - 0.25 * (y - 0.7) : 0.05;
  if (kind === K_RING) return y < 0.5 ? 0.34 - 0.16 * y : y < 0.9 ? 0.2 - 0.175 * (y - 0.5) : 0.04;
  return 0.5 - 0.08 * y;
}

interface LiveCol {
  cell: CellRec;
  q: number;
  kind: number;
  handle: StructureHandle | null;
  frames: Float32Array;
  vis: Uint8Array;
  /** uTime the neon starts dying (0 = alive). */
  die: number;
  cols: number[];
  unregistering: boolean;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();

export class Columns {
  readonly root = new THREE.Group();
  private meshes = new Map<number, THREE.InstancedMesh>();
  private clipA = new Map<number, THREE.InstancedBufferAttribute>();
  private twA = new Map<number, THREE.InstancedBufferAttribute>();
  private mats: THREE.ShaderMaterial[] = [];
  /** Pre-activation D01 handles per cell (tower index → handle). */
  private handles = new Map<CellRec, Map<number, DestructibleHandle>>();
  readonly live: LiveCol[] = [];
  private dirty = false;
  private counts = new Int32Array(8);
  toppled = 0;
  /** The system: remove a tower's normal colliders / count it down. */
  removeCols: ((c: CellRec, q: number) => void) | null = null;
  onDown: ((c: CellRec, q: number) => void) | null = null;

  constructor(private readonly ctx: GameContext) {
    this.root.name = 'neoncity.columns';
    this.root.userData.perfOwner = 'neoncity';
  }

  init(): void {
    for (const k of KINDS) {
      const geo = towerGeometry(k);
      const tw = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
      const clip = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 2), 2);
      tw.setUsage(THREE.DynamicDrawUsage);
      clip.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('aTw', tw);
      geo.setAttribute('aClip', clip);
      const mat = createTowerMaterial(k, true);
      const mesh = new THREE.InstancedMesh(geo, mat, CAP);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3), 3);
      mesh.count = 0;
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.name = `neoncity.pieces${k}`;
      mesh.userData.perfOwner = 'neoncity';
      this.root.add(mesh);
      this.meshes.set(k, mesh);
      this.clipA.set(k, clip);
      this.twA.set(k, tw);
      this.mats.push(mat);
    }
    this.ctx.engine.scene.add(this.root);
  }

  warmItems(): { material: THREE.Material; instanced: 'color'; geometry: THREE.BufferGeometry }[] {
    const out: { material: THREE.Material; instanced: 'color'; geometry: THREE.BufferGeometry }[] = [];
    for (const m of this.meshes.values()) out.push({ material: m.material as THREE.Material, instanced: 'color', geometry: m.geometry });
    return out;
  }

  // ─────────────────────────────── pre-activation D01 ───────────────────────────────

  /** Register a cell's column towers with D01 (8 segment parts each). */
  registerCell(c: CellRec): void {
    const dmg = this.ctx.damage;
    if (!dmg || this.handles.has(c)) return;
    const cell = c.cell;
    const o = this.ctx.origin.offset;
    const map = new Map<number, DestructibleHandle>();
    for (let q = 0; q < cell.n; q++) {
      const kind = cell.kind[q];
      if (kind !== K_NEEDLE && kind !== K_TWIST && kind !== K_RING) continue;
      if (c.flags[q] & (F_DOWN | F_HIDDEN)) continue;
      const w = cell.w[q];
      const h = cell.h[q];
      const hs = h / SEGS;
      const parts: DestructiblePart[] = [];
      for (let i = 0; i < SEGS; i++) {
        const r = unitR(kind, (i + 0.5) / SEGS) * w;
        // the lower segments carry more: a hit low on the tower takes more to break
        const hp = (260 + 6 * w) * (1.6 - (0.9 * i) / SEGS);
        parts.push({ offset: new THREE.Vector3(0, (i + 0.5) * hs - h / 2, 0), half: new THREE.Vector3(r, hs / 2, r), hp });
      }
      const qq = q;
      try {
        const hnd = dmg.register({
          kind: 'building',
          material: 'glass',
          center: new THREE.Vector3(cell.x[q] - o.x, cell.y + h / 2, cell.z[q] - o.z),
          half: new THREE.Vector3(w / 2, h / 2, w / 2),
          yaw: cell.yaw[q],
          hp: Infinity,
          height: h,
          parts,
          owner: c,
          colliders: c.cols[q] ?? undefined,
          onHit: () => {},
          onPartDestroyed: (_h, part, hit) => {
            const dx = hit.dir.x;
            const dz = hit.dir.z;
            const px = hit.point.x;
            const pz = hit.point.z;
            queueMicrotask(() => this.activate(c, qq, part, dx, dz, px, pz));
          },
        });
        map.set(q, hnd);
      } catch (err) {
        reportError('[neoncity] column D01 failed', err);
      }
    }
    this.handles.set(c, map);
  }

  /** Bind a tower's colliders to its D01 handle (built after the registration). */
  bindColliders(c: CellRec, q: number, cols: number[]): void {
    const h = this.handles.get(c)?.get(q);
    if (h) for (const x of cols) h.bindCollider(x);
  }

  /** The cell left the physics radius: drop its handles and its live columns. */
  dropCell(c: CellRec): void {
    const map = this.handles.get(c);
    if (map) {
      for (const h of map.values()) h.unregister();
      this.handles.delete(c);
    }
    for (let i = this.live.length - 1; i >= 0; i--) {
      const L = this.live[i];
      if (L.cell !== c) continue;
      this.release(L);
      this.live.splice(i, 1);
    }
    this.dirty = true;
  }

  /** Topple tower q of a cell above segment `part` (commands too: part ≥ 0). dir = hit direction (horizontal). */
  activate(c: CellRec, q: number, part: number, dx: number, dz: number, px = NaN, pz = NaN): boolean {
    const col = this.ctx.collapse;
    const cell = c.cell;
    if (q < 0 || q >= cell.n || c.flags[q] & (F_DOWN | F_HIDDEN)) return false;
    const kind = cell.kind[q];
    if (kind !== K_NEEDLE && kind !== K_TWIST && kind !== K_RING) return false;
    const o = this.ctx.origin.offset;
    const x = cell.x[q] - o.x;
    const z = cell.z[q] - o.z;
    const w = cell.w[q];
    const h = cell.h[q];
    const hs = h / SEGS;
    const seg = Math.max(1, Math.min(SEGS - 2, part));
    // fall direction: along the hit, else away from the hit point
    let fx = dx;
    let fz = dz;
    if (!(fx * fx + fz * fz > 1e-4) && Number.isFinite(px)) {
      fx = x - px;
      fz = z - pz;
    }
    let l = Math.sqrt(fx * fx + fz * fz);
    if (l < 1e-3) {
      fx = 1;
      fz = 0;
      l = 1;
    }
    fx /= l;
    fz /= l;
    // retire the cheap handle + the tower's hull
    const map = this.handles.get(c);
    const hd = map?.get(q);
    if (hd) {
      map!.delete(q);
      hd.unregister();
    }
    this.removeCols?.(c, q);
    c.flags[q] |= F_HIDDEN;
    this.changed = true;
    const L: LiveCol = { cell: c, q, kind, handle: null, frames: new Float32Array(SEGS * 16), vis: new Uint8Array(SEGS).fill(1), die: 0, cols: [], unregistering: false };
    // rest frames (D03 writes only what moves)
    for (let i = 0; i < SEGS; i++) {
      _m.makeTranslation(x, cell.y + (i + 0.5) * hs, z);
      _m.toArray(L.frames, i * 16);
    }
    this.live.push(L);
    this.dirty = true;
    this.toppled++;
    // the break: a neon blast where it snaps
    try {
      this.ctx.fx.blast?.({ position: new THREE.Vector3(x, cell.y + (seg + 0.5) * hs, z), tier: w > 80 ? 'huge' : 'medium', fireball: Math.min(60, w * 0.5), style: 'neon', damage: false, source: 'neoncity.topple' });
    } catch {
      /* fx absent */
    }
    if (h > 500) this.ctx.events.emit('toast', { text: `🗼 a ${(h / 1000).toFixed(1)} km neon ${kind === K_NEEDLE ? 'needle' : kind === K_TWIST ? 'tower' : 'spire'} is coming down` });
    if (!col) {
      // no D03: it just goes (the neon dies, F_DOWN)
      L.die = GLOBAL_UNIFORMS.uTime.value;
      c.flags[q] |= F_DOWN;
      this.onDown?.(c, q);
      return true;
    }
    // per-segment colliders (the falling ones are disabled by D03)
    const segCols: number[][] = [];
    const phys = this.ctx.physics;
    const grp = groups(G.WORLD);
    const yaw = cell.yaw[q];
    for (let i = 0; i < SEGS; i++) {
      const r = unitR(kind, (i + 0.5) / SEGS) * w * 0.82;
      const a = yaw + (kind === K_TWIST ? cell.param[q] * ((i + 0.5) / SEGS) : 0);
      _q.setFromEuler(_e.set(0, a, 0));
      const d: RAPIER_T.ColliderDesc = RAPIER.ColliderDesc.cuboid(r, hs / 2, r).setTranslation(x, cell.y + (i + 0.5) * hs, z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
      d.setCollisionGroups(grp).setFriction(0.45);
      const cc = phys.world.createCollider(d);
      phys.tag(cc, { kind: 'building', material: 'glass', id: c.serial * 4096 + q, data: { neoncity: 'column' } });
      segCols.push([cc.handle]);
      L.cols.push(cc.handle);
    }
    try {
      L.handle = col.column({
        base: new THREE.Vector3(x, cell.y, z),
        height: h,
        radius: unitR(kind, 0.05) * w,
        topRadius: unitR(kind, 0.95) * w,
        segments: SEGS,
        material: 'glass',
        massPerM: 4e5 * (w / 60) * (w / 60),
        name: 'neoncity.tower',
        kind: 'tower',
        colliders: segCols,
        color: NEON_DISTRICT_COLORS[cell.district[q]],
        mode: 'kinematic',
        write: (i, m) => this.write(L, i, m),
        onLand: (p) => this.landed(L, p),
        onRestore: () => this.restored(L),
      });
      L.handle.topple?.(_v.set(fx, 0, fz), { segment: seg });
    } catch (err) {
      reportError('[neoncity] D03 column failed', err);
      L.die = GLOBAL_UNIFORMS.uTime.value;
    }
    return true;
  }

  private write(L: LiveCol, i: number, m: THREE.Matrix4 | null): void {
    if (L.unregistering || i < 0 || i >= SEGS) return;
    if (!m) L.vis[i] = 0;
    else {
      L.vis[i] = 1;
      m.toArray(L.frames, i * 16);
    }
    this.dirty = true;
  }

  private landed(L: LiveCol, _p: THREE.Vector3): void {
    if (L.die === 0) L.die = GLOBAL_UNIFORMS.uTime.value + 0.3;
    const c = L.cell;
    if (!(c.flags[L.q] & F_DOWN)) {
      c.flags[L.q] |= F_DOWN;
      this.onDown?.(c, L.q);
    }
    this.dirty = true;
  }

  private restored(L: LiveCol): void {
    // a world restore: the column is whole again; give the tower back to the normal renderer (outside D03's loop)
    queueMicrotask(() => {
      const i = this.live.indexOf(L);
      if (i < 0) return;
      this.live.splice(i, 1);
      this.release(L);
      L.cell.flags[L.q] &= ~(F_HIDDEN | F_DOWN);
      this.dirty = true;
      this.changed = true;
    });
  }

  private release(L: LiveCol): void {
    L.unregistering = true;
    try {
      L.handle?.unregister();
    } catch {
      /* gone */
    }
    L.handle = null;
    const w = this.ctx.physics.world;
    for (const h of L.cols) {
      const cc = w.getCollider(h);
      if (cc) w.removeCollider(cc, false);
    }
    L.cols.length = 0;
  }

  /** Per frame: write the piece instances when something moved (relative to the root, which core shifts). */
  update(): void {
    if (!this.dirty) return;
    this.dirty = false;
    const rp = this.root.position;
    const counts = this.counts;
    counts.fill(0);
    for (const L of this.live) {
      const mesh = this.meshes.get(L.kind);
      if (!mesh) continue;
      const cell = L.cell.cell;
      const q = L.q;
      const w = cell.w[q];
      const h = cell.h[q];
      const hs = h / SEGS;
      const M = mesh.instanceMatrix.array as Float32Array;
      const C = mesh.instanceColor!.array as Float32Array;
      const T = this.twA.get(L.kind)!.array as Float32Array;
      const K = this.clipA.get(L.kind)!.array as Float32Array;
      for (let i = 0; i < SEGS; i++) {
        if (!L.vis[i]) continue;
        const n = counts[L.kind];
        if (n >= CAP) break;
        // piece = frame · Ry(yaw) · T(0, −(i + ½)·hs, 0) · S(w, h, w), relative to the root
        _m.fromArray(L.frames, i * 16);
        _m.elements[12] -= rp.x;
        _m.elements[13] -= rp.y;
        _m.elements[14] -= rp.z;
        _m2.makeRotationY(cell.yaw[q]);
        _m.multiply(_m2);
        _m2.makeTranslation(0, -(i + 0.5) * hs, 0);
        _m.multiply(_m2);
        _m2.makeScale(w, h, cell.d[q]);
        _m.multiply(_m2);
        _m.toArray(M, n * 16);
        C[n * 3] = L.cell.lr[q];
        C[n * 3 + 1] = L.cell.lg[q];
        C[n * 3 + 2] = L.cell.lb[q];
        T[n * 4] = cell.seed[q];
        T[n * 4 + 1] = cell.param[q];
        T[n * 4 + 2] = cell.pattern[q];
        T[n * 4 + 3] = L.die;
        K[n * 2] = i / SEGS;
        K[n * 2 + 1] = (i + 1) / SEGS;
        counts[L.kind] = n + 1;
      }
    }
    for (const k of KINDS) {
      const mesh = this.meshes.get(k)!;
      const n = counts[k];
      mesh.count = n;
      mesh.visible = n > 0;
      if (n > 0) {
        mesh.instanceMatrix.needsUpdate = true;
        mesh.instanceColor!.needsUpdate = true;
        this.twA.get(k)!.needsUpdate = true;
        this.clipA.get(k)!.needsUpdate = true;
      }
    }
  }

  /** Set when a tower was hidden / given back (the system rebuilds the intact instances). */
  changed = false;

  /** Floating origin: the stored D03 frames are LOCAL (the piece root itself is shifted by core). */
  shift(dx: number, dz: number): void {
    for (const L of this.live) {
      for (let i = 0; i < SEGS; i++) {
        L.frames[i * 16 + 12] -= dx;
        L.frames[i * 16 + 14] -= dz;
      }
    }
  }

  /** Every column tower in range of an ABSOLUTE point (nearest first) — commands. */
  candidates(ax: number, az: number, r: number): { c: CellRec; q: number; d: number }[] {
    const out: { c: CellRec; q: number; d: number }[] = [];
    for (const [c, map] of this.handles) {
      for (const q of map.keys()) {
        const d = Math.sqrt((c.cell.x[q] - ax) ** 2 + (c.cell.z[q] - az) ** 2);
        if (d <= r) out.push({ c, q, d });
      }
    }
    out.sort((a, b) => a.d - b.d);
    return out;
  }

  restoreAll(): void {
    for (const L of this.live) {
      this.release(L);
      L.cell.flags[L.q] &= ~(F_HIDDEN | F_DOWN);
    }
    this.live.length = 0;
    this.dirty = true;
    this.changed = true;
  }

  dispose(): void {
    for (const map of this.handles.values()) for (const h of map.values()) h.unregister();
    this.handles.clear();
    for (const L of this.live) this.release(L);
    this.live.length = 0;
    for (const m of this.meshes.values()) {
      m.geometry.dispose();
      m.dispose();
    }
    for (const m of this.mats) m.dispose();
    this.root.removeFromParent();
  }
}

export type { DamageHit };
