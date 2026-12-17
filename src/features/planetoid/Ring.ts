import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { PL } from './config';

const _e1 = new THREE.Vector3();
const _e2 = new THREE.Vector3();
const _p = new THREE.Vector3();
const _col = new THREE.Color();
const HOT = [0xffb36a, 0xff7a3a, 0xffe39a];
const COLD = [0xd8dce6, 0xa9b0bf, 0xfff4e0, 0x8fd0ec, 0xc9b8e8];

/**
 * T2-N14 · the glittering debris ring: a pool of small shards on pure circular Kepler orbits (no physics) around the
 * planet centre, ONE instanced draw. Each big explosion near the planet seeds a cloud at its spot; differential rotation
 * (inner shards orbit faster) smears it into a ring within a minute or two; radii decay slowly and shards that sink
 * under 1.02 R are recycled. Planet frame per shard: radius, angle, angular speed, its orbit plane (ring plane ± a
 * little), spin axis / rate, size. The mesh sits at the planet centre (posed every frame: origin-shift free).
 */
export class Ring {
  readonly mesh: THREE.InstancedMesh;
  private cap: number;
  private n = 0;
  private r: Float32Array;
  private th: Float32Array;
  private w: Float32Array;
  /** Orbit plane basis per shard: e1 (3), e2 (3). */
  private b: Float32Array;
  /** Spin axis (3) + rate + size + age. */
  private sp: Float32Array;
  private hot: Float32Array;
  private time = 0;
  private dirtyCol = false;
  private R = 250;
  private gm = 1;

