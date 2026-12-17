import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { mapPoint, relRot, type Ring } from './Rings';

/** Proxy meshes (two per real mesh of a body in the disc). */
const PROXIES = 200;
/** Clip planes: ring slot (0..5) × the side kept (+ / −). */
const PLANES = 12;
/** New clipped materials drawn (invisible) per frame so their programs compile before they show. */
const WARM_PER_FRAME = 2;

type Mat = THREE.Material | THREE.Material[];

const _m = new THREE.Matrix4();
const _rel = new THREE.Quaternion();
const _c = new THREE.Vector3();
const _c2 = new THREE.Vector3();
const _n = new THREE.Vector3();
const _box = new THREE.Box3();
const _zero = new THREE.Matrix4().makeScale(0, 0, 0);

/**
 * T2-N07-b · a body half-through a ring is drawn at the twin. While a body's bounds straddle an open disc, its real
 * meshes are hidden (layers, restored next frame) and drawn twice as proxies sharing their geometry: once where they
 * are, clipped to the near side of the disc, and once carried through the pair (twin × flip × ring⁻¹ about the
 * body's centre), clipped to the twin's exit side. So a plane's nose pokes out of ring B while its tail still enters
 * ring A, and nothing sticks out of the back of a ring. Clipped materials are clones (one per material × plane, plain:
 * no onBeforeCompile) warmed with zero-scale draws before first use; a body whose clones are not warm yet is drawn
 * whole as before. Skinned / instanced / shader materials are left alone.
 */
export class HalfThrough {
  readonly group = new THREE.Group();
  private readonly planes: THREE.Plane[] = [];
  private readonly vars = new Map<Mat, (Mat | null | undefined)[]>();
  private readonly ready = new WeakSet<object>();
  private readonly proxies: THREE.Mesh[] = [];
  private used = 0;
  private readonly hid: THREE.Object3D[] = [];
  private readonly hidMask: number[] = [];
  private hidN = 0;
  private readonly warmQ: { g: THREE.BufferGeometry; m: Mat }[] = [];
  private readonly warmQueued = new WeakSet<object>();
  private readonly warming: Mat[] = [];
  private readonly warmMeshes: THREE.Mesh[] = [];
  private readonly radii = new WeakMap<THREE.Object3D, { r: number; t: number }>();
  private clock = 0;
  // traverse scratch
  private mode = 0; // 0 = check, 1 = draw, 2 = queue warm
  private ok = true;
  private kA = 0;
  private kB = 0;
  private readonly mb = new THREE.Matrix4();
  private readonly visit = (o: THREE.Object3D): void => this.onMesh(o);
  /** Bodies drawn half-through this frame (json). */
  drawn = 0;

  constructor(private readonly ctx: GameContext) {
    this.group.name = 'portals.halfThrough';
    this.group.userData.owner = 'portals';
    this.group.userData.noOriginShift = true; // proxies are rewritten from world matrices every frame
    for (let i = 0; i < PLANES; i++) this.planes.push(new THREE.Plane());
    for (let i = 0; i < PROXIES; i++) {
      const p = new THREE.Mesh();
      p.matrixAutoUpdate = false;
      p.visible = false;
      p.castShadow = false;
      p.userData.owner = 'portals';
      this.proxies.push(p);
      this.group.add(p);
    }
    for (let i = 0; i < WARM_PER_FRAME; i++) {
      const w = new THREE.Mesh();
      w.matrixAutoUpdate = false;
      w.matrix.copy(_zero);
      w.frustumCulled = false;
      w.visible = false;
      w.castShadow = false;
      w.userData.owner = 'portals';
      this.warmMeshes.push(w);
      this.group.add(w);
    }
  }

  init(): void {
    this.ctx.engine.renderer.localClippingEnabled = true;
    this.ctx.engine.scene.add(this.group);
  }

  /** Frame start: the hidden meshes come back, proxies go, last frame's warm draws count as compiled. */
  begin(realDt: number): void {
    this.clock += realDt;
    for (let i = 0; i < this.hidN; i++) {
      this.hid[i].layers.mask = this.hidMask[i];
      this.hid[i] = this.group; // drop the ref
    }
    this.hidN = 0;
    for (let i = 0; i < this.used; i++) {
      const p = this.proxies[i];
      p.visible = false;
      p.geometry = EMPTY_GEO;
      p.material = EMPTY_MAT;
    }
    this.used = 0;
    for (const m of this.warming) {
      if (Array.isArray(m)) for (const x of m) this.ready.add(x);
      else this.ready.add(m);
    }
    this.warming.length = 0;
    for (const w of this.warmMeshes) {
      w.visible = false;
      w.geometry = EMPTY_GEO;
      w.material = EMPTY_MAT;
    }
    this.drawn = 0;
    // clones of materials long gone (vehicles rebuilt / despawned): start over past a cap (none is in use now)
    if (this.vars.size > 320) this.dropClones();
  }

