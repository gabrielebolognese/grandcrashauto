import * as THREE from 'three';
import { G, groups } from '../../core/Physics';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import type { Hitscan } from '../weapons/Hitscan';
import { GCFG } from './config';

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _dq = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _e = new THREE.Euler();
const DOWN = new THREE.Vector3(0, -1, 0);
const AXIS = new THREE.Vector3();
const FLOOR_GROUPS = groups(G.ALL, G.WORLD);
const GRAV = -9.81;

const ST_FREE = 0, ST_FLY = 1, ST_LIE = 2;

/** A hood the brass can bounce off (car-local box top: y, |x| < halfX, z0 < z < z1). */
export interface HoodBounce {
  obj: THREE.Object3D;
  y: number;
  halfX: number;
  z0: number;
  z1: number;
}

/**
 * X03 brass: one InstancedMesh ring (256 / 160 / 96 by quality), simple CPU ballistics (gravity, air drag, tumbling
 * spin), car hood guns' brass bounces off the hood first, one bounce on the floor (a down ray on the static world:
 * rooftops and bridge decks count; else the analytic ground; water swallows them), lies `lieS` then shrinks away.
 * LOCAL data shifted on originShift; the mesh is noOriginShift and rewritten from the data when something moved.
 */
export class Casings {
  readonly mesh: THREE.InstancedMesh;
  private readonly cap: number;
  private limit: number;
  private head = 0;
  private hi = 0;
  live = 0;
  landed = 0;
  private st: Uint8Array;
  private flags: Uint8Array;
  private px: Float32Array; private py: Float32Array; private pz: Float32Array;
  private vx: Float32Array; private vy: Float32Array; private vz: Float32Array;
  private qx: Float32Array; private qy: Float32Array; private qz: Float32Array; private qw: Float32Array;
  private wx: Float32Array; private wy: Float32Array; private wz: Float32Array;
  private age: Float32Array;
  private sc: Float32Array;
  private floor: Float32Array;
  private fx: Float32Array; private fz: Float32Array;
  private water: Uint8Array;
  private hoods: (HoodBounce | null)[];
  private dirty = false;
  private inv = new THREE.Matrix4();
  private invOf: THREE.Object3D | null = null;
  private invFrame = -1;
  private frame = 0;
  /** Brass hitting the floor (sound hook: position LOCAL, speed m/s). */
  onLand: ((p: THREE.Vector3, speed: number) => void) | null = null;

  constructor(private ctx: GameContext, private hs: Hitscan, cap: number) {
    this.cap = cap;
    this.limit = cap;
    const f = () => new Float32Array(cap);
    this.st = new Uint8Array(cap);
    this.flags = new Uint8Array(cap);
    this.px = f(); this.py = f(); this.pz = f();
    this.vx = f(); this.vy = f(); this.vz = f();
    this.qx = f(); this.qy = f(); this.qz = f(); this.qw = f();
    this.wx = f(); this.wy = f(); this.wz = f();
    this.age = f();
    this.sc = f();
    this.floor = f();
    this.fx = f(); this.fz = f();
    this.water = new Uint8Array(cap);
    this.hoods = new Array(cap).fill(null);
    // a rimmed brass case lying along Z (radius 6 mm, 5 cm long) — drawn ×size so it reads on screen
    const geo = new THREE.CylinderGeometry(0.0062, 0.0068, 0.05, 7, 1);
    geo.rotateX(Math.PI / 2);
    geo.deleteAttribute('uv');
    const mat = new THREE.MeshStandardMaterial({ color: 0xd8a640, metalness: 0.85, roughness: 0.3 });
    mat.name = 'guns-brass';
    this.mesh = new THREE.InstancedMesh(geo, mat, cap);
    this.mesh.name = 'guns-casings';
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'guns';
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    ctx.engine.scene.add(this.mesh);
  }

  get material(): THREE.Material {
    return this.mesh.material as THREE.Material;
  }

  setLimit(n: number): void {
    this.limit = Math.max(8, Math.min(this.cap, n | 0));
    if (this.head >= this.limit) this.head = 0;
    for (let i = this.limit; i < this.hi; i++) this.free(i);
    this.dirty = true;
  }

