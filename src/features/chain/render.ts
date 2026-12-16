import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { patchChainMaterial } from './farMaterial';
import { BOX, CYL, PRISM, SHAPES, SPH, TANK, TOWER } from './layouts';

/**
 * S07 · One InstancedMesh per primitive shape (box, cylinder, sphere, storage tank, cooling tower, gable prism) for
 * EVERY chain site in the world: 6 draw calls, one shared vertex-coloured material, per-instance colour (charring).
 * Instances keep their ABSOLUTE translation (Float64) so the meshes can be rebased under the floating origin:
 * the meshes are top-level scene children (core shifts them), and when one drifts > 4 km from the local origin
 * every used slot is rewritten relative to 0 (no float32 cancellation far from the start).
 */

const CAPS = [3000, 3000, 160, 320, 24, 96];
const CHAR = new THREE.Color(0x2a2522);
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');

export function paint(g: THREE.BufferGeometry, fn: (x: number, y: number, z: number) => number): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  if (ng !== g) g.dispose();
  const p = ng.getAttribute('position');
  const col = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i++) {
    const v = fn(p.getX(i), p.getY(i), p.getZ(i));
    col[i * 3] = v;
    col[i * 3 + 1] = v;
    col[i * 3 + 2] = v;
  }
  ng.setAttribute('color', new THREE.BufferAttribute(col, 3));
  if (ng.getAttribute('uv')) ng.deleteAttribute('uv');
  if (ng.getAttribute('uv1')) ng.deleteAttribute('uv1');
  return ng;
}

function tankGeometry(): THREE.BufferGeometry {
  const body = paint(new THREE.CylinderGeometry(0.5, 0.5, 0.92, 28, 1, true).translate(0, 0.46, 0), (_x, y) => (y < 0.04 ? 0.72 : y > 0.8 && y < 0.86 ? 0.58 : 1));
  const band = paint(new THREE.CylinderGeometry(0.503, 0.503, 0.06, 28, 1, true).translate(0, 0.83, 0), () => 0.6);
  const roof = paint(new THREE.ConeGeometry(0.5, 0.08, 28, 1, false).translate(0, 0.96, 0), () => 0.86);
  const lip = paint(new THREE.CylinderGeometry(0.51, 0.51, 0.02, 28, 1, true).translate(0, 0.92, 0), () => 0.7);
  const g = mergeGeometries([body, band, roof, lip], false)!;
  for (const x of [body, band, roof, lip]) x.dispose();
  return g;
}

function towerGeometry(): THREE.BufferGeometry {
  // hyperboloid shell: outer + inner (reversed) + rim; radius 0.5 at the base, waist 0.3 at 72 %, 0.33 at the top
  const N = 14;
  const rOf = (t: number) => {
    const w = 0.72;
    if (t < w) {
      const u = t / w;
      return 0.3 + 0.2 * (1 - u) * (1 - u);
    }
    const u = (t - w) / (1 - w);
    return 0.3 + 0.03 * u * u;
  };
  const outer: THREE.Vector2[] = [];
  const inner: THREE.Vector2[] = [];
  for (let k = 0; k <= N; k++) {
    const t = k / N;
    outer.push(new THREE.Vector2(rOf(t), t));
  }
  for (let k = N; k >= 0; k--) {
    const t = k / N;
    inner.push(new THREE.Vector2(rOf(t) - 0.012, t));
  }
  const o = paint(new THREE.LatheGeometry(outer, 40), (_x, y) => (y < 0.05 ? 0.7 : y > 0.95 ? 0.82 : 0.97 - 0.06 * y));
  const i = paint(new THREE.LatheGeometry(inner, 40), () => 0.55);
  const rim = paint(new THREE.RingGeometry(0.318, 0.33, 40, 1).rotateX(-Math.PI / 2).translate(0, 1, 0), () => 0.8);
  const g = mergeGeometries([o, i, rim], false)!;
  for (const x of [o, i, rim]) x.dispose();
  return g;
}

