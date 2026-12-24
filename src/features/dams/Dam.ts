/**
 * S08 slice C · one built arch dam: 24 columns × 2 D03 segments (lower 55 % / upper 45 % of the column), drawn by two
 * shared-geometry InstancedMeshes (trapezoid prisms: vertical upstream face, battered downstream face, dark crest
 * road), one fixed body of cuboid colliders bound to the segments (D03 disables them while a block falls), and a
 * reservoir plane at the lake level from the shore to the upstream face (water against the dam even where the rim
 * between them dips below the level). Everything top-level: core shifts the meshes; D03 frames are LOCAL world, so
 * instance matrix = T(−mesh.position) · frame · S(width, height, thickness).
 */
import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { DamageHit } from '../damage/types';
import type { SegmentDef, StructureHandle } from '../collapse/types';
import { DAMS } from './config';
import { DAM_GEN, type DamSite } from './gen';
import { Wounds } from './Wounds'; // FR-0020 (T4)

export type DamState = 'standing' | 'cracked' | 'breached';

const _m = new THREE.Matrix4();
const _s = new THREE.Matrix4();
const _t = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _c = new THREE.Color();
const _up = new THREE.Vector3(0, 1, 0);

/** Thickness ratio top / bottom of the lower and the upper segment. */
export const R_LOW = 1 - (1 - DAM_GEN.TOP) * DAM_GEN.SPLIT;
export const R_UP = DAM_GEN.TOP / R_LOW;

/**
 * Unit trapezoid prism: x ∈ ±0.5 (along the arch), y ∈ ±0.5, upstream face z = −0.5 vertical, downstream face from
 * z = +0.5 (bottom) to z = −0.5 + rTop (top). Flat normals, vertex colours (bottom → top shade, crest road on top).
 */
export function damBlockGeometry(rTop: number, shade0: number, shade1: number, crest: boolean, tier = 0): THREE.BufferGeometry {
  const zt = -0.5 + rTop;
  // corners: b = bottom, t = top; u = upstream, d = downstream; l/r = x −/+
  const C = {
    bul: [-0.5, -0.5, -0.5], bur: [0.5, -0.5, -0.5], bdl: [-0.5, -0.5, 0.5], bdr: [0.5, -0.5, 0.5],
    tul: [-0.5, 0.5, -0.5], tur: [0.5, 0.5, -0.5], tdl: [-0.5, 0.5, zt], tdr: [0.5, 0.5, zt],
  } as const;
  const pos: number[] = [];
  const col: number[] = [];
  const conc = [0.86, 0.83, 0.77];
  const road = [0.36, 0.37, 0.4];
  const quad = (a: readonly number[], b: readonly number[], c: readonly number[], d: readonly number[], top?: boolean) => {
    for (const p of [a, b, c, a, c, d]) {
      pos.push(p[0], p[1], p[2]);
      if (top && crest) col.push(road[0], road[1], road[2]);
      else {
        const k = p[1] > 0 ? shade1 : shade0;
        col.push(conc[0] * k, conc[1] * k, conc[2] * k);
      }
    }
  };
  // CCW seen from outside
  quad(C.bul, C.tul, C.tur, C.bur); // upstream (−z)
  quad(C.bdr, C.tdr, C.tdl, C.bdl); // downstream (battered)
  quad(C.tul, C.tdl, C.tdr, C.tur, true); // top
  quad(C.bul, C.bur, C.bdr, C.bdl); // bottom
  quad(C.bul, C.bdl, C.tdl, C.tul); // −x
  quad(C.bur, C.tur, C.tdr, C.bdr); // +x
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  // FR-0020: 0 = lower block, 1 = upper (woundMaterial.ts: metres under the crest)
  g.setAttribute('aTier', new THREE.Float32BufferAttribute(new Float32Array(pos.length / 3).fill(tier), 1));
  g.computeVertexNormals();
  return g;
}

export interface DamKit {
  lower: THREE.BufferGeometry;
  upper: THREE.BufferGeometry;
  mat: THREE.MeshStandardMaterial;
  water: THREE.MeshStandardMaterial;
}

