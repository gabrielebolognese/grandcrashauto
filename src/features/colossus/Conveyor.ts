import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import { InstancedPool } from '../../core/InstancedPool';
import { libMaterial } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { emitPuff } from '../heavy/fxkit';
import { COLOSSUS } from './config';

export type PieceKind = 'concrete' | 'soil' | 'glass' | 'car' | 'bus';
const KIND_ID: Record<PieceKind, number> = { concrete: 0, soil: 1, glass: 2, car: 3, bus: 4 };
const CAR_COLS = [0xd94b3f, 0x3f6fd9, 0xf2f2f2, 0x2a2a2e, 0x4fa05a, 0xe8c547, 0x9aa3ad, 0xff7a6b, 0x5cc8d6];
const NP = 5;
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _a = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _w = new THREE.Matrix4();
const _c = new THREE.Color();
const _soil = new THREE.Color(0x7a5a3a);
const _conc = new THREE.Color(0x9c9890);
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };

interface Rider {
  fv: FleetVehicle;
  wasPinned: boolean;
  /** 0 = in the bucket going round the rim, 1 = on the belt. */
  phase: number;
  /** Rim angle (wheel frame) / belt distance. */
  a: number;
  s: number;
  x: number;
}

interface Pile {
  x: number;
  y: number;
  z: number;
  h: number;
  vol: number;
  mix: number;
  body: RAPIER.RigidBody | null;
  col: RAPIER.Collider | null;
  colH: number;
}

/**
 * T6-N03 · the conveyor: what the wheel eats rides a 5-point polyline (wheel → boom → slew centre → discharge boom)
 * at 4.5 m/s as instanced rubble (ONE InstancedPool, 160 / 64 slots), tumbles off the discharge end in a ballistic
 * arc and grows the spoil pile under it (own instanced domes, 1 draw, a cone collider each, a new pile every 40 m of
 * travel, ≤ 45 m tall). Fleet vehicles ride for real (≤ 4: kinematic round the rim, then along the belt, dynamic again
 * off the end); the rest are folded into slabs. Spill = everything on the belt rains off as D01 debris.
 */
export class Conveyor {
  readonly pool: InstancedPool;
  private cap: number;
  // belt pieces (SoA)
  private s: Float32Array;
  private kind: Uint8Array;
  private sx: Float32Array;
  private sy: Float32Array;
  private sz: Float32Array;
  private seed: Float32Array;
  private slot: Int32Array;
  private n = 0;
  // falling pieces (LOCAL world)
  private fx: Float32Array;
  private fy: Float32Array;
  private fz: Float32Array;
  private fvx: Float32Array;
  private fvy: Float32Array;
  private fvz: Float32Array;
  private fk: Uint8Array;
  private fs: Float32Array;
  private fslot: Int32Array;
  private fsize: Float32Array;
  /** Landing height, predicted at launch (no ground query per piece per frame). */
  private ftop: Float32Array;
  private fsx: Float32Array;
  private fsy: Float32Array;
  private fsz: Float32Array;
  private nf = 0;
  // path (base frame, per frame) + its world copy
  readonly path = new Float32Array(NP * 3);
  private seg = new Float32Array(NP);
  total = 1;
  private readonly root = new THREE.Matrix4();
  // fixed-step path for the riders
  private readonly fpath = new Float32Array(NP * 3);
  private fseg = new Float32Array(NP);
  private ftotal = 1;
  readonly riders: Rider[] = [];
  // spoil
  private piles: Pile[] = [];
  private pileMesh: THREE.InstancedMesh;
  private pileGeo: THREE.BufferGeometry;
  private boxGeo: THREE.BufferGeometry;
  spoilMax = 0;
  delivered = 0;

