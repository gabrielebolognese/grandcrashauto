import * as THREE from 'three';
import { InstancedPool } from '../../core/InstancedPool';
import { libMaterial } from '../../core/materials';
import { addUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { RB } from './config';
import { pontoonGeo, sleeperGeo, trestleGeo } from './geo';
import { F_BROKEN, F_PONTOON, F_TRESTLE, type Path } from './Path';

/**
 * T6-N04 · Drawing the laid line from the ABSOLUTE path:
 *  - ballast + two rails (or a timber / steel deck over trestles) as ribbons in CHUNKS of 128 segments (256 m): one
 *    preallocated BufferGeometry per chunk (9 quads per segment, written once when the node is laid, partial uploads),
 *    a top-level mesh anchored at its first node (core's origin shift moves it), culled by frustum + draw distance.
 *    Chunks are recycled (free list) when the ring drops them or the line is lifted.
 *  - sleepers: ONE InstancedPool (2 LOD bands, max distance), one instance (= 2 sleepers) per node;
 *  - trestle bents (one pool, instance colour timber / steel, y-scaled to the ground) and pontoons (one pool).
 * Gaps (blasts): the segments' quads collapse, their sleepers / bents go.
 */

const CH = 128;
const QUADS = 9;
const VPS = QUADS * 4; // vertices per segment
const IPS = QUADS * 6; // indices per segment

/** Cross-section profiles (left → right, u = metres to the LEFT, v = metres above the rail top). */
const BALLAST = [2.3, -0.78, 1.6, -0.2, -1.6, -0.2, -2.3, -0.78];
const DECK = [1.95, -1.05, 1.95, -0.2, -1.95, -0.2, -1.95, -1.05];
const RAIL_L = [0.81, -0.2, 0.81, 0, 0.69, 0, 0.69, -0.2];
const RAIL_R = [-0.69, -0.2, -0.69, 0, -0.81, 0, -0.81, -0.2];

const C_BALLAST = new THREE.Color(0x8d8478);
const C_BALLAST2 = new THREE.Color(0x7a7268);
const C_TIMBER = new THREE.Color(0x5e4433);
const C_STEEL = new THREE.Color(0x5f666e);
const C_RAILSIDE = new THREE.Color(0x5c544e);
const C_RAILTOP = new THREE.Color(0xd6dade);
const C_TRESTLE_WOOD = new THREE.Color(0x7a5a40);
const C_TRESTLE_STEEL = new THREE.Color(0x8a9098);

interface Chunk {
  c: number;
  mesh: THREE.Mesh;
  geo: THREE.BufferGeometry;
  pos: THREE.BufferAttribute;
  nrm: THREE.BufferAttribute;
  col: THREE.BufferAttribute;
  /** ABSOLUTE anchor (x, z) the vertices are relative to. */
  ax: number;
  az: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  /** Highest segment written + 1. */
  top: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _c = new THREE.Color();

let sharedIndex: THREE.BufferAttribute | null = null;
function chunkIndex(): THREE.BufferAttribute {
  if (sharedIndex) return sharedIndex;
  const a = new Uint32Array(CH * IPS);
  for (let s = 0; s < CH; s++) {
    for (let q = 0; q < QUADS; q++) {
      const v = s * VPS + q * 4, o = s * IPS + q * 6;
      a[o] = v;
      a[o + 1] = v + 1;
      a[o + 2] = v + 2;
      a[o + 3] = v;
      a[o + 4] = v + 2;
      a[o + 5] = v + 3;
    }
  }
  sharedIndex = new THREE.BufferAttribute(a, 1);
  return sharedIndex;
}

export class TrackMesh {
  readonly group = new THREE.Group();
  private chunks = new Map<number, Chunk>();
  private free: Chunk[] = [];
  private mat: THREE.Material;
  readonly sleepers: InstancedPool;
  readonly trestles: InstancedPool;
  readonly pontoons: InstancedPool;
  /** Pool slot per path ring slot (−1 = none). */
  private sSlot: Int32Array;
  private tSlot: Int32Array;
  private pSlot: Int32Array;
  /** Oldest node that may still hold a sleeper (pool full → evict from here). */
  private sOld = 0;
  private sleeperCap: number;

  constructor(private ctx: GameContext, private path: Path) {
    this.group.name = 'railbreaker.track';
    this.group.userData.owner = 'railbreaker';
    this.mat = libMaterial('vc.flat');
    const phone = ctx.quality.isMobile || ctx.quality.level === 'low';
    this.sleeperCap = phone ? 4000 : 12000;
    const shadows = !!ctx.quality.current.shadows;
    const sd = RB.sleeperDist[phone ? 1 : 0] ?? 400;
    this.sleepers = new InstancedPool({
      owner: 'railbreaker', geometry: sleeperGeo(false), material: libMaterial('vc.flat'), capacity: this.sleeperCap,
      lods: [{ geometry: sleeperGeo(true), distance: sd * 0.35 }], maxDistance: sd, castShadow: false, receiveShadow: true,
      name: 'railbreaker.sleepers', ctx,
    });
    this.trestles = new InstancedPool({
      owner: 'railbreaker', geometry: trestleGeo(), material: libMaterial('vc.flat'), capacity: phone ? 600 : 2000, colors: true,
      maxDistance: (RB.drawDist[phone ? 1 : 0] ?? 3000) * 1.2, castShadow: shadows, name: 'railbreaker.trestles', ctx,
    });
    this.pontoons = new InstancedPool({
      owner: 'railbreaker', geometry: pontoonGeo(), material: libMaterial('vc.flat'), capacity: phone ? 400 : 1200,
      maxDistance: RB.drawDist[phone ? 1 : 0] ?? 3000, castShadow: false, name: 'railbreaker.pontoons', ctx,
    });
    ctx.engine.scene.add(this.sleepers.object, this.trestles.object, this.pontoons.object);
    this.sSlot = new Int32Array(path.cap).fill(-1);
    this.tSlot = new Int32Array(path.cap).fill(-1);
    this.pSlot = new Int32Array(path.cap).fill(-1);
  }

  /** Materials to compile ahead (Become / spawn). */
  warmItems(): { material: THREE.Material; instanced?: true | 'color'; shadow?: boolean; geometry?: THREE.BufferGeometry }[] {
    return [
      { material: this.mat },
      { material: this.mat, instanced: true },
      { material: this.mat, instanced: 'color', shadow: true },
    ];
  }

  private chunk(c: number, ax: number, az: number): Chunk {
    let k = this.chunks.get(c);
    if (k) return k;
    k = this.free.pop();
    if (!k) {
      const geo = new THREE.BufferGeometry();
      const pos = new THREE.BufferAttribute(new Float32Array(CH * VPS * 3), 3);
      const nrm = new THREE.BufferAttribute(new Float32Array(CH * VPS * 3), 3);
      const col = new THREE.BufferAttribute(new Float32Array(CH * VPS * 3), 3);
      pos.setUsage(THREE.DynamicDrawUsage);
      nrm.setUsage(THREE.DynamicDrawUsage);
      col.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('position', pos);
      geo.setAttribute('normal', nrm);
      geo.setAttribute('color', col);
      geo.setIndex(chunkIndex());
      geo.boundingSphere = new THREE.Sphere();
      const mesh = new THREE.Mesh(geo, this.mat);
      mesh.name = 'railbreaker.rails';
      mesh.userData.owner = 'railbreaker';
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = true;
      k = { c, mesh, geo, pos, nrm, col, ax: 0, az: 0, minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0, top: 0 };
    } else {
      (k.pos.array as Float32Array).fill(0);
      k.pos.needsUpdate = true;
    }
    k.c = c;
    k.ax = ax;
    k.az = az;
    k.top = 0;
    k.minX = k.minY = k.minZ = Infinity;
    k.maxX = k.maxY = k.maxZ = -Infinity;
    const off = this.ctx.origin.offset;
    k.mesh.position.set(ax - off.x, 0, az - off.z);
    k.geo.setDrawRange(0, 0);
    this.ctx.engine.scene.add(k.mesh);
    this.chunks.set(c, k);
    return k;
  }

  private release(k: Chunk): void {
    k.mesh.removeFromParent();
    this.chunks.delete(k.c);
    this.free.push(k);
  }

  /** Segment i → i + 1 (both nodes exist): ribbons + the node i extras (sleeper, bent, pontoon). */
  writeSegment(i: number): void {
    const P = this.path;
    if (!P.has(i) || !P.has(i + 1)) return;
    const c = Math.floor(i / CH);
    const a = i % P.cap, b = (i + 1) % P.cap;
    const k = this.chunk(c, P.x[a], P.z[a]);
    const seg = i - c * CH;
    const broken = ((P.flags[a] | P.flags[b]) & F_BROKEN) !== 0;
    const deckA = (P.flags[a] & (F_TRESTLE | F_PONTOON)) !== 0;
    const pa = k.pos.array as Float32Array, na = k.nrm.array as Float32Array, ca = k.col.array as Float32Array;
    let v = seg * VPS * 3;
    const h = P.h[a];
    const lx = Math.cos(h), lz = -Math.sin(h);
    const hb = P.h[b];
    const lbx = Math.cos(hb), lbz = -Math.sin(hb);
    const ax = P.x[a] - k.ax, ay = P.y[a], az = P.z[a] - k.az;
    const bx = P.x[b] - k.ax, by = P.y[b], bz = P.z[b] - k.az;
    const shade = 0.92 + 0.08 * Math.sin(i * 1.7);
    for (let part = 0; part < 3; part++) {
      const prof = part === 0 ? (deckA ? DECK : BALLAST) : part === 1 ? RAIL_L : RAIL_R;
      for (let q = 0; q < 3; q++) {
        const u0 = prof[q * 2], v0 = prof[q * 2 + 1], u1 = prof[q * 2 + 2], v1 = prof[q * 2 + 3];
        const du = u1 - u0, dv = v1 - v0;
        const dl = Math.sqrt(du * du + dv * dv) || 1;
        // n = left·dv − up·du (see header math)
        const nx = (lx * dv) / dl, ny = -du / dl, nz = (lz * dv) / dl;
        let col: THREE.Color;
        if (part === 0) col = deckA ? ((P.flags[a] & F_PONTOON) !== 0 || (P.g[a] < P.y[a] - 40) ? C_STEEL : C_TIMBER) : q === 1 ? C_BALLAST : C_BALLAST2;
        else col = q === 1 ? C_RAILTOP : C_RAILSIDE;
        _c.copy(col).multiplyScalar(part === 0 ? shade : 1);
        // a0, a1, b1, b0
        for (let w = 0; w < 4; w++) {
          const atB = w === 1 || w === 2 ? w === 2 : w === 3;
          const uu = w === 0 || w === 3 ? u0 : u1;
          const vv = w === 0 || w === 3 ? v0 : v1;
          let x: number, y: number, z: number;
          if (broken) {
            x = ax;
            y = ay;
            z = az;
          } else if (atB) {
            x = bx + lbx * uu;
            y = by + vv;
            z = bz + lbz * uu;
          } else {
            x = ax + lx * uu;
            y = ay + vv;
            z = az + lz * uu;
          }
          pa[v] = x;
          pa[v + 1] = y;
          pa[v + 2] = z;
          na[v] = nx;
          na[v + 1] = ny;
          na[v + 2] = nz;
          ca[v] = _c.r;
          ca[v + 1] = _c.g;
          ca[v + 2] = _c.b;
          v += 3;
          if (!broken) {
            if (x < k.minX) k.minX = x;
            if (x > k.maxX) k.maxX = x;
            if (y < k.minY) k.minY = y;
            if (y > k.maxY) k.maxY = y;
            if (z < k.minZ) k.minZ = z;
            if (z > k.maxZ) k.maxZ = z;
          }
        }
      }
    }
    const start = seg * VPS * 3;
    addUpdateRange(k.pos, start, VPS * 3);
    addUpdateRange(k.nrm, start, VPS * 3);
    addUpdateRange(k.col, start, VPS * 3);
    if (seg + 1 > k.top) {
      k.top = seg + 1;
      k.geo.setDrawRange(0, k.top * IPS);
    }
    if (k.minX <= k.maxX) {
      const bs = k.geo.boundingSphere!;
      bs.center.set((k.minX + k.maxX) / 2, (k.minY + k.maxY) / 2, (k.minZ + k.maxZ) / 2);
      const dx = k.maxX - k.minX, dy = k.maxY - k.minY, dz = k.maxZ - k.minZ;
      bs.radius = Math.sqrt(dx * dx + dy * dy + dz * dz) / 2 + 3;
    }
    this.extras(i, broken);
  }

  /** Sleepers / bent / pontoon of node i. */
  private extras(i: number, broken: boolean): void {
    const P = this.path;
    const j = i % P.cap;
    this.dropExtras(i);
    if (broken) return;
    const off = this.ctx.origin.offset;
    const x = P.x[j] - off.x, y = P.y[j], z = P.z[j] - off.z;
    const n2 = (i + 1) % P.cap;
    const gy = P.has(i + 1) ? (P.y[n2] - y) / P.step : 0;
    _e.set(-Math.atan(gy), P.h[j], 0);
    _q.setFromEuler(_e);
    // sleepers, under the rail base, half a node ahead (centred in the segment)
    const fx = Math.sin(P.h[j]), fz = Math.cos(P.h[j]);
    _p.set(x + fx, y - 0.2 + gy, z + fz);
    _m.compose(_p, _q, _s.set(1, 1, 1));
    let s = this.sleepers.add(_m);
    if (s < 0) {
      this.evictSleeper(i);
      s = this.sleepers.add(_m);
    }
    this.sSlot[j] = s;
    const fl = P.flags[j];
    if ((fl & F_TRESTLE) !== 0 && i % Math.max(1, Math.round(RB.trestleEvery / P.step)) === 0) {
      const top = y - 1.05;
      const hgt = Math.max(0.5, top - P.g[j] + 0.6);
      _e.set(0, P.h[j], 0);
      _q.setFromEuler(_e);
      _m.compose(_p.set(x, top, z), _q, _s.set(1, hgt, 1));
      const steel = hgt > 40 || P.g[j] < y - 40;
      this.tSlot[j] = this.trestles.add(_m, steel ? C_TRESTLE_STEEL : C_TRESTLE_WOOD);
    }
    if ((fl & F_PONTOON) !== 0 && i % 3 === 0) {
      _e.set(0, P.h[j], 0);
      _q.setFromEuler(_e);
      _m.compose(_p.set(x, y - 1.7, z), _q, _s.set(1, 1, 1));
      this.pSlot[j] = this.pontoons.add(_m);
    }
  }

  private evictSleeper(upTo: number): void {
    const P = this.path;
    let n = 0;
    if (this.sOld < P.first) this.sOld = P.first;
    while (this.sOld < upTo && n < 64) {
      const j = this.sOld % P.cap;
      if (this.sSlot[j] >= 0) {
        this.sleepers.remove(this.sSlot[j]);
        this.sSlot[j] = -1;
        n++;
      }
      this.sOld++;
    }
  }

  private dropExtras(i: number): void {
    const j = i % this.path.cap;
    if (this.sSlot[j] >= 0) this.sleepers.remove(this.sSlot[j]);
    if (this.tSlot[j] >= 0) this.trestles.remove(this.tSlot[j]);
    if (this.pSlot[j] >= 0) this.pontoons.remove(this.pSlot[j]);
    this.sSlot[j] = this.tSlot[j] = this.pSlot[j] = -1;
  }

  /** The ring dropped node i (it is about to be overwritten): its extras go; a fully dropped chunk is recycled. */
  dropNode(i: number): void {
    this.dropExtras(i);
    const c = Math.floor(i / CH);
    if ((i + 1) % CH === 0) {
      const k = this.chunks.get(c);
      if (k) this.release(k);
    }
  }

  /** Everything gone (lift / reset). */
  clear(): void {
    for (const k of [...this.chunks.values()]) this.release(k);
    this.sleepers.clear();
    this.trestles.clear();
    this.pontoons.clear();
    this.sSlot.fill(-1);
    this.tSlot.fill(-1);
    this.pSlot.fill(-1);
    this.sOld = 0;
  }

  /** Per frame: chunks beyond the draw distance hide (frustum culling does the rest). */
  update(): void {
    const cam = this.ctx.engine.camera.position;
    const phone = this.ctx.quality.isMobile || this.ctx.quality.level === 'low';
    const far = RB.drawDist[phone ? 1 : 0] ?? 3000;
    for (const k of this.chunks.values()) {
      const bs = k.geo.boundingSphere!;
      const dx = k.mesh.position.x + bs.center.x - cam.x, dz = k.mesh.position.z + bs.center.z - cam.z;
      const r = far + bs.radius;
      k.mesh.visible = k.top > 0 && dx * dx + dz * dz < r * r;
    }
  }

  setShadows(on: boolean): void {
    this.trestles.object.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) o.castShadow = on;
    });
  }

  get chunkCount(): number {
    return this.chunks.size;
  }

  dispose(): void {
    this.clear();
    for (const k of this.free) k.geo.dispose();
    this.free.length = 0;
    this.sleepers.object.removeFromParent();
    this.trestles.object.removeFromParent();
    this.pontoons.object.removeFromParent();
    this.sleepers.dispose();
    this.trestles.dispose();
    this.pontoons.dispose();
  }
}
