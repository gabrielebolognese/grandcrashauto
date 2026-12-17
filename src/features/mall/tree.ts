import * as THREE from 'three';
import { sharedStandard } from '../../core/materials';
import { inSlab, surfaceBelow, type MallLayout } from './gen';
import { baubleSpots } from './shell';
import { MALL } from './config';

/**
 * T5-N05 · the 28 m festive tree: one movers instance (trunk + 6 tiers + star) + instanced glass baubles. Topple = a
 * kinematic hinge fall about the base toward the push (rod dynamics, ~2.5 s) until the trunk meets a slab edge or the
 * floor; the vault panes it brushes on the way burst. On impact the baubles let go: analytic bouncing spheres that roll
 * down slopes (escalators) and burst on their 2nd hard bounce (tinkle + a tiny shard burst).
 */

const L = 27.5;
const BAUBLE_COLORS = [0xd7263d, 0xffd166, 0xdfe6ee, 0x3a86ff, 0xff7ac8];
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

export interface TreeHost {
  readonly m: MallLayout;
  walkAlive(f: number, side: number, k: number): boolean;
  /** the tree's movers instance matrix (mall-local) */
  setTreeMatrix(m: THREE.Matrix4): void;
  /** vault panes near a mall-local point burst (the falling tree brushes the barrel) */
  vaultHit(x: number, y: number, z: number): void;
  /** the trunk hit something (mall-local contact point, speed m/s) */
  treeImpact(x: number, y: number, z: number, speed: number): void;
  /** a bauble burst (mall-local) */
  baubleBurst(x: number, y: number, z: number, color: number): void;
  /** the trunk collider on / off */
  trunkCollider(on: boolean): void;
}

export class Tree {
  readonly baubles: THREE.InstancedMesh;
  readonly n: number;
  private spots: Float32Array;
  private col: Uint32Array;
  state: 0 | 1 | 2 = 0;
  theta = 0;
  private omega = 0;
  private dx = 0;
  private dz = 1;
  private loose: Uint8Array;
  private bp: Float32Array;
  private bv: Float32Array;
  private hits: Uint8Array;
  private nLoose = 0;
  burst = 0;
  readonly bx: number;
  readonly bz: number;
  private walk: (f: number, s: number, k: number) => boolean;

  constructor(private host: TreeHost, parent: THREE.Object3D, n: number, seed: number) {
    const t = host.m.tree!;
    this.bx = t.x;
    this.bz = t.z;
    this.n = n;
    this.spots = baubleSpots(n, seed);
    this.col = new Uint32Array(n);
    this.loose = new Uint8Array(n);
    this.bp = new Float32Array(n * 3);
    this.bv = new Float32Array(n * 3);
    this.hits = new Uint8Array(n);
    this.walk = (f, s, k) => host.walkAlive(f, s, k);
    const geo = new THREE.IcosahedronGeometry(0.3, 0);
    const mat = sharedStandard({ color: 0xffffff, roughness: 0.16, metalness: 0.6 });
    const im = new THREE.InstancedMesh(geo, mat, n);
    im.name = 'mall-baubles';
    im.userData.owner = 'mall';
    im.frustumCulled = false;
    for (let i = 0; i < n; i++) {
      this.col[i] = BAUBLE_COLORS[i % BAUBLE_COLORS.length];
      im.setColorAt(i, _c.setHex(this.col[i]));
    }
    this.baubles = im;
    parent.add(im);
    this.pose();
  }

  get standing(): boolean {
    return this.state === 0;
  }