  /** Eject one case at p (LOCAL) with velocity v, tumbling at `spin` rad/s, size × scale; `hood` = bounce off it first. */
  spawn(p: THREE.Vector3, v: THREE.Vector3, spin: number, scale: number, hood: HoodBounce | null): void {
    const i = this.head;
    this.head = (this.head + 1) % this.limit;
    if (this.st[i] === ST_FREE) this.live++;
    this.st[i] = ST_FLY;
    this.flags[i] = 0;
    this.px[i] = p.x; this.py[i] = p.y; this.pz[i] = p.z;
    this.vx[i] = v.x; this.vy[i] = v.y; this.vz[i] = v.z;
    _e.set(Math.random() * 6.28, Math.random() * 6.28, 0);
    _q.setFromEuler(_e);
    this.qx[i] = _q.x; this.qy[i] = _q.y; this.qz[i] = _q.z; this.qw[i] = _q.w;
    this.wx[i] = (Math.random() - 0.5) * spin;
    this.wy[i] = (Math.random() - 0.5) * spin * 0.6;
    this.wz[i] = spin * (0.6 + Math.random() * 0.4);
    this.age[i] = 0;
    this.sc[i] = scale * GCFG.casings.size;
    this.hoods[i] = hood;
    this.queryFloor(i);
    if (i >= this.hi) this.hi = i + 1;
    this.dirty = true;
  }

  /** Floor under case i: the static world (roofs, decks) by a short down ray, else the analytic ground / water. */
  private queryFloor(i: number): void {
    const x = this.px[i], y = this.py[i], z = this.pz[i];
    this.fx[i] = x;
    this.fz[i] = z;
    this.water[i] = 0;
    _p.set(x, y + 0.5, z);
    const hit = this.hs.cast(_p, DOWN, 40, null, false, FLOOR_GROUPS);
    if (hit) {
      this.floor[i] = hit.point.y;
      return;
    }
    let g = 0;
    try {
      g = this.ctx.world.groundHeightAt(x, z);
      if (!Number.isFinite(g)) g = y - 50;
    } catch {
      g = y - 50;
    }
    let w = -Infinity;
    try {
      w = this.ctx.terrain?.waterAt?.(x, z) ?? -Infinity;
    } catch {
      /* not ready */
    }
    if (w > g) {
      this.floor[i] = w;
      this.water[i] = 1;
    } else this.floor[i] = g;
  }

  private free(i: number): void {
    if (this.st[i] !== ST_FREE) this.live--;
    this.st[i] = ST_FREE;
    this.hoods[i] = null;
    this.dirty = true;
  }