export function prismGeometry(): THREE.BufferGeometry {
  // gable roof: base 1 × 1 at y 0, ridge along z at y 1
  const v = [
    // left slope
    -0.5, 0, -0.5, -0.5, 0, 0.5, 0, 1, 0.5, -0.5, 0, -0.5, 0, 1, 0.5, 0, 1, -0.5,
    // right slope
    0.5, 0, 0.5, 0.5, 0, -0.5, 0, 1, -0.5, 0.5, 0, 0.5, 0, 1, -0.5, 0, 1, 0.5,
    // gables
    -0.5, 0, 0.5, 0.5, 0, 0.5, 0, 1, 0.5, 0.5, 0, -0.5, -0.5, 0, -0.5, 0, 1, -0.5,
    // bottom
    -0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5,
  ];
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
  g.computeVertexNormals();
  return paint(g, (_x, y, z) => (Math.abs(z) > 0.49 && y < 0.999 ? 0.86 : 1));
}

function shapeGeometry(shape: number): THREE.BufferGeometry {
  let g: THREE.BufferGeometry;
  switch (shape) {
    case BOX:
      g = paint(new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0), () => 1);
      break;
    case CYL:
      g = paint(new THREE.CylinderGeometry(0.5, 0.5, 1, 16, 1).translate(0, 0.5, 0), () => 1);
      break;
    case SPH:
      g = paint(new THREE.SphereGeometry(0.5, 20, 14).translate(0, 0.5, 0), (_x, y) => (Math.abs(y - 0.5) < 0.04 ? 0.7 : 1));
      break;
    case TANK:
      g = tankGeometry();
      break;
    case TOWER:
      g = towerGeometry();
      break;
    default:
      g = prismGeometry();
  }
  g.computeBoundingSphere();
  return g;
}

export class ChainRender {
  readonly meshes: THREE.InstancedMesh[] = [];
  material: THREE.MeshStandardMaterial | null = null;
  private free: number[][] = [];
  private high: number[] = [];
  /** per shape: ABSOLUTE translation x, y, z of every slot (NaN = unused) */
  private abs: Float64Array[] = [];
  private dirty: boolean[] = [];
  private colorDirty: boolean[] = [];
  private ready = false;

  constructor(private ctx: GameContext) {}