  constructor(private ctx: GameContext) {
    this.cap = ctx.quality.isMobile ? PL.ring.fragmentsPhone : PL.ring.fragments;
    const geo = new THREE.TetrahedronGeometry(1, 0);
    const mat = sharedMaterial('planetoid.ring', () => {
      const m = new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 0.55, roughness: 0.28, emissive: 0x222018, flatShading: true });
      m.name = 'planetoid.ring';
      return m;
    });
    this.mesh = new THREE.InstancedMesh(geo, mat, this.cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.userData.owner = 'planetoid';
    this.mesh.userData.noOriginShift = true;
    this.mesh.name = 'planetoid.ring';
    this.mesh.setColorAt(0, _col.setHex(0xffffff));
    this.r = new Float32Array(this.cap);
    this.th = new Float32Array(this.cap);
    this.w = new Float32Array(this.cap);
    this.b = new Float32Array(this.cap * 6);
    this.sp = new Float32Array(this.cap * 6);
    this.hot = new Float32Array(this.cap);
  }

  get count(): number {
    return this.n;
  }

  /** New planet: R and its GM (g R²). Clears the ring. */
  reset(R: number, g: number): void {
    this.R = R;
    this.gm = g * R * R;
    this.clear();
  }

  clear(): void {
    this.n = 0;
    this.mesh.count = 0;
  }

  /**
   * A cloud of `count` shards at planet-frame point p (m from the centre), spread `spread` rad along the orbit,
   * in the ring plane `n` (± tilt jitter). Radii from max(1.08 R, |p|) outward.
   */
  seed(p: THREE.Vector3, count: number, n: THREE.Vector3, spread = 0.35, hotK = 0.6): number {
    let made = 0;
    const R = this.R;
    const d = Math.max(R * 1.08, Math.min(R * 2.4, p.length()));
    // the cloud's angle in the ring plane
    _e1.copy(Math.abs(n.y) < 0.95 ? _p.set(0, 1, 0) : _p.set(1, 0, 0)).cross(n).normalize();
    _e2.crossVectors(n, _e1);
    const a0 = Math.atan2(p.dot(_e2), p.dot(_e1));
    for (let k = 0; k < count; k++) {
      let i = this.n;
      if (i >= this.cap) {
        // full: overwrite a random old shard
        i = Math.floor(Math.random() * this.cap);
      } else this.n++;
      const r = d * (0.94 + Math.random() * 0.22) + (Math.random() - 0.5) * R * 0.08;
      this.r[i] = r;
      this.th[i] = a0 + (Math.random() - 0.5) * spread * 2;
      this.w[i] = Math.sqrt(this.gm / (r * r * r));
      // plane = ring plane tilted a few degrees
      const tx = (Math.random() - 0.5) * 0.08, tz = (Math.random() - 0.5) * 0.08;
      _p.set(n.x + tx, n.y, n.z + tz).normalize();
      _e1.copy(Math.abs(_p.y) < 0.95 ? _e2.set(0, 1, 0) : _e2.set(1, 0, 0)).cross(_p).normalize();
      _e2.crossVectors(_p, _e1);
      const o = i * 6;
      this.b[o] = _e1.x;
      this.b[o + 1] = _e1.y;
      this.b[o + 2] = _e1.z;
      this.b[o + 3] = _e2.x;
      this.b[o + 4] = _e2.y;
      this.b[o + 5] = _e2.z;
      const ax = Math.random() - 0.5, ay = Math.random() - 0.5, az = Math.random() - 0.5;
      const al = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
      this.sp[o] = ax / al;
      this.sp[o + 1] = ay / al;
      this.sp[o + 2] = az / al;
      this.sp[o + 3] = 0.5 + Math.random() * 3;
      this.sp[o + 4] = (0.25 + Math.random() * Math.random() * 1.6) * Math.min(1.8, R / 250);
      this.sp[o + 5] = this.time;
      const hot = Math.random() < hotK;
      this.hot[i] = hot ? 1 : 0;
      _col.setHex(hot ? HOT[k % HOT.length] : COLD[k % COLD.length]);
      this.mesh.setColorAt(i, _col);
      made++;
    }
    this.mesh.count = this.n;
    this.dirtyCol = true;
    return made;
  }

  /** Advance the orbits (game time) and write the matrices; the mesh sits at the planet centre. */
  update(dt: number, centre: THREE.Vector3): void {
    this.time += dt;
    this.mesh.position.copy(centre);
    if (!this.n) return;
    const arr = this.mesh.instanceMatrix.array as Float32Array;
    const decay = 1 - PL.ring.drag * dt * 0.6;
    const R = this.R;
    let n = this.n;
    for (let i = 0; i < n; i++) {
      let r = this.r[i] * decay;
      if (r < R * 1.02) {
        // sunk: recycle (move the last shard here)
        n--;
        if (i !== n) this.move(n, i);
        i--;
        continue;
      }
      this.r[i] = r;
      const w = Math.sqrt(this.gm / (r * r * r));
      this.w[i] = w;
      const th = (this.th[i] += w * dt);
      const o = i * 6;
      const c = Math.cos(th), s = Math.sin(th);
      const px = (this.b[o] * c + this.b[o + 3] * s) * r;
      const py = (this.b[o + 1] * c + this.b[o + 4] * s) * r;
      const pz = (this.b[o + 2] * c + this.b[o + 5] * s) * r;
      // rotation: axis-angle → matrix (scaled)
      const ang = this.sp[o + 3] * this.time;
      const ax = this.sp[o], ay = this.sp[o + 1], az = this.sp[o + 2];
      const sc = this.sp[o + 4];
      const ca = Math.cos(ang), sa = Math.sin(ang), t = 1 - ca;
      const m = i * 16;
      arr[m] = (t * ax * ax + ca) * sc;
      arr[m + 1] = (t * ax * ay + sa * az) * sc;
      arr[m + 2] = (t * ax * az - sa * ay) * sc;
      arr[m + 3] = 0;
      arr[m + 4] = (t * ax * ay - sa * az) * sc;
      arr[m + 5] = (t * ay * ay + ca) * sc;
      arr[m + 6] = (t * ay * az + sa * ax) * sc;
      arr[m + 7] = 0;
      arr[m + 8] = (t * ax * az + sa * ay) * sc;
      arr[m + 9] = (t * ay * az - sa * ax) * sc;
      arr[m + 10] = (t * az * az + ca) * sc;
      arr[m + 11] = 0;
      arr[m + 12] = px;
      arr[m + 13] = py;
      arr[m + 14] = pz;
      arr[m + 15] = 1;
      r = 0;
    }
    if (n !== this.n) {
      this.n = n;
      this.mesh.count = n;
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.dirtyCol && this.mesh.instanceColor) {
      this.mesh.instanceColor.needsUpdate = true;
      this.dirtyCol = false;
    }
  }

  private move(from: number, to: number): void {
    this.r[to] = this.r[from];
    this.th[to] = this.th[from];
    this.w[to] = this.w[from];
    this.hot[to] = this.hot[from];
    for (let k = 0; k < 6; k++) {
      this.b[to * 6 + k] = this.b[from * 6 + k];
      this.sp[to * 6 + k] = this.sp[from * 6 + k];
    }
    const ic = this.mesh.instanceColor;
    if (ic) {
      const a = ic.array as Float32Array;
      a[to * 3] = a[from * 3];
      a[to * 3 + 1] = a[from * 3 + 1];
      a[to * 3 + 2] = a[from * 3 + 2];
      this.dirtyCol = true;
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}
