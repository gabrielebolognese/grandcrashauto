import * as THREE from 'three';
import type { FleetBatch, VehicleDef } from '../types';
import { buildFar, buildL0, buildL1, buildWheelUnit, farClassOf, FAR_REF, type BuiltGeo, type FarClass } from '../gen/build';
import { profileOf, type Profile } from '../gen/recipe';
import { createFleetDepthMaterial, createFleetMaterial } from './FleetMaterial';
import { setUpdateRange } from '../../../core/nogc';
import { len3 } from '../../../core/math';

/**
 * V01 · Instanced rendering of every generated vehicle. Per def: an L0 and an L1 InstancedMesh (re-packed every frame
 * from the def's slot store, grown ×2 on demand); one shared wheel InstancedMesh (L0 wheels, rim tinted per vehicle);
 * six far class silhouettes shared by all defs. Slots hold LOCAL world matrices (the root is `noOriginShift`: the fleet
 * shifts slots on 'originShift'). One material for everything (FleetMaterial), its depth twin for shadows.
 */

export const F_ALIVE = 1, F_FORCE = 2, F_NOWHEELS = 4, F_PART = 8, F_HIDDEN = 16;
const MAX_LAYER = 4096;

export interface WheelSpot {
  x: number; z: number; r: number; w: number; axle: number; right: boolean;
}

export interface LooseWheel {
  m: Float32Array;
  rim: [number, number, number];
  char: number;
  alive: boolean;
}

export interface DefInfo {
  def: VehicleDef;
  p: Profile | null;
  far: FarClass;
  farScale: THREE.Vector3;
  radius: number;
  centerY: number;
  wheels: WheelSpot[];
  /** Per part bit: centre xyz + half xyz (local), from the L0 build (NaN until built). */
  partBox: Float32Array;
  tris0: number;
  tris1: number;
}

export function defInfo(def: VehicleDef): DefInfo {
  const r = def.body;
  const p = def.build ? null : profileOf(def);
  const far = farClassOf(def);
  const ref = FAR_REF[far];
  const H = r.box ? Math.max(r.height, r.ground + 0.34 + r.box.h) : r.height;
  const wheels: WheelSpot[] = [];
  def.axles.forEach((a, i) => {
    for (const right of [false, true]) {
      const s = right ? -1 : 1;
      wheels.push({ x: s * a.halfTrack, z: a.z, r: a.radius, w: a.width, axle: i, right });
      if (a.dual) wheels.push({ x: s * (a.halfTrack - a.width - 0.04), z: a.z, r: a.radius, w: a.width, axle: i, right });
    }
  });
  return {
    def, p, far,
    farScale: new THREE.Vector3(r.width / ref.W, H / ref.H, r.length / ref.L),
    radius: len3(r.length / 2, H / 2, r.width / 2) + 0.2,
    centerY: H / 2,
    wheels,
    partBox: new Float32Array(16 * 6).fill(NaN),
    tris0: 0,
    tris1: 0,
  };
}

// ─────────────────────────────── one instanced layer ───────────────────────────────
class InstLayer {
  mesh: THREE.InstancedMesh;
  cap: number;
  n = 0;
  private st!: THREE.InstancedBufferAttribute;
  private dp!: THREE.InstancedBufferAttribute;
  private ds!: THREE.InstancedBufferAttribute;
  private col!: THREE.InstancedBufferAttribute;

  constructor(
    readonly geo: THREE.BufferGeometry,
    private material: THREE.Material,
    private depth: THREE.Material,
    private root: THREE.Object3D,
    cap: number,
    private shadow: boolean,
    private dents: boolean,
  ) {
    this.cap = cap;
    this.mesh = this.makeMesh(cap);
  }

  private makeMesh(cap: number): THREE.InstancedMesh {
    const g = this.geo;
    this.st = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
    this.dp = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
    this.ds = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
    this.st.setUsage(THREE.DynamicDrawUsage);
    if (this.dents) {
      this.dp.setUsage(THREE.DynamicDrawUsage);
      this.ds.setUsage(THREE.DynamicDrawUsage);
    }
    g.setAttribute('aState', this.st);
    g.setAttribute('aDentP', this.dp);
    g.setAttribute('aDentS', this.ds);
    const m = new THREE.InstancedMesh(g, this.material, cap);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.col = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    this.col.setUsage(THREE.DynamicDrawUsage);
    m.instanceColor = this.col;
    m.count = 0;
    m.frustumCulled = false;
    m.castShadow = this.shadow;
    m.receiveShadow = true;
    m.customDepthMaterial = this.depth;
    m.visible = false;
    this.root.add(m);
    return m;
  }

