import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import { violetMaterials } from './kit';

/**
 * B14-b · Shatterable glass panes of a structure (lodge walls, dome panels): ONE InstancedMesh with the shared
 * see-through glass material (fresnel alpha, the instance tint glows at night: lit interiors). A pane = an instance
 * (rest matrix relative to the mesh, LOCAL world centre kept for FX). `shatter(i)` hides it and throws glass: fx
 * shards + D01 debris slivers flying away from the hit. Groups (dome sectors) shatter together.
 */

const _m = new THREE.Matrix4();
const _c = new THREE.Color();
const _v = new THREE.Vector3();
const _h = new THREE.Vector3();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

export class GlassPanes {
  readonly mesh: THREE.InstancedMesh;
  private rest: THREE.Matrix4[] = [];
  /** LOCAL world centre + size (m) per pane. */
  private cx: Float32Array;
  private cy: Float32Array;
  private cz: Float32Array;
  private size: Float32Array;
  private tint: Float32Array;
  private alive: Uint8Array;
  /** Group of each pane (−1 = none). */
  readonly group: Int16Array;
  n = 0;
  broken = 0;
  private dirty = false;

  constructor(
    private ctx: GameContext,
    geometry: THREE.BufferGeometry,
    readonly cap: number,
    anchor: THREE.Vector3,
    name: string,
  ) {
    const M = violetMaterials(ctx);
    const mesh = new THREE.InstancedMesh(geometry, M.glass, Math.max(1, cap));
    mesh.name = name;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.renderOrder = 2;
    mesh.userData.owner = 'violet';
    mesh.position.copy(anchor);
    mesh.count = 0;
    this.mesh = mesh;
    this.cx = new Float32Array(cap);
    this.cy = new Float32Array(cap);
    this.cz = new Float32Array(cap);
    this.size = new Float32Array(cap);
    this.tint = new Float32Array(cap * 3);
    this.alive = new Uint8Array(cap);
    this.group = new Int16Array(cap).fill(-1);
    ctx.engine.scene.add(mesh);
  }

  /** Add a pane: its LOCAL world matrix (the geometry's unit shape → the pane), centre, size, tint, group. */
  add(world: THREE.Matrix4, cx: number, cy: number, cz: number, size: number, tint: number, group = -1): number {
    if (this.n >= this.cap) return -1;
    const i = this.n++;
    const r = world.clone();
    r.elements[12] -= this.mesh.position.x;
    r.elements[13] -= this.mesh.position.y;
    r.elements[14] -= this.mesh.position.z;
    this.rest[i] = r;
    this.mesh.setMatrixAt(i, r);
    _c.set(tint);
    this.tint[i * 3] = _c.r;
    this.tint[i * 3 + 1] = _c.g;
    this.tint[i * 3 + 2] = _c.b;
    this.mesh.setColorAt(i, _c);
    this.cx[i] = cx;
    this.cy[i] = cy;
    this.cz[i] = cz;
    this.size[i] = size;
    this.alive[i] = 1;
    this.group[i] = group;
    this.mesh.count = this.n;
    this.dirty = true;
    return i;
  }

  isAlive(i: number): boolean {
    return this.alive[i] === 1;
  }

  centre(i: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.cx[i], this.cy[i], this.cz[i]);
  }

  /** Shatter pane i: shards fly away from `from` (LOCAL; null = outward from nowhere in particular). */
  shatter(i: number, from: THREE.Vector3 | null, fx = true): boolean {
    if (i < 0 || i >= this.n || !this.alive[i]) return false;
    this.alive[i] = 0;
    this.broken++;
    this.mesh.setMatrixAt(i, ZERO);
    this.dirty = true;
    if (!fx) return true;
    const ctx = this.ctx;
    _v.set(this.cx[i], this.cy[i], this.cz[i]);
    const s = this.size[i];
    ctx.fx.glassShards(_v, Math.max(4, Math.min(18, Math.round(s * 3))));
    const D = ctx.damage?.debris;
    if (D) {
      _h.copy(_v);
      if (from) _h.sub(from).normalize().multiplyScalar(7 + Math.random() * 6);
      else _h.set(Math.random() - 0.5, 0.6, Math.random() - 0.5).multiplyScalar(6);
      D.burst(_v, { count: Math.max(2, Math.min(6, Math.round(s))), size: 0.35, look: 'glass', velocity: _h, speed: 4 });
    }
    return true;
  }

  /** Every pane of a group shatters (staggering is the caller's business). */
  shatterGroup(g: number, from: THREE.Vector3 | null): number {
    let n = 0;
    for (let i = 0; i < this.n; i++) if (this.group[i] === g && this.shatter(i, from, n < 4)) n++;
    return n;
  }

  /** Every pane within r m of a LOCAL point. */
  shatterNear(p: THREE.Vector3, r: number): number {
    let n = 0;
    for (let i = 0; i < this.n; i++) {
      if (!this.alive[i]) continue;
      const d2 = (this.cx[i] - p.x) ** 2 + (this.cy[i] - p.y) ** 2 + (this.cz[i] - p.z) ** 2;
      if (d2 < (r + this.size[i] * 0.5) ** 2 && this.shatter(i, p, n < 8)) n++;
    }
    return n;
  }

  /** The first live pane a ray (LOCAL origin, unit dir) passes within its size, within max m → index or −1. */
  rayPane(o: THREE.Vector3, d: THREE.Vector3, max: number): number {
    let bt = max;
    let bi = -1;
    for (let i = 0; i < this.n; i++) {
      if (!this.alive[i]) continue;
      const tx = this.cx[i] - o.x, ty = this.cy[i] - o.y, tz = this.cz[i] - o.z;
      const t = tx * d.x + ty * d.y + tz * d.z;
      if (t < 0 || t >= bt) continue;
      const ex = tx - d.x * t, ey = ty - d.y * t, ez = tz - d.z * t;
      const r = this.size[i] * 0.45;
      if (ex * ex + ey * ey + ez * ez > r * r) continue;
      bt = t;
      bi = i;
    }
    return bi;
  }

  /** Every pane back. */
  restore(): void {
    for (let i = 0; i < this.n; i++) {
      this.alive[i] = 1;
      this.mesh.setMatrixAt(i, this.rest[i]);
    }
    this.broken = 0;
    this.dirty = true;
  }

  /** Move a pane (its rest pose × an extra LOCAL-space transform about `pivot`: the dome crumple). */
  transformAll(m: THREE.Matrix4 | null): void {
    for (let i = 0; i < this.n; i++) {
      if (!this.alive[i]) continue;
      if (m) _m.multiplyMatrices(m, this.rest[i]);
      else _m.copy(this.rest[i]);
      this.mesh.setMatrixAt(i, _m);
    }
    this.dirty = true;
  }

  get live(): number {
    return this.n - this.broken;
  }

  update(): void {
    if (!this.dirty) return;
    this.dirty = false;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  setVisible(on: boolean): void {
    this.mesh.visible = on;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}
