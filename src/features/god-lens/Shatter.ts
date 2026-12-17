import * as THREE from 'three';
import { G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { paneGeometry, paneMaterial } from './Looks';

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _q = new THREE.Quaternion();
const _d = new THREE.Vector3();
const _e = new THREE.Euler();
const _n = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const ROOF = groups(G.ALL, G.WORLD);

export interface PaneLand {
  (i: number, at: THREE.Vector3, size: number, roof: boolean, speed: number): void;
}

/**
 * T2-N21 · the lens as pre-cut panes. ONE instanced mesh: intact, the annular-sector panes tile the disc (rest matrices
 * in the disc frame, the mesh carries the lens pose); shattered, each pane is its own falling slab (ballistic + quadratic
 * drag + flutter, integrated here: 60 Rapier bodies falling 1.2 km would tunnel through heightfields at 80 m/s and cost a
 * second of physics for nothing to hit up there), staggered ground / roof checks, landing → the callback (shards, crush
 * damage, a glass mark). Rings of 6/12/18/24 sectors (phones 4/8/12) with slanted, jittered seams.
 */
export class Panes {
  readonly mesh: THREE.InstancedMesh;
  readonly n: number;
  /** Rest centroid (disc frame) + size per pane. */
  private readonly cx: Float32Array;
  private readonly cz: Float32Array;
  readonly size: Float32Array;
  readonly hue: Float32Array;
  // sim (LOCAL)
  readonly alive: Uint8Array;
  readonly px: Float32Array;
  readonly py: Float32Array;
  readonly pz: Float32Array;
  readonly vx: Float32Array;
  readonly vy: Float32Array;
  readonly vz: Float32Array;
  private readonly wx: Float32Array;
  private readonly wy: Float32Array;
  private readonly wz: Float32Array;
  readonly q: THREE.Quaternion[] = [];
  private readonly age: Float32Array;
  private frame = 0;
  live = 0;
  shattered = false;

  constructor(private readonly ctx: GameContext, n: number, radius: number) {
    const rings = n <= 24 ? [4, 8, 12] : [6, 12, 18, 24];
    this.n = rings.reduce((a, b) => a + b, 0);
    const N = this.n;
    this.cx = new Float32Array(N);
    this.cz = new Float32Array(N);
    this.size = new Float32Array(N);
    this.hue = new Float32Array(N);
    this.alive = new Uint8Array(N);
    this.px = new Float32Array(N);
    this.py = new Float32Array(N);
    this.pz = new Float32Array(N);
    this.vx = new Float32Array(N);
    this.vy = new Float32Array(N);
    this.vz = new Float32Array(N);
    this.wx = new Float32Array(N);
    this.wy = new Float32Array(N);
    this.wz = new Float32Array(N);
    this.age = new Float32Array(N);
    for (let i = 0; i < N; i++) this.q.push(new THREE.Quaternion());
    const g = paneGeometry();
    const a0 = new Float32Array(N * 4);
    const a1 = new Float32Array(N * 4);
    let seed = 4242;
    const rnd = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const R = radius;
    const bounds = rings.length === 3 ? [0, 0.36, 0.7, 1] : [0, 0.27, 0.52, 0.77, 1];
    let k = 0;
    for (let ring = 0; ring < rings.length; ring++) {
      const m = rings[ring];
      const ri = bounds[ring] * R;
      const ro = bounds[ring + 1] * R;
      const off = rnd() * Math.PI * 2;
      const ein: number[] = [];
      const eout: number[] = [];
      for (let e = 0; e < m; e++) {
        ein.push(off + ((e + (rnd() - 0.5) * 0.5) / m) * Math.PI * 2);
        eout.push(off + ((e + (rnd() - 0.5) * 0.5) / m) * Math.PI * 2);
      }
      for (let e = 0; e < m; e++) {
        const i0 = ein[e];
        let i1 = ein[(e + 1) % m];
        const o0 = eout[e];
        let o1 = eout[(e + 1) % m];
        if (e === m - 1) {
          i1 += Math.PI * 2;
          o1 += Math.PI * 2;
        }
        const rm = ring === 0 ? ro * 0.62 : (ri + ro) * 0.5;
        const am = (i0 + i1 + o0 + o1) * 0.25;
        const cx = Math.cos(am) * rm;
        const cz = Math.sin(am) * rm;
        this.cx[k] = cx;
        this.cz[k] = cz;
        this.size[k] = Math.max(ro - ri, ((i1 - i0 + o1 - o0) * 0.5) * rm);
        this.hue[k] = (k * 0.137) % 1;
        a0.set([ri, ro, i0, i1], k * 4);
        a1.set([o0, o1, cx, cz], k * 4);
        k++;
      }
    }
    g.setAttribute('aP0', new THREE.InstancedBufferAttribute(a0, 4));
    g.setAttribute('aP1', new THREE.InstancedBufferAttribute(a1, 4));
    const mesh = new THREE.InstancedMesh(g, paneMaterial(), N);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.renderOrder = 4;
    mesh.name = 'lens.panes';
    mesh.userData.owner = 'lens';
    mesh.userData.noOriginShift = true;
    mesh.visible = false;
    this.mesh = mesh;
    this.restMatrices();
  }

  /** Intact: rest matrices in the disc frame. */
  restMatrices(): void {
    for (let i = 0; i < this.n; i++) {
      _m.makeTranslation(this.cx[i], 0, this.cz[i]);
      this.mesh.setMatrixAt(i, _m);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    this.shattered = false;
    this.live = 0;
    this.alive.fill(0);
  }

  /** The intact lens pose (LOCAL). */
  pose(pos: THREE.Vector3, quat: THREE.Quaternion): void {
    this.mesh.position.copy(pos);
    this.mesh.quaternion.copy(quat);
  }

  /** Break: every pane takes its world pose and flies out from the impact (LOCAL or null = the centre). */
  start(impact: THREE.Vector3 | null, impactVel: THREE.Vector3 | null): void {
    const mesh = this.mesh;
    mesh.updateMatrixWorld(true);
    const C = mesh.position;
    for (let i = 0; i < this.n; i++) {
      _p.set(this.cx[i], 0, this.cz[i]).applyMatrix4(mesh.matrixWorld);
      this.px[i] = _p.x;
      this.py[i] = _p.y;
      this.pz[i] = _p.z;
      this.q[i].copy(mesh.quaternion);
      // outward from the impact (or the centre), faster near it
      const ox = impact ? impact.x : C.x;
      const oy = impact ? impact.y : C.y;
      const oz = impact ? impact.z : C.z;
      _d.set(_p.x - ox, _p.y - oy, _p.z - oz);
      const dist = Math.max(1, _d.length());
      _d.multiplyScalar(1 / dist);
      const sp = 4 + 22 * Math.max(0, 1 - dist / 420) + Math.random() * 5;
      this.vx[i] = _d.x * sp + (impactVel ? impactVel.x * 0.15 : 0);
      this.vy[i] = _d.y * sp - 2 - Math.random() * 4 + (impactVel ? impactVel.y * 0.1 : 0);
      this.vz[i] = _d.z * sp + (impactVel ? impactVel.z * 0.15 : 0);
      this.wx[i] = (Math.random() - 0.5) * 1.6;
      this.wy[i] = (Math.random() - 0.5) * 0.8;
      this.wz[i] = (Math.random() - 0.5) * 1.6;
      this.age[i] = 0;
      this.alive[i] = 1;
    }
    this.live = this.n;
    this.shattered = true;
    mesh.position.set(0, 0, 0);
    mesh.quaternion.identity();
    this.writeMatrices();
  }

  private writeMatrices(): void {
    for (let i = 0; i < this.n; i++) {
      if (!this.alive[i]) {
        _m.makeScale(0, 0, 0);
      } else {
        _p.set(this.px[i], this.py[i], this.pz[i]);
        _m.compose(_p, this.q[i], _s);
      }
      this.mesh.setMatrixAt(i, _m);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Fall step (game dt); landings go to onLand. */
  step(dt: number, onLand: PaneLand): void {
    if (!this.shattered || this.live <= 0) return;
    this.frame++;
    const k = 0.0014;
    for (let i = 0; i < this.n; i++) {
      if (!this.alive[i]) continue;
      this.age[i] += dt;
      let vx = this.vx[i];
      let vy = this.vy[i] - 9.81 * dt;
      let vz = this.vz[i];
      const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
      const dr = Math.max(0, 1 - k * sp * dt);
      vx *= dr;
      vy *= dr;
      vz *= dr;
      // flutter: a flat slab slides sideways along its tilt
      _n.set(0, 1, 0).applyQuaternion(this.q[i]);
      const fl = Math.min(6, sp * 0.08);
      vx += _n.x * fl * dt * (1 - Math.abs(_n.y));
      vz += _n.z * fl * dt * (1 - Math.abs(_n.y));
      this.vx[i] = vx;
      this.vy[i] = vy;
      this.vz[i] = vz;
      this.px[i] += vx * dt;
      this.py[i] += vy * dt;
      this.pz[i] += vz * dt;
      _e.set(this.wx[i] * dt, this.wy[i] * dt, this.wz[i] * dt);
      _q.setFromEuler(_e);
      this.q[i].multiply(_q);
      // staggered contact checks
      if ((i + this.frame) % 3 !== 0) continue;
      const x = this.px[i];
      const y = this.py[i];
      const z = this.pz[i];
      const g = this.ground(x, z);
      const half = this.size[i] * 0.25;
      let land = false;
      let roof = false;
      if (y - half <= g + 0.5) {
        land = true;
        _p.set(x, g, z);
      } else if (y - g < 420) {
        const len = sp * dt * 3 + half + 2;
        if (sp > 0.1) {
          _d.set(vx / sp, vy / sp, vz / sp);
          _p.set(x, y, z);
          try {
            const h = this.ctx.physics.raycast(_p, _d, len, ROOF);
            if (h) {
              _p.addScaledVector(_d, h.toi);
              land = true;
              roof = _p.y > g + 3;
            }
          } catch {
            /* physics */
          }
        }
      }
      if (this.age[i] > 90) {
        land = true;
        _p.set(x, g, z);
      }
      if (land) {
        this.alive[i] = 0;
        this.live--;
        onLand(i, _p, this.size[i], roof, sp);
      }
    }
    this.writeMatrices();
    if (this.live <= 0) this.mesh.visible = false;
  }

  /** The unit normal of a falling pane. */
  normal(i: number, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(_up).applyQuaternion(this.q[i]);
  }

  shift(dx: number, dz: number): void {
    if (!this.shattered) return;
    for (let i = 0; i < this.n; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
  }

  /** Gone now (cleanup / unload). */
  clear(): void {
    this.alive.fill(0);
    this.live = 0;
    this.shattered = false;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}