  setShadow(on: boolean): void {
    this.shadow = on;
    this.mesh.castShadow = on;
  }

  begin(): void {
    this.n = 0;
  }

  /** Room for one more (grows ×2, keeps what was written). Returns false at the hard cap. */
  private room(): boolean {
    if (this.n < this.cap) return true;
    if (this.cap >= MAX_LAYER) return false;
    const old = this.mesh;
    const oldM = old.instanceMatrix.array as Float32Array;
    const oldC = this.col.array as Float32Array;
    const oldS = this.st.array as Float32Array;
    const oldP = this.dp.array as Float32Array;
    const oldD = this.ds.array as Float32Array;
    this.cap = Math.min(MAX_LAYER, this.cap * 2);
    this.geo.dispose(); // frees the old instanced buffers (everything re-uploads once)
    this.mesh = this.makeMesh(this.cap);
    (this.mesh.instanceMatrix.array as Float32Array).set(oldM);
    (this.col.array as Float32Array).set(oldC);
    (this.st.array as Float32Array).set(oldS);
    (this.dp.array as Float32Array).set(oldP);
    (this.ds.array as Float32Array).set(oldD);
    this.root.remove(old);
    old.dispose();
    return true;
  }

  push(m: Float32Array, mo: number, c: Float32Array, co: number, s: Float32Array, so: number, dp: Float32Array | null, ds: Float32Array | null, dofs: number): number {
    if (!this.room()) return -1;
    const i = this.n++;
    const ma = this.mesh.instanceMatrix.array as Float32Array;
    for (let k = 0; k < 16; k++) ma[i * 16 + k] = m[mo + k];
    const ca = this.col.array as Float32Array;
    ca[i * 3] = c[co];
    ca[i * 3 + 1] = c[co + 1];
    ca[i * 3 + 2] = c[co + 2];
    const sa4 = this.st.array as Float32Array;
    for (let k = 0; k < 4; k++) sa4[i * 4 + k] = s[so + k];
    if (this.dents) {
      const pa = this.dp.array as Float32Array, sa = this.ds.array as Float32Array;
      for (let k = 0; k < 4; k++) {
        pa[i * 4 + k] = dp ? dp[dofs + k] : 0;
        sa[i * 4 + k] = ds ? ds[dofs + k] : 0;
      }
    }
    return i;
  }

  /** Raw slot for writers that compose their own matrix (wheels, far silhouettes). */
  pushRaw(): number {
    if (!this.room()) return -1;
    return this.n++;
  }

  matrixArray(): Float32Array {
    return this.mesh.instanceMatrix.array as Float32Array;
  }
  colorArray(): Float32Array {
    return this.col.array as Float32Array;
  }
  stateArray(): Float32Array {
    return this.st.array as Float32Array;
  }

  end(): void {
    const m = this.mesh;
    const n = this.n;
    m.count = n;
    m.visible = n > 0;
    if (n === 0) return;
    const im = m.instanceMatrix;
    setUpdateRange(im, n * 16);
    im.needsUpdate = true;
    setUpdateRange(this.col, n * 3);
    this.col.needsUpdate = true;
    setUpdateRange(this.st, n * 4);
    this.st.needsUpdate = true;
    if (this.dents) {
      setUpdateRange(this.dp, n * 4);
      this.dp.needsUpdate = true;
      setUpdateRange(this.ds, n * 4);
      this.ds.needsUpdate = true;
    }
  }

  dispose(): void {
    this.root.remove(this.mesh);
    this.mesh.dispose();
    this.geo.dispose();
  }
}

// ─────────────────────────────── per-def slot store ───────────────────────────────
export class DefBatch implements FleetBatch {
  cap = 0;
  hi = 0;
  live = 0;
  mat = new Float32Array(0);
  col = new Float32Array(0);
  rim = new Float32Array(0);
  st = new Float32Array(0);
  dp = new Float32Array(0);
  ds = new Float32Array(0);
  scl = new Float32Array(0);
  seen = new Float32Array(0);
  flags = new Uint8Array(0);
  wh = new Float32Array(0);
  whHide = new Uint16Array(0);
  /** Physics vehicle / owner per slot (FleetSystem), null for plain batch slots. */
  owner: unknown[] = [];
  private free: number[] = [];
  readonly nW: number;
  layer0: InstLayer | null = null;
  layer1: InstLayer | null = null;
  built0: BuiltGeo | null = null;
  want0 = false;
  want1 = false;