  constructor(private ctx: GameContext) {
    const C = COLOSSUS;
    this.cap = ctx.quality.isMobile ? C.belt.capPhone : C.belt.cap;
    const N = this.cap;
    this.s = new Float32Array(N);
    this.kind = new Uint8Array(N);
    this.sx = new Float32Array(N);
    this.sy = new Float32Array(N);
    this.sz = new Float32Array(N);
    this.seed = new Float32Array(N);
    this.slot = new Int32Array(N);
    this.fx = new Float32Array(N);
    this.fy = new Float32Array(N);
    this.fz = new Float32Array(N);
    this.fvx = new Float32Array(N);
    this.fvy = new Float32Array(N);
    this.fvz = new Float32Array(N);
    this.fk = new Uint8Array(N);
    this.fs = new Float32Array(N);
    this.fslot = new Int32Array(N);
    this.fsize = new Float32Array(N);
    this.ftop = new Float32Array(N);
    this.fsx = new Float32Array(N);
    this.fsy = new Float32Array(N);
    this.fsz = new Float32Array(N);
    this.boxGeo = chippedBox();
    this.pool = new InstancedPool({ owner: 'colossus', name: 'colossus.belt', geometry: this.boxGeo, material: libMaterial('ic.flat', ctx), capacity: N * 2, colors: true, ctx, maxDistance: 2500 });
    ctx.engine.scene.add(this.pool.object);
    this.pileGeo = spoilGeometry();
    this.pileMesh = new THREE.InstancedMesh(this.pileGeo, libMaterial('ic.flat', ctx), C.spoil.maxPiles);
    this.pileMesh.count = 0;
    this.pileMesh.name = 'colossus.spoil';
    this.pileMesh.userData.owner = 'colossus';
    this.pileMesh.userData.noOriginShift = true;
    this.pileMesh.frustumCulled = false;
    this.pileMesh.receiveShadow = true;
    this.pileMesh.castShadow = true;
    this.pileMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(C.spoil.maxPiles * 3), 3);
    ctx.engine.scene.add(this.pileMesh);
  }

  get capacity(): number {
    return this.cap;
  }

  get belt(): number {
    return this.n;
  }

  get spoilH(): number {
    const p = this.piles[this.piles.length - 1];
    return p ? p.h : 0;
  }

  // ─────────────────────────────── loading ───────────────────────────────
  /** n pieces of a kind onto the start of the belt (dropped when the belt is full). */
  add(n: number, kind: PieceKind): void {
    for (let k = 0; k < n; k++) {
      if (this.n >= this.cap) return;
      const i = this.n;
      const sz = kind === 'car' ? 1 : kind === 'bus' ? 1 : 0.9 + Math.random() * 1.5;
      this.s[i] = -Math.random() * 3;
      this.kind[i] = KIND_ID[kind];
      if (kind === 'car') {
        this.sx[i] = 2;
        this.sy[i] = 0.7;
        this.sz[i] = 4.3;
      } else if (kind === 'bus') {
        this.sx[i] = 2.6;
        this.sy[i] = 1.1;
        this.sz[i] = 11;
      } else {
        this.sx[i] = sz * (0.7 + Math.random() * 0.6);
        this.sy[i] = sz * (kind === 'soil' ? 0.55 : 0.7 + Math.random() * 0.4);
        this.sz[i] = sz * (0.7 + Math.random() * 0.6);
      }
      this.seed[i] = Math.random();
      _m.identity();
      const slot = this.pool.add(_m, colorOf(kind, this.seed[i], _c));
      if (slot < 0) return;
      this.slot[i] = slot;
      this.n++;
    }
  }

  /** A fleet vehicle at the rim: rides for real (≤ riders), else folded into a slab. `p` LOCAL grab point. */
  grab(v: FleetVehicle, p: THREE.Vector3, wheelM?: THREE.Matrix4): void {
    const body = v.body;
    if (!body) return;
    const bus = v.mass > 8000;
    if (this.riders.length >= COLOSSUS.belt.riders || !wheelM) {
      try {
        v.crush();
      } catch {
        /* fleet */
      }
      v.despawn();
      this.add(1, bus ? 'bus' : 'car');
      return;
    }
    // rim angle in the wheel frame
    _w.copy(wheelM).invert();
    _p.copy(p).applyMatrix4(_w);
    const r: Rider = { fv: v, wasPinned: v.pinned, phase: 0, a: Math.atan2(_p.y, _p.z), s: 0, x: THREE.MathUtils.clamp(_p.x, -1, 1) };
    v.pinned = true;
    try {
      v.setAi('none');
    } catch {
      /* fleet */
    }
    body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    this.riders.push(r);
  }

  // ─────────────────────────────── per fixed step: riders ───────────────────────────────
  fixedUpdate(dt: number, rootM: THREE.Matrix4, wheelM: THREE.Matrix4, beltPath: (out: Float32Array) => void, spinRate: number): void {
    if (!this.riders.length) return;
    beltPath(this.fpath);
    this.ftotal = measure(this.fpath, this.fseg);
    const speed = COLOSSUS.belt.speed;
    const R = 12.6;
    for (let i = this.riders.length - 1; i >= 0; i--) {
      const r = this.riders[i];
      const b = r.fv.body;
      if (!r.fv.alive || !b) {
        this.riders.splice(i, 1);
        continue;
      }
      if (r.phase === 0) {
        r.a += Math.max(spinRate, 0.55) * dt;
        _p.set(r.x, Math.sin(r.a) * R + 1.2, Math.cos(r.a) * R).applyMatrix4(wheelM);
        if (r.a > 1.25) {
          r.phase = 1;
          r.s = 0;
        }
        _q.setFromRotationMatrix(_m.extractRotation(wheelM));
      } else {
        r.s += speed * dt;
        if (r.s >= this.ftotal) {
          this.release(r, rootM, true);
          this.riders.splice(i, 1);
          continue;
        }
        at(this.fpath, this.fseg, r.s, _p, _v);
        _p.y += 1.3;
        _p.applyMatrix4(rootM);
        _v.transformDirection(rootM);
        _m.lookAt(_s.set(0, 0, 0), _v, UP);
        _q.setFromRotationMatrix(_m);
      }
      _rt.x = _p.x;
      _rt.y = _p.y;
      _rt.z = _p.z;
      b.setNextKinematicTranslation(_rt);
      _rq.x = _q.x;
      _rq.y = _q.y;
      _rq.z = _q.z;
      _rq.w = _q.w;
      b.setNextKinematicRotation(_rq);
    }
  }

  private release(r: Rider, rootM: THREE.Matrix4, launch: boolean): void {
    const b = r.fv.body;
    r.fv.pinned = r.wasPinned;
    if (!b) return;
    b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    if (launch) {
      at(this.fpath, this.fseg, this.ftotal - 0.01, _p, _v);
      _v.transformDirection(rootM).multiplyScalar(COLOSSUS.belt.speed);
      b.setLinvel({ x: _v.x, y: _v.y - 1, z: _v.z }, true);
      b.setAngvel({ x: (Math.random() - 0.5) * 1.5, y: (Math.random() - 0.5), z: (Math.random() - 0.5) * 1.5 }, true);
    } else b.setLinvel({ x: 0, y: -2, z: 0 }, true);
    this.delivered++;
  }

  /** Let every rider go (collapse / despawn / spill). */
  dropRiders(rootM: THREE.Matrix4): void {
    for (const r of this.riders) if (r.fv.alive) this.release(r, rootM, false);
    this.riders.length = 0;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** Belt pieces along the (interpolated) machine; falling pieces; piles. rootM = the drawn base matrix. */
  update(dt: number, rootM: THREE.Matrix4, beltPath: (out: Float32Array) => void, moving: boolean): void {
    this.root.copy(rootM);
    beltPath(this.path);
    this.total = measure(this.path, this.seg);
    const speed = COLOSSUS.belt.speed;
    const t = GLOBAL_UNIFORMS.uTime.value;
    for (let i = this.n - 1; i >= 0; i--) {
      if (moving) this.s[i] += speed * dt;
      let s = this.s[i];
      if (s >= this.total) {
        this.launch(i);
        continue;
      }
      if (s < 0) s = 0;
      at(this.path, this.seg, s, _p, _v);
      // lift onto the belt + a little sideways jitter
      _a.crossVectors(_v, UP);
      const al = _a.length();
      if (al > 1e-3) _a.multiplyScalar(((this.seed[i] - 0.5) * 1.3) / al);
      _p.add(_a);
      _p.y += this.sy[i] * 0.5 + 0.25 + Math.sin(t * 7 + this.seed[i] * 40) * 0.04;
      const k = this.kind[i];
      const wob = k >= 3 ? 0.03 : 0.12;
      _e.set(Math.sin(t * 2 + this.seed[i] * 9) * wob, this.seed[i] * 6.28, Math.cos(t * 1.7 + this.seed[i] * 5) * wob);
      if (k >= 3) _e.y = Math.atan2(_v.x, _v.z);
      _q.setFromEuler(_e);
      _m.compose(_p, _q, _s.set(this.sx[i], this.sy[i], this.sz[i]));
      _w.multiplyMatrices(rootM, _m);
      this.pool.set(this.slot[i], _w);
    }
    this.fall(dt);
  }

  private launch(i: number): void {
    // the end of the belt → a falling piece (LOCAL world)
    at(this.path, this.seg, this.total - 0.01, _p, _v);
    _p.y += 0.8;
    _p.applyMatrix4(this.root);
    _v.transformDirection(this.root).multiplyScalar(COLOSSUS.belt.speed);
    if (this.nf < this.cap) {
      const j = this.nf++;
      this.fx[j] = _p.x;
      this.fy[j] = _p.y;
      this.fz[j] = _p.z;
      this.fvx[j] = _v.x + (Math.random() - 0.5) * 1.2;
      this.fvy[j] = _v.y + Math.random() * 0.8;
      this.fvz[j] = _v.z + (Math.random() - 0.5) * 1.2;
      this.fk[j] = this.kind[i];
      this.fs[j] = this.seed[i];
      this.fslot[j] = this.slot[i];
      this.fsx[j] = this.sx[i];
      this.fsy[j] = this.sy[i];
      this.fsz[j] = this.sz[i];
      this.fsize[j] = this.sx[i] * this.sy[i] * this.sz[i];
      // where it comes down: the arc's landing point over the ground / the pile
      let top = this.surfaceAt(_p.x, _p.z);
      for (let it = 0; it < 2; it++) {
        const h = Math.max(0, _p.y - top);
        const vy = this.fvy[j];
        const tf = (vy + Math.sqrt(vy * vy + 2 * 9.81 * h)) / 9.81;
        top = this.surfaceAt(_p.x + this.fvx[j] * tf, _p.z + this.fvz[j] * tf);
      }
      this.ftop[j] = top;
    } else this.pool.remove(this.slot[i]);
    this.removeBelt(i);
  }

  private removeBelt(i: number): void {
    const last = --this.n;
    if (i === last) return;
    this.s[i] = this.s[last];
    this.kind[i] = this.kind[last];
    this.sx[i] = this.sx[last];
    this.sy[i] = this.sy[last];
    this.sz[i] = this.sz[last];
    this.seed[i] = this.seed[last];
    this.slot[i] = this.slot[last];
  }

  private fall(dt: number): void {
    const t = GLOBAL_UNIFORMS.uTime.value;
    for (let j = this.nf - 1; j >= 0; j--) {
      this.fvy[j] -= 9.81 * dt;
      this.fx[j] += this.fvx[j] * dt;
      this.fy[j] += this.fvy[j] * dt;
      this.fz[j] += this.fvz[j] * dt;
      if (this.fy[j] <= this.ftop[j]) {
        this.land(j);
        continue;
      }
      _e.set(t * 2.3 + this.fs[j] * 9, this.fs[j] * 6.28, t * 1.9);
      _q.setFromEuler(_e);
      _m.compose(_p.set(this.fx[j], this.fy[j], this.fz[j]), _q, _s.set(this.fsx[j], this.fsy[j], this.fsz[j]));
      this.pool.set(this.fslot[j], _m);
    }
  }

  private land(j: number): void {
    const x = this.fx[j], z = this.fz[j];
    const vol = this.fsize[j] * COLOSSUS.spoil.volumeK;
    this.addSpoil(x, z, vol, this.fk[j] === 1 ? 0 : 1);
    this.delivered++;
    if (Math.random() < 0.3) emitPuff(this.ctx, _p.set(x, this.fy[j], z), UP, 2, 0.66, 3.5, 4);
    this.pool.remove(this.fslot[j]);
    const last = --this.nf;
    if (j === last) return;
    this.fx[j] = this.fx[last];
    this.fy[j] = this.fy[last];
    this.fz[j] = this.fz[last];
    this.fvx[j] = this.fvx[last];
    this.fvy[j] = this.fvy[last];
    this.fvz[j] = this.fvz[last];
    this.fk[j] = this.fk[last];
    this.fs[j] = this.fs[last];
    this.fslot[j] = this.fslot[last];
    this.fsx[j] = this.fsx[last];
    this.fsy[j] = this.fsy[last];
    this.fsz[j] = this.fsz[last];
    this.fsize[j] = this.fsize[last];
    this.ftop[j] = this.ftop[last];
  }

  /** Top of the pile (or the ground) under x, z (LOCAL). */
  private surfaceAt(x: number, z: number): number {
    let g: number;
    try {
      g = this.ctx.world.groundHeightAt(x, z);
      if (!Number.isFinite(g)) g = 0;
    } catch {
      g = 0;
    }
    const sl = COLOSSUS.spoil.slope;
    for (let k = this.piles.length - 1; k >= Math.max(0, this.piles.length - 3); k--) {
      const p = this.piles[k];
      const r = p.h * sl;
      const dx = x - p.x, dz = z - p.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d < r) g = Math.max(g, p.y + p.h * (1 - d / r));
    }
    return g;
  }

  // ─────────────────────────────── spoil piles ───────────────────────────────
  private addSpoil(x: number, z: number, vol: number, conc: number): void {
    const C = COLOSSUS.spoil;
    let p = this.piles[this.piles.length - 1];
    if (!p || (x - p.x) ** 2 + (z - p.z) ** 2 > C.spacing * C.spacing) {
      if (this.piles.length >= C.maxPiles) this.dropPile(0);
      let y: number;
      try {
        y = this.ctx.world.groundHeightAt(x, z);
        if (!Number.isFinite(y)) y = 0;
      } catch {
        y = 0;
      }
      p = { x, y: y - 0.5, z, h: 0, vol: 0, mix: 0, body: null, col: null, colH: 0 };
      this.piles.push(p);
    }
    p.vol += vol;
    p.mix += (conc - p.mix) * Math.min(1, vol / Math.max(1, p.vol));
    const sl = C.slope;
    p.h = Math.min(C.maxH, Math.cbrt((3 * p.vol) / (Math.PI * sl * sl)));
    if (p.h > this.spoilMax) this.spoilMax = p.h;
    this.writePile(this.piles.length - 1);
    if (p.h - p.colH > 1.2) this.pileCollider(p);
  }

  private writePile(k: number): void {
    const p = this.piles[k];
    const r = Math.max(0.5, p.h * COLOSSUS.spoil.slope);
    _m.compose(_p.set(p.x, p.y, p.z), _q.identity(), _s.set(r, Math.max(0.3, p.h), r));
    this.pileMesh.setMatrixAt(k, _m);
    _c.copy(_soil).lerp(_conc, THREE.MathUtils.clamp(p.mix, 0, 1) * 0.7);
    this.pileMesh.setColorAt(k, _c);
    this.pileMesh.count = this.piles.length;
    this.pileMesh.instanceMatrix.needsUpdate = true;
    if (this.pileMesh.instanceColor) this.pileMesh.instanceColor.needsUpdate = true;
  }

  private pileCollider(p: Pile): void {
    const world = this.ctx.physics.world;
    if (!p.body) p.body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(p.x, p.y, p.z));
    if (p.col && world.getCollider(p.col.handle)) world.removeCollider(p.col, false);
    const r = p.h * COLOSSUS.spoil.slope;
    p.col = world.createCollider(RAPIER.ColliderDesc.cone(p.h / 2, r).setTranslation(0, p.h / 2, 0).setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(1), p.body);
    this.ctx.physics.tag(p.col, { kind: 'ground', material: 'gravel' });
    p.colH = p.h;
  }

  private dropPile(k: number): void {
    const p = this.piles[k];
    if (p.body && this.ctx.physics.world.getRigidBody(p.body.handle)) this.ctx.physics.removeBody(p.body);
    this.piles.splice(k, 1);
    for (let i = 0; i < this.piles.length; i++) this.writePile(i);
    this.pileMesh.count = this.piles.length;
  }

  clearPiles(): void {
    while (this.piles.length) this.dropPile(this.piles.length - 1);
    this.spoilMax = 0;
  }

  // ─────────────────────────────── spill ───────────────────────────────
  /** Everything on the belt rains off at once (D01 debris bursts along it) + the riders drop. */
  spill(rootM: THREE.Matrix4): number {
    const dmg = this.ctx.damage;
    const n = this.n;
    if (!n && !this.riders.length) return 0;
    // up to 8 bursts along the belt, each with the pieces near it
    const bursts = Math.min(8, Math.max(1, Math.ceil(n / 12)));
    for (let b = 0; b < bursts; b++) {
      const s = ((b + 0.5) / bursts) * this.total;
      at(this.path, this.seg, s, _p, _v);
      _p.y += 1.5;
      _p.applyMatrix4(this.root);
      const count = Math.min(10, Math.ceil(n / bursts));
      try {
        dmg?.debris.burst(_p, { count, size: 1.3, look: b & 1 ? 'dirt' : 'concrete', speed: 6 });
      } catch {
        /* pool */
      }
      emitPuff(this.ctx, _p, UP, 3, 0.7, 5, 5);
    }
    for (let i = 0; i < n; i++) this.pool.remove(this.slot[i]);
    this.n = 0;
    this.dropRiders(rootM);
    return n;
  }

  /** A belt point (LOCAL world, drawn pose) + its direction: the belt-ride camera. */
  pointAt(s: number, out: THREE.Vector3, dir: THREE.Vector3): void {
    at(this.path, this.seg, THREE.MathUtils.clamp(s, 0, this.total), out, dir);
    out.applyMatrix4(this.root);
    dir.transformDirection(this.root);
  }

  /** Remove the belt pieces (not the piles). */
  clearBelt(): void {
    for (let i = 0; i < this.n; i++) this.pool.remove(this.slot[i]);
    for (let j = 0; j < this.nf; j++) this.pool.remove(this.fslot[j]);
    this.n = 0;
    this.nf = 0;
  }

  originShift(dx: number, dz: number): void {
    for (let j = 0; j < this.nf; j++) {
      this.fx[j] -= dx;
      this.fz[j] -= dz;
    }
    // (ftop is a height: unchanged by the shift)
    for (let k = 0; k < this.piles.length; k++) {
      const p = this.piles[k];
      p.x -= dx;
      p.z -= dz;
      this.writePile(k);
    }
    this.root.elements[12] -= dx;
    this.root.elements[14] -= dz;
  }

  dispose(): void {
    this.clearBelt();
    this.clearPiles();
    this.pool.object.removeFromParent();
    this.pool.dispose();
    this.pileMesh.removeFromParent();
    this.pileMesh.dispose();
    this.pileGeo.dispose();
    this.boxGeo.dispose();
  }
}

