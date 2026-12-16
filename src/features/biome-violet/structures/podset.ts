import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import { CFG } from '../config';
import type { Pods } from '../pods';
import { violetMaterials } from './kit';

/**
 * B14-b · Glowing lantern pods of a structure (walkway bridges and platforms, lodge deck lamps, dome tanks): ONE
 * InstancedMesh (the shared pod geometry, glow material, gold pod glow code), positions LOCAL (bridge pods follow
 * their rope nodes every frame through `setPos`). A pod pops like the forest's bloom pods (the same firework through
 * `Pods.firework`: sparks, pollen, neon flash, a 6 m D01 blast) and sets off the pods within `neighbour` m after
 * 0.15–0.4 s, and the lantern trees around (the grove). Triggers: weapon rays, D01 hits on the structure, the player
 * brushing past, the chain. A popped pod is "spent" (negative instance tint: the glow shader collapses it).
 */

const _c = new THREE.Color();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();

export class PodSet {
  readonly mesh: THREE.InstancedMesh;
  readonly count: number;
  private x: Float32Array;
  private y: Float32Array;
  private z: Float32Array;
  private size: Float32Array;
  /** 0 alive · 1 queued · 2 popped. */
  private state: Uint8Array;
  private due: Float32Array;
  private chainOf: Int32Array;
  private time = 0;
  private dirty = true;
  private queued = 0;
  popped = 0;

  constructor(
    private ctx: GameContext,
    private pods: Pods,
    count: number,
    anchor: THREE.Vector3,
    name: string,
  ) {
    this.count = count;
    const M = violetMaterials(ctx);
    const mesh = new THREE.InstancedMesh(M.pod, M.glow, Math.max(1, count));
    mesh.name = name;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.userData.owner = 'violet';
    mesh.position.copy(anchor);
    this.x = new Float32Array(count);
    this.y = new Float32Array(count);
    this.z = new Float32Array(count);
    this.size = new Float32Array(count).fill(0.32);
    this.state = new Uint8Array(count);
    this.due = new Float32Array(count);
    this.chainOf = new Int32Array(count);
    for (let i = 0; i < count; i++) mesh.setColorAt(i, _c.setRGB(1, 0.96, 0.9));
    mesh.count = count;
    this.mesh = mesh;
    ctx.engine.scene.add(mesh);
  }

  /** Place pod i (LOCAL) with a radius. */
  setPos(i: number, x: number, y: number, z: number, size?: number): void {
    this.x[i] = x;
    this.y[i] = y;
    this.z[i] = z;
    if (size !== undefined) this.size[i] = size;
    this.dirty = true;
  }

  pos(i: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.x[i], this.y[i], this.z[i]);
  }

  alive(i: number): boolean {
    return this.state[i] === 0;
  }

  /** Queue pod i to pop after `delay` s (chain id 0 = a new chain at the pop). */
  queue(i: number, delay: number, chain = 0): boolean {
    if (i < 0 || i >= this.count || this.state[i] !== 0) return false;
    this.state[i] = 1;
    this.due[i] = this.time + delay;
    this.chainOf[i] = chain;
    this.queued++;
    return true;
  }

  /** The nearest live pod within `reach` m of a LOCAL point pops (returns its index or −1). */
  popNear(x: number, y: number, z: number, reach: number, delay = 0): number {
    let best = -1;
    let bd = reach * reach;
    for (let i = 0; i < this.count; i++) {
      if (this.state[i] !== 0) continue;
      const d = (this.x[i] - x) ** 2 + (this.y[i] - y) ** 2 + (this.z[i] - z) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best >= 0) this.queue(best, delay);
    return best;
  }

  /** Every live pod within `r` m of a LOCAL point (a blast): delays by distance. Returns pods queued. */
  blast(x: number, y: number, z: number, r: number): number {
    let n = 0;
    for (let i = 0; i < this.count; i++) {
      if (this.state[i] !== 0) continue;
      const d2 = (this.x[i] - x) ** 2 + (this.y[i] - y) ** 2 + (this.z[i] - z) ** 2;
      if (d2 > r * r) continue;
      if (this.queue(i, 0.05 + Math.sqrt(d2) / 340)) n++;
    }
    return n;
  }

  /** The first live pod a ray (LOCAL origin, unit dir) passes within `rad` m, within `max` m: pops it. */
  ray(o: THREE.Vector3, d: THREE.Vector3, max: number, rad: number): boolean {
    let bt = max;
    let bi = -1;
    for (let i = 0; i < this.count; i++) {
      if (this.state[i] !== 0) continue;
      const tx = this.x[i] - o.x;
      const ty = this.y[i] - o.y;
      const tz = this.z[i] - o.z;
      const t = tx * d.x + ty * d.y + tz * d.z;
      if (t < 0 || t >= bt) continue;
      const ex = tx - d.x * t;
      const ey = ty - d.y * t;
      const ez = tz - d.z * t;
      const r = rad + this.size[i];
      if (ex * ex + ey * ey + ez * ez > r * r) continue;
      bt = t;
      bi = i;
    }
    if (bi < 0) return false;
    this.queue(bi, bt / 900);
    return true;
  }

  /** Pops that are due (game time), the chain to the neighbours, matrices when something moved. */
  update(dt: number): void {
    this.time += dt;
    if (this.queued > 0) {
      const P = CFG.pods;
      for (let i = 0; i < this.count; i++) {
        if (this.state[i] !== 1 || this.due[i] > this.time) continue;
        this.state[i] = 2;
        this.queued--;
        this.popped++;
        this.mesh.setColorAt(i, _c.setRGB(-0.6, -0.55, -0.7));
        if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
        const chain = this.pods.firework(this.x[i], this.y[i], this.z[i], this.chainOf[i], this.popped <= 1);
        // the neighbours on this structure follow
        const r2 = P.neighbour * P.neighbour;
        let near = 0;
        for (let j = 0; j < this.count && near < 3; j++) {
          if (this.state[j] !== 0) continue;
          const d2 = (this.x[j] - this.x[i]) ** 2 + (this.y[j] - this.y[i]) ** 2 + (this.z[j] - this.z[i]) ** 2;
          if (d2 > r2) continue;
          const D = P.delay;
          if (this.queue(j, D[0] + (D[1] - D[0]) * Math.random(), chain)) near++;
        }
        break; // one pop per frame: a chain crackles
      }
    }
    if (this.dirty) {
      this.dirty = false;
      const ox = this.mesh.position.x;
      const oy = this.mesh.position.y;
      const oz = this.mesh.position.z;
      for (let i = 0; i < this.count; i++) {
        const s = this.size[i];
        _m.compose(_v.set(this.x[i] - ox, this.y[i] - oy, this.z[i] - oz), _q.identity(), _s.set(s, s, s));
        this.mesh.setMatrixAt(i, _m);
      }
      this.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  /** Every pod back (world restore). */
  restore(): void {
    for (let i = 0; i < this.count; i++) {
      this.state[i] = 0;
      this.mesh.setColorAt(i, _c.setRGB(1, 0.96, 0.9));
    }
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    this.queued = 0;
    this.popped = 0;
  }

  /** Floating origin: positions are LOCAL (the mesh itself is moved by core). */
  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.count; i++) {
      this.x[i] -= dx;
      this.z[i] -= dz;
    }
  }

  get live(): number {
    let n = 0;
    for (let i = 0; i < this.count; i++) if (this.state[i] === 0) n++;
    return n;
  }

  setVisible(on: boolean): void {
    this.mesh.visible = on;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}