  init(): void {
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.18 });
    mat.name = 'chain-sites';
    // S07-b: far squash + W04 haze (the terrain's): visible out to the build radius, hands over to far.ts seamlessly
    patchChainMaterial(mat, 'chain-near-v1');
    this.material = mat;
    for (let s = 0; s < SHAPES; s++) {
      const geo = shapeGeometry(s);
      const mesh = new THREE.InstancedMesh(geo, mat, CAPS[s]);
      mesh.name = `chain-${['box', 'cyl', 'sph', 'tank', 'tower', 'prism'][s]}`;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAPS[s] * 3).fill(1), 3);
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.count = 0;
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.owner = 'chain';
      this.ctx.engine.scene.add(mesh);
      this.meshes.push(mesh);
      this.free.push([]);
      this.high.push(0);
      this.abs.push(new Float64Array(CAPS[s] * 3).fill(NaN));
      this.dirty.push(false);
      this.colorDirty.push(false);
    }
    warmMaterials(this.ctx, [{ material: mat, instanced: 'color', shadow: true, geometry: this.meshes[BOX].geometry }]);
    this.ready = true;
  }

  get ok(): boolean {
    return this.ready;
  }

  /** A free slot of `shape` (−1 when full). */
  alloc(shape: number): number {
    if (!this.ready) return -1;
    const f = this.free[shape];
    if (f.length) return f.pop()!;
    if (this.high[shape] >= CAPS[shape]) return -1;
    const i = this.high[shape]++;
    const m = this.meshes[shape];
    m.count = this.high[shape];
    m.visible = true;
    return i;
  }

  release(shape: number, slot: number): void {
    if (slot < 0 || !this.ready) return;
    this.hide(shape, slot);
    this.abs[shape][slot * 3] = NaN;
    this.free[shape].push(slot);
    // trim the drawn range when the top slots are free
    const f = this.free[shape];
    let h = this.high[shape];
    while (h > 0 && Number.isNaN(this.abs[shape][(h - 1) * 3])) {
      const k = f.indexOf(h - 1);
      if (k < 0) break;
      f[k] = f[f.length - 1];
      f.pop();
      h--;
    }
    this.high[shape] = h;
    const m = this.meshes[shape];
    m.count = h;
    m.visible = h > 0;
  }

  /**
   * Write a slot: ABSOLUTE base (ax, ay, az), world yaw, tilt about the part's X, size (scale). Rotation order: yaw
   * then tilt (Y · X). Writes straight into the instance arrays (no allocation).
   */
  set(shape: number, slot: number, ax: number, ay: number, az: number, yaw: number, tilt: number, sx: number, sy: number, sz: number, roll = 0): void {
    if (slot < 0) return;
    const mesh = this.meshes[shape];
    const o = this.ctx.origin.offset;
    const mp = mesh.position;
    _e.set(tilt, yaw, roll, 'YXZ');
    _q.setFromEuler(_e);
    _p.set(ax - o.x - mp.x, ay - mp.y, az - o.z - mp.z);
    _s.set(sx, sy, sz);
    _m.compose(_p, _q, _s);
    _m.toArray(mesh.instanceMatrix.array as Float32Array, slot * 16);
    const a = this.abs[shape];
    a[slot * 3] = ax;
    a[slot * 3 + 1] = ay;
    a[slot * 3 + 2] = az;
    this.dirty[shape] = true;
  }

  /** Same, from a full quaternion (animated parts: toppling columns, falling canopies). */
  setQ(shape: number, slot: number, ax: number, ay: number, az: number, q: THREE.Quaternion, sx: number, sy: number, sz: number): void {
    if (slot < 0) return;
    const mesh = this.meshes[shape];
    const o = this.ctx.origin.offset;
    const mp = mesh.position;
    _p.set(ax - o.x - mp.x, ay - mp.y, az - o.z - mp.z);
    _s.set(sx, sy, sz);
    _m.compose(_p, q, _s);
    _m.toArray(mesh.instanceMatrix.array as Float32Array, slot * 16);
    const a = this.abs[shape];
    a[slot * 3] = ax;
    a[slot * 3 + 1] = ay;
    a[slot * 3 + 2] = az;
    this.dirty[shape] = true;
  }

  hide(shape: number, slot: number): void {
    if (slot < 0) return;
    const arr = this.meshes[shape].instanceMatrix.array as Float32Array;
    arr.fill(0, slot * 16, slot * 16 + 16);
    this.dirty[shape] = true;
  }

  /** Colour = base hex darkened toward char (0..1). */
  color(shape: number, slot: number, hex: number, char: number): void {
    if (slot < 0) return;
    _c.setHex(hex);
    if (char > 0) _c.lerp(CHAR, Math.min(1, char));
    const arr = this.meshes[shape].instanceColor!.array as Float32Array;
    arr[slot * 3] = _c.r;
    arr[slot * 3 + 1] = _c.g;
    arr[slot * 3 + 2] = _c.b;
    this.colorDirty[shape] = true;
  }

  /** Per frame: upload what changed; rebase a mesh that drifted far from the local origin. */
  update(): void {
    if (!this.ready) return;
    for (let s = 0; s < SHAPES; s++) {
      const mesh = this.meshes[s];
      const mp = mesh.position;
      if (Math.abs(mp.x) > 4096 || Math.abs(mp.z) > 4096) this.rebase(s);
      if (this.dirty[s]) {
        mesh.instanceMatrix.needsUpdate = true;
        this.dirty[s] = false;
      }
      if (this.colorDirty[s]) {
        mesh.instanceColor!.needsUpdate = true;
        this.colorDirty[s] = false;
      }
    }
  }

  private rebase(s: number): void {
    const mesh = this.meshes[s];
    const o = this.ctx.origin.offset;
    const a = this.abs[s];
    const arr = mesh.instanceMatrix.array as Float32Array;
    mesh.position.set(0, 0, 0);
    mesh.updateMatrix();
    for (let i = 0; i < this.high[s]; i++) {
      if (Number.isNaN(a[i * 3])) continue;
      arr[i * 16 + 12] = a[i * 3] - o.x;
      arr[i * 16 + 13] = a[i * 3 + 1];
      arr[i * 16 + 14] = a[i * 3 + 2] - o.z;
    }
    this.dirty[s] = true;
  }

  get instances(): number {
    let n = 0;
    for (let s = 0; s < SHAPES; s++) n += this.high[s] - this.free[s].length;
    return n;
  }

  dispose(): void {
    for (const m of this.meshes) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.meshes.length = 0;
    this.material?.dispose();
    this.material = null;
    this.ready = false;
  }
}