// ─────────────────────────────── helpers ───────────────────────────────
function measure(path: Float32Array, seg: Float32Array): number {
  let tot = 0;
  for (let i = 0; i < NP - 1; i++) {
    const dx = path[i * 3 + 3] - path[i * 3], dy = path[i * 3 + 4] - path[i * 3 + 1], dz = path[i * 3 + 5] - path[i * 3 + 2];
    seg[i] = Math.sqrt(dx * dx + dy * dy + dz * dz);
    tot += seg[i];
  }
  return Math.max(1, tot);
}

/** Point + unit direction at arc length s (base frame). */
function at(path: Float32Array, seg: Float32Array, s: number, out: THREE.Vector3, dir: THREE.Vector3): void {
  let i = 0;
  while (i < NP - 2 && s > seg[i]) {
    s -= seg[i];
    i++;
  }
  const L = seg[i] || 1;
  const u = THREE.MathUtils.clamp(s / L, 0, 1);
  const ax = path[i * 3], ay = path[i * 3 + 1], az = path[i * 3 + 2];
  const bx = path[i * 3 + 3], by = path[i * 3 + 4], bz = path[i * 3 + 5];
  out.set(ax + (bx - ax) * u, ay + (by - ay) * u, az + (bz - az) * u);
  dir.set((bx - ax) / L, (by - ay) / L, (bz - az) / L);
}