  /** Topple away along the horizontal direction (dx, dz) (mall-local). */
  topple(dx: number, dz: number): boolean {
    if (this.state !== 0) return false;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d < 1e-4) return false;
    this.dx = dx / d;
    this.dz = dz / d;
    this.state = 1;
    this.theta = 0.04;
    this.omega = 0.45;
    this.host.trunkCollider(false);
    return true;
  }

  /** Tree frame (mall-local) into _m. */
  private frame(): THREE.Matrix4 {
    _a.set(this.dz, 0, -this.dx);
    _q.setFromAxisAngle(_a, this.theta);
    _p.set(this.bx, 0, this.bz);
    return _m.compose(_p, _q, _s.set(1, 1, 1));
  }

  private pose(): void {
    const F = this.frame();
    this.host.setTreeMatrix(F);
    const im = this.baubles;
    for (let i = 0; i < this.n; i++) {
      if (this.loose[i]) continue;
      _m2.makeTranslation(this.spots[i * 3], this.spots[i * 3 + 1], this.spots[i * 3 + 2]).premultiply(F);
      im.setMatrixAt(i, _m2);
    }
    im.instanceMatrix.needsUpdate = true;
  }

  restore(): void {
    this.state = 0;
    this.theta = 0;
    this.omega = 0;
    this.loose.fill(0);
    this.hits.fill(0);
    this.nLoose = 0;
    this.burst = 0;
    this.pose();
    this.host.trunkCollider(true);
  }

  update(dt: number): void {
    if (this.state === 1) this.fall(Math.min(dt, 1 / 30));
    if (this.nLoose > 0) this.loosen(Math.min(dt, 1 / 30));
  }

  private fall(h: number): void {
    const k = (3 * 9.81) / (2 * L) * (2.5 / Math.max(0.5, MALL.treeFall));
    this.omega += k * Math.sin(this.theta) * h;
    const prev = this.theta;
    this.theta = Math.min(Math.PI / 2, this.theta + this.omega * h);
    const m = this.host.m;
    const roofY = m.floors * m.FH;
    let hit = -1;
    let hx = 0, hy = 0, hz = 0;
    const st = Math.sin(this.theta), ct = Math.cos(this.theta);
    for (let s = 0.3; s <= 1.0001; s += 0.1) {
      const r = s * L;
      const x = this.bx + this.dx * st * r, y = ct * r, z = this.bz + this.dz * st * r;
      if (y > roofY && Math.abs(x) < m.aw && Math.abs(z) < m.al) {
        const u = x / m.aw, v = (y - roofY) / m.vaultH;
        if (u * u + v * v > 0.85) this.host.vaultHit(x, y, z);
      }
      if (y < 0.4 || inSlab(m, x, y, z, this.walk, m.floors - 1)) {
        hit = s;
        hx = x;
        hy = y;
        hz = z;
        break;
      }
    }
    if (this.theta >= Math.PI / 2 - 1e-3 && hit < 0) {
      hit = 1;
      hx = this.bx + this.dx * L;
      hy = 0;
      hz = this.bz + this.dz * L;
    }
    if (hit >= 0) {
      if (hit < 0.95 && prev > 0.05) this.theta = prev;
      const speed = this.omega * hit * L;
      this.state = 2;
      this.pose();
      this.host.treeImpact(hx, hy, hz, speed);
      this.release();
      this.omega = 0;
      return;
    }
    this.pose();
  }

  /** Every bauble lets go with the tree's tangential velocity (scaled) + a scatter. */
  private release(): void {
    const F = this.frame();
    const om = this.omega * 0.55;
    for (let i = 0; i < this.n; i++) {
      if (this.loose[i]) continue;
      _p.set(this.spots[i * 3], this.spots[i * 3 + 1], this.spots[i * 3 + 2]).applyMatrix4(F);
      const o = i * 3;
      this.bp[o] = _p.x;
      this.bp[o + 1] = _p.y;
      this.bp[o + 2] = _p.z;
      const r = this.spots[i * 3 + 1];
      this.bv[o] = this.dx * om * r * Math.cos(this.theta) + (Math.random() - 0.5) * 5;
      this.bv[o + 1] = -om * r * Math.sin(this.theta) * 0.4 + Math.random() * 4;
      this.bv[o + 2] = this.dz * om * r * Math.cos(this.theta) + (Math.random() - 0.5) * 5;
      this.loose[i] = 1;
      this.nLoose++;
    }
  }

  private loosen(h: number): void {
    const m = this.host.m;
    const im = this.baubles;
    let changed = false;
    for (let i = 0; i < this.n; i++) {
      if (this.loose[i] !== 1) continue;
      const o = i * 3;
      const y0 = this.bp[o + 1];
      this.bv[o + 1] -= 9.81 * h;
      this.bp[o] += this.bv[o] * h;
      this.bp[o + 1] += this.bv[o + 1] * h;
      this.bp[o + 2] += this.bv[o + 2] * h;
      // stay inside the building shell
      if (Math.abs(this.bp[o]) > m.hx - 0.8) {
        this.bp[o] = Math.sign(this.bp[o]) * (m.hx - 0.8);
        this.bv[o] *= -0.5;
      }
      if (Math.abs(this.bp[o + 2]) > m.hz - 0.8) {
        this.bp[o + 2] = Math.sign(this.bp[o + 2]) * (m.hz - 0.8);
        this.bv[o + 2] *= -0.5;
      }
      const g = surfaceBelow(m, this.bp[o], this.bp[o + 2], y0 - 0.3, this.walk);
      if (this.bp[o + 1] - 0.3 <= g) {
        this.bp[o + 1] = g + 0.3;
        const vy = this.bv[o + 1];
        if (vy < -1.6) {
          this.hits[i]++;
          if (this.hits[i] >= 2) {
            this.loose[i] = 3;
            this.nLoose--;
            this.burst++;
            im.setMatrixAt(i, ZERO);
            changed = true;
            this.host.baubleBurst(this.bp[o], this.bp[o + 1], this.bp[o + 2], this.col[i]);
            continue;
          }
          this.bv[o + 1] = -vy * 0.45;
          this.bv[o] *= 0.8;
          this.bv[o + 2] *= 0.8;
        } else {
          this.bv[o + 1] = 0;
          // roll: downhill along the surface gradient (escalators), rolling friction
          const gx = surfaceBelow(m, this.bp[o] + 0.4, this.bp[o + 2], this.bp[o + 1], this.walk) - g;
          const gz = surfaceBelow(m, this.bp[o], this.bp[o + 2] + 0.4, this.bp[o + 1], this.walk) - g;
          const sx = Math.abs(gx) < 0.5 ? gx / 0.4 : 0, sz = Math.abs(gz) < 0.5 ? gz / 0.4 : 0;
          this.bv[o] += -sx * 9.81 * 0.55 * h;
          this.bv[o + 2] += -sz * 9.81 * 0.55 * h;
          const f = Math.max(0, 1 - 0.9 * h);
          this.bv[o] *= f;
          this.bv[o + 2] *= f;
          if (sx === 0 && sz === 0 && this.bv[o] * this.bv[o] + this.bv[o + 2] * this.bv[o + 2] < 0.04) {
            this.loose[i] = 2;
            this.nLoose--;
          }
        }
      }
      if (this.bp[o + 1] < -40) {
        this.loose[i] = 3;
        this.nLoose--;
      }
      im.setMatrixAt(i, _m2.makeTranslation(this.bp[o], this.bp[o + 1], this.bp[o + 2]));
      changed = true;
    }
    if (changed) im.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.baubles.removeFromParent();
    this.baubles.geometry.dispose();
    this.baubles.dispose();
  }
}
