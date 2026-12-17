import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { setUpdateRange } from '../../core/nogc';
import { LU, markMaterial } from './Looks';

const _m = new THREE.Matrix4();
const _r = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _n = new THREE.Vector3();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

/**
 * T2-N21 · burn marks on the ground: ONE instanced quad mesh (ring buffer, the oldest recycled), aligned to the ground
 * normal; kind / birth time / heat / seed per instance → the shader cools glows to black glass on its own (no per-frame
 * CPU work). The mesh is a plain top-level scene child: core's origin shift moves it, instances stay relative to it.
 */
export class Marks {
  readonly mesh: THREE.InstancedMesh;
  private readonly mk: THREE.InstancedBufferAttribute;
  private readonly col: THREE.InstancedBufferAttribute;
  private next = 0;
  private live = 0;
  private dirtyLo = Infinity;
  private dirtyHi = -1;

  constructor(private readonly ctx: GameContext, readonly capacity: number) {
    const g = new THREE.PlaneGeometry(1, 1);
    g.rotateX(-Math.PI / 2);
    this.mk = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
    this.col = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    this.mk.setUsage(THREE.DynamicDrawUsage);
    this.col.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aMk', this.mk);
    g.setAttribute('aCol', this.col);
    const mesh = new THREE.InstancedMesh(g, markMaterial(), capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    mesh.name = 'lens.marks';
    mesh.userData.owner = 'lens';
    this.mesh = mesh;
  }

  get count(): number {
    return this.live;
  }

  /** A mark at a LOCAL ground point (y = ground), size m, kind (MK), heat 0..1, tint (prism kinds). */
  add(x: number, y: number, z: number, size: number, kind: number, heat: number, tint?: THREE.Color): void {
    const i = this.next;
    this.next = (this.next + 1) % this.capacity;
    if (this.live < this.capacity) this.live++;
    this.mesh.count = this.live;
    // ground normal from 3 samples (cheap: only when a mark is born)
    const w = this.ctx.world;
    let nx = 0;
    let nz = 0;
    try {
      const e = Math.max(1, size * 0.5);
      const hx = w.groundHeightAt(x + e, z) - w.groundHeightAt(x - e, z);
      const hz = w.groundHeightAt(x, z + e) - w.groundHeightAt(x, z - e);
      if (Number.isFinite(hx) && Number.isFinite(hz)) {
        nx = -hx / (2 * e);
        nz = -hz / (2 * e);
      }
    } catch {
      /* flat */
    }
    _n.set(nx, 1, nz).normalize();
    _q.setFromUnitVectors(_up, _n);
    // spin it about the normal for variety
    const spin = ((i * 2.399) % (Math.PI * 2)) - Math.PI;
    _m.makeRotationY(spin);
    const o = this.mesh.position;
    _p.set(x - o.x, y + 0.12 - o.y, z - o.z);
    _s.set(size, 1, size);
    _r.makeRotationFromQuaternion(_q).multiply(_m);
    _r.scale(_s);
    _r.setPosition(_p);
    this.mesh.setMatrixAt(i, _r);
    const mk = this.mk.array as Float32Array;
    mk[i * 4] = kind;
    mk[i * 4 + 1] = LU.uT.value;
    mk[i * 4 + 2] = heat;
    mk[i * 4 + 3] = (i * 0.618034) % 1;
    const c = this.col.array as Float32Array;
    c[i * 3] = tint ? tint.r : 1;
    c[i * 3 + 1] = tint ? tint.g : 1;
    c[i * 3 + 2] = tint ? tint.b : 1;
    if (i < this.dirtyLo) this.dirtyLo = i;
    if (i > this.dirtyHi) this.dirtyHi = i;
  }

  /** Upload what changed this frame (one range per attribute). */
  flush(): void {
    if (this.dirtyHi < 0) return;
    const lo = this.dirtyLo;
    const n = this.dirtyHi - lo + 1;
    setUpdateRange(this.mesh.instanceMatrix, n * 16, lo * 16);
    setUpdateRange(this.mk, n * 4, lo * 4);
    setUpdateRange(this.col, n * 3, lo * 3);
    this.dirtyLo = Infinity;
    this.dirtyHi = -1;
  }

  clear(): void {
    this.live = 0;
    this.next = 0;
    this.mesh.count = 0;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}