  constructor(readonly info: DefInfo) {
    this.nW = info.wheels.length;
    this.grow(8);
  }

  get count(): number {
    return this.live;
  }

  private grow(cap: number): void {
    const g = <T extends Float32Array | Uint8Array | Uint16Array>(a: T, n: number, C: new (n: number) => T): T => {
      const b = new C(n);
      b.set(a);
      return b;
    };
    this.mat = g(this.mat, cap * 16, Float32Array);
    this.col = g(this.col, cap * 3, Float32Array);
    this.rim = g(this.rim, cap * 3, Float32Array);
    this.st = g(this.st, cap * 4, Float32Array);
    this.dp = g(this.dp, cap * 4, Float32Array);
    this.ds = g(this.ds, cap * 4, Float32Array);
    this.scl = g(this.scl, cap, Float32Array);
    this.seen = g(this.seen, cap, Float32Array);
    this.flags = g(this.flags, cap, Uint8Array);
    this.wh = g(this.wh, cap * this.nW * 3, Float32Array);
    this.whHide = g(this.whHide, cap, Uint16Array);
    for (let i = this.cap; i < cap; i++) this.owner.push(null);
    this.cap = cap;
  }

  add(m: THREE.Matrix4, color: THREE.Color, seed = 0): number {
    let s = this.free.pop();
    if (s === undefined) {
      if (this.hi >= this.cap) this.grow(this.cap * 2);
      s = this.hi++;
    }
    this.flags[s] = F_ALIVE;
    this.live++;
    this.mat.set(m.elements, s * 16);
    this.scl[s] = scaleOf(this.mat, s * 16);
    this.col[s * 3] = color.r;
    this.col[s * 3 + 1] = color.g;
    this.col[s * 3 + 2] = color.b;
    // rim colour from the seed: silver, graphite, white, gold, body colour
    const k = Math.abs(Math.floor(seed * 7.13)) % 5;
    const RIMS = [[0.62, 0.65, 0.68], [0.12, 0.13, 0.14], [0.85, 0.86, 0.86], [0.7, 0.52, 0.18], [color.r, color.g, color.b]];
    const rc = RIMS[k];
    this.rim[s * 3] = rc[0];
    this.rim[s * 3 + 1] = rc[1];
    this.rim[s * 3 + 2] = rc[2];
    this.st.fill(0, s * 4, s * 4 + 4);
    this.dp.fill(0, s * 4, s * 4 + 4);
    this.ds.fill(0, s * 4, s * 4 + 4);
    this.wh.fill(0, s * this.nW * 3, (s + 1) * this.nW * 3);
    this.whHide[s] = 0;
    this.seen[s] = performance.now() / 1000;
    this.owner[s] = null;
    return s;
  }

  set(slot: number, m: THREE.Matrix4): void {
    if (!(this.flags[slot] & F_ALIVE)) return;
    this.mat.set(m.elements, slot * 16);
    this.scl[slot] = scaleOf(this.mat, slot * 16);
  }

  /** Same as set() from raw position + quaternion + uniform scale (no Matrix4). */
  setPose(slot: number, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number, s: number): void {
    const e = this.mat;
    const o = slot * 16;
    const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
    const xx = qx * x2, xy = qx * y2, xz = qx * z2;
    const yy = qy * y2, yz = qy * z2, zz = qz * z2;
    const wx = qw * x2, wy = qw * y2, wz = qw * z2;
    e[o] = (1 - (yy + zz)) * s; e[o + 1] = (xy + wz) * s; e[o + 2] = (xz - wy) * s; e[o + 3] = 0;
    e[o + 4] = (xy - wz) * s; e[o + 5] = (1 - (xx + zz)) * s; e[o + 6] = (yz + wx) * s; e[o + 7] = 0;
    e[o + 8] = (xz + wy) * s; e[o + 9] = (yz - wx) * s; e[o + 10] = (1 - (xx + yy)) * s; e[o + 11] = 0;
    e[o + 12] = px; e[o + 13] = py; e[o + 14] = pz; e[o + 15] = 1;
    this.scl[slot] = s;
  }

