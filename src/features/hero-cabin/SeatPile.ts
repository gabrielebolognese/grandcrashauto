import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { reportError } from '../../core/debugOverlay';
import { clamp } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { PlaneCabin, PlaneVisual } from '../../plane/types';
import { HC } from './config';

const OWNER = 'heroCabin';
const G = 9.81;
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _m = new THREE.Matrix4();
const _ax = new THREE.Vector3();
const _c = new THREE.Color();

/** The seats of one cabin part (one interior mesh), and which interior triangles draw each of them. */
interface PartSeats {
  part: string;
  mesh: THREE.Mesh;
  /** The shared template geometry (every plane of the type draws it). */
  orig: THREE.BufferGeometry;
  /** This plane's copy: the same vertex buffers (no re-upload), its own index (torn seats = degenerate triangles). */
  mine: THREE.BufferGeometry | null;
  com: THREE.Vector3;
  /** Cabin seat indices in this part, sorted by z; their z (sorted) for the row search. */
  seats: number[];
  seatZ: Float32Array;
  /** Triangle → local seat (−1 = not a seat), filled by the sliced classification. */
  seatOf: Int32Array;
  next: number;
  ready: boolean;
  /** CSR: the triangles of local seat i are tris[start[i] .. start[i + 1]). */
  start: Int32Array;
  tris: Int32Array;
  /** The colour of each local seat (sampled from its triangles: coral, or the accent). */
  color: Float32Array;
  dirty: boolean;
}

interface Item {
  on: boolean;
  rest: boolean;
  /** Root space: the seat's floor point, velocity, orientation, spin (rad/s). */
  readonly p: THREE.Vector3;
  readonly v: THREE.Vector3;
  readonly q: THREE.Quaternion;
  readonly spin: THREE.Vector3;
  readonly col: THREE.Color;
  t: number;
}

/**
 * H06 · SEAT-ROW BOWLING (owner T8). The cabin's seats are part of T7's merged interior mesh (one geometry per part,
 * shared by every plane of the type), so a torn seat is hidden by giving THIS plane's interior mesh its own index
 * buffer over the same vertex buffers (no vertex re-upload, only ~0.1 MB of indices) with that seat's triangles made
 * degenerate. Which triangles draw which seat is found once per plane in a sliced background job (ctx.tasks) when the
 * hero boards: every vertex inside the seat's box, off the walls, not flat on the floor. The torn seats tumble as ONE
 * InstancedMesh (≤ 48, one draw call) in the front cabin part's frame: shoved along by the dashing hero, they slide,
 * pile up against the front bulkhead in a jumble. Everything goes back (geometry, pile) when the plane flies again for
 * someone else (planeSpawned on the same visual) or its visual leaves the scene.
 */
export class SeatPile {
  private visual: PlaneVisual | null = null;
  private cab: PlaneCabin | null = null;
  private parts: PartSeats[] = [];
  /** Cabin seat index → its part (index into parts) and local index. */
  private seatPart: Int16Array = new Int16Array(0);
  private seatLocal: Int16Array = new Int16Array(0);
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshLambertMaterial;
  private mesh: THREE.InstancedMesh | null = null;
  private frontObj: THREE.Object3D | null = null;
  private readonly frontCom = new THREE.Vector3();
  private readonly items: Item[] = [];
  private live = 0;
  private aliveT = 0;
  /** Seats torn on this plane (count + which). */
  torn = 0;
  private readonly tornList: number[] = [];

