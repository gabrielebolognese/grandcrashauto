import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { sharedStandard } from '../../core/materials';
import { GCFG } from './config';

/**
 * T7-N06 · brass rain: the ejected casings of every Gyre gun in ONE InstancedMesh (512 desktop / 128 phone). No
 * physics: each casing falls with air drag (terminal ~38 m/s), tumbling, until the ground height sampled once when it
 * left the port (the gunship's own ground sample). LOCAL Float32Arrays shifted in the originShift handler (the mesh
 * itself is flagged noOriginShift).
 */

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();

export class Brass {
  readonly mesh: THREE.InstancedMesh;
  private cap: number;
  private head = 0;
  private live = 0;
  private alive: Uint8Array;
  private px: Float32Array;
  private py: Float32Array;
  private pz: Float32Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private vz: Float32Array;
  private gy: Float32Array;
  private size: Float32Array;
  private spin: Float32Array;
  private age: Float32Array;
  private geo: THREE.BufferGeometry;
  private dirty = false;
  private off: () => void;

  constructor(private ctx: GameContext) {
    const phone = ctx.quality.isMobile || ctx.quality.level === 'low';
    this.cap = phone ? GCFG.brassPhone : GCFG.brassDesktop;
    const n = this.cap;
    this.alive = new Uint8Array(n);
    this.px = new Float32Array(n);
    this.py = new Float32Array(n);
    this.pz = new Float32Array(n);
    this.vx = new Float32Array(n);
    this.vy = new Float32Array(n);
    this.vz = new Float32Array(n);
    this.gy = new Float32Array(n);
    this.size = new Float32Array(n);
    this.spin = new Float32Array(n);
    this.age = new Float32Array(n);
    // a casing: a short open-ended tube with a rim (big enough to glint from the outside view)
    this.geo = new THREE.CylinderGeometry(0.5, 0.5, 2.6, 6, 1, false);
    const mat = sharedStandard({ color: 0xd9a843, roughness: 0.22, metalness: 1, emissive: 0x3a2808 });
    this.mesh = new THREE.InstancedMesh(this.geo, mat, n);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'gyre';
    this.mesh.name = 'gyre-brass';
    ctx.engine.scene.add(this.mesh);
    const h = (e: { delta: THREE.Vector3 }) => {
      for (let i = 0; i < n; i++) {
        if (!this.alive[i]) continue;
        this.px[i] -= e.delta.x;
        this.pz[i] -= e.delta.z;
      }
    };
    this.off = ctx.events.on('originShift', h);
  }

  /** One casing out of a port: LOCAL position, the plane's velocity + a kick out to the left / down, its calibre (m). */
  emit(x: number, y: number, z: number, vx: number, vy: number, vz: number, calibre: number, groundY: number): void {
    const i = this.head;
    this.head = (this.head + 1) % this.cap;
    if (!this.alive[i]) this.live++;
    this.alive[i] = 1;
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.gy[i] = groundY;
    this.size[i] = calibre;
    this.spin[i] = Math.random() * 100;
    this.age[i] = 0;
  }

  update(dt: number): void {
    if (!this.live) {
      if (this.mesh.count) this.mesh.count = 0;
      return;
    }
    const g = CONFIG.physics.gravity || -9.81;
    const k = Math.exp(-dt * 0.26); // drag: terminal ≈ 38 m/s
    const n = this.cap;
    let c = 0;
    for (let i = 0; i < n; i++) {
      if (!this.alive[i]) continue;
      this.age[i] += dt;
      this.vy[i] = (this.vy[i] + g * dt) * k;
      this.vx[i] *= k;
      this.vz[i] *= k;
      this.px[i] += this.vx[i] * dt;
      this.py[i] += this.vy[i] * dt;
      this.pz[i] += this.vz[i] * dt;
      if (this.py[i] <= this.gy[i] || this.age[i] > 90) {
        this.alive[i] = 0;
        this.live--;
        continue;
      }
      const t = this.age[i] * 9 + this.spin[i];
      _e.set(t, t * 0.7, t * 1.3);
      _q.setFromEuler(_e);
      const s = this.size[i];
      _s.set(s, s, s);
      _p.set(this.px[i], this.py[i], this.pz[i]);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(c++, _m);
    }
    this.mesh.count = c;
    if (c) this.mesh.instanceMatrix.needsUpdate = true;
    this.dirty = c > 0;
  }

  get count(): number {
    return this.live;
  }

  clear(): void {
    this.alive.fill(0);
    this.live = 0;
    this.mesh.count = 0;
    void this.dirty;
  }

  dispose(): void {
    this.off();
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mesh.dispose();
  }
}