  setState(slot: number, s: { lights?: number; char?: number; glass?: number }): void {
    const o = slot * 4;
    if (s.char !== undefined) this.st[o] = s.char;
    if (s.glass !== undefined) this.st[o + 1] = s.glass;
    if (s.lights !== undefined) this.st[o + 2] = (s.lights & 255) + Math.floor(this.st[o + 2] / 256) * 256;
  }

  setQuirks(slot: number, q: number): void {
    const o = slot * 4 + 2;
    this.st[o] = (this.st[o] % 256) + (q & 255) * 256 + Math.floor(this.st[o] / 65536) * 65536;
  }

  /** S04-b · paint finish code (FleetMaterial FINISH: 0 stock, 1 gloss, 2 metallic, 3 matte, 4 pearl, 5 chrome). */
  setFinish(slot: number, code: number): void {
    const o = slot * 4 + 2;
    this.st[o] = (this.st[o] % 65536) + Math.max(0, Math.min(5, code | 0)) * 65536;
  }

  finishOf(slot: number): number {
    return Math.floor(this.st[slot * 4 + 2] / 65536);
  }

  setHide(slot: number, mask: number): void {
    this.st[slot * 4 + 3] = mask;
  }

  setColor(slot: number, c: THREE.Color): void {
    this.col[slot * 3] = c.r;
    this.col[slot * 3 + 1] = c.g;
    this.col[slot * 3 + 2] = c.b;
  }

  remove(slot: number): void {
    if (slot < 0 || slot >= this.hi || !(this.flags[slot] & F_ALIVE)) return;
    this.flags[slot] = 0;
    this.owner[slot] = null;
    this.live--;
    this.free.push(slot);
  }

  /** Every slot gone (fleet clear keeps plain batch slots of other owners alive: pass onlyOwned). */
  clearOwned(): void {
    for (let s = 0; s < this.hi; s++) if (this.flags[s] & F_ALIVE && this.owner[s]) this.remove(s);
  }

  shift(dx: number, dz: number): void {
    for (let s = 0; s < this.hi; s++) {
      if (!(this.flags[s] & F_ALIVE)) continue;
      this.mat[s * 16 + 12] -= dx;
      this.mat[s * 16 + 14] -= dz;
    }
  }
}

function scaleOf(m: Float32Array, o: number): number {
  return len3(m[o], m[o + 1], m[o + 2]);
}

// ─────────────────────────────── renderer ───────────────────────────────
const _frustum = new THREE.Frustum();
const _pm = new THREE.Matrix4();
const _sphere = new THREE.Sphere();
const _wm = new Float32Array(16);
/** visibleSpan() output: model z range + top y of the parts a hide mask leaves visible (unscaled). */
const _span = { z0: 0, z1: 0, y1: 0 };

/**
 * V05-c · What a slot's hide mask leaves visible, from the def's per-part boxes (the L0 build): 1 = `_span` written,
 * 0 = unknown (L0 not built yet), -1 = nothing visible. Positive mask = these parts hidden, negative = only these shown.
 */
function visibleSpan(info: DefInfo, hide: number): number {
  const pb = info.partBox;
  let z0 = Infinity, z1 = -Infinity, y1 = -Infinity;
  let any = false;
  const show = hide < 0 ? -hide : 0;
  for (let i = 0; i < 16; i++) {
    const o = i * 6;
    if (Number.isNaN(pb[o])) continue;
    any = true;
    const bit = 1 << i;
    if (show ? !(show & bit) : hide & bit) continue;
    const cz = pb[o + 2], hz = pb[o + 5], top = pb[o + 1] + pb[o + 4];
    if (cz - hz < z0) z0 = cz - hz;
    if (cz + hz > z1) z1 = cz + hz;
    if (top > y1) y1 = top;
  }
  if (!any) return 0;
  if (!(z1 > z0)) return -1;
  _span.z0 = z0;
  _span.z1 = z1;
  _span.y1 = y1;
  return 1;
}

export class FleetRenderer {
  readonly root = new THREE.Group();
  readonly material = createFleetMaterial();
  readonly depth = createFleetDepthMaterial();
  readonly batches = new Map<string, DefBatch>();
  private far: InstLayer[] = [];
  private wheels: InstLayer;
  private queue: DefBatch[] = [];
  private shadows = true;
  stats = { instances: 0, draws: 0, tris: 0 };
  /** Loose wheels (flying off explosions): world matrix of the UNIT wheel (scale + right-side flip included), rim colour, char. */
  readonly loose: LooseWheel[] = [];