function colorOf(kind: PieceKind, seed: number, out: THREE.Color): THREE.Color {
  const j = 0.85 + seed * 0.3;
  switch (kind) {
    case 'soil':
      return out.setHex(seed < 0.3 ? 0x5f4630 : 0x7a5a3a).multiplyScalar(j);
    case 'glass':
      return out.setHex(0x9fd3e6).multiplyScalar(j);
    case 'car':
      return out.setHex(CAR_COLS[(seed * CAR_COLS.length) | 0] ?? 0xd94b3f);
    case 'bus':
      return out.setHex(0xf2b632);
    default:
      return out.setHex(seed < 0.25 ? 0xb9a58a : seed < 0.4 ? 0x8a6a5a : 0x9c9890).multiplyScalar(j);
  }
}

/** A unit box with chipped corners (the rubble look), non-indexed, flat. */
function chippedBox(): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(1, 1, 1, 1, 1, 1).toNonIndexed();
  const p = g.getAttribute('position');
  let s = 17;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  // pull the 8 corners in by different amounts (same corner = same jitter: no cracks)
  const cache = new Map<string, number>();
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const key = `${Math.sign(x)}${Math.sign(y)}${Math.sign(z)}`;
    let k = cache.get(key);
    if (k === undefined) cache.set(key, (k = 0.72 + rnd() * 0.28));
    p.setXYZ(i, x * k, y * k, z * k);
  }
  g.computeVertexNormals();
  return g;
}

/** A unit spoil dome (radius 1, height 1, base at y 0), lumpy, flat-shaded. */
function spoilGeometry(): THREE.BufferGeometry {
  const g0 = new THREE.ConeGeometry(1, 1, 18, 5, true);
  g0.translate(0, 0.5, 0);
  const p = g0.getAttribute('position');
  let s = 29;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const cache = new Map<string, number>();
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const key = `${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)}`;
    let k = cache.get(key);
    if (k === undefined) cache.set(key, (k = y > 0.98 ? 1 : 0.86 + rnd() * 0.28));
    // rounder shoulders: lift the mid-slope a little
    const lift = Math.sin(y * Math.PI) * 0.12;
    p.setXYZ(i, x * k, Math.min(1, y + lift * (1 - y)), z * k);
  }
  const g = g0.toNonIndexed();
  g0.dispose();
  g.computeVertexNormals();
  return g;
}
