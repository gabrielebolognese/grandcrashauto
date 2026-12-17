import * as THREE from 'three';
import { GB } from '../parking/geo';
import { cyl } from './geo';
import { shellMaterial } from './cutaway';
import { MALL } from './config';

/**
 * T5-N05 · flingable mall props (food-court tables + chairs, anchor-store mannequins + clothes racks, shopping carts,
 * carousel animals): ONE BatchedMesh per owner (a mall, or a spawned cart corral), analytic bodies in the owner's local
 * frame (no Rapier): a car / blast flings them, they tumble, bounce on the surface below, carts roll on, everything
 * settles where it lands (upright or on its side). Mounted items (carousel animals) are posed by the owner until hit.
 */

export type PropKind = 'table' | 'chair' | 'cart' | 'mannequin' | 'rack' | 'animal' | 'lotcar';
export const PROP_KINDS: PropKind[] = ['table', 'chair', 'cart', 'mannequin', 'rack', 'animal', 'lotcar'];

const REST = 0, FLY = 1, MOUNT = 2, ROLL = 3;
/** reach (m, horizontal), lying half thickness (m), mass factor (fling share), ground friction (m/s²) */
const KIND = {
  table: { r: 0.6, lie: 0.38, k: 0.9, fr: 7 },
  chair: { r: 0.3, lie: 0.22, k: 1.15, fr: 7 },
  cart: { r: 0.45, lie: 0.32, k: 1.0, fr: 1.1 },
  mannequin: { r: 0.3, lie: 0.18, k: 1.1, fr: 6 },
  rack: { r: 0.6, lie: 0.3, k: 0.85, fr: 6 },
  animal: { r: 0.6, lie: 0.3, k: 1.0, fr: 6 },
  lotcar: { r: 1.5, lie: 0.8, k: 0.5, fr: 3.5 },
} as const;