  /** A loose wheel entry (reused when free). Write `m` every frame; set alive = false to release it. */
  addLoose(): LooseWheel {
    let w = this.loose.find((l) => !l.alive);
    if (!w) {
      if (this.loose.length >= 48) w = this.loose[0];
      else this.loose.push((w = { m: new Float32Array(16), rim: [0.62, 0.65, 0.68], char: 0, alive: false }));
    }
    w.alive = true;
    w.char = 0;
    return w;
  }

  constructor(scene: THREE.Scene, shadows: boolean) {
    this.root.name = 'fleet';
    this.root.userData.noOriginShift = true;
    this.shadows = shadows;
    scene.add(this.root);
    for (let c = 0; c < 6; c++) this.far.push(new InstLayer(buildFar(c as FarClass), this.material, this.depth, this.root, 32, false, false));
    this.wheels = new InstLayer(buildWheelUnit(), this.material, this.depth, this.root, 64, shadows, false);
  }

  /** Warmup: make the layers visible (count 0) so the shader pre-compilation covers the fleet material + its shadow twin. */
  prewarm(): void {
    this.wheels.mesh.visible = true;
    for (const f of this.far) f.mesh.visible = true;
    for (const b of this.batches.values()) {
      if (b.layer0) b.layer0.mesh.visible = true;
      if (b.layer1) b.layer1.mesh.visible = true;
    }
  }

  setShadows(on: boolean): void {
    this.shadows = on;
    this.wheels.setShadow(on);
    for (const b of this.batches.values()) b.layer0?.setShadow(on);
  }

  batchFor(info: DefInfo): DefBatch {
    let b = this.batches.get(info.def.id);
    if (!b) {
      b = new DefBatch(info);
      this.batches.set(info.def.id, b);
    }
    return b;
  }

  /** Build now (warmup / createVisual). */
  ensureBuilt(b: DefBatch, lod: 0 | 1): void {
    if (lod === 0 && !b.layer0) {
      const g = buildL0(b.info.def);
      b.built0 = g;
      b.info.partBox.set(g.partBox);
      b.info.tris0 = g.tris;
      b.layer0 = new InstLayer(g.geo, this.material, this.depth, this.root, 8, this.shadows, true);
    }
    if (lod === 1 && !b.layer1) {
      const g = buildL1(b.info.def);
      b.info.tris1 = g.tris;
      b.layer1 = new InstLayer(g.geo, this.material, this.depth, this.root, 8, false, false);
    }
  }

  private request(b: DefBatch, lod: 0 | 1): void {
    if (lod === 0 ? b.want0 : b.want1) return;
    if (lod === 0) b.want0 = true;
    else b.want1 = true;
    this.queue.push(b);
  }

  /** At most one geometry build per frame (spec budget). */
  private buildOne(): void {
    const b = this.queue.shift();
    if (!b) return;
    if (b.want1 && !b.layer1) this.ensureBuilt(b, 1);
    else if (b.want0 && !b.layer0) this.ensureBuilt(b, 0);
    if ((b.want0 && !b.layer0) || (b.want1 && !b.layer1)) this.queue.push(b);
  }