  constructor(private readonly ctx: GameContext) {
    // the seat block of interior.ts: pan, tilted back + headrest, leg (vertex colour = shade, instance colour = fabric)
    const parts: THREE.BufferGeometry[] = [];
    const box = (w: number, h: number, d: number, m: THREE.Matrix4, shade: number) => {
      const g = new THREE.BoxGeometry(w, h, d).toNonIndexed();
      g.applyMatrix4(m);
      const n = g.getAttribute('position').count;
      const c = new Float32Array(n * 3).fill(shade);
      g.setAttribute('color', new THREE.BufferAttribute(c, 3));
      g.deleteAttribute('uv');
      parts.push(g);
    };
    const back = new THREE.Matrix4().makeTranslation(0, 0.42, -0.17).multiply(new THREE.Matrix4().makeRotationX(0.18));
    box(0.44, 0.12, 0.44, new THREE.Matrix4().makeTranslation(0, 0.42, 0.05), 1);
    box(0.42, 0.68, 0.09, back.clone().multiply(new THREE.Matrix4().makeTranslation(0, 0.36, 0)), 0.95);
    box(0.28, 0.12, 0.02, back.clone().multiply(new THREE.Matrix4().makeTranslation(0, 0.62, -0.05)), 1.25);
    box(0.1, 0.38, 0.24, new THREE.Matrix4().makeTranslation(0, 0.19, 0), 0.22);
    this.geo = mergeGeometries(parts) ?? new THREE.BoxGeometry(0.44, 1.1, 0.44);
    for (const g of parts) g.dispose();
    this.mat = new THREE.MeshLambertMaterial({ vertexColors: true });
    this.mat.name = 'heroCabin.seatPile';
    for (let i = 0; i < HC.pileMax; i++) {
      this.items.push({ on: false, rest: false, p: new THREE.Vector3(), v: new THREE.Vector3(), q: new THREE.Quaternion(), spin: new THREE.Vector3(), col: new THREE.Color(), t: 0 });
    }
  }

  init(): void {
    warmMaterials(this.ctx, [{ material: this.mat, instanced: 'color', geometry: this.geo }]);
  }

  /** The plane the hero walks now: classify its seats in the background (once per plane visual). */
  begin(visual: PlaneVisual, cab: PlaneCabin): void {
    if (visual === this.visual) return;
    this.restore();
    this.visual = visual;
    this.cab = cab;
    this.torn = 0;
    const n = cab.seats.length;
    this.seatPart = new Int16Array(n).fill(-1);
    this.seatLocal = new Int16Array(n).fill(-1);
    for (let si = 0; si < cab.sections.length; si++) {
      const sec = cab.sections[si];
      const info = visual.partByName[sec.part];
      if (!info) continue;
      let mesh: THREE.Mesh | null = null;
      for (const c of info.object.children) if (c.name === `${sec.part}-interior` && (c as THREE.Mesh).isMesh) mesh = c as THREE.Mesh;
      if (!mesh || !mesh.geometry.index) continue;
      const seats: number[] = [];
      for (let k = 0; k < n; k++) if (cab.seats[k].z >= sec.z0 - 0.01 && cab.seats[k].z <= sec.z1 + 0.01 && this.seatPart[k] < 0) seats.push(k);
      if (!seats.length) continue;
      seats.sort((a, b) => cab.seats[a].z - cab.seats[b].z);
      const pi = this.parts.length;
      seats.forEach((k, i) => {
        this.seatPart[k] = pi;
        this.seatLocal[k] = i;
      });
      const tris = mesh.geometry.index.count / 3;
      const ps: PartSeats = {
        part: sec.part, mesh, orig: mesh.geometry, mine: null, com: info.com.clone(), seats,
        seatZ: Float32Array.from(seats.map((k) => cab.seats[k].z)), seatOf: new Int32Array(tris).fill(-1), next: 0, ready: false,
        start: new Int32Array(0), tris: new Int32Array(0), color: new Float32Array(seats.length * 3), dirty: false,
      };
      this.parts.push(ps);
      this.ctx.tasks.enqueue(OWNER, () => this.classify(ps), -1);
    }
    // the pile hangs on the front cabin part (the bulkhead it piles against)
    const front = cab.sections[0] ? visual.partByName[cab.sections[0].part] : null;
    this.frontObj = front?.object ?? null;
    this.frontCom.copy(front?.com ?? _p.set(0, 0, 0));
  }