function geoOf(kind: PropKind): GB {
  const g = new GB();
  switch (kind) {
    case 'table':
      cyl(g, 0, 0.72, 0, 0.62, 0.62, 0.76, 8, 0xf4efe6, true, 0xfaf6ee);
      g.box(0, 0.36, 0, 0.05, 0.36, 0.05, 0x3b404b);
      g.box(0, 0.02, 0, 0.3, 0.02, 0.3, 0x3b404b);
      break;
    case 'chair':
      g.box(0, 0.45, 0, 0.22, 0.03, 0.22, 0xff8f73);
      g.box(0, 0.72, -0.2, 0.22, 0.25, 0.03, 0xff8f73);
      g.box(0, 0.21, 0, 0.17, 0.21, 0.17, 0x3b404b);
      break;
    case 'cart':
      g.box(0, 0.75, 0.05, 0.28, 0.24, 0.42, 0xc3cad3);
      g.box(0, 0.14, 0.05, 0.26, 0.1, 0.4, 0x8a929c);
      g.box(0, 1.02, -0.42, 0.3, 0.04, 0.04, 0xd94f5c);
      break;
    case 'mannequin':
      g.box(0, 0.45, 0, 0.16, 0.45, 0.1, 0xf3f1ee);
      g.box(0, 1.2, 0, 0.21, 0.32, 0.12, 0xf3f1ee);
      g.box(0, 1.68, 0, 0.1, 0.13, 0.11, 0xf3f1ee);
      break;
    case 'rack':
      g.box(0, 0.03, 0, 0.6, 0.03, 0.25, 0x8a929c);
      g.box(0, 1.5, 0, 0.62, 0.025, 0.025, 0xc9ced6);
      g.box(0, 1.05, 0, 0.5, 0.42, 0.16, 0xffffff);
      break;
    case 'lotcar':
      g.box(0, 0.55, 0, 0.88, 0.33, 2.2, 0xffffff);
      g.box(0, 1.1, -0.15, 0.76, 0.26, 1.1, 0x2a3140);
      g.box(0, 0.24, 0, 0.92, 0.2, 1.6, 0x1d2027);
      break;
    case 'animal':
      g.box(0, 1.0, 0, 0.16, 0.2, 0.5, 0xffffff);
      g.box(0, 1.35, 0.45, 0.1, 0.24, 0.14, 0xffffff);
      g.box(0, 0.62, 0, 0.12, 0.2, 0.42, 0xffffff);
      g.box(0, 1.2, 0, 0.03, 1.2, 0.03, 0xffd166);
      break;
  }
  return g;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _e = new THREE.Euler();
const _c = new THREE.Color();
const _up = new THREE.Vector3();

export interface PropsSurface {
  /** surface top at or below y (owner-local) */
  ground(x: number, z: number, y: number): number;
  /** true = (x0,z0) → (x,z) crosses a wall at height y: the owner reflects */
  wall?(x0: number, z0: number, x: number, z: number, y: number): boolean;
}

export class Props {
  readonly batch: THREE.BatchedMesh;
  readonly cap: number;
  n = 0;
  readonly kind: Uint8Array;
  readonly state: Uint8Array;
  readonly inst: Int32Array;
  readonly p: Float32Array;
  readonly v: Float32Array;
  readonly q: Float32Array;
  readonly w: Float32Array;
  private readonly home: Float32Array;
  private readonly fly: Int32Array;
  private nFly = 0;
  private geo: number[] = [];
  private geos: THREE.BufferGeometry[] = [];
  flung = 0;
  dirty = false;
  /** lot cars hit by the last `hit()` call (the owner slows the player's car) */
  heavy = 0;

  constructor(parent: THREE.Object3D, cap: number, private surf: PropsSurface) {
    this.cap = cap;
    this.kind = new Uint8Array(cap);
    this.state = new Uint8Array(cap);
    this.inst = new Int32Array(cap);
    this.p = new Float32Array(cap * 3);
    this.v = new Float32Array(cap * 3);
    this.q = new Float32Array(cap * 4);
    this.w = new Float32Array(cap * 3);
    this.home = new Float32Array(cap * 5);
    this.fly = new Int32Array(cap);
    let verts = 0;
    for (const k of PROP_KINDS) {
      const g = geoOf(k).build();
      this.geos.push(g);
      verts += g.getAttribute('position').count;
    }
    const b = new THREE.BatchedMesh(cap + 1, verts + 16, 0, shellMaterial());
    b.name = 'mall-props';
    b.frustumCulled = false;
    b.perObjectFrustumCulled = true;
    b.sortObjects = false;
    b.castShadow = false;
    b.receiveShadow = true;
    b.userData.owner = 'mall';
    b.userData.warmup = true;
    for (const g of this.geos) this.geo.push(b.addGeometry(g));
    // a hidden instance with a colour: the batching-colour program is the one warmed
    const d = b.addInstance(this.geo[0]);
    b.setMatrixAt(d, _m.makeTranslation(0, -500, 0));
    b.setColorAt(d, _c.setRGB(1, 1, 1));
    b.setVisibleAt(d, false);
    this.batch = b;
    parent.add(b);
  }

  /** Add an item (owner-local base point, yaw); returns its index or −1. */
  add(kind: PropKind, x: number, y: number, z: number, yaw: number, color = 0xffffff, mounted = false): number {
    if (this.n >= this.cap) return -1;
    const i = this.n++;
    const k = PROP_KINDS.indexOf(kind);
    this.kind[i] = k;
    this.inst[i] = this.batch.addInstance(this.geo[k]);
    this.batch.setColorAt(this.inst[i], _c.setHex(color));
    const h = this.home;
    h[i * 5] = x;
    h[i * 5 + 1] = y;
    h[i * 5 + 2] = z;
    h[i * 5 + 3] = yaw;
    h[i * 5 + 4] = mounted ? 1 : 0;
    this.restoreOne(i);
    return i;
  }

  private restoreOne(i: number): void {
    const h = this.home;
    this.p[i * 3] = h[i * 5];
    this.p[i * 3 + 1] = h[i * 5 + 1];
    this.p[i * 3 + 2] = h[i * 5 + 2];
    this.v.fill(0, i * 3, i * 3 + 3);
    this.w.fill(0, i * 3, i * 3 + 3);
    _q.setFromAxisAngle(_up.set(0, 1, 0), h[i * 5 + 3]);
    this.q[i * 4] = _q.x;
    this.q[i * 4 + 1] = _q.y;
    this.q[i * 4 + 2] = _q.z;
    this.q[i * 4 + 3] = _q.w;
    this.state[i] = h[i * 5 + 4] ? MOUNT : REST;
    this.write(i);
  }

  restoreAll(): void {
    for (let i = 0; i < this.n; i++) this.restoreOne(i);
    this.nFly = 0;
    this.flung = 0;
  }

  isMounted(i: number): boolean {
    return this.state[i] === MOUNT;
  }

  /** Owner poses a mounted item (carousel). */
  pose(i: number, x: number, y: number, z: number, yaw: number): void {
    if (this.state[i] !== MOUNT) return;
    this.p[i * 3] = x;
    this.p[i * 3 + 1] = y;
    this.p[i * 3 + 2] = z;
    _q.setFromAxisAngle(_up.set(0, 1, 0), yaw);
    this.q[i * 4] = _q.x;
    this.q[i * 4 + 1] = _q.y;
    this.q[i * 4 + 2] = _q.z;
    this.q[i * 4 + 3] = _q.w;
    this.write(i);
  }

  private write(i: number): void {
    _p.set(this.p[i * 3], this.p[i * 3 + 1], this.p[i * 3 + 2]);
    _q.set(this.q[i * 4], this.q[i * 4 + 1], this.q[i * 4 + 2], this.q[i * 4 + 3]);
    this.batch.setMatrixAt(this.inst[i], _m.compose(_p, _q, _s));
  }

  /** Launch item i with velocity (vx, vy, vz) and a random spin. */
  launch(i: number, vx: number, vy: number, vz: number, spin: number): void {
    if (this.state[i] !== FLY && this.state[i] !== ROLL) {
      this.fly[this.nFly++] = i;
      this.flung++;
    }
    this.state[i] = FLY;
    this.v[i * 3] = vx;
    this.v[i * 3 + 1] = vy;
    this.v[i * 3 + 2] = vz;
    this.w[i * 3] = (Math.random() - 0.5) * spin;
    this.w[i * 3 + 1] = (Math.random() - 0.5) * spin;
    this.w[i * 3 + 2] = (Math.random() - 0.5) * spin;
  }

  /** A body (owner-local position + velocity, reach r) sweeps through: fling what it touches. */
  hit(px: number, py: number, pz: number, vx: number, vy: number, vz: number, r: number): number {
    const sp2 = vx * vx + vz * vz + vy * vy;
    if (sp2 < 4) return 0;
    let n = 0;
    this.heavy = 0;
    const F = MALL.fling;
    const sp = Math.sqrt(sp2);
    const gentle = Math.min(1, sp / 9);
    for (let i = 0; i < this.n; i++) {
      const s = this.state[i];
      if (s === FLY) continue;
      const K = KIND[PROP_KINDS[this.kind[i]]];
      const dx = this.p[i * 3] - px, dz = this.p[i * 3 + 2] - pz;
      const rr = r + K.r;
      if (dx * dx + dz * dz > rr * rr) continue;
      const dy = this.p[i * 3 + 1] - py;
      if (dy > 1.4 || dy < -2.2) continue;
      const d = Math.sqrt(dx * dx + dz * dz) || 1;
      const k = F * K.k * (0.75 + Math.random() * 0.4);
      const push = (2.5 + Math.random() * 2) * gentle;
      const up = (1.2 + Math.random() * 3.5) * gentle * K.k + sp * 0.08 * K.k;
      this.launch(i, vx * k + (dx / d) * push, Math.max(vy, 0) * 0.5 + up, vz * k + (dz / d) * push, (4 + sp * 0.35) * gentle);
      if (this.kind[i] === 6) this.heavy++;
      n++;
    }
    return n;
  }

  /** Blast (owner-local centre): radial launch within r. */
  blast(x: number, y: number, z: number, r: number, power: number): number {
    let n = 0;
    for (let i = 0; i < this.n; i++) {
      const dx = this.p[i * 3] - x, dy = this.p[i * 3 + 1] - y, dz = this.p[i * 3 + 2] - z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > r * r) continue;
      const d = Math.sqrt(d2) || 1;
      const f = power * (1 - d / r);
      this.launch(i, (dx / d) * f, Math.abs(dy / d) * f * 0.5 + f * 0.4 + 2, (dz / d) * f, 14);
      n++;
    }
    return n;
  }

  /** Integrate the flying / rolling items. */
  update(dt: number): void {
    if (this.nFly === 0) return;
    const h = Math.min(dt, 1 / 30);
    const B = MALL.bounce;
    for (let j = this.nFly - 1; j >= 0; j--) {
      const i = this.fly[j];
      const o = i * 3;
      const K = KIND[PROP_KINDS[this.kind[i]]];
      const x0 = this.p[o], y0 = this.p[o + 1], z0 = this.p[o + 2];
      let done = false;
      if (this.state[i] === ROLL) {
        // carts (and anything sliding): friction on the ground
        const vx = this.v[o], vz = this.v[o + 2];
        const sp = Math.sqrt(vx * vx + vz * vz);
        const ns = Math.max(0, sp - K.fr * h);
        if (ns < 0.15) done = true;
        else {
          this.v[o] = (vx / sp) * ns;
          this.v[o + 2] = (vz / sp) * ns;
          this.p[o] += this.v[o] * h;
          this.p[o + 2] += this.v[o + 2] * h;
          const g = this.surf.ground(this.p[o], this.p[o + 2], y0 + 0.5);
          if (g < y0 - 0.6) {
            this.state[i] = FLY; // rolled off an edge
          } else this.p[o + 1] = g;
          if (this.surf.wall?.(x0, z0, this.p[o], this.p[o + 2], this.p[o + 1] + 0.5)) {
            this.p[o] = x0;
            this.p[o + 2] = z0;
            this.v[o] *= -0.4;
            this.v[o + 2] *= -0.4;
          }
          // spin with the roll (yaw drift)
          _q.set(this.q[i * 4], this.q[i * 4 + 1], this.q[i * 4 + 2], this.q[i * 4 + 3]);
          _q2.setFromAxisAngle(_up.set(0, 1, 0), this.w[o + 1] * h * 0.3);
          _q.premultiply(_q2);
          this.q[i * 4] = _q.x;
          this.q[i * 4 + 1] = _q.y;
          this.q[i * 4 + 2] = _q.z;
          this.q[i * 4 + 3] = _q.w;
        }
      } else {
        this.v[o + 1] -= 9.81 * h;
        this.p[o] += this.v[o] * h;
        this.p[o + 1] += this.v[o + 1] * h;
        this.p[o + 2] += this.v[o + 2] * h;
        if (this.surf.wall?.(x0, z0, this.p[o], this.p[o + 2], this.p[o + 1] + 0.5)) {
          this.p[o] = x0;
          this.p[o + 2] = z0;
          this.v[o] *= -0.35;
          this.v[o + 2] *= -0.35;
        }
        // tumble
        _q.set(this.q[i * 4], this.q[i * 4 + 1], this.q[i * 4 + 2], this.q[i * 4 + 3]);
        _e.set(this.w[o] * h, this.w[o + 1] * h, this.w[o + 2] * h);
        _q2.setFromEuler(_e);
        _q.premultiply(_q2).normalize();
        const g = this.surf.ground(this.p[o], this.p[o + 2], y0);
        if (this.p[o + 1] <= g) {
          this.p[o + 1] = g;
          const vy = this.v[o + 1];
          if (vy < -2.2) {
            this.v[o + 1] = -vy * B;
            this.v[o] *= 0.62;
            this.v[o + 2] *= 0.62;
            this.w[o] *= 0.5;
            this.w[o + 1] *= 0.5;
            this.w[o + 2] *= 0.5;
          } else {
            // settle: upright if it lands roughly upright, else on its side (keeps the heading)
            _up.set(0, 1, 0).applyQuaternion(_q);
            const uy = _up.y, ux = _up.x;
            const yaw = Math.atan2(2 * (_q.w * _q.y + _q.x * _q.z), 1 - 2 * (_q.y * _q.y + _q.x * _q.x));
            if (uy > 0.45) {
              _q.setFromAxisAngle(_up.set(0, 1, 0), yaw);
            } else {
              _q.setFromAxisAngle(_up.set(0, 1, 0), yaw);
              _q2.setFromAxisAngle(_up.set(0, 0, 1), ux > 0 ? -Math.PI / 2 : Math.PI / 2);
              _q.multiply(_q2);
              this.p[o + 1] = g + K.lie;
            }
            this.v[o + 1] = 0;
            const hs = Math.sqrt(this.v[o] * this.v[o] + this.v[o + 2] * this.v[o + 2]);
            if (hs > 0.8) this.state[i] = ROLL;
            else done = true;
          }
        }
        this.q[i * 4] = _q.x;
        this.q[i * 4 + 1] = _q.y;
        this.q[i * 4 + 2] = _q.z;
        this.q[i * 4 + 3] = _q.w;
        if (this.p[o + 1] < -60) done = true;
      }
      this.write(i);
      if (done) {
        this.state[i] = REST;
        this.v.fill(0, o, o + 3);
        this.fly[j] = this.fly[--this.nFly];
      }
    }
  }

  /** Owner-local shift (spawned corrals live in the scene frame: the owner shifts their root instead). */
  dispose(): void {
    this.batch.removeFromParent();
    this.batch.dispose();
    for (const g of this.geos) g.dispose();
  }
}