  /** Re-pack every visible instance into its LOD layer. cam = last frame's camera (LOCAL). */
  pack(cam: THREE.Camera, lod0: number, lod1: number, farD: number, now: number): void {
    this.buildOne();
    cam.updateMatrixWorld();
    _pm.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_pm);
    const ce = cam.matrixWorld.elements;
    const cx = ce[12], cy = ce[13], cz = ce[14];
    const w = this.wheels;
    w.begin();
    for (const f of this.far) f.begin();
    let inst = 0;
    let tris = 0;
    for (const b of this.batches.values()) {
      const L0 = b.layer0, L1 = b.layer1;
      L0?.begin();
      L1?.begin();
      if (b.live === 0) {
        L0?.end();
        L1?.end();
        continue;
      }
      const info = b.info;
      const fl = this.far[info.far];
      const fs = info.farScale;
      for (let s = 0; s < b.hi; s++) {
        const flag = b.flags[s];
        if (!(flag & F_ALIVE) || flag & F_HIDDEN) continue;
        const o = s * 16;
        const m = b.mat;
        const x = m[o + 12], y = m[o + 13], z = m[o + 14];
        const sc = b.scl[s] || 1;
        const rad = info.radius * sc;
        const dx = x - cx, dy = y + info.centerY * sc - cy, dz = z - cz;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const force = (flag & F_FORCE) !== 0;
        if (!force) {
          if (d - rad > farD) continue;
          _sphere.center.set(x, y + info.centerY * sc, z);
          _sphere.radius = rad + 6;
          if (!_frustum.intersectsSphere(_sphere)) continue;
        }
        b.seen[s] = now;
        // LOD (distance scaled by size: a giant bus stays detailed farther away)
        const dd = d / Math.max(0.5, Math.sqrt(sc));
        let lod = force || flag & F_PART || dd < lod0 ? 0 : dd < lod1 ? 1 : 2;
        if (lod === 0 && !L0) {
          this.request(b, 0);
          lod = L1 ? 1 : 2;
        }
        if (lod === 1 && !L1) {
          this.request(b, 1);
          lod = 2;
        }
        if (lod === 0) {
          if (L0!.push(m, o, b.col, s * 3, b.st, s * 4, b.dp, b.ds, s * 4) < 0) continue;
          inst++;
          tris += info.tris0;
          if (!(flag & (F_NOWHEELS | F_PART))) tris += this.packWheels(b, s);
        } else if (lod === 1) {
          if (L1!.push(m, o, b.col, s * 3, b.st, s * 4, null, null, 0) < 0) continue;
          inst++;
          tris += info.tris1;
        } else {
          if (flag & F_PART) continue;
          // V05-c: a slot with hidden parts (a buckled trailer's front, a split car's front, a freed container) or a
          // show-only slot (a buckled trailer's rear half) gets a silhouette over what is visible, not the whole body
          let sy = fs.y, sz = fs.z, oz = 0;
          const hide = b.st[s * 4 + 3];
          if (hide !== 0) {
            const vis = L0 ? visibleSpan(info, hide) : 0;
            if (vis < 0) continue;
            if (vis === 0) this.request(b, 0);
            else {
              const ref = FAR_REF[info.far];
              sz = Math.max(0.3, _span.z1 - _span.z0) / ref.L;
              sy = Math.max(0.3, Math.min(info.centerY * 2, _span.y1)) / ref.H;
              oz = (_span.z0 + _span.z1) / 2;
            }
          }
          const k = fl.pushRaw();
          if (k < 0) continue;
          const fm = fl.matrixArray();
          const fo = k * 16;
          for (let c = 0; c < 3; c++) {
            fm[fo + c] = m[o + c] * fs.x;
            fm[fo + 4 + c] = m[o + 4 + c] * sy;
            fm[fo + 8 + c] = m[o + 8 + c] * sz;
          }
          fm[fo + 3] = fm[fo + 7] = fm[fo + 11] = 0;
          fm[fo + 12] = x + m[o + 8] * oz;
          fm[fo + 13] = y + m[o + 9] * oz;
          fm[fo + 14] = z + m[o + 10] * oz;
          fm[fo + 15] = 1;
          const fc = fl.colorArray();
          fc[k * 3] = b.col[s * 3];
          fc[k * 3 + 1] = b.col[s * 3 + 1];
          fc[k * 3 + 2] = b.col[s * 3 + 2];
          const fsa = fl.stateArray();
          fsa[k * 4] = b.st[s * 4];
          fsa[k * 4 + 1] = 0;
          fsa[k * 4 + 2] = (b.st[s * 4 + 2] % 256) + Math.floor(b.st[s * 4 + 2] / 65536) * 65536;
          fsa[k * 4 + 3] = 0;
          inst++;
          tris += 120;
        }
      }
      L0?.end();
      L1?.end();
    }
    for (const l of this.loose) {
      if (!l.alive) continue;
      const k = w.pushRaw();
      if (k < 0) break;
      const wm = w.matrixArray();
      for (let i = 0; i < 16; i++) wm[k * 16 + i] = l.m[i];
      const wc = w.colorArray();
      wc[k * 3] = l.rim[0];
      wc[k * 3 + 1] = l.rim[1];
      wc[k * 3 + 2] = l.rim[2];
      const wsa = w.stateArray();
      wsa[k * 4] = l.char;
      wsa[k * 4 + 1] = wsa[k * 4 + 2] = wsa[k * 4 + 3] = 0;
      tris += 112;
    }
    w.end();
    for (const f of this.far) f.end();
    let draws = w.n > 0 ? (this.shadows ? 2 : 1) : 0;
    for (const f of this.far) if (f.n > 0) draws++;
    for (const b of this.batches.values()) {
      if (b.layer0 && b.layer0.n > 0) draws += this.shadows ? 2 : 1;
      if (b.layer1 && b.layer1.n > 0) draws++;
    }
    this.stats.instances = inst;
    this.stats.draws = draws;
    this.stats.tris = tris;
  }

  /** Wheel instances of one L0 vehicle: slot matrix × T(x, r + dy, z) × Ry(steer) × Rx(spin) × S(w, r, r). */
  private packWheels(b: DefBatch, s: number): number {
    const info = b.info;
    const m = b.mat;
    const o = s * 16;
    const hide = b.whHide[s];
    let tris = 0;
    for (let i = 0; i < b.nW; i++) {
      if (hide & (1 << i)) continue;
      const ws = info.wheels[i];
      const wo = (s * b.nW + i) * 3;
      const dy = b.wh[wo], steer = info.def.axles[ws.axle].steer !== 0 ? b.wh[wo + 1] : 0, spin = b.wh[wo + 2];
      // local wheel matrix: R = Ry(steer + π·right) · Rx(spin), scale (w, r, r), translation (x, r + dy, z)
      const yaw = steer + (ws.right ? Math.PI : 0);
      const cyw = Math.cos(yaw), syw = Math.sin(yaw);
      const sp = ws.right ? -spin : spin;
      const cx = Math.cos(sp), sx = Math.sin(sp);
      // columns of Ry·Rx
      const c0x = cyw, c0y = 0, c0z = -syw;
      const c1x = syw * sx, c1y = cx, c1z = cyw * sx;
      const c2x = syw * cx, c2y = -sx, c2z = cyw * cx;
      const lw = ws.w, lr = ws.r;
      _wm[0] = c0x * lw; _wm[1] = c0y * lw; _wm[2] = c0z * lw; _wm[3] = 0;
      _wm[4] = c1x * lr; _wm[5] = c1y * lr; _wm[6] = c1z * lr; _wm[7] = 0;
      _wm[8] = c2x * lr; _wm[9] = c2y * lr; _wm[10] = c2z * lr; _wm[11] = 0;
      _wm[12] = ws.x; _wm[13] = ws.r + dy; _wm[14] = ws.z; _wm[15] = 1;
      const k = this.wheels.pushRaw();
      if (k < 0) return tris;
      mul(m, o, _wm, this.wheels.matrixArray(), k * 16);
      const wc = this.wheels.colorArray();
      wc[k * 3] = b.rim[s * 3];
      wc[k * 3 + 1] = b.rim[s * 3 + 1];
      wc[k * 3 + 2] = b.rim[s * 3 + 2];
      const wsa = this.wheels.stateArray();
      wsa[k * 4] = b.st[s * 4];
      wsa[k * 4 + 1] = 0;
      wsa[k * 4 + 2] = 0;
      wsa[k * 4 + 3] = 0;
      tris += 112;
    }
    return tris;
  }

  dispose(): void {
    for (const b of this.batches.values()) {
      b.layer0?.dispose();
      b.layer1?.dispose();
    }
    this.batches.clear();
    for (const f of this.far) f.dispose();
    this.wheels.dispose();
    this.material.dispose();
    this.depth.dispose();
    this.root.removeFromParent();
  }
}

/** out[oo..] = a[ao..] × b (column-major 4×4). */
function mul(a: Float32Array, ao: number, b: Float32Array, out: Float32Array, oo: number): void {
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3];
    out[oo + c * 4] = a[ao] * b0 + a[ao + 4] * b1 + a[ao + 8] * b2 + a[ao + 12] * b3;
    out[oo + c * 4 + 1] = a[ao + 1] * b0 + a[ao + 5] * b1 + a[ao + 9] * b2 + a[ao + 13] * b3;
    out[oo + c * 4 + 2] = a[ao + 2] * b0 + a[ao + 6] * b1 + a[ao + 10] * b2 + a[ao + 14] * b3;
    out[oo + c * 4 + 3] = a[ao + 3] * b0 + a[ao + 7] * b1 + a[ao + 11] * b2 + a[ao + 15] * b3;
  }
}