export class Dam {
  readonly site: DamSite;
  readonly n: number;
  private lowerMesh: THREE.InstancedMesh;
  private upperMesh: THREE.InstancedMesh;
  private waterMesh: THREE.Mesh;
  private body: RAPIER_T.RigidBody | null = null;
  h: StructureHandle | null = null;
  /** FR-0020: soot, cracks, holes and leaks of the hits so far (its own material, the shared program). */
  readonly wounds: Wounds;
  /** per segment (0..n−1 lower, n..2n−1 upper): instance scale (w, h, t) */
  private sw: Float32Array;
  private sh: Float32Array;
  private st: Float32Array;
  state: DamState = 'standing';
  /** columns open (a segment of the column is gone) */
  readonly open: Uint8Array;
  openCount = 0;
  /** seconds since the crack / the breach (game time) */
  crackT = 0;
  breachT = 0;
  pressT = 0;
  /** the column the flood starts from (tallest at build) */
  kMax: number;
  /** lake drawdown: current drop (m), target drop, drain seconds; refilling after a restore */
  drop = 0;
  dropTarget = 0;
  drainS = 75;
  refilling = false;
  dipSlot = -1;
  /** a queued scripted break (game seconds left, column) */
  pendingT = -1;
  pendingK = -1;
  disposed = false;
  /** ABSOLUTE positions of each column's downstream toe and upstream face (spray jets, aim) */
  readonly toeX: Float64Array;
  readonly toeZ: Float64Array;
  readonly midY: Float32Array;

  constructor(private ctx: GameContext, site: DamSite, kit: DamKit, private onEvent: (d: Dam, what: 'fall' | 'restore', segs?: number[]) => void) {
    this.site = site;
    const n = (this.n = site.cols);
    this.open = new Uint8Array(n);
    this.sw = new Float32Array(2 * n);
    this.sh = new Float32Array(2 * n);
    this.st = new Float32Array(2 * n);
    this.toeX = new Float64Array(n);
    this.toeZ = new Float64Array(n);
    this.midY = new Float32Array(n);
    let best = 0;
    this.kMax = n >> 1;
    for (let k = 0; k < n; k++) {
      const H = site.crest - site.base[k];
      if (H > best) {
        best = H;
        this.kMax = k;
      }
    }
    const scene = ctx.engine.scene;
    this.wounds = new Wounds(ctx, site);
    this.lowerMesh = new THREE.InstancedMesh(kit.lower, this.wounds.mat, n);
    this.upperMesh = new THREE.InstancedMesh(kit.upper, this.wounds.mat, n);
    for (const m of [this.lowerMesh, this.upperMesh]) {
      m.name = 'dams.blocks';
      m.userData.owner = 'dams';
      m.frustumCulled = false;
      const hi = ctx.quality.level !== 'low';
      m.castShadow = hi;
      m.receiveShadow = true;
      scene.add(m);
    }
    // reservoir plane: shore → upstream face, as wide as the dam
    this.waterMesh = new THREE.Mesh(this.reservoirGeometry(), kit.water);
    this.waterMesh.name = 'dams.reservoir';
    this.waterMesh.userData.owner = 'dams';
    this.waterMesh.receiveShadow = true;
    scene.add(this.waterMesh);
    this.build();
  }

  /** LOCAL position of the dam's reference (apex) right now. */
  private local(ax: number, az: number, y: number, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(ax - o.x, y, az - o.z);
  }