  clear(): void {
    for (let i = 0; i < this.hi; i++) this.free(i);
    this.hi = 0;
    this.head = 0;
    this.live = 0;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.hi; i++) {
      if (this.st[i] === ST_FREE) continue;
      this.px[i] -= dx;
      this.pz[i] -= dz;
      this.fx[i] -= dx;
      this.fz[i] -= dz;
    }
    this.invFrame = -1;
    this.dirty = true;
  }

  /** Per frame (game dt): ballistics, bounces, lying, fading; then the instance matrices if anything changed. */
  update(dt: number): void {
    this.frame++;
    if (this.live === 0) {
      if (this.mesh.visible) {
        this.mesh.visible = false;
        this.mesh.count = 0;
      }
      return;
    }
    const C = GCFG.casings;
    const lie = C.lieS, fade = Math.max(0.05, C.fadeS);
    const h = Math.min(dt, 1 / 30);
    for (let i = 0; i < this.hi; i++) {
      const s = this.st[i];
      if (s === ST_FREE) continue;
      this.age[i] += dt;
      if (s === ST_LIE) {
        if (this.age[i] > lie) {
          if (this.age[i] > lie + fade) this.free(i);
          this.dirty = true;
        }
        continue;
      }
      // flying: drag (a light case tumbling: ~1.1/s), gravity, spin
      const k = Math.max(0, 1 - 1.1 * h);
      this.vx[i] *= k;
      this.vz[i] *= k;
      this.vy[i] = this.vy[i] * k + GRAV * h;
      this.px[i] += this.vx[i] * h;
      this.py[i] += this.vy[i] * h;
      this.pz[i] += this.vz[i] * h;
      _q.set(this.qx[i], this.qy[i], this.qz[i], this.qw[i]);
      AXIS.set(this.wx[i], this.wy[i], this.wz[i]);
      const w = AXIS.length();
      if (w > 1e-3) {
        _dq.setFromAxisAngle(AXIS.multiplyScalar(1 / w), w * h);
        _q.premultiply(_dq);
        this.qx[i] = _q.x; this.qy[i] = _q.y; this.qz[i] = _q.z; this.qw[i] = _q.w;
      }
      this.dirty = true;
      // the hood under a car gun's brass (first 0.6 s, one bounce)
      const hb = this.hoods[i];
      if (hb && this.age[i] < 0.6 && !(this.flags[i] & 1)) this.hoodBounce(i, hb);
      // drifted far from the last floor query (car brass trailing behind): ask again
      const ddx = this.px[i] - this.fx[i], ddz = this.pz[i] - this.fz[i];
      if (ddx * ddx + ddz * ddz > 16) this.queryFloor(i);
      const fl = this.floor[i] + 0.006 * this.sc[i];
      if (this.py[i] <= fl) {
        if (this.water[i]) {
          this.free(i);
          continue;
        }
        const vy = this.vy[i];
        this.py[i] = fl;
        const sp = Math.sqrt(this.vx[i] * this.vx[i] + vy * vy + this.vz[i] * this.vz[i]);
        if (!(this.flags[i] & 2) && vy < -1.2) {
          // one bounce: a skip and a tinkle
          this.flags[i] |= 2;
          this.vy[i] = -vy * 0.32;
          this.vx[i] *= 0.5;
          this.vz[i] *= 0.5;
          this.wx[i] *= 0.5;
          this.wz[i] *= 0.5;
          if (this.onLand) this.onLand(_v.set(this.px[i], this.py[i], this.pz[i]), sp);
        } else {
          // lies on its side, rolled to a random heading
          this.st[i] = ST_LIE;
          this.age[i] = 0;
          this.landed++;
          _e.set(0, Math.atan2(this.vx[i], this.vz[i]) + (Math.random() - 0.5) * 1.6, Math.random() * 6.28, 'YXZ');
          _q.setFromEuler(_e);
          this.qx[i] = _q.x; this.qy[i] = _q.y; this.qz[i] = _q.z; this.qw[i] = _q.w;
          this.hoods[i] = null;
          if (!(this.flags[i] & 2) && this.onLand) this.onLand(_v.set(this.px[i], this.py[i], this.pz[i]), sp);
        }
      }
    }
    if (this.dirty) this.write();
  }

  /** Bounce off the hood plane of a moving car (in its frame: the relative velocity flips up, the case skips sideways). */
  private hoodBounce(i: number, hb: HoodBounce): void {
    const obj = hb.obj;
    if (!obj.parent) {
      this.hoods[i] = null;
      return;
    }
    if (this.invOf !== obj || this.invFrame !== this.frame) {
      this.inv.copy(obj.matrixWorld).invert();
      this.invOf = obj;
      this.invFrame = this.frame;
    }
    _p.set(this.px[i], this.py[i], this.pz[i]).applyMatrix4(this.inv);
    if (_p.y > hb.y + 0.01 || _p.y < hb.y - 0.25 || Math.abs(_p.x) > hb.halfX || _p.z < hb.z0 || _p.z > hb.z1) return;
    this.flags[i] |= 1;
    const v = this.ctx.vehicle.state.velocity;
    const rx = this.vx[i] - v.x, ry = this.vy[i] - v.y, rz = this.vz[i] - v.z;
    // up in the car frame (roughly world up for a car on its wheels)
    this.vx[i] = v.x + rx * 0.6;
    this.vy[i] = v.y + Math.abs(ry) * 0.38 + 0.6;
    this.vz[i] = v.z + rz * 0.6;
    _p.y = hb.y + 0.01;
    _p.applyMatrix4(obj.matrixWorld);
    this.px[i] = _p.x;
    this.py[i] = _p.y;
    this.pz[i] = _p.z;
    if (this.onLand) this.onLand(_p, 3);
  }

  private write(): void {
    this.dirty = false;
    const C = GCFG.casings;
    const lie = C.lieS, fade = Math.max(0.05, C.fadeS);
    const arr = this.mesh.instanceMatrix.array as Float32Array;
    let n = 0;
    for (let i = 0; i < this.hi; i++) {
      const s = this.st[i];
      let k = 0;
      if (s !== ST_FREE) {
        k = this.sc[i];
        if (s === ST_LIE && this.age[i] > lie) k *= Math.max(0, 1 - (this.age[i] - lie) / fade);
        n = i + 1;
      }
      _p.set(this.px[i], this.py[i], this.pz[i]);
      _q.set(this.qx[i], this.qy[i], this.qz[i], this.qw[i]);
      _s.setScalar(k);
      _m.compose(_p, _q, _s);
      _m.toArray(arr, i * 16);
    }
    while (this.hi > 0 && this.st[this.hi - 1] === ST_FREE) this.hi--;
    this.mesh.count = n;
    this.mesh.visible = n > 0;
    if (n > 0) {
      setUpdateRange(this.mesh.instanceMatrix, n * 16);
      this.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.mesh.dispose();
  }
}