  private dropClones(): void {
    for (const arr of this.vars.values()) {
      for (const v of arr) {
        if (!v) continue;
        if (Array.isArray(v)) for (const x of v) x.dispose();
        else v.dispose();
      }
    }
    this.vars.clear();
    this.warmQ.length = 0;
  }

  /** Frame end: up to WARM_PER_FRAME queued clones are drawn at zero scale (their programs compile now). */
  end(): void {
    for (let i = 0; i < WARM_PER_FRAME && this.warmQ.length; i++) {
      const q = this.warmQ.shift()!;
      const w = this.warmMeshes[i];
      w.geometry = q.g;
      w.material = q.m;
      w.visible = true;
      this.warming.push(q.m);
    }
  }

  /** Bounding radius of an object around its origin (cached 3 s). */
  radius(root: THREE.Object3D): number {
    const c = this.radii.get(root);
    if (c && this.clock - c.t < 3) return c.r;
    let r = 2;
    try {
      root.updateWorldMatrix(true, true);
      _box.setFromObject(root);
      if (!_box.isEmpty()) {
        root.getWorldPosition(_c);
        const dx = Math.max(Math.abs(_box.min.x - _c.x), Math.abs(_box.max.x - _c.x));
        const dy = Math.max(Math.abs(_box.min.y - _c.y), Math.abs(_box.max.y - _c.y));
        const dz = Math.max(Math.abs(_box.min.z - _c.z), Math.abs(_box.max.z - _c.z));
        r = Math.min(120, Math.sqrt(dx * dx + dy * dy + dz * dz));
      }
    } catch {
      /* odd object */
    }
    if (c) {
      c.r = r;
      c.t = this.clock;
    } else this.radii.set(root, { r, t: this.clock });
    return r;
  }

  /** Make sure the clipped clones of everything under root are (getting) warm. */
  prepare(root: THREE.Object3D, from: Ring, to: Ring, sign: number): void {
    this.kA = from.slot * 2 + (sign > 0 ? 0 : 1);
    this.kB = to.slot * 2 + (sign > 0 ? 0 : 1);
    this.mode = 2;
    root.traverseVisible(this.visit);
  }

  /**
   * Draw root half-through: `sign` = the side of `from` its centre is on (+1 front). Returns false (drawn whole, as
   * before) while some clone is still compiling.
   */
  draw(root: THREE.Object3D, from: Ring, to: Ring, sign: number): boolean {
    const kA = from.slot * 2 + (sign > 0 ? 0 : 1);
    const kB = to.slot * 2 + (sign > 0 ? 0 : 1);
    this.kA = kA;
    this.kB = kB;
    root.updateWorldMatrix(true, true);
    // 1 · every clone warm?
    this.mode = 0;
    this.ok = true;
    root.traverseVisible(this.visit);
    if (!this.ok) {
      this.mode = 2;
      root.traverseVisible(this.visit);
      return false;
    }
    // 2 · the planes: near side of `from`, exit side of `to` (a point on side s of from maps to side −s of to)
    _n.copy(from.n).multiplyScalar(sign);
    this.planes[kA].setFromNormalAndCoplanarPoint(_n, from.pos);
    _n.copy(to.n).multiplyScalar(sign);
    this.planes[kB].setFromNormalAndCoplanarPoint(_n, to.pos);
    // 3 · the carry: about the body's centre, x → c' + rel (x − c)
    root.getWorldPosition(_c);
    _c2.copy(_c);
    mapPoint(from, to, _c2);
    relRot(from, to, _rel);
    this.mb.makeRotationFromQuaternion(_rel);
    _m.makeTranslation(-_c.x, -_c.y, -_c.z);
    this.mb.multiply(_m);
    _m.makeTranslation(_c2.x, _c2.y, _c2.z);
    this.mb.premultiply(_m);
    this.mode = 1;
    root.traverseVisible(this.visit);
    this.drawn++;
    return true;
  }

