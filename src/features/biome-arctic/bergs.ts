import * as THREE from 'three';
import { CONFIG } from '../../config';
import { libMaterial } from '../../core/materials';
import { G, RAPIER as R, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { newSeaInfo, seaSigned } from '../../terrain/gen/geo';
import { hash2 } from '../../terrain/gen/noise';
import type { DamageHit, DestructibleHandle } from '../damage/types';

/**
 * B08 · ICEBERGS locked in the sea ice: one candidate per 520 m cell of arctic sea ≥ 150 m offshore (32 %), 15–120 m
 * (mostly small), three shapes (pinnacle, dome, little table) = 3 instanced draws within 4 km (low 2.5 km). Within
 * 320 m a berg gets a fixed convex-hull collider and a D01 destructible (ice): enough damage SHATTERS it into ice
 * blocks (D01 debris), a splash and a powder cloud; shattered bergs stay gone for the session. ABSOLUTE records,
 * matrices written LOCAL at each rescan (core shifts the meshes between rescans).
 */

const CELL = 520;
const SALT = 8931;
const MIX = newBiomeMix();
const SEA = newSeaInfo();

interface Berg {
  key: number;
  ax: number;
  az: number;
  size: number;
  shape: number;
  yaw: number;
  tilt: number;
  /** in-mesh slot of its shape */
  slot: number;
  col: number;
  h: DestructibleHandle | null;
}

let arcticIdx = -2;
function arcticAt(ax: number, az: number): boolean {
  if (arcticIdx === -2) arcticIdx = biomeIndexOf('arctic');
  if (arcticIdx < 0) return false;
  const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
  return m.a === arcticIdx && m.t + m.u < 0.4;
}

/** A jagged berg shape (unit size ~1 m radius, y up from the waterline), vertex colours, flat normals. */
function bergGeometry(kind: number, seed: number): { geo: THREE.BufferGeometry; hull: Float32Array } {
  const base = new THREE.IcosahedronGeometry(1, 1);
  const pos = base.getAttribute('position');
  // weld: jitter the unique points so the faces stay closed
  const key = (x: number, y: number, z: number) => `${Math.round(x * 1000)}_${Math.round(y * 1000)}_${Math.round(z * 1000)}`;
  const jit = new Map<string, THREE.Vector3>();
  const v = new THREE.Vector3();
  const hullPts: number[] = [];
  let k = 0;
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const id = key(v.x, v.y, v.z);
    let j = jit.get(id);
    if (!j) {
      const r = 0.78 + 0.4 * hash2(seed, k, kind, 17);
      j = v.clone().multiplyScalar(r);
      if (kind === 0) {
        // pinnacle: tall, narrow top, a lean
        j.y = j.y * 1.7 + 0.35;
        j.x *= 1 - 0.45 * Math.max(0, j.y) / 2;
        j.z *= 1 - 0.45 * Math.max(0, j.y) / 2;
        j.x += j.y * 0.18;
      } else if (kind === 1) {
        // dome: rounded hump
        j.y = j.y * 0.85 + 0.1;
      } else {
        // little table berg: flat top, steep sides
        j.y = Math.min(j.y * 0.9 + 0.15, 0.42 + 0.04 * hash2(seed, k, kind, 19));
        j.x *= 1.25;
        j.z *= 1.1;
      }
      jit.set(id, j);
      hullPts.push(j.x, j.y, j.z);
      k++;
    }
    pos.setXYZ(i, j.x, j.y, j.z);
  }
  const geo = base.index ? base.toNonIndexed() : base;
  const p2 = geo.getAttribute('position');
  const col = new Float32Array(p2.count * 3);
  const c = new THREE.Color();
  const top = new THREE.Color(0xf6fafd);
  const mid = new THREE.Color(0xbfe4f2);
  const low = new THREE.Color(0x74bcd9);
  const deep = new THREE.Color(0x2f7fae);
  for (let i = 0; i < p2.count; i++) {
    const y = p2.getY(i);
    if (y < 0) c.copy(low).lerp(deep, Math.min(1, -y * 1.5));
    else if (y < 0.35) c.copy(mid).lerp(low, 1 - y / 0.35);
    else c.copy(top).lerp(mid, Math.max(0, 0.6 - y) * 0.6);
    // streaks of old blue ice
    if (hash2(seed, i, kind, 23) < 0.12) c.lerp(deep, 0.25);
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.computeVertexNormals();
  if (geo !== base) base.dispose();
  return { geo, hull: new Float32Array(hullPts) };
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const CAP = 240;

export class Bergs {
  readonly meshes: THREE.InstancedMesh[] = [];
  private hulls: Float32Array[] = [];
  private geos: THREE.BufferGeometry[] = [];
  private list: Berg[] = [];
  private gone = new Set<number>();
  private fx = NaN;
  private fz = NaN;
  private queue: (() => void)[] = [];
  shattered = 0;

  constructor(private ctx: GameContext) {
    const mat = libMaterial('vc.flat', ctx);
    for (let k = 0; k < 3; k++) {
      const { geo, hull } = bergGeometry(k, 7700 + k);
      this.geos.push(geo);
      this.hulls.push(hull);
      const im = new THREE.InstancedMesh(geo, mat, CAP);
      im.count = 0;
      im.name = `arctic.bergs.${k}`;
      im.userData.owner = 'arctic';
      im.castShadow = true;
      im.receiveShadow = true;
      im.frustumCulled = false;
      this.meshes.push(im);
    }
  }

  get count(): number {
    return this.list.length;
  }

  private reach(): number {
    return this.ctx.quality.level === 'low' ? 2500 : 4000;
  }

  /** Rescan when the focus moved 200 m (< the 320 m collider radius: you never reach a berg without its collider) (ABSOLUTE focus). `on` = the arctic is near. */
  update(fx: number, fz: number, on: boolean): void {
    while (this.queue.length) this.queue.shift()!();
    if (!on) {
      if (this.list.length) this.clearAll();
      this.fx = NaN;
      return;
    }
    if (this.fx === this.fx && Math.abs(fx - this.fx) < 200 && Math.abs(fz - this.fz) < 200) return;
    this.fx = fx;
    this.fz = fz;
    this.rescan(fx, fz);
  }

  private clearAll(): void {
    for (const b of this.list) this.dropNear(b);
    this.list.length = 0;
    for (const im of this.meshes) im.count = 0;
  }

  private rescan(fx: number, fz: number): void {
    const ctx = this.ctx;
    const seed = CONFIG.game.seed;
    const R0 = this.reach();
    // keep the near state (colliders / D01) of bergs that stay; rebuild the lists
    const old = new Map<number, Berg>();
    for (const b of this.list) old.set(b.key, b);
    this.list.length = 0;
    const counts = [0, 0, 0];
    const o = ctx.origin.offset;
    const i0 = Math.floor((fx - R0) / CELL);
    const i1 = Math.floor((fx + R0) / CELL);
    const j0 = Math.floor((fz - R0) / CELL);
    const j1 = Math.floor((fz + R0) / CELL);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        if (hash2(seed, i, j, SALT) > 0.32) continue;
        const key = i * 65536 + j;
        if (this.gone.has(key)) continue;
        const ax = (i + 0.15 + 0.7 * hash2(seed, i, j, SALT + 1)) * CELL;
        const az = (j + 0.15 + 0.7 * hash2(seed, i, j, SALT + 2)) * CELL;
        const dx = ax - fx;
        const dz = az - fz;
        if (dx * dx + dz * dz > R0 * R0) continue;
        let b = old.get(key);
        if (!b) {
          if (seaSigned(ax, az, seed, SEA).c > -150) continue;
          if (!arcticAt(ax, az)) continue;
          const r = hash2(seed, i, j, SALT + 3);
          const size = 15 + 105 * r * r * r;
          b = { key, ax, az, size, shape: Math.floor(hash2(seed, i, j, SALT + 4) * 3), yaw: hash2(seed, i, j, SALT + 5) * Math.PI * 2, tilt: (hash2(seed, i, j, SALT + 6) - 0.5) * 0.18, slot: -1, col: -1, h: null };
        }
        old.delete(key);
        const k = b.shape;
        if (counts[k] >= CAP) {
          this.dropNear(b);
          continue;
        }
        b.slot = counts[k]++;
        const half = b.size / 2;
        _e.set(b.tilt, b.yaw, b.tilt * 0.6);
        _q.setFromEuler(_e);
        _p.set(ax - o.x, CONFIG.world.waterLevel - half * 0.12, az - o.z);
        _s.set(half, half, half);
        this.meshes[k].setMatrixAt(b.slot, _m.compose(_p, _q, _s));
        this.list.push(b);
        // near: collider + D01
        const near = dx * dx + dz * dz < 320 * 320;
        if (near && b.col < 0) this.makeNear(b);
        else if (!near && b.col >= 0) this.dropNear(b);
      }
    }
    for (const [, b] of old) this.dropNear(b);
    for (let k = 0; k < 3; k++) {
      const im = this.meshes[k];
      im.position.set(0, 0, 0);
      im.updateMatrix();
      im.count = counts[k];
      im.instanceMatrix.needsUpdate = true;
    }
  }

  private makeNear(b: Berg): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const half = b.size / 2;
    const src = this.hulls[b.shape];
    const pts = new Float32Array(src.length);
    _e.set(b.tilt, b.yaw, b.tilt * 0.6);
    _q.setFromEuler(_e);
    for (let i = 0; i < src.length; i += 3) {
      _p.set(src[i], src[i + 1], src[i + 2]).multiplyScalar(half).applyQuaternion(_q);
      pts[i] = _p.x;
      pts[i + 1] = _p.y;
      pts[i + 2] = _p.z;
    }
    const d = R.ColliderDesc.convexHull(pts);
    if (!d) return;
    d.setTranslation(b.ax - o.x, CONFIG.world.waterLevel - half * 0.12, b.az - o.z).setFriction(0.15).setRestitution(0.05).setCollisionGroups(groups(G.WORLD));
    const c = ctx.physics.world.createCollider(d);
    ctx.physics.tag(c, { kind: 'ground', material: 'snow', data: { berg: b.key } });
    b.col = c.handle;
    const dmg = ctx.damage;
    if (!dmg) return;
    b.h = dmg.register({
      kind: 'structure',
      material: 'ice',
      center: _p.set(b.ax - o.x, CONFIG.world.waterLevel + half * 0.3, b.az - o.z).clone(),
      radius: half,
      hp: 120 + b.size * b.size * 0.6,
      height: b.size * 0.8,
      colliders: [c.handle],
      owner: this,
      onHit: () => {},
      onDestroyed: (_h: DestructibleHandle, hit: DamageHit | null) => {
        this.queue.push(() => this.shatter(b, hit));
      },
    });
  }

  private dropNear(b: Berg): void {
    if (b.h) {
      b.h.unregister();
      b.h = null;
    }
    if (b.col >= 0) {
      const c = this.ctx.physics.world.getCollider(b.col);
      if (c) this.ctx.physics.removeCollider(c);
      b.col = -1;
    }
  }

  /** The berg bursts into ice blocks. */
  private shatter(b: Berg, hit: DamageHit | null): void {
    const ctx = this.ctx;
    const i = this.list.indexOf(b);
    if (i < 0) return;
    this.gone.add(b.key);
    this.shattered++;
    this.dropNear(b);
    const im = this.meshes[b.shape];
    im.setMatrixAt(b.slot, ZERO);
    im.instanceMatrix.needsUpdate = true;
    const o = ctx.origin.offset;
    const half = b.size / 2;
    const c = new THREE.Vector3(b.ax - o.x, CONFIG.world.waterLevel + half * 0.35, b.az - o.z);
    const dmg = ctx.damage;
    const n = Math.min(26, 6 + Math.round(b.size / 4));
    const v = hit ? new THREE.Vector3().subVectors(c, hit.input.position).setY(0).normalize().multiplyScalar(6) : new THREE.Vector3();
    v.y = 5;
    dmg?.debris.burst(c, { count: n, size: Math.min(4, 0.8 + b.size * 0.05), look: 'ice', color: 0xdff2fb, velocity: v, speed: 9 + b.size * 0.08 });
    ctx.fx.splash?.({ position: c.clone().setY(CONFIG.world.waterLevel), velocity: new THREE.Vector3(0, 10, 0), size: Math.min(20, 3 + b.size * 0.25) });
    for (let k = 0; k < 4; k++) ctx.fx.dust(_p.set(c.x + (Math.random() - 0.5) * half, c.y + Math.random() * half, c.z + (Math.random() - 0.5) * half), Math.min(3, 0.8 + b.size / 40), 0xf2f8ff);
    ctx.cameraRig.shake(Math.min(0.8, b.size / 120), 0.7);
  }

  dispose(): void {
    this.clearAll();
    for (const im of this.meshes) {
      im.removeFromParent();
      im.dispose();
    }
    for (const g of this.geos) g.dispose();
  }
}
