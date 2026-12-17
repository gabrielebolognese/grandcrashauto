import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { sharedBasic, sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { VoidShape } from './Shapes';

/**
 * T2-N16 · the fall made visible (desktop only, both one draw each):
 *  - trails: a violet-white streak behind every body in free fall (≤ 64, rebuilt from the bodies every frame: no state
 *    to shift), stretched along its velocity, so cars and buses read as falling lights in the dark shaft.
 *  - rim crumble: every ~2 s a stretch of a void's rim lets go: 6–12 dirt clods tumble down the shaft (ballistic, game
 *    time, LOCAL positions shifted on originShift) with a dust puff and a crumble.
 */
const TRAILS = 64;
const ROCKS = 72;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _z = new THREE.Vector3(0, 0, 1);
const _axis = new THREE.Vector3(0.6, 0.7, 0.38).normalize();
const _t = new THREE.Vector3();
const _hide = new THREE.Matrix4().makeScale(0, 0, 0);

export class Debris {
  private trails: THREE.InstancedMesh | null = null;
  private rocks: THREE.InstancedMesh | null = null;
  private readonly rp = new Float32Array(ROCKS * 3);
  private readonly rv = new Float32Array(ROCKS * 3);
  private readonly rs = new Float32Array(ROCKS * 2); // spin phase, size
  private readonly rFloor = new Float32Array(ROCKS);
  private readonly rLive = new Uint8Array(ROCKS);
  private rNext = 0;
  private crumbleT = 1;
  private nTrail = 0;

  constructor(private readonly ctx: GameContext, private readonly on: { crumble(at: THREE.Vector3): void }) {}

  init(): void {
    const ctx = this.ctx;
    const tg = new THREE.BoxGeometry(1, 1, 1);
    const tm = sharedBasic({ color: 0xc9a6ff, transparent: true, opacity: 0.55, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
    const t = new THREE.InstancedMesh(tg, tm, TRAILS);
    t.count = 0;
    t.frustumCulled = false;
    t.name = 'void.trails';
    t.userData.owner = 'void';
    t.userData.noOriginShift = true;
    t.renderOrder = 2;
    ctx.engine.scene.add(t);
    this.trails = t;
    const rg = new THREE.DodecahedronGeometry(0.5, 0);
    const rm = sharedStandard({ color: 0x6e5644, roughness: 0.95, flatShading: true });
    const r = new THREE.InstancedMesh(rg, rm, ROCKS);
    r.frustumCulled = false;
    r.name = 'void.rocks';
    r.userData.owner = 'void';
    r.userData.noOriginShift = true;
    for (let i = 0; i < ROCKS; i++) r.setMatrixAt(i, _hide);
    ctx.engine.scene.add(r);
    this.rocks = r;
    try {
      warmMaterials(ctx, [{ material: tm, instanced: true }, { material: rm, instanced: true }]);
    } catch {
      /* warm */
    }
  }

  // ─────────────────────────────── trails ───────────────────────────────
  beginTrails(): void {
    this.nTrail = 0;
  }

  /** One falling body (depth = m under its rim). */
  trail(b: RAPIER_T.RigidBody, depth: number): void {
    const t = this.trails;
    if (!t || this.nTrail >= TRAILS || depth < 6) return;
    const p = b.translation(_t);
    const v = b.linvel(_v);
    const sp = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    if (sp < 4) return;
    const len = Math.min(18, 1.5 + sp * 0.14);
    const fade = Math.min(1, (depth - 6) / 30);
    _v.multiplyScalar(1 / sp);
    _q.setFromUnitVectors(_z, _v);
    _p.set(p.x - _v.x * len * 0.5, p.y - _v.y * len * 0.5, p.z - _v.z * len * 0.5);
    const w = 0.5 + fade * 0.9;
    _s.set(w, w, len * fade);
    _m.compose(_p, _q, _s);
    t.setMatrixAt(this.nTrail++, _m);
  }

  endTrails(): void {
    const t = this.trails;
    if (!t) return;
    t.count = this.nTrail;
    if (this.nTrail) t.instanceMatrix.needsUpdate = true;
  }

  // ─────────────────────────────── rim crumble ───────────────────────────────
  update(dt: number, voids: readonly VoidShape[], ground: (x: number, z: number) => number): void {
    const r = this.rocks;
    if (!r) return;
    const o = this.ctx.origin.offset;
    this.crumbleT -= dt;
    if (this.crumbleT <= 0 && voids.length) {
      this.crumbleT = 1.6 + Math.random() * 0.9;
      const v = voids[(Math.random() * voids.length) | 0];
      if (v.state === 'open' && v.prims.length) {
        const p = v.prims[(Math.random() * v.prims.length) | 0];
        if (p.cur > 4) {
          // a point on that capsule's rim, outside every other part of the void
          const a = Math.random() * Math.PI * 2;
          const k = Math.random();
          let x = p.ax + (p.bx - p.ax) * k + Math.cos(a) * p.cur;
          let z = p.az + (p.bz - p.az) * k + Math.sin(a) * p.cur;
          if (v.sdf(x, z) > -0.5) {
            x -= o.x;
            z -= o.z;
            const g = ground(x, z);
            const n = 6 + ((Math.random() * 7) | 0);
            const ix = -Math.cos(a), iz = -Math.sin(a);
            for (let i = 0; i < n; i++) this.spawnRock(x + (Math.random() - 0.5) * 6, g - Math.random() * 1.5, z + (Math.random() - 0.5) * 6, ix, iz, g - 320);
            _p.set(x, g, z);
            this.on.crumble(_p);
          }
        }
      }
    }
    let any = false;
    for (let i = 0; i < ROCKS; i++) {
      if (!this.rLive[i]) continue;
      any = true;
      const q = i * 3;
      this.rv[q + 1] -= 9.81 * dt;
      this.rp[q] += this.rv[q] * dt;
      this.rp[q + 1] += this.rv[q + 1] * dt;
      this.rp[q + 2] += this.rv[q + 2] * dt;
      if (this.rp[q + 1] < this.rFloor[i]) {
        this.rLive[i] = 0;
        r.setMatrixAt(i, _hide);
        continue;
      }
      const ph = (this.rs[i * 2] += dt * 3);
      _q.setFromAxisAngle(_axis, ph);
      const sz = this.rs[i * 2 + 1];
      _m.compose(_p.set(this.rp[q], this.rp[q + 1], this.rp[q + 2]), _q, _s.set(sz, sz, sz));
      r.setMatrixAt(i, _m);
    }
    if (any) r.instanceMatrix.needsUpdate = true;
  }

  private spawnRock(x: number, y: number, z: number, ix: number, iz: number, floor: number): void {
    const i = this.rNext;
    this.rNext = (this.rNext + 1) % ROCKS;
    const q = i * 3;
    this.rp[q] = x;
    this.rp[q + 1] = y;
    this.rp[q + 2] = z;
    const sp = 1 + Math.random() * 2.5;
    this.rv[q] = ix * sp;
    this.rv[q + 1] = Math.random() * 1.5;
    this.rv[q + 2] = iz * sp;
    this.rs[i * 2] = Math.random() * 6;
    this.rs[i * 2 + 1] = 0.5 + Math.random() * 1.8;
    this.rFloor[i] = floor;
    this.rLive[i] = 1;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < ROCKS; i++) {
      if (!this.rLive[i]) continue;
      this.rp[i * 3] -= dx;
      this.rp[i * 3 + 2] -= dz;
    }
  }

  clear(): void {
    this.rLive.fill(0);
    if (this.rocks) {
      for (let i = 0; i < ROCKS; i++) this.rocks.setMatrixAt(i, _hide);
      this.rocks.instanceMatrix.needsUpdate = true;
    }
    if (this.trails) this.trails.count = 0;
  }

  dispose(): void {
    for (const m of [this.trails, this.rocks]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.trails = this.rocks = null;
  }
}

