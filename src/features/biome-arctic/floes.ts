import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { G, RAPIER as R, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import { applyBuoyancy, type BuoyancyOpts } from '../water/buoyancy';
import { CFG } from './config';

/** A box with vertex colours: snow-white top, glassy blue-green sides, dark blue underside (ice floe / ridge slab). */
export function iceSlabGeometry(): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
  const pos = g.getAttribute('position');
  const nor = g.getAttribute('normal');
  const col = new Float32Array(pos.count * 3);
  const top = new THREE.Color(0xf2f7fc);
  const side = new THREE.Color(0x8fd0e6);
  const sideLo = new THREE.Color(0x3f8fb8);
  const under = new THREE.Color(0x1f5f86);
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const ny = nor.getY(i);
    if (ny > 0.5) c.copy(top);
    else if (ny < -0.5) c.copy(under);
    else c.copy(side).lerp(sideLo, pos.getY(i) < 0 ? 0.8 : 0);
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

interface Floe {
  handle: number;
  sx: number;
  sy: number;
  sz: number;
  age: number;
  life: number;
  vol: number;
  pts: THREE.Vector3[];
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

/**
 * B08 · ice FLOES: ≤ 16 dynamic slabs (8 on low) bobbing in a blast hole or a break-through (O01 buoyancy, ice
 * density 917: they float 92 % under), tilted when they spawn, tipping under whatever lands on their edge. One
 * InstancedMesh (vc.flat), LOCAL matrices from the bodies every frame (noOriginShift). FIFO: the oldest floe
 * sinks when the cap is reached; each lives `CFG.floes.life` s.
 */
export class Floes {
  readonly mesh: THREE.InstancedMesh;
  private list: Floe[] = [];
  private bopts: BuoyancyOpts = { float: 1, drag: 0.9, angDrag: 1.4 };

  constructor(private ctx: GameContext, geo: THREE.BufferGeometry) {
    this.mesh = new THREE.InstancedMesh(geo, libMaterial('vc.flat', ctx), CFG.floes.max);
    this.mesh.name = 'arctic.floes';
    this.mesh.userData.owner = 'arctic';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = true;
  }

  get count(): number {
    return this.list.length;
  }

  private cap(): number {
    return this.ctx.quality.level === 'low' ? CFG.floes.maxLow : CFG.floes.max;
  }

  /** A floe at LOCAL (x, y = top of the ice, z), size m, tilt rad, an upward kick (m/s). */
  spawn(x: number, y: number, z: number, size: number, tilt: number, kick: number): void {
    while (this.list.length >= this.cap()) this.remove(0);
    const ph = this.ctx.physics;
    const sx = size * (0.75 + Math.random() * 0.5);
    const sz = size * (0.75 + Math.random() * 0.5);
    const sy = 0.9;
    _e.set((Math.random() - 0.5) * 2 * tilt, Math.random() * Math.PI * 2, (Math.random() - 0.5) * 2 * tilt);
    _q.setFromEuler(_e);
    const bd = R.RigidBodyDesc.dynamic()
      .setTranslation(x, y - sy * 0.45, z)
      .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
      .setLinvel((Math.random() - 0.5) * 2, kick, (Math.random() - 0.5) * 2)
      .setAngvel({ x: (Math.random() - 0.5) * 0.8, y: (Math.random() - 0.5) * 0.4, z: (Math.random() - 0.5) * 0.8 })
      .setLinearDamping(0.25)
      .setAngularDamping(0.6);
    const body = ph.world.createRigidBody(bd);
    const cd = R.ColliderDesc.cuboid(sx / 2, sy / 2, sz / 2)
      .setDensity(917)
      .setFriction(0.1)
      .setRestitution(0.05)
      .setCollisionGroups(groups(G.DEBRIS, G.ALL));
    const c = ph.world.createCollider(cd, body);
    ph.tag(c, { kind: 'debris', material: 'snow', data: { floe: 1 } });
    const pts = [new THREE.Vector3(0, 0, 0), new THREE.Vector3(sx * 0.4, 0, sz * 0.4), new THREE.Vector3(-sx * 0.4, 0, sz * 0.4), new THREE.Vector3(sx * 0.4, 0, -sz * 0.4), new THREE.Vector3(-sx * 0.4, 0, -sz * 0.4)];
    this.list.push({ handle: body.handle, sx, sy, sz, age: 0, life: CFG.floes.life * (0.8 + Math.random() * 0.4), vol: sx * sy * sz, pts });
  }

  private remove(i: number): void {
    const f = this.list[i];
    this.list.splice(i, 1);
    const b = this.ctx.physics.world.getRigidBody(f.handle);
    if (b) this.ctx.physics.removeBody(b);
  }

  fixedUpdate(dt: number): void {
    const w = this.ctx.physics.world;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const f = this.list[i];
      f.age += dt;
      const b = w.getRigidBody(f.handle);
      if (!b || f.age > f.life) {
        this.remove(i);
        continue;
      }
      // the last seconds: waterlogged, it sinks
      this.bopts.float = f.age > f.life - 6 ? Math.max(0, 1 - (f.age - (f.life - 6)) / 4) : 1;
      if (b.isSleeping()) continue;
      applyBuoyancy(b as RAPIER.RigidBody, f.pts, f.vol, dt, this.bopts);
    }
  }

  /** Per frame: instance matrices from the bodies (LOCAL). */
  update(): void {
    const w = this.ctx.physics.world;
    const n = this.list.length;
    for (let i = 0; i < n; i++) {
      const f = this.list[i];
      const b = w.getRigidBody(f.handle);
      if (!b) {
        this.mesh.setMatrixAt(i, ZERO);
        continue;
      }
      const t = b.translation(_t as RAPIER.Vector);
      const r = b.rotation(_r as RAPIER.Rotation);
      _p.set(t.x, t.y, t.z);
      _q.set(r.x, r.y, r.z, r.w);
      _s.set(f.sx, f.sy, f.sz);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(i, _m);
    }
    if (this.mesh.count !== n || n > 0) {
      this.mesh.count = n;
      this.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  clear(): void {
    while (this.list.length) this.remove(this.list.length - 1);
    this.mesh.count = 0;
  }

  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}

interface Slab {
  ax: number;
  az: number;
  y: number;
  yaw: number;
  tilt: number;
  sx: number;
  sy: number;
  sz: number;
  t: number;
  delay: number;
}

/**
 * B08 · PRESSURE RIDGES: a ring of ice slabs heaving up around a big blast (≤ 3 rings × 44 slabs, the oldest ring
 * is replaced), rising over 0.7 s with a staggered delay (the ring runs around), tilted outward. One InstancedMesh,
 * ABSOLUTE data → LOCAL matrices (rewritten on an origin shift). Not on low quality. No colliders (they are the
 * show; the cracks and the hole are the physics).
 */
export class Ridges {
  readonly mesh: THREE.InstancedMesh;
  private slabs: Slab[] = [];
  private animating = false;
  private readonly cap: number;

  constructor(private ctx: GameContext, geo: THREE.BufferGeometry) {
    this.cap = CFG.quake.ridgeSlabs * 3;
    this.mesh = new THREE.InstancedMesh(geo, libMaterial('vc.flat', ctx), this.cap);
    this.mesh.name = 'arctic.ridges';
    this.mesh.userData.owner = 'arctic';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.receiveShadow = true;
  }

  /** A ring of slabs at ABSOLUTE (ax, az), ring radius R, ice top y. */
  ring(ax: number, az: number, R: number, y: number): void {
    if (this.ctx.quality.level === 'low') return;
    const n = Math.min(CFG.quake.ridgeSlabs, Math.max(12, Math.round((R * 2 * Math.PI) / 9)));
    if (this.slabs.length + n > this.cap) this.slabs.splice(0, this.slabs.length + n - this.cap);
    const a0 = Math.random() * Math.PI * 2;
    for (let k = 0; k < n; k++) {
      const a = a0 + (k / n) * Math.PI * 2 + (Math.random() - 0.5) * 0.12;
      const rr = R * (0.92 + Math.random() * 0.16);
      const size = Math.max(3, R * 0.12) * (0.7 + Math.random() * 0.6);
      this.slabs.push({
        ax: ax + Math.cos(a) * rr,
        az: az + Math.sin(a) * rr,
        y,
        yaw: -a + Math.PI / 2 + (Math.random() - 0.5) * 0.5,
        tilt: 0.5 + Math.random() * 0.6,
        sx: size * (1.2 + Math.random()),
        sy: 0.8 + Math.random() * 0.6,
        sz: size * (0.6 + Math.random() * 0.5),
        t: 0,
        delay: (k / n) * 0.35 + Math.random() * 0.1,
      });
    }
    this.animating = true;
    this.write();
  }

  update(dt: number): void {
    if (!this.animating) return;
    let busy = false;
    for (const s of this.slabs) {
      if (s.t >= 1) continue;
      if (s.delay > 0) {
        s.delay -= dt;
        busy = true;
        continue;
      }
      s.t = Math.min(1, s.t + dt / 0.7);
      busy = true;
    }
    this.write();
    this.animating = busy;
  }

  /** Rewrite every matrix (LOCAL from ABSOLUTE). */
  write(): void {
    const o = this.ctx.origin.offset;
    for (let i = 0; i < this.slabs.length; i++) {
      const s = this.slabs[i];
      const k = s.t * s.t * (3 - 2 * s.t);
      // the slab tips up out of the sheet: tilt grows, its centre rises
      _e.set(0, s.yaw, -s.tilt * k, 'YXZ');
      _q.setFromEuler(_e);
      _p.set(s.ax - o.x, s.y - s.sy * 0.5 + Math.sin(s.tilt * k) * s.sx * 0.42, s.az - o.z);
      _s.set(s.sx, s.sy, s.sz);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(i, _m);
    }
    this.mesh.count = this.slabs.length;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  get count(): number {
    return this.slabs.length;
  }

  clear(): void {
    this.slabs.length = 0;
    this.mesh.count = 0;
    this.animating = false;
  }

  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}