  /** Sliced: 2500 triangles per call. Returns true when this part is done. */
  private classify(ps: PartSeats): boolean {
    const cab = this.cab;
    if (!cab || this.parts.indexOf(ps) < 0) return true;
    const geo = ps.orig;
    const pos = geo.getAttribute('position') as THREE.BufferAttribute;
    const idx = geo.index!.array;
    const P = pos.array as Float32Array;
    const tris = ps.seatOf.length;
    const fy = cab.floorY;
    const cx = ps.com.x, cy = ps.com.y, cz = ps.com.z;
    const hw = cab.halfWidthAt;
    const end = Math.min(tris, ps.next + 2500);
    const S = cab.seats;
    for (let t = ps.next; t < end; t++) {
      const i0 = idx[t * 3] * 3, i1 = idx[t * 3 + 1] * 3, i2 = idx[t * 3 + 2] * 3;
      const y0 = P[i0 + 1] + cy, y1 = P[i1 + 1] + cy, y2 = P[i2 + 1] + cy;
      // flat on the floor (floor, aisle stripe, leg soles) / outside the seat band
      if (y0 < fy + 0.008 && y1 < fy + 0.008 && y2 < fy + 0.008) continue;
      if (Math.min(y0, y1, y2) < fy - 0.002 || Math.max(y0, y1, y2) > fy + 1.26) continue;
      const x0 = P[i0] + cx, x1 = P[i1] + cx, x2 = P[i2] + cx;
      const z0 = P[i0 + 2] + cz, z1 = P[i1 + 2] + cz, z2 = P[i2 + 2] + cz;
      const zc = (z0 + z1 + z2) / 3;
      // the seats whose row is within 0.45 m (binary search on the sorted z)
      const Z = ps.seatZ;
      let lo = 0, hi = Z.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (Z[mid] < zc - 0.45) lo = mid + 1;
        else hi = mid;
      }
      for (let j = lo; j < Z.length && Z[j] <= zc + 0.45; j++) {
        const s = S[ps.seats[j]];
        const ax = s.x - 0.236, bx = s.x + 0.236, az = s.z - 0.385, bz = s.z + 0.355;
        if (x0 < ax || x0 > bx || x1 < ax || x1 > bx || x2 < ax || x2 > bx) continue;
        if (z0 < az || z0 > bz || z1 < az || z1 > bz || z2 < az || z2 > bz) continue;
        // off the walls (the inner shell sits at the walkable half-width): an outer seat's box reaches the wall
        if (hw && (Math.abs(x0) > hw(z0, y0) - 0.03 || Math.abs(x1) > hw(z1, y1) - 0.03 || Math.abs(x2) > hw(z2, y2) - 0.03)) break;
        ps.seatOf[t] = j;
        break;
      }
    }
    ps.next = end;
    if (end < tris) return false;
    // CSR + a colour per seat (its upper triangles: the fabric)
    const n = ps.seats.length;
    const start = new Int32Array(n + 1);
    for (let t = 0; t < tris; t++) if (ps.seatOf[t] >= 0) start[ps.seatOf[t] + 1]++;
    for (let i = 0; i < n; i++) start[i + 1] += start[i];
    const fill = start.slice(0, n);
    const list = new Int32Array(start[n]);
    const col = geo.getAttribute('color') as THREE.BufferAttribute | undefined;
    const seen = new Uint8Array(n);
    for (let t = 0; t < tris; t++) {
      const j = ps.seatOf[t];
      if (j < 0) continue;
      list[fill[j]++] = t;
      if (col && !seen[j]) {
        const v = idx[t * 3];
        const y = P[v * 3 + 1] + cy;
        if (y > fy + 0.36) {
          seen[j] = 1;
          ps.color[j * 3] = col.getX(v);
          ps.color[j * 3 + 1] = col.getY(v);
          ps.color[j * 3 + 2] = col.getZ(v);
        }
      }
    }
    for (let j = 0; j < n; j++) {
      if (seen[j]) continue;
      ps.color[j * 3] = 0.79;
      ps.color[j * 3 + 1] = 0.31;
      ps.color[j * 3 + 2] = 0.25;
    }
    ps.start = start;
    ps.tris = list;
    ps.ready = true;
    return true;
  }

  /**
   * Tear cabin seat k out of its row: hidden in the interior, a pile seat starts at its place with velocity `vel`
   * (root space). False when it cannot (no plane / budget).
   */
  tear(k: number, vel: THREE.Vector3): boolean {
    const cab = this.cab;
    if (!cab || k < 0 || k >= this.seatPart.length) return false;
    const pi = this.seatPart[k];
    const ps = pi >= 0 ? this.parts[pi] : null;
    if (ps && !ps.ready) this.ctx.tasks.flush(OWNER);
    if (ps?.ready) {
      try {
        if (!ps.mine) {
          // this plane's own index over the shared vertex buffers
          const g = new THREE.BufferGeometry();
          for (const name of Object.keys(ps.orig.attributes)) g.setAttribute(name, ps.orig.getAttribute(name));
          const src = ps.orig.index!.array;
          g.setIndex(new THREE.BufferAttribute(src.slice(), 1));
          g.boundingBox = ps.orig.boundingBox?.clone() ?? null;
          g.boundingSphere = ps.orig.boundingSphere?.clone() ?? null;
          ps.mine = g;
          ps.mesh.geometry = g;
        }
        const j = this.seatLocal[k];
        const a = ps.mine.index!.array as Uint16Array | Uint32Array;
        for (let i = ps.start[j]; i < ps.start[j + 1]; i++) {
          const t = ps.tris[i] * 3;
          a[t + 1] = a[t];
          a[t + 2] = a[t];
        }
        ps.dirty = true;
      } catch (err) {
        reportError('[heroCabin] hide a seat failed', err);
      }
    }
    this.torn++;
    this.tornList.push(k);
    // a pile seat (the oldest one at rest is reused when the pool is full)
    let it: Item | null = null;
    for (const x of this.items) if (!x.on) {
      it = x;
      break;
    }
    if (!it) {
      for (const x of this.items) if (x.rest && (!it || x.t > it.t)) it = x;
    }
    if (!it) return true;
    const s = cab.seats[k];
    if (!it.on) this.live++;
    it.on = true;
    it.rest = false;
    it.t = 0;
    it.p.set(s.x, cab.floorY + 0.02, s.z);
    it.v.copy(vel);
    it.v.x += (Math.random() - 0.5) * 2.5;
    it.v.y += 1.5 + Math.random() * 2.5;
    it.q.identity();
    it.spin.set((Math.random() - 0.3) * 9, (Math.random() - 0.5) * 6, (Math.random() - 0.5) * 7);
    if (ps?.ready) {
      const j = this.seatLocal[k] * 3;
      it.col.setRGB(ps.color[j], ps.color[j + 1], ps.color[j + 2]);
    } else it.col.setRGB(0.79, 0.31, 0.25);
    this.ensureMesh();
    return true;
  }

  /** Every seat torn on this plane so far. */
  forEachTorn(fn: (k: number) => void): void {
    for (let i = 0; i < this.tornList.length; i++) fn(this.tornList[i]);
  }

  private ensureMesh(): void {
    if (this.mesh) {
      if (this.frontObj && this.mesh.parent !== this.frontObj) this.frontObj.add(this.mesh);
      return;
    }
    const m = new THREE.InstancedMesh(this.geo, this.mat, this.items.length);
    m.name = 'heroCabin.seatPile';
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.setColorAt(0, _c.setRGB(1, 1, 1));
    m.count = 0;
    m.frustumCulled = false;
    m.castShadow = false;
    m.receiveShadow = true;
    m.userData.owner = 'heroCabin';
    this.mesh = m;
    this.frontObj?.add(m);
  }

  /**
   * Per frame while the hero is in this plane's cabin: the pile slides (cabin gravity, friction, walls), seats near
   * a dashing hero are shoved ahead of him (plough), and come to rest against the front wall (frontZ) in a jumble.
   */
  update(dt: number, frontZ: number, frontOpen: boolean, hero: THREE.Vector3 | null, heroVel: THREE.Vector3 | null): void {
    // dirty indices upload once per frame
    for (const ps of this.parts) {
      if (!ps.dirty || !ps.mine?.index) continue;
      ps.dirty = false;
      ps.mine.index.needsUpdate = true;
    }
    const cab = this.cab;
    const mesh = this.mesh;
    if (!cab || !mesh || this.live === 0 || dt <= 0) return;
    const fy = cab.floorY;
    let n = 0;
    let stacked = 0;
    for (const it of this.items) if (it.on && it.rest) stacked++;
    for (const it of this.items) {
      if (!it.on) continue;
      it.t += dt;
      if (!it.rest) {
        // the plough: a dashing hero shoves what is just ahead of him
        if (hero && heroVel && heroVel.z > 4) {
          const dz = it.p.z - hero.z;
          if (dz > -0.3 && dz < 2.6 && Math.abs(it.p.x - hero.x) < 1.9 && it.v.z < heroVel.z * 1.05) it.v.z = heroVel.z * 1.05;
        }
        it.v.y -= G * dt;
        it.p.addScaledVector(it.v, dt);
        // the nose is gone: beyond the old front wall there is no floor any more (out into the sky, then gone)
        const out = frontOpen && it.p.z > frontZ - 0.2;
        if (out && it.p.y < fy - 40) {
          it.on = false;
          this.live--;
          continue;
        }
        if (it.p.y < fy && !out) {
          it.p.y = fy;
          if (it.v.y < 0) it.v.y *= -0.25;
          const f = Math.max(0, 1 - 3.2 * dt);
          it.v.x *= f;
          it.v.z *= f;
        }
        const hwx = clamp((cab.halfWidthAt ? cab.halfWidthAt(it.p.z, fy + 0.5) : 2) - 0.28, 0.2, 10);
        if (Math.abs(it.p.x) > hwx) {
          it.p.x = Math.sign(it.p.x) * hwx;
          it.v.x *= -0.3;
        }
        if (it.p.z < cab.rearZ + 0.4) {
          it.p.z = cab.rearZ + 0.4;
          it.v.z = Math.abs(it.v.z) * 0.2;
        }
        // tumbling while it flies / slides
        const w = it.spin.length();
        if (w > 0.01) {
          _ax.copy(it.spin).multiplyScalar(1 / w);
          _q.setFromAxisAngle(_ax, w * dt);
          it.q.premultiply(_q);
          if (it.p.y <= fy + 0.01) it.spin.multiplyScalar(Math.max(0, 1 - 2.5 * dt));
        }
        // against the front wall: it stays there, stacked on what is there already
        const wall = frontZ - 0.35 - Math.min(2.2, Math.floor(stacked / 4) * 0.45);
        if (!frontOpen && it.p.z >= wall) {
          it.p.z = wall;
          it.rest = true;
          const layer = stacked % 4;
          it.p.y = fy + (layer >= 2 ? 0.45 * (layer - 1) : 0);
          it.v.set(0, 0, 0);
          _q.setFromAxisAngle(_ax.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize(), 0.4 + Math.random() * 1.2);
          it.q.premultiply(_q);
          stacked++;
        } else if (it.t > 1 && it.p.y <= fy + 0.01 && it.v.lengthSq() < 0.2) it.rest = true;
      }
      // root → the front part's frame
      _p.copy(it.p).sub(this.frontCom);
      _m.compose(_p, it.q, _s);
      mesh.setMatrixAt(n, _m);
      mesh.setColorAt(n, it.col);
      n++;
    }
    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  /** The nose snapped off: the pile against the front wall spills forward out of the open end. */
  spill(push: number): void {
    for (const it of this.items) {
      if (!it.on) continue;
      it.rest = false;
      it.t = 0;
      it.v.z += push * (0.6 + Math.random() * 0.6);
      it.v.y += 1 + Math.random() * 2;
      it.spin.set((Math.random() - 0.5) * 8, (Math.random() - 0.5) * 6, (Math.random() - 0.5) * 8);
    }
  }

  /** The plane visual flies on without us: put everything back (shared geometry, pile). */
  restore(): void {
    this.ctx.tasks.cancel(OWNER);
    for (const ps of this.parts) {
      if (!ps.mine) continue;
      try {
        if (ps.mesh.geometry === ps.mine) ps.mesh.geometry = ps.orig;
        // the vertex buffers are the template's: detach them so dispose frees only our index
        for (const name of Object.keys(ps.mine.attributes)) ps.mine.deleteAttribute(name);
        ps.mine.dispose();
      } catch (err) {
        reportError('[heroCabin] restore the seats failed', err);
      }
      ps.mine = null;
    }
    this.parts = [];
    this.visual = null;
    this.cab = null;
    this.frontObj = null;
    for (const it of this.items) it.on = false;
    this.live = 0;
    this.torn = 0;
    this.tornList.length = 0;
    if (this.mesh) {
      this.mesh.count = 0;
      this.mesh.removeFromParent();
    }
  }

  /** 1 Hz: the visual left the scene (a dropped wreck) → restore. */
  tick(dt: number): void {
    if (!this.visual) return;
    this.aliveT -= dt;
    if (this.aliveT > 0) return;
    this.aliveT = 1;
    let o: THREE.Object3D | null = this.visual.root;
    while (o && o.parent) o = o.parent;
    if (o !== this.ctx.engine.scene) this.restore();
  }

  /** planeSpawned: the plane system flies this visual again (repaired): the seats come back. */
  onPlaneSpawned(): void {
    if (this.visual && this.ctx.planes.visual === this.visual) this.restore();
  }

  get planeVisual(): PlaneVisual | null {
    return this.visual;
  }

  dispose(): void {
    this.restore();
    this.mesh?.dispose();
    this.mesh = null;
    this.geo.dispose();
    this.mat.dispose();
  }
}