  private eligible(o: THREE.Object3D): o is THREE.Mesh {
    const m = o as THREE.Mesh & { isSkinnedMesh?: boolean; isInstancedMesh?: boolean; isBatchedMesh?: boolean };
    if (!m.isMesh || m.isSkinnedMesh || m.isInstancedMesh || m.isBatchedMesh || !m.geometry || !m.material) return false;
    if (this.isProxy(o)) return false;
    return true;
  }

  private isProxy(o: THREE.Object3D): boolean {
    return o.parent === this.group;
  }

  private onMesh(o: THREE.Object3D): void {
    if (!this.eligible(o)) return;
    const mesh = o as THREE.Mesh;
    if ((mesh.layers.mask & 1) === 0) return; // not on the main camera's layer (hidden / warming)
    const va = this.variant(mesh.material, this.kA);
    const vb = this.variant(mesh.material, this.kB);
    if (!va || !vb) return; // unsupported material: left as it is
    if (this.mode === 0) {
      if (!this.isReady(va) || !this.isReady(vb)) this.ok = false;
      return;
    }
    if (this.mode === 2) {
      this.queue(mesh.geometry, va);
      this.queue(mesh.geometry, vb);
      return;
    }
    if (this.used + 2 > PROXIES) return;
    // hide the real one (restored in begin)
    this.hid[this.hidN] = mesh;
    this.hidMask[this.hidN] = mesh.layers.mask;
    this.hidN++;
    mesh.layers.mask = 0;
    const a = this.proxies[this.used++];
    a.geometry = mesh.geometry;
    a.material = va;
    a.matrix.copy(mesh.matrixWorld);
    a.matrixWorldNeedsUpdate = true;
    a.receiveShadow = mesh.receiveShadow;
    a.morphTargetInfluences = mesh.morphTargetInfluences;
    a.renderOrder = mesh.renderOrder;
    a.visible = true;
    const b = this.proxies[this.used++];
    b.geometry = mesh.geometry;
    b.material = vb;
    b.matrix.multiplyMatrices(this.mb, mesh.matrixWorld);
    b.matrixWorldNeedsUpdate = true;
    b.receiveShadow = mesh.receiveShadow;
    b.morphTargetInfluences = mesh.morphTargetInfluences;
    b.renderOrder = mesh.renderOrder;
    b.visible = true;
  }

  private isReady(v: Mat): boolean {
    if (Array.isArray(v)) {
      for (const x of v) if (!this.ready.has(x)) return false;
      return true;
    }
    return this.ready.has(v);
  }

  private queue(g: THREE.BufferGeometry, v: Mat): void {
    if (this.isReady(v) || this.warmQueued.has(v)) return;
    this.warmQueued.add(v);
    this.warmQ.push({ g, m: v });
  }

  /** The clipped clone of a material (array) for plane k; null = can't be clipped (shader materials, odd ones). */
  private variant(m: Mat, k: number): Mat | null {
    let arr = this.vars.get(m);
    if (!arr) {
      arr = new Array<Mat | null | undefined>(PLANES).fill(undefined);
      this.vars.set(m, arr);
    }
    let v = arr[k];
    if (v === undefined) {
      v = null;
      if (Array.isArray(m)) {
        const out: THREE.Material[] = [];
        let good = true;
        for (const x of m) {
          const c = this.cloneClipped(x, k);
          if (!c) {
            good = false;
            break;
          }
          out.push(c);
        }
        if (good) v = out;
        else for (const c of out) c.dispose();
      } else v = this.cloneClipped(m, k);
      arr[k] = v;
    }
    return v;
  }

  private cloneClipped(m: THREE.Material, k: number): THREE.Material | null {
    const s = m as THREE.Material & { isShaderMaterial?: boolean; isRawShaderMaterial?: boolean };
    if (s.isShaderMaterial || s.isRawShaderMaterial) return null;
    try {
      const ud = m.userData;
      m.userData = {}; // Material.copy JSON-clones userData: never ours to copy (may hold objects)
      let c: THREE.Material;
      try {
        c = m.clone();
      } finally {
        m.userData = ud;
      }
      c.clippingPlanes = [this.planes[k]];
      c.clipShadows = false;
      c.userData = { owner: 'portals', halfThrough: true };
      c.name = `${m.name || m.type}|clip${k}`;
      return c;
    } catch {
      return null;
    }
  }

  dispose(): void {
    this.begin(0);
    this.group.removeFromParent();
    this.dropClones();
  }
}

const EMPTY_GEO = new THREE.BufferGeometry();
const EMPTY_MAT = new THREE.MeshBasicMaterial();