  /** The flooded valley lake → dam: a strip along the site's reservoir centre line, in the mesh frame (apex). */
  private reservoirGeometry(): THREE.BufferGeometry {
    const s = this.site;
    const n = s.resX.length;
    const pos: number[] = [];
    for (let i = 0; i + 1 < n; i++) {
      const side = (k: number, sgn: number): [number, number] => {
        // heading of the strip at k
        const a = Math.max(0, k - 1), b = Math.min(n - 1, k + 1);
        let hx = s.resX[b] - s.resX[a], hz = s.resZ[b] - s.resZ[a];
        const l = len2(hx, hz) || 1;
        hx /= l;
        hz /= l;
        const w = sgn > 0 ? s.resR[k] : s.resL[k];
        return [s.resX[k] + hz * w * sgn - s.ax, s.resZ[k] - hx * w * sgn - s.az];
      };
      const a = side(i, -1), b = side(i, 1), c = side(i + 1, 1), d = side(i + 1, -1);
      pos.push(a[0], 0, a[1], b[0], 0, b[1], c[0], 0, c[1], a[0], 0, a[1], c[0], 0, c[1], d[0], 0, d[1]);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const nor = new Float32Array(pos.length);
    for (let i = 1; i < nor.length; i += 3) nor[i] = 1;
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    g.computeBoundingSphere();
    return g;
  }

  /** Segments, colliders, D03 registration. */
  private build(): void {
    const ctx = this.ctx;
    const s = this.site;
    const n = this.n;
    const px = s.dz, pz = -s.dx;
    const colW = (s.rArc * 2 * s.half) / n;
    this.local(s.ax, s.az, s.lake.level - 0.15, this.waterMesh.position);
    // fixed body at the apex (LOCAL), colliders relative to it
    const ap = this.local(s.ax, s.az, 0, new THREE.Vector3());
    const W = ctx.physics.world;
    this.body = W.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(ap.x, 0, ap.z));
    const segDefs: SegmentDef[] = [];
    const cols: number[][] = [];
    const write = (i: number, m: THREE.Matrix4 | null) => this.write(i, m);
    for (let tier = 0; tier < 2; tier++) {
      for (let k = 0; k < n; k++) {
        const th = -s.half + ((k + 0.5) / n) * 2 * s.half;
        const cs = Math.cos(th), sn = Math.sin(th);
        const qx = s.ox + s.rArc * (-s.dx * cs + px * sn);
        const qz = s.oz + s.rArc * (-s.dz * cs + pz * sn);
        const rx = (s.ox - qx) / s.rArc, rz = (s.oz - qz) / s.rArc; // downstream radial
        const yaw = Math.atan2(rx, rz);
        const H = s.crest - s.base[k];
        const Tb = s.thick[k];
        const hLow = H * DAM_GEN.SPLIT;
        const T = tier === 0 ? Tb : Tb * R_LOW;
        const hh = tier === 0 ? hLow : H - hLow;
        const y = tier === 0 ? s.base[k] + hLow / 2 : s.base[k] + hLow + hh / 2;
        const cx = qx + rx * T * 0.5;
        const cz = qz + rz * T * 0.5;
        const i = tier * n + k;
        this.sw[i] = colW * 1.004;
        this.sh[i] = hh;
        this.st[i] = T;
        if (tier === 0) {
          this.toeX[k] = qx + rx * (Tb + 6);
          this.toeZ[k] = qz + rz * (Tb + 6);
          this.midY[k] = s.base[k] + H * 0.35;
        }
        const center = this.local(cx, cz, y, new THREE.Vector3());
        const quat = new THREE.Quaternion().setFromAxisAngle(_up, yaw);
        const half = new THREE.Vector3(colW / 2, hh / 2, T / 2);
        // collider: the trapezoid's mean thickness, set against the upstream face
        const r = tier === 0 ? R_LOW : R_UP;
        const tz = (T * (1 + r)) / 4;
        _v.set(0, 0, -T / 2 + tz).applyQuaternion(quat);
        const desc = RAPIER.ColliderDesc.cuboid(colW / 2, hh / 2, tz)
          .setTranslation(center.x - ap.x + _v.x, center.y + _v.y, center.z - ap.z + _v.z)
          .setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w })
          .setCollisionGroups(groups(G.WORLD, G.ALL))
          .setFriction(0.9);
        const c = W.createCollider(desc, this.body);
        ctx.physics.tag(c, { kind: 'building', material: 'concrete' });
        cols.push([c.handle]);
        const vol = colW * hh * T * (1 + r) * 0.5;
        segDefs.push({ center, half, quat, mass: vol * 2400, hp: DAMS.blockHp * DAMS.strength, material: 'concrete', write, colliders: [c.handle] });
        // the rest pose now (D03 writes only when something changes)
        _m.compose(center, quat, _w.set(1, 1, 1));
        this.write(i, _m);
      }
    }
    // instance colours: ±4 % per column (poured in lifts)
    for (let k = 0; k < n; k++) {
      const v = 0.96 + 0.08 * (((k * 7919) % 13) / 12);
      _c.setRGB(v, v, v * 0.99);
      this.lowerMesh.setColorAt(k, _c);
      this.upperMesh.setColorAt(k, _c);
    }
    for (const m of [this.lowerMesh, this.upperMesh]) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
    const links = [];
    for (let k = 0; k < n; k++) {
      links.push({ a: -1, b: k, strength: 1 });
      links.push({ a: k, b: n + k, strength: 1 });
    }
    const coll = ctx.collapse;
    if (!coll) return;
    try {
      this.h = coll.register({
        name: s.name,
        kind: 'misc',
        segments: segDefs,
        links,
        damageKind: 'structure',
        color: 0xd8d2c4,
        onFall: (segs) => this.onEvent(this, 'fall', segs),
        onRestore: () => this.onEvent(this, 'restore'),
      });
    } catch (err) {
      console.warn('[dams] D03 registration failed', err);
      this.h = null;
    }
  }

  /** D03 frame (LOCAL world) → instance matrix (mesh-relative, scaled). */
  private write(i: number, m: THREE.Matrix4 | null): void {
    if (this.disposed) return;
    const n = this.n;
    const mesh = i < n ? this.lowerMesh : this.upperMesh;
    const k = i < n ? i : i - n;
    if (!m) {
      _t.makeScale(0, 0, 0);
      mesh.setMatrixAt(k, _t);
    } else {
      _t.makeTranslation(-mesh.position.x, -mesh.position.y, -mesh.position.z);
      _s.makeScale(this.sw[i], this.sh[i], this.st[i]);
      _t.multiply(m).multiply(_s);
      mesh.setMatrixAt(k, _t);
    }
    mesh.instanceMatrix.needsUpdate = true;
  }

  /** Columns with a segment gone; returns the open count. */
  poll(): number {
    const h = this.h;
    if (!h) return 0;
    let c = 0;
    for (let k = 0; k < this.n; k++) {
      const o = !h.alive(k) || !h.alive(this.n + k) ? 1 : 0;
      this.open[k] = o;
      c += o;
    }
    this.openCount = c;
    return c;
  }

  /** Two neighbouring open columns. */
  adjacentOpen(): boolean {
    for (let k = 0; k + 1 < this.n; k++) if (this.open[k] && this.open[k + 1]) return true;
    return false;
  }

  /** Break a segment with the push downstream (the water's side): falls away from the lake. */
  breakSeg(i: number, strength = 1): void {
    const h = this.h;
    if (!h || !h.alive(i)) return;
    const s = this.site;
    const k = i % this.n;
    _v.set(this.toeX[k] - this.ctx.origin.offset.x, this.midY[k], this.toeZ[k] - this.ctx.origin.offset.z);
    const hit = {
      input: { position: _v.clone(), radius: 20, impulse: 5e6 * strength, kind: 'impact', dir: new THREE.Vector3(s.dx, 0, s.dz), source: 'dams.pressure' },
      seq: 0, amount: DAMS.blockHp, falloff: 1, point: _v.clone(), dir: new THREE.Vector3(s.dx, 0, s.dz), part: i,
    } as unknown as DamageHit;
    h.breakSegment(i, hit);
  }

  /** Lower the lake by `drop` m; the reservoir plane empties in step (fraction of the lake's target → its depth). */
  setDrop(drop: number): void {
    this.drop = drop;
    const f = this.dropTarget > 0 ? Math.min(1, drop / this.dropTarget) : 0;
    this.waterMesh.position.y = this.site.lake.level - 0.15 - f * (this.site.resDepth + 2);
    this.waterMesh.visible = f < 0.999;
  }

  /** The column's toe (LOCAL) at height y. */
  toeLocal(k: number, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(this.toeX[k] - o.x, this.midY[k], this.toeZ[k] - o.z);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.h?.unregister();
    } catch {
      /* D03 gone */
    }
    this.h = null;
    const W = this.ctx.physics.world;
    if (this.body) {
      try {
        W.removeRigidBody(this.body);
      } catch {
        /* removed */
      }
    }
    this.body = null;
    for (const m of [this.lowerMesh, this.upperMesh]) {
      m.removeFromParent();
      m.dispose();
    }
    this.wounds.dispose();
    this.waterMesh.removeFromParent();
    this.waterMesh.geometry.dispose();
  }
}
